/**
 * 中栏员工 Bot 对话（多 Bot 聊天工作台设计 §2、§4.1）：会话标签栏 → 消息与业务卡片混合流 → 双模式输入舱。
 *
 * - 总控：普通对话（发给总控，可提议立项 / 招聘）；
 * - 普通员工：「自由咨询」（物理只读，关联项目决定能看哪个仓库）/「派发任务」（直派，走隔离 Worktree）；
 * - Bot 回复下方：复制 / 转为正式任务 / 存入知识库（只有老板会话能写知识库）；
 * - 数据一律以接口为准：SSE 只让缓存失效重拉，不做乐观更新，失败如实显示服务端原因。
 */
import { RememberForm } from './ProfileTab.tsx';
import { useContext, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';

import { adapterLabel, CLI_ADAPTER_OPTIONS, IDE_MCP_OPTIONS, isMcpAdapter } from '../lib/adapters.ts';
import { apiDelete, apiGet, apiPatch, apiPost } from '../lib/api.ts';
import type { AdapterModelEffortOption, AdapterModelOption, ChatImageAttachment, ChatMessage, Overview, TaskRow, ThreadList, ThreadMessages, ThreadView } from '../lib/types.ts';
import { DiffSummary } from './DiffFiles.tsx';
import { CanWrite, ErrorBox, fmtTime, Loadable, StateBadge } from './common.tsx';
import { onDraft, setDraft, takeDraft } from './draft.ts';
import { go, useAction, useCache, useQuery } from './hooks.tsx';
import { avatarTone, IconCheck, IconChevronDown, IconChevronRight, IconClock, IconCpu, IconImage, IconLock, IconMessage, IconPanelRight, IconPlug, IconPlus, IconRefresh, IconRocket, IconSend, IconSparkles, IconX } from './Icons.tsx';
import { CopyButton, RichText } from './RichText.tsx';
import { fmtDuration, fmtTokens } from './Usage.tsx';
import { useOptionalHarborShell } from './harbor/shell-context.tsx';
import '../styles/harbor-chat-settings.css';

type Mode = 'consult' | 'dispatch';

export function useThreads(employeeId: string) {
  return useQuery<ThreadList>(`threads:${employeeId}`, () => apiGet<ThreadList>(`/api/employees/${encodeURIComponent(employeeId)}/threads`));
}

export function BotChatPane(props: {
  overview: Overview;
  employeeId: string;
  threadId: string | null;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  harborMode?: boolean;
  onOpenProfile?: () => void;
}) {
  const o = props.overview;
  const emp = o.employees.find((e) => e.id === props.employeeId);
  const cache = useCache();
  const threads = useThreads(props.employeeId);
  if (!emp) {
    return (
      <div className="pane-empty">
        <ErrorBox message={props.employeeId === o.chief?.id || !o.chief ? '公司没有总控：请在 .xkeel/company.yaml 里设置 chief。' : `员工「${props.employeeId}」不存在或已归档`} />
      </div>
    );
  }
  const threadId = props.threadId ?? emp.primaryThreadId;
  const isChief = emp.id === o.chief?.id;
  return (
    <div className={`chat-pane ${props.harborMode ? 'hb-chat-pane' : ''}`.trim()}>
      <div className="tabbar" role="tablist" aria-label="会话" data-tauri-drag-region="">
        {props.sidebarCollapsed ? (
          <button type="button" className="icon-btn" aria-label="展开左栏" onClick={props.onExpandSidebar}>
            <IconChevronRight size={15} />
          </button>
        ) : null}
        <span className="tabbar-bot-pill">
          <span className={`avatar sm ${avatarTone(emp.id, isChief)}`} aria-hidden="true">{emp.name.slice(0, 1)}</span>
          <span className="truncate">{emp.name}</span>
          {isChief ? <span className="tag-mini accent">总控</span> : <span className="tag-mini">{emp.roleName}</span>}
          {isMcpAdapter(emp.adapter) ? <span className="tag-mini accent">MCP</span> : null}
        </span>
        <Loadable entry={threads} label="会话" retry={() => cache.invalidate(`threads:${emp.id}`)}>
          {(d) => <ThreadTabs threads={d.threads} current={threadId} employeeId={emp.id} />}
        </Loadable>
        {props.harborMode && props.onOpenProfile ? (
          <button
            type="button"
            className="hb-btn hb-btn-quiet hb-chat-profile-btn"
            data-testid="chat-open-profile"
            title="打开完整员工档案"
            onClick={props.onOpenProfile}
          >
            员工档案
          </button>
        ) : null}
        <button
          type="button"
          className={`icon-btn inspector-toggle ${props.inspectorOpen ? 'on' : ''}`}
          data-testid="inspector-toggle"
          aria-pressed={props.inspectorOpen}
          aria-label={props.inspectorOpen ? '收起右栏' : '展开右栏'}
          title={props.inspectorOpen ? '收起右栏' : '展开右栏'}
          onClick={props.onToggleInspector}
        >
          <IconPanelRight size={15} />
        </button>
      </div>
      <Conversation
        key={threadId}
        overview={o}
        threadId={threadId}
        employeeId={emp.id}
        isChief={isChief}
        isMcp={isMcpAdapter(emp.adapter)}
        name={emp.name}
        adapter={emp.adapter}
        model={emp.model}
        effort={emp.effort ?? null}
        engine={`${adapterLabel(emp.adapter)}${emp.model ? ` · ${emp.model}` : ''}`}
      />
    </div>
  );
}

function ThreadTabs(props: { threads: readonly ThreadView[]; current: string; employeeId: string }) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const removeThread = (t: ThreadView) => {
    if (!canWrite || pending || t.isPrimary || t.busy) return;
    void run(() => apiDelete(`/api/threads/${encodeURIComponent(t.id)}`), [`threads:${props.employeeId}`]).then((ok) => {
      if (ok && t.id === props.current) go({ view: 'bot', id: props.employeeId, thread: null });
    });
  };
  return (
    <div className="tabs">
      {props.threads.map((t) => {
        const active = t.id === props.current;
        return (
          <span key={t.id} className={`tab-item ${active ? 'active' : ''} ${t.isPrimary ? 'primary' : 'topic'}`}>
            <button
              type="button"
              role="tab"
              aria-selected={active}
              className={`tab ${active ? 'active' : ''}`}
              data-testid={t.isPrimary ? 'tab-primary' : 'tab-topic'}
              title={t.lastPreview ?? (t.isPrimary ? '主聊天' : t.title)}
              onClick={() => go({ view: 'bot', id: props.employeeId, thread: t.isPrimary ? null : t.id })}
            >
              {t.busy ? <span className="dot busy" aria-hidden="true" /> : null}
              <span className="truncate">{t.isPrimary ? '主聊天' : t.title}</span>
            </button>
            {!t.isPrimary && canWrite ? (
              <button
                type="button"
                className="tab-close"
                data-testid="tab-topic-close"
                aria-label={`删除会话 ${t.title}`}
                title={t.busy ? '该会话正在运行，完成后可删除' : '删除此会话'}
                disabled={pending || t.busy}
                onClick={() => removeThread(t)}
              >
                <IconX size={11} />
              </button>
            ) : null}
          </span>
        );
      })}
      <button
        type="button"
        className="icon-btn"
        aria-label="新建专题会话"
        title="新建专题会话"
        disabled={!canWrite || pending}
        onClick={() =>
          void run(() => apiPost<{ thread: { id: string } }>(`/api/employees/${encodeURIComponent(props.employeeId)}/threads`, {}), [`threads:${props.employeeId}`]).then((r) => {
            if (r) go({ view: 'bot', id: props.employeeId, thread: r.thread.id });
          })
        }
      >
        <IconPlus size={14} />
      </button>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

function Conversation(props: { overview: Overview; threadId: string; employeeId: string; isChief: boolean; isMcp: boolean; name: string; adapter: string; model: string | null; effort: string | null; engine: string }) {
  const cache = useCache();
  const key = `thread:${props.threadId}`;
  const data = useQuery<ThreadMessages>(key, () => apiGet<ThreadMessages>(`/api/threads/${props.threadId}/messages`));
  const [mode, setMode] = useState<Mode>(props.isMcp && !props.isChief ? 'dispatch' : 'consult');
  const [task, setTask] = useState<{ title: string; brief: string; ownedPaths: string }>({ title: '', brief: '', ownedPaths: '' });
  const [previewImg, setPreviewImg] = useState<ChatImageAttachment | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const count = data.status === 'ok' ? data.data.messages.length : 0;
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [count]);
  useEffect(() => {
    if (!previewImg) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewImg(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewImg]);

  const toTask = (m: ChatMessage, prev: ChatMessage | undefined) => {
    setTask({ title: firstLine(prev?.content ?? m.content).slice(0, 60), brief: m.content, ownedPaths: '' });
    setMode('dispatch');
  };

  return (
    <>
      <div className="messages" data-testid="chat-messages">
        <div className="messages-inner">
          <Loadable entry={data} label="对话" retry={() => cache.invalidate(key)}>
            {(d) =>
              d.messages.length === 0 ? (
                <div className="empty-hero">
                  <div className="empty-hero-badge">
                    {props.isChief ? <IconSparkles size={24} /> : <IconMessage size={22} />}
                  </div>
                  <h3>{props.isChief ? `${props.overview.company.name} · 总控指挥台` : `与 ${props.name} 对话`}</h3>
                  <p>
                    {props.isChief
                      ? '还没有对话：告诉总控你想做什么。'
                      : `还没有对话：可以直接问${props.name}方案、代码或进展（只读咨询，不会改任何文件）。`}
                  </p>
                  <div className="quick-chips">
                    {(props.isChief
                      ? [
                          '帮我拆解一个新功能的开发计划并分派给团队',
                          '我们需要招聘一位负责自动化测试的 AI 员工',
                          '盘点当前进行中的项目进度与待处理风险',
                        ]
                      : [
                          '帮我审查当前仓库的核心架构与潜在风险点',
                          '梳理一下最近的改动并给出下一步优化建议',
                        ]
                    ).map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        className="quick-chip"
                        onClick={() => setDraft(props.employeeId, prompt)}
                      >
                        <IconSparkles size={13} />
                        <span>{prompt}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  {d.messages.map((m, i) => (
                    <Message
                      key={m.id}
                      m={m}
                      prev={prevBoss(d.messages, i)}
                      name={props.name}
                      employeeId={props.employeeId}
                      isChief={props.isChief}
                      projectId={d.thread.projectId}
                      threadKey={key}
                      onToTask={toTask}
                      onPreviewImage={setPreviewImg}
                    />
                  ))}
                </>
              )
            }
          </Loadable>
          {data.status === 'ok' && data.data.busy ? (
            <div className="muted thinking" data-testid={props.isChief ? 'chief-busy' : 'bot-busy'}>
              <span className="dot busy" aria-hidden="true" />
              {props.isChief ? '总控正在思考…' : `${props.name}正在思考…`}
            </div>
          ) : null}
          <div ref={end} />
        </div>
      </div>
      <Composer
        overview={props.overview}
        employeeId={props.employeeId}
        threadId={props.threadId}
        isChief={props.isChief}
        isMcp={props.isMcp}
        name={props.name}
        adapter={props.adapter}
        model={props.model}
        effort={props.effort}
        engine={props.engine}
        projectId={data.status === 'ok' ? data.data.thread.projectId : null}
        mode={mode}
        setMode={setMode}
        task={task}
        setTask={setTask}
      />
      {previewImg ? (
        <div className="img-lightbox" role="dialog" aria-label={previewImg.name} onClick={() => setPreviewImg(null)}>
          <div className="img-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <img src={previewImg.url} alt={previewImg.name} />
            <div className="img-lightbox-bar">
              <span className="truncate small">{previewImg.name}</span>
              <button type="button" className="ghost small" onClick={() => setPreviewImg(null)}>
                <IconX size={13} />
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

const firstLine = (s: string) => s.split('\n').find((l) => l.trim())?.trim() ?? '';
function prevBoss(list: readonly ChatMessage[], i: number): ChatMessage | undefined {
  for (let k = i - 1; k >= 0; k--) if (list[k]?.role === 'boss') return list[k];
  return undefined;
}

function Message(props: {
  m: ChatMessage;
  prev: ChatMessage | undefined;
  name: string;
  employeeId: string;
  isChief: boolean;
  projectId: string | null;
  threadKey: string;
  onToTask: (m: ChatMessage, prev: ChatMessage | undefined) => void;
  onPreviewImage: (im: ChatImageAttachment) => void;
}) {
  const { m } = props;
  if (m.role === 'boss') {
    const imgs = m.meta?.images ?? [];
    const showText = Boolean(m.content && !(imgs.length > 0 && m.content === '[图片]'));
    return (
      <div className="msg msg-boss" data-role="boss">
        <div className="bubble">
          {imgs.length ? (
            <div className="msg-images">
              {imgs.map((im) => (
                <button key={im.id} type="button" className="msg-img-btn" title={`查看原图：${im.name}`} onClick={() => props.onPreviewImage(im)}>
                  <img src={im.url} alt={im.name} />
                </button>
              ))}
            </div>
          ) : null}
          {showText ? <div>{m.content}</div> : null}
        </div>
        <div className="meta">{fmtTime(m.createdAt)}</div>
      </div>
    );
  }
  if (m.role === 'system') {
    return (
      <div className="msg msg-system" data-role="system">
        <span className="event-dot" aria-hidden="true" />
        <span className="pre">{m.content}</span>
        <Card card={m.card} />
        <span className="meta">{fmtTime(m.createdAt)}</span>
      </div>
    );
  }
  return (
    <div className={`msg msg-bot msg-${m.role}`} data-role={m.role}>
      <div className="meta">
        <span className={`avatar sm ${avatarTone(props.employeeId, props.isChief)}`} aria-hidden="true">{props.name.slice(0, 1)}</span>
        <strong>{props.name}</strong> · {fmtTime(m.createdAt)}
      </div>
      <StepBar m={m} />
      <RichText text={m.content} />
      <ReplyActions m={m} prev={props.prev} name={props.name} employeeId={props.employeeId} isChief={props.isChief} projectId={props.projectId} threadKey={props.threadKey} onToTask={props.onToTask} />
    </div>
  );
}

/** 「工作了 Xs · N 步」折叠条：脱敏后的只读工具调用摘要、耗时、Token */
function StepBar(props: { m: ChatMessage }) {
  const meta = props.m.meta;
  if (!meta || (meta.durationMs === undefined && !meta.steps?.length)) return null;
  const steps = meta.steps ?? [];
  return (
    <details className="stepbar" data-testid="step-bar">
      <summary>
        <IconClock size={12} />
        <span>工作了 {fmtDuration(meta.durationMs ?? 0)} · {steps.length} 步</span>
      </summary>
      <div className="stepbar-body">
        {steps.length ? (
          <ol>
            {steps.map((s, i) => (
              <li key={i}>
                <code>{s.tool}</code> {s.summary ? <span className="muted">{s.summary}</span> : null}
              </li>
            ))}
          </ol>
        ) : (
          <div className="muted small">本轮没有调用工具</div>
        )}
        <div className="muted small tabular">
          输入 {fmtTokens(meta.inputTokens ?? 0)} / 输出 {fmtTokens(meta.outputTokens ?? 0)} Token
          {typeof meta.costUsd === 'number' ? ` · $${meta.costUsd.toFixed(4)}` : ' · 工具未提供金额'}
        </div>
        {meta.files?.length ? (
          <div className="small">
            查看的文件：{meta.files.map((f) => <code key={f} className="file-ref">{f}</code>)}
          </div>
        ) : null}
      </div>
    </details>
  );
}

function ReplyActions(props: {
  m: ChatMessage;
  prev: ChatMessage | undefined;
  name: string;
  employeeId: string;
  isChief: boolean;
  projectId: string | null;
  threadKey: string;
  onToTask: (m: ChatMessage, prev: ChatMessage | undefined) => void;
}) {
  const canWrite = useContext(CanWrite);
  const [kbOpen, setKbOpen] = useState(false);
  const [memOpen, setMemOpen] = useState(false);
  const [remembered, setRemembered] = useState(false);
  const saved = props.m.meta?.savedToKb;
  return (
    <>
      <div className="reply-actions">
        <CopyButton text={props.m.content} />
        {!props.isChief ? (
          <button type="button" className="ghost small" disabled={!canWrite} onClick={() => props.onToTask(props.m, props.prev)}>
            转为正式任务
          </button>
        ) : null}
        {saved ? (
          <span className="small ok-text" data-testid="kb-saved">已存入知识库 <code>{saved}</code></span>
        ) : (
          <button type="button" className="ghost small" disabled={!canWrite} onClick={() => setKbOpen(!kbOpen)}>
            存入知识库
          </button>
        )}
        {remembered ? (
          <span className="small ok-text">已记进{props.name}的记忆</span>
        ) : (
          <button type="button" className="ghost small" data-testid="remember-open" disabled={!canWrite} onClick={() => setMemOpen(!memOpen)}>
            记进记忆
          </button>
        )}
      </div>
      {kbOpen && !saved ? <SaveToKb m={props.m} prev={props.prev} projectId={props.projectId} threadKey={props.threadKey} onDone={() => setKbOpen(false)} /> : null}
      {memOpen && !remembered ? (
        <RememberForm
          employeeId={props.employeeId}
          name={props.name}
          initial={props.m.content}
          source={{ kind: 'chat', messageId: props.m.id }}
          onDone={() => setMemOpen(false)}
          onSaved={() => setRemembered(true)}
        />
      ) : null}
    </>
  );
}

function SaveToKb(props: { m: ChatMessage; prev: ChatMessage | undefined; projectId: string | null; threadKey: string; onDone: () => void }) {
  const canWrite = useContext(CanWrite);
  const [question, setQuestion] = useState((props.prev?.content ?? '').slice(0, 500));
  const [scope, setScope] = useState<'company' | 'project'>(props.projectId ? 'project' : 'company');
  const { run, pending, error } = useAction();
  return (
    <form
      className="card compact kb-form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(
          () =>
            apiPost('/api/knowledge', {
              question,
              answer: props.m.content,
              scope,
              ...(scope === 'project' && props.projectId ? { projectId: props.projectId } : {}),
              sourceMessageId: props.m.id,
            }),
          [props.threadKey, 'workspace'],
        ).then((r) => {
          if (r) props.onDone();
        });
      }}
    >
      <label className="small">
        这条知识回答的问题
        <input aria-label="知识问题" value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={500} />
      </label>
      <div className="row small">
        <select aria-label="知识范围" value={scope} onChange={(e) => setScope(e.target.value as 'company' | 'project')}>
          <option value="company">全公司</option>
          {props.projectId ? <option value="project">仅关联项目</option> : null}
        </select>
        <button type="submit" className="primary" disabled={!canWrite || pending || !question.trim()}>{pending ? '保存中…' : '确认存入'}</button>
        <button type="button" onClick={props.onDone}>取消</button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}

function Card(props: { card: unknown }) {
  const c = props.card as { kind?: string; planId?: string; proposalId?: string; taskId?: string; state?: string; status?: string } | null;
  if (!c || typeof c !== 'object') return null;
  if (c.kind === 'plan' && typeof c.planId === 'string') {
    const planId = c.planId;
    return <button type="button" className="card-link" onClick={() => go({ view: 'plan', id: planId })}>查看计划 →</button>;
  }
  if (c.kind === 'proposal') {
    return <button type="button" className="card-link" onClick={() => go({ view: 'inbox' })}>{c.status === 'pending' ? '去收件箱审批 →' : `提议已${c.status === 'approved' ? '批准' : '拒绝'}`}</button>;
  }
  if (c.kind === 'dispatch' && typeof c.taskId === 'string') {
    return <DispatchCard taskId={c.taskId} state={c.state ?? ''} phase={(c as { phase?: string }).phase ?? ''} />;
  }
  if (c.kind === 'task' && typeof c.taskId === 'string') {
    const taskId = c.taskId;
    return (
      <span className="task-card" data-testid="task-card">
        {c.state && c.state !== 'CREATED' ? <StateBadge state={c.state} /> : null}
        <button type="button" className="card-link" onClick={() => go({ ...currentBotRoute(), task: taskId })}>{c.state === 'NEEDS_INPUT' ? '去回答 ↗' : '查看任务 →'}</button>
        {c.state === 'REVIEWING' ? <button type="button" className="card-link" data-testid="card-review" onClick={() => go({ view: 'review', id: taskId })}>审阅改动 ↗</button> : null}
      </span>
    );
  }
  return null;
}

/**
 * 总控主聊天里的派出 / 汇报卡片：汇报时附上 Daemon 实测的改动规模（任务详情按需拉取，SSE 事件会失效刷新）。
 * 卡片里的状态是插卡那一刻的快照；任务当前状态以任务详情为准。
 */
function DispatchCard(props: { taskId: string; state: string; phase: string }) {
  const report = props.phase === 'report' && (props.state === 'REVIEWING' || props.state === 'COMPLETED');
  return (
    <span className="task-card" data-testid="dispatch-card" data-phase={props.phase}>
      {props.state && props.state !== 'CREATED' ? <StateBadge state={props.state} /> : null}
      {report ? <ReportDiff taskId={props.taskId} /> : null}
      <button type="button" className="card-link" onClick={() => go({ ...currentBotRoute(), task: props.taskId })}>
        {props.phase === 'dispatch' ? '查看任务 ↗' : props.state === 'NEEDS_INPUT' ? '去回答 ↗' : '查看交付 ↗'}
      </button>
    </span>
  );
}

function ReportDiff(props: { taskId: string }) {
  const d = useQuery<{ task: TaskRow }>(`task:${props.taskId}`, () => apiGet<{ task: TaskRow }>(`/api/tasks/${props.taskId}`));
  const files = d.status === 'ok' ? d.data.task.diffFiles : null;
  return files ? <DiffSummary files={files} /> : null;
}

/** 在当前对话视图上叠加 ?task=（不离开对话） */
function currentBotRoute(): { view: 'bot' | 'chat'; id: string | null; thread: string | null } {
  const [p = '', q = ''] = window.location.hash.replace(/^#/, '').split('?');
  const seg = p.split('/').filter(Boolean);
  return seg[0] === 'bot' ? { view: 'bot', id: decodeURIComponent(seg[1] ?? ''), thread: new URLSearchParams(q).get('thread') } : { view: 'chat', id: null, thread: new URLSearchParams(q).get('thread') };
}

const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_COUNT = 6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

interface AdapterModelsPayload {
  readonly adapter: string;
  readonly online: boolean;
  readonly models: readonly AdapterModelOption[];
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`读取图片失败：${file.name}`));
    reader.onload = () => {
      const s = typeof reader.result === 'string' ? reader.result : '';
      const idx = s.indexOf(',');
      resolve(idx >= 0 ? s.slice(idx + 1) : s);
    };
    reader.readAsDataURL(file);
  });
}

function Composer(props: {
  overview: Overview;
  employeeId: string;
  threadId: string;
  isChief: boolean;
  isMcp: boolean;
  name: string;
  adapter: string;
  model: string | null;
  effort: string | null;
  engine: string;
  projectId: string | null;
  mode: Mode;
  setMode: (m: Mode) => void;
  task: { title: string; brief: string; ownedPaths: string };
  setTask: (t: { title: string; brief: string; ownedPaths: string }) => void;
}) {
  const canWrite = useContext(CanWrite);
  const harborShell = useOptionalHarborShell();
  const sendKey = harborShell?.prefs.sendKey ?? 'cmd_enter';
  const [text, setText] = useState(() => takeDraft(props.employeeId) ?? '');
  const [images, setImages] = useState<ChatImageAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [openMenu, setOpenMenu] = useState<'plus' | 'adapter' | 'model' | null>(null);
  const [hoveredModelId, setHoveredModelId] = useState<string | null>(null);
  const [customModelOpen, setCustomModelOpen] = useState(false);
  const [customModelDraft, setCustomModelDraft] = useState(props.model ?? '');
  const [modelsState, setModelsState] = useState<{ adapter: string; loading: boolean; online: boolean; models: readonly AdapterModelOption[] }>({
    adapter: props.adapter,
    loading: false,
    online: false,
    models: [],
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const send = useAction();
  const patch = useAction();
  const dispatch = useAction();
  const empPatch = useAction();
  const projects = props.overview.projects;
  const [dispatchProject, setDispatchProject] = useState(props.projectId ?? '');
  const [dispatchGuardError, setDispatchGuardError] = useState<string | null>(null);

  useEffect(() => {
    if (props.projectId && !dispatchProject) {
      setDispatchProject(props.projectId);
    }
  }, [props.projectId, dispatchProject]);

  useEffect(() => onDraft(() => {
    const d = takeDraft(props.employeeId);
    if (d !== null) setText(d);
  }), [props.employeeId]);

  useEffect(() => {
    setCustomModelDraft(props.model ?? '');
    setCustomModelOpen(false);
  }, [props.employeeId, props.adapter, props.model]);

  // 关闭弹出菜单（点击外部或 Esc）
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: MouseEvent) => {
      if (barRef.current && e.target instanceof Node && barRef.current.contains(e.target)) return;
      setOpenMenu(null);
      setCustomModelOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
        setCustomModelOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenu]);

  // 实时读取当前 Agent 的本机真实模型列表（不做硬编码假列表）
  const loadModels = (adapter: string, refresh = false) => {
    if (isMcpAdapter(adapter)) {
      setModelsState({ adapter, loading: false, online: true, models: [] });
      return;
    }
    setModelsState((prev) => ({ adapter, loading: true, online: prev.adapter === adapter ? prev.online : false, models: prev.adapter === adapter ? prev.models : [] }));
    void apiGet<AdapterModelsPayload>(`/api/adapters/${encodeURIComponent(adapter)}/models${refresh ? '?refresh=1' : ''}`)
      .then((res) => {
        setModelsState({ adapter, loading: false, online: res.online, models: res.models });
      })
      .catch(() => {
        setModelsState({ adapter, loading: false, online: false, models: [] });
      });
  };

  useEffect(() => {
    loadModels(props.adapter, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.adapter]);

  // 输入框固定不可拖拽，按内容在 48px ~ 168px 间平滑自适应
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(168, Math.max(48, el.scrollHeight))}px`;
  }, [text, props.mode]);

  const dispatching = !props.isChief && props.mode === 'dispatch';

  const uploadFiles = async (fileList: FileList | File[]) => {
    if (!canWrite || props.isMcp || dispatching) return;
    const files = [...fileList];
    if (!files.length) return;
    setUploadError(null);
    const remain = MAX_IMAGE_COUNT - images.length;
    if (remain <= 0) {
      setUploadError(`单条消息最多插入 ${MAX_IMAGE_COUNT} 张图片`);
      return;
    }
    setUploading(true);
    try {
      const added: ChatImageAttachment[] = [];
      for (const file of files.slice(0, remain)) {
        const mime = file.type || 'image/png';
        if (!ALLOWED_IMAGE_MIME.has(mime)) {
          setUploadError(`暂只支持 PNG / JPG / WebP / GIF 图片（跳过 ${file.name}）`);
          continue;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          setUploadError(`图片「${file.name}」超过 10 MB 限制`);
          continue;
        }
        const dataBase64 = await readFileBase64(file);
        const res = await apiPost<ChatImageAttachment>('/api/uploads/image', {
          name: file.name || `screenshot-${Date.now()}.png`,
          mime,
          dataBase64,
        });
        added.push(res);
      }
      if (added.length) setImages((prev) => [...prev, ...added].slice(0, MAX_IMAGE_COUNT));
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = [...(e.clipboardData?.items ?? [])];
    const imgs = items.filter((it) => it.kind === 'file' && it.type.startsWith('image/')).map((it) => it.getAsFile()).filter((f): f is File => f !== null);
    if (!imgs.length) return;
    e.preventDefault();
    void uploadFiles(imgs);
  };

  const onDragOver = (e: DragEvent<HTMLFormElement>) => {
    if (dispatching || props.isMcp || !canWrite) return;
    if ([...(e.dataTransfer?.types ?? [])].includes('Files')) {
      e.preventDefault();
      setDragOver(true);
    }
  };

  const onDrop = (e: DragEvent<HTMLFormElement>) => {
    if (dispatching || props.isMcp || !canWrite) return;
    setDragOver(false);
    const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    void uploadFiles(files);
  };

  const onlineAdapters = new Set(props.overview.adapters.filter((a) => a.online).map((a) => a.type));
  const currentOnline = props.isMcp || onlineAdapters.has(props.adapter);
  const currentModel = props.model ?? '';
  const currentEffort = props.effort ?? '';
  const discoveredModels = modelsState.adapter === props.adapter ? modelsState.models : [];
  const defaultDiscovered = discoveredModels.find((m) => m.isDefault);

  // 判断某条模型分组是否对应当前选中的 model（兼容 agy 把各强度映射到不同 modelId 的情况）
  const matchModelGroup = (m: AdapterModelOption, modelId: string): { matched: boolean; effortOpt?: AdapterModelEffortOption } => {
    if (!modelId) return { matched: false };
    const byVariant = m.efforts?.find((e) => e.modelId && e.modelId === modelId);
    if (byVariant) return { matched: true, effortOpt: byVariant };
    if (m.id === modelId) {
      const byEff = m.efforts?.find((e) => e.id === currentEffort);
      return { matched: true, ...(byEff ? { effortOpt: byEff } : {}) };
    }
    return { matched: false };
  };

  let activeModelGroup: AdapterModelOption | undefined;
  let activeEffortOpt: AdapterModelEffortOption | undefined;
  if (currentModel) {
    for (const m of discoveredModels) {
      const hit = matchModelGroup(m, currentModel);
      if (hit.matched) {
        activeModelGroup = m;
        activeEffortOpt = hit.effortOpt;
        break;
      }
    }
  } else if (defaultDiscovered) {
    activeModelGroup = defaultDiscovered;
    activeEffortOpt = defaultDiscovered.efforts?.find((e) => e.id === (currentEffort || defaultDiscovered.defaultEffort));
  }

  const modelButtonMain = currentModel
    ? (activeModelGroup?.label ?? currentModel)
    : defaultDiscovered
      ? defaultDiscovered.label
      : '默认模型';
  const modelButtonEffort = activeEffortOpt?.label ?? (currentEffort || activeModelGroup?.efforts?.find((e) => e.id === activeModelGroup?.defaultEffort)?.label || '');
  const activeFlyoutModel = discoveredModels.find((m) => m.id === hoveredModelId && (m.efforts?.length ?? 0) > 0) ?? null;

  const switchAdapter = (nextAdapter: string) => {
    setOpenMenu(null);
    setHoveredModelId(null);
    if (nextAdapter === props.adapter) return;
    void empPatch.run(
      () => apiPatch(`/api/employees/${encodeURIComponent(props.employeeId)}`, { adapter: nextAdapter, model: '', effort: '' }),
      ['overview', `threads:${props.employeeId}`, 'workspace'],
    );
  };

  const switchModelAndEffort = (nextModel: string, nextEffort: string) => {
    setOpenMenu(null);
    setHoveredModelId(null);
    setCustomModelOpen(false);
    if (nextModel === currentModel && nextEffort === currentEffort) return;
    void empPatch.run(
      () => apiPatch(`/api/employees/${encodeURIComponent(props.employeeId)}`, { model: nextModel, effort: nextEffort }),
      ['overview', `threads:${props.employeeId}`, 'workspace'],
    );
  };

  const saveCustomModel = () => {
    const clean = customModelDraft.trim();
    setCustomModelOpen(false);
    setOpenMenu(null);
    setHoveredModelId(null);
    if (clean === currentModel) return;
    void empPatch.run(
      () => apiPatch(`/api/employees/${encodeURIComponent(props.employeeId)}`, { model: clean, effort: '' }),
      ['overview', `threads:${props.employeeId}`, 'workspace'],
    );
  };

  const canSendChat = Boolean(canWrite && !send.pending && !uploading && !props.isMcp && (text.trim() || images.length > 0));

  return (
    <div className="composer-wrap">
      <form
        className={`composer ${dragOver ? 'drag-over' : ''}`}
        onDragOver={onDragOver}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        onSubmit={(e) => {
          e.preventDefault();
          if (dispatching) {
            if (!dispatchProject) {
              setDispatchGuardError(projects.length === 0 ? '当前公司还没有项目，请先立项后再派发任务。' : '请先选定目标项目后再派发任务。');
              return;
            }
            setDispatchGuardError(null);
            const ownedPaths = props.task.ownedPaths
              .split(/[,，\n]+/)
              .map((s) => s.trim())
              .filter(Boolean);
            void dispatch
              .run(
                () =>
                  apiPost<{ plan: { id: string }; task: { id: string } }>('/api/direct-dispatch', {
                    projectId: dispatchProject,
                    title: props.task.title,
                    brief: props.task.brief,
                    employeeId: props.employeeId,
                    ...(ownedPaths.length ? { ownedPaths } : {}),
                  }),
                ['overview', `threads:${props.employeeId}`, 'workspace'],
              )
              .then((r) => {
                if (r) {
                  props.setTask({ title: '', brief: '', ownedPaths: '' });
                  props.setMode(props.isMcp ? 'dispatch' : 'consult');
                  go({ view: 'bot', id: props.employeeId, thread: currentBotRoute().thread, task: r.task.id });
                }
              });
            return;
          }
          if (!canSendChat) return;
          const payload: { text: string; images?: Array<{ id: string; name: string }> } = { text };
          if (images.length) payload.images = images.map(({ id, name }) => ({ id, name }));
          void send.run(() => apiPost(`/api/threads/${props.threadId}/messages`, payload), [`thread:${props.threadId}`]).then((r) => {
            if (r) {
              setText('');
              setImages([]);
              setUploadError(null);
            }
          });
        }}
      >
        {dispatching ? (
          <div className="dispatch-fields">
            <input aria-label="任务标题" placeholder="任务标题" value={props.task.title} onChange={(e) => props.setTask({ ...props.task, title: e.target.value })} maxLength={200} />
            <textarea
              aria-label="任务说明"
              placeholder={
                props.isMcp
                  ? '描述任务目标：派发后将创建专属隔离 Worktree，等待该员工在 WorkBuddy / IDE 中通过 xkeel_claim_task 认领并交卷'
                  : '要做什么、做到什么程度（会在独立 Worktree 里改代码，交付后由你验收）'
              }
              value={props.task.brief}
              onChange={(e) => props.setTask({ ...props.task, brief: e.target.value })}
              rows={3}
              maxLength={20_000}
            />
            <input
              aria-label="文件写入边界"
              placeholder="文件写入边界（可选，逗号分隔，如 src/auth/**, docs/api.md — 用于并行冲突预警与越界审计）"
              value={props.task.ownedPaths}
              onChange={(e) => props.setTask({ ...props.task, ownedPaths: e.target.value })}
              maxLength={500}
            />
            {!dispatchProject ? (
              <div className="warn-box hb-dispatch-warn small" role="status" data-testid="dispatch-project-required">
                {projects.length === 0 ? '当前公司还没有项目：请先立项后再派发任务。' : '派发任务前必须先在下方选定目标项目。'}
              </div>
            ) : null}
          </div>
        ) : props.isMcp ? (
          <div className="mcp-consult-hint" data-testid="mcp-consult-hint">
            <IconPlug size={15} />
            <div>
              <strong>{props.name}</strong> 通过外部 <code>{props.engine}</code>（MCP）接入：自由对话请直接在其桌面端 / IDE 中连接 <code>/mcp/client</code>；如需派发带隔离 Worktree 的正式代码任务，请切到「派发任务」。
            </div>
            <button type="button" className="ghost small" onClick={() => props.setMode('dispatch')}>
              切到派发任务
            </button>
          </div>
        ) : (
          <>
            {images.length > 0 ? (
              <div className="composer-images" data-testid="composer-images">
                {images.map((im) => (
                  <div key={im.id} className="composer-thumb">
                    <img src={im.url} alt={im.name} />
                    <button
                      type="button"
                      className="thumb-remove"
                      aria-label={`移除图片 ${im.name}`}
                      title="移除图片"
                      onClick={() => setImages((prev) => prev.filter((x) => x.id !== im.id))}
                    >
                      <IconX size={10} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              aria-label={props.isChief ? '发给总控' : `发给${props.name}`}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={onPaste}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229) return;
                if (e.key !== 'Enter') return;
                if (sendKey === 'enter') {
                  if (!e.shiftKey) {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                } else if (e.metaKey || e.ctrlKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              rows={2}
              placeholder={
                props.isChief
                  ? `说说你想做什么（支持粘贴/拖入图片，${sendKey === 'enter' ? 'Enter 发送，Shift + Enter 换行' : '⌘/Ctrl + Enter 发送'}）`
                  : `问问${props.name}（只读咨询，支持粘贴/拖入图片，${sendKey === 'enter' ? 'Enter 发送，Shift + Enter 换行' : '⌘/Ctrl + Enter 发送'}）`
              }
              maxLength={20_000}
            />
          </>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) void uploadFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <div className="composer-bar" ref={barRef}>
          {!dispatching && !props.isMcp ? (
            <div className="composer-menu-anchor">
              <button
                type="button"
                className={`composer-plus-btn ${openMenu === 'plus' ? 'open' : ''}`}
                data-testid="composer-plus-btn"
                aria-label="添加内容"
                aria-expanded={openMenu === 'plus'}
                title="添加图片或更多内容（也支持直接粘贴 / 拖入图片）"
                disabled={!canWrite || uploading}
                onClick={() => setOpenMenu((m) => (m === 'plus' ? null : 'plus'))}
              >
                <IconPlus size={15} />
              </button>
              {openMenu === 'plus' ? (
                <div className="composer-popover" role="menu" aria-label="添加内容">
                  <button
                    type="button"
                    role="menuitem"
                    className="popover-item"
                    disabled={images.length >= MAX_IMAGE_COUNT}
                    onClick={() => {
                      setOpenMenu(null);
                      fileInputRef.current?.click();
                    }}
                  >
                    <IconImage size={14} />
                    <span className="popover-item-main">
                      <span>上传图片</span>
                      <span className="popover-sub">PNG / JPG / WebP / GIF（{images.length}/{MAX_IMAGE_COUNT}）</span>
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="composer-menu-anchor">
            <button
              type="button"
              className={`composer-pick-btn ${openMenu === 'adapter' ? 'open' : ''}`}
              data-testid="composer-adapter-select"
              aria-label="选择 Agent 引擎"
              aria-expanded={openMenu === 'adapter'}
              title={`当前 Agent：${adapterLabel(props.adapter)}${currentOnline ? '（本机在线）' : '（未检测到本机工具）'}`}
              disabled={!canWrite || empPatch.pending}
              onClick={() => setOpenMenu((m) => (m === 'adapter' ? null : 'adapter'))}
            >
              <span className={`dot ${currentOnline ? 'idle' : ''}`} aria-hidden="true" />
              <span className="truncate">{adapterLabel(props.adapter)}</span>
              <IconChevronDown size={11} />
            </button>
            {openMenu === 'adapter' ? (
              <div className="composer-popover" role="menu" aria-label="选择 Agent 引擎">
                <div className="popover-group-title">本机 CLI / ACP Agent</div>
                {CLI_ADAPTER_OPTIONS.map((a) => {
                  const active = props.adapter === a.id;
                  const online = onlineAdapters.has(a.id);
                  return (
                    <button key={a.id} type="button" role="menuitem" className={`popover-item ${active ? 'active' : ''}`} onClick={() => switchAdapter(a.id)}>
                      <span className={`dot ${online ? 'idle' : ''}`} aria-hidden="true" />
                      <span className="popover-item-main">
                        <span>{a.label}</span>
                        <span className="popover-sub">{online ? '本机在线' : '未安装或未登录'}</span>
                      </span>
                      {active ? <IconCheck size={13} /> : null}
                    </button>
                  );
                })}
                {!props.isChief ? (
                  <>
                    <div className="popover-sep" />
                    <div className="popover-group-title">IDE / 桌面端 (MCP)</div>
                    {IDE_MCP_OPTIONS.map((a) => {
                      const active = props.adapter === a.id;
                      return (
                        <button key={a.id} type="button" role="menuitem" className={`popover-item ${active ? 'active' : ''}`} onClick={() => switchAdapter(a.id)}>
                          <IconPlug size={12} />
                          <span className="popover-item-main">
                            <span>{a.shortLabel} · MCP</span>
                            <span className="popover-sub">{a.hint}</span>
                          </span>
                          {active ? <IconCheck size={13} /> : null}
                        </button>
                      );
                    })}
                  </>
                ) : null}
              </div>
            ) : null}
          </div>

          {!props.isMcp ? (
            <div className="composer-menu-anchor">
              <button
                type="button"
                className={`composer-pick-btn model-pick ${openMenu === 'model' ? 'open' : ''}`}
                data-testid="composer-model-select"
                aria-label="选择模型"
                aria-expanded={openMenu === 'model'}
                title={currentModel ? `指定模型：${currentModel}${currentEffort ? ` · 推理强度 ${currentEffort}` : ''}` : defaultDiscovered ? `默认模型：${defaultDiscovered.id}` : '使用该 Agent 本机默认模型'}
                disabled={!canWrite || empPatch.pending}
                onClick={() => {
                  const next = openMenu === 'model' ? null : 'model';
                  setOpenMenu(next);
                  setCustomModelOpen(false);
                  setHoveredModelId(next === 'model' ? (activeModelGroup?.id ?? null) : null);
                }}
              >
                <span className="truncate">{modelButtonMain}</span>
                {modelButtonEffort ? <span className="pick-effort">{modelButtonEffort}</span> : null}
                <IconChevronDown size={11} />
              </button>
              {openMenu === 'model' ? (
                <div className="composer-popover wide model-popover" role="menu" aria-label="选择模型">
                  <div className="popover-head">
                    <span className="popover-group-title">{adapterLabel(props.adapter)} · 模型</span>
                    <button
                      type="button"
                      className="ghost small popover-refresh"
                      disabled={modelsState.loading}
                      title="重新探测该 Agent 本机最新模型列表"
                      onClick={() => loadModels(props.adapter, true)}
                    >
                      <IconRefresh size={11} />
                      {modelsState.loading ? '探测中…' : '刷新'}
                    </button>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className={`popover-item ${!currentModel && !currentEffort ? 'active' : ''}`}
                    onMouseEnter={() => setHoveredModelId(null)}
                    onClick={() => switchModelAndEffort('', '')}
                  >
                    <span className="popover-item-main">
                      <span>跟随工具默认</span>
                      <span className="popover-sub">
                        {defaultDiscovered ? `默认：${defaultDiscovered.label}` : '使用该 Agent 本机默认模型与推理强度'}
                      </span>
                    </span>
                    {!currentModel && !currentEffort ? <IconCheck size={13} /> : null}
                  </button>
                  <div className="popover-sep" />
                  <div className="popover-scroll">
                    {modelsState.loading && discoveredModels.length === 0 ? (
                      <div className="popover-empty">正在读取本机真实模型列表…</div>
                    ) : discoveredModels.length === 0 ? (
                      <div className="popover-empty">
                        {currentOnline ? '该工具未返回模型目录，可使用默认或手动输入模型 ID' : '该工具当前未在本机上线，可先切换在线工具或手动填写模型 ID'}
                      </div>
                    ) : (
                      discoveredModels.map((m) => {
                        const hit = matchModelGroup(m, currentModel);
                        const isActive = hit.matched || (!currentModel && m.isDefault);
                        const hasEfforts = Boolean(m.efforts?.length);
                        const shownEffort =
                          hit.effortOpt?.label ??
                          (isActive && currentEffort ? m.efforts?.find((e) => e.id === currentEffort)?.label : undefined) ??
                          m.efforts?.find((e) => e.id === m.defaultEffort)?.label;
                        const flyoutOpen = hoveredModelId === m.id && hasEfforts;
                        return (
                          <button
                            key={m.id}
                            type="button"
                            role="menuitem"
                            aria-haspopup={hasEfforts ? 'menu' : undefined}
                            className={`popover-item ${isActive ? 'active' : ''} ${flyoutOpen ? 'hovered' : ''}`}
                            onMouseEnter={() => setHoveredModelId(hasEfforts ? m.id : null)}
                            onClick={() => {
                              if (hasEfforts) {
                                const defEff = m.efforts!.find((e) => e.id === m.defaultEffort) ?? m.efforts![0]!;
                                switchModelAndEffort(defEff.modelId ?? m.id, defEff.id);
                              } else {
                                switchModelAndEffort(m.id, '');
                              }
                            }}
                          >
                            <span className="popover-item-row">
                              <span className="truncate">{m.label}</span>
                              {shownEffort ? <span className="pick-effort">{shownEffort}</span> : null}
                            </span>
                            {hasEfforts ? <IconChevronRight size={12} className="muted" /> : isActive ? <IconCheck size={13} /> : null}
                          </button>
                        );
                      })
                    )}
                  </div>
                  <div className="popover-sep" />
                  {customModelOpen ? (
                    <div className="popover-custom-form">
                      <input
                        aria-label="自定义模型名"
                        placeholder="输入本机支持的模型 ID"
                        value={customModelDraft}
                        autoFocus
                        onChange={(e) => setCustomModelDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            saveCustomModel();
                          } else if (e.key === 'Escape') {
                            setCustomModelOpen(false);
                          }
                        }}
                      />
                      <button type="button" className="primary small" onClick={saveCustomModel}>应用</button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      className="popover-item"
                      onMouseEnter={() => setHoveredModelId(null)}
                      onClick={() => {
                        setCustomModelDraft(currentModel);
                        setCustomModelOpen(true);
                      }}
                    >
                      <IconCpu size={12} />
                      <span className="popover-item-main">
                        <span>手动指定模型 ID…</span>
                      </span>
                    </button>
                  )}

                  {activeFlyoutModel && activeFlyoutModel.efforts?.length ? (
                    <div className="effort-flyout" role="menu" aria-label={activeFlyoutModel.effortTitle ?? '推理强度'}>
                      <div className="popover-group-title">{activeFlyoutModel.effortTitle ?? '推理强度'}</div>
                      {activeFlyoutModel.efforts.map((eff) => {
                        const hit = matchModelGroup(activeFlyoutModel, currentModel);
                        const isChecked = eff.modelId
                          ? currentModel === eff.modelId
                          : (hit.matched || (!currentModel && activeFlyoutModel.isDefault)) &&
                            (currentEffort ? currentEffort === eff.id : activeFlyoutModel.defaultEffort === eff.id);
                        return (
                          <button
                            key={eff.id}
                            type="button"
                            role="menuitem"
                            className={`popover-item ${isChecked ? 'active' : ''}`}
                            onClick={() => switchModelAndEffort(eff.modelId ?? activeFlyoutModel.id, eff.id)}
                          >
                            <span className="popover-item-main">
                              <span>{eff.label}</span>
                            </span>
                            {isChecked ? <IconCheck size={13} /> : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {!props.isChief ? (
            <div className="mode-pills" role="group" aria-label="模式">
              <button type="button" className={props.mode === 'consult' ? 'pill active' : 'pill'} aria-pressed={props.mode === 'consult'} onClick={() => props.setMode('consult')}>
                <IconLock size={12} />
                自由咨询
              </button>
              <button type="button" className={props.mode === 'dispatch' ? 'pill active' : 'pill'} aria-pressed={props.mode === 'dispatch'} onClick={() => props.setMode('dispatch')}>
                <IconRocket size={12} />
                派发任务
              </button>
            </div>
          ) : null}
          {!props.isChief && !dispatching ? (
            <select
              aria-label="关联项目"
              className="compact-select"
              value={props.projectId ?? ''}
              disabled={!canWrite || patch.pending}
              title="自由咨询时员工只读查看这个项目的仓库；切换后会话从新的目录重新开始"
              onChange={(e) => void patch.run(() => apiPatch(`/api/threads/${props.threadId}`, { projectId: e.target.value || null }), [`thread:${props.threadId}`, `threads:${props.employeeId}`])}
            >
              <option value="">不关联项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          ) : null}
          {dispatching ? (
            <select
              aria-label="派活项目"
              className="compact-select"
              value={dispatchProject}
              onChange={(e) => {
                setDispatchProject(e.target.value);
                if (e.target.value) setDispatchGuardError(null);
              }}
            >
              <option value="">{projects.length === 0 ? '（先立项才能派活）' : '请选择目标项目…'}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          ) : null}
          <div className="composer-bar-end">
            {dispatching ? (
              <button type="submit" className="primary" disabled={!canWrite || dispatch.pending || !dispatchProject || !props.task.title.trim() || !props.task.brief.trim()}>
                <IconRocket size={13} />
                {dispatch.pending ? '派发中…' : '派发任务'}
              </button>
            ) : (
              <button type="submit" className="primary" disabled={!canSendChat}>
                <IconSend size={13} />
                {send.pending ? '发送中…' : '发送'}
              </button>
            )}
          </div>
        </div>
      </form>
      {uploadError ? <ErrorBox message={uploadError} /> : null}
      {dispatchGuardError ? <ErrorBox message={dispatchGuardError} /> : null}
      {send.error ? <ErrorBox message={send.error} /> : null}
      {patch.error ? <ErrorBox message={patch.error} /> : null}
      {empPatch.error ? <ErrorBox message={empPatch.error} /> : null}
      {dispatch.error ? <ErrorBox message={dispatch.error} /> : null}
    </div>
  );
}
