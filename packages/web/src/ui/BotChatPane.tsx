/**
 * 中栏员工 Bot 对话（多 Bot 聊天工作台设计 §2、§4.1）：会话标签栏 → 消息与业务卡片混合流 → 双模式输入舱。
 *
 * - 总控：普通对话（发给总控，可提议立项 / 招聘）；
 * - 普通 Bot：「对话」（和直接使用这个工具一样，直接在关联项目里干活；授权与提问在对话里处理，可随时停止）/「放到后台跑」（直派，走隔离 Worktree）；
 * - Bot 回复下方：复制 / 转为正式任务 / 存入知识库（只有老板会话能写知识库）；
 * - 数据一律以接口为准：SSE 只让缓存失效重拉，不做乐观更新，失败如实显示服务端原因。
 */
import { RememberForm } from './ProfileTab.tsx';
import { useContext, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';

import { adapterLabel, isMcpAdapter } from '../lib/adapters.ts';
import { apiDelete, apiGet, apiPatch, apiPost } from '../lib/api.ts';
import { isPersonalProject } from '../lib/bots.ts';
import type { ChatImageAttachment, ChatMessage, Overview, TaskDraftView, TaskRow, ThreadList, ThreadMessages, ThreadView } from '../lib/types.ts';
import { ChatRequestCard } from './ChatRequests.tsx';
import { DiffSummary } from './DiffFiles.tsx';
import { CanWrite, ErrorBox, fmtTime, Loadable, StateBadge } from './common.tsx';
import { onDraft, setDraft, takeDraft } from './draft.ts';
import { EnginePicker, type EngineChoice } from './EnginePicker.tsx';
import { go, useAction, useCache, useQuery, useStoredFlag } from './hooks.tsx';
import { avatarTone, IconChevronRight, IconClock, IconImage, IconMessage, IconPanelRight, IconPlug, IconPlus, IconRocket, IconSend, IconSparkles, IconX } from './Icons.tsx';
import { ProjectOptions, useRepoPicker } from './RepoPicker.tsx';
import { CopyButton, RichText } from './RichText.tsx';
import { TaskDraftCard } from './TaskDraftCard.tsx';
import { fmtDuration, fmtTokens } from './Usage.tsx';
import { useOptionalHarborShell } from './harbor/shell-context.tsx';
import '../styles/harbor-chat-settings.css';
import { FileArea, FileStrip } from './FilePreview.tsx';
import { UncommittedNotice } from './UncommittedNotice.tsx';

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
        <ErrorBox message={`Bot「${props.employeeId}」不存在或已归档`} />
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
          {isChief ? <span className="tag-mini accent">协调 Agent</span> : <span className="tag-mini">{emp.roleName}</span>}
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
            title="打开完整 Bot 档案"
            onClick={props.onOpenProfile}
          >
            Bot 档案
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
  const busy = data.status === 'ok' && data.data.busy;
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [count]);
  // 运行中的步骤和文字不经事件推送，定时取一次
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => cache.invalidate(key), LIVE_POLL_MS);
    return () => clearInterval(timer);
  }, [busy, cache, key]);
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
                  <h3>{props.isChief ? `${props.overview.company.name} · 协调 Agent` : `与 ${props.name} 对话`}</h3>
                  <p>
                    {props.isChief
                      ? '还没有对话：告诉协调 Agent 你想做什么。'
                      : `还没有对话：可以直接让${props.name}看代码、改文件或执行命令，和平时用这个工具一样。`}
                  </p>
                  <div className="quick-chips">
                    {(props.isChief
                      ? [
                          '帮我拆解一个新功能的开发计划并分派给团队',
                          '我们需要一个负责自动化测试的 Bot',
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
                      threadId={props.threadId}
                      threadKey={key}
                      overview={props.overview}
                      drafts={d.drafts}
                      requests={d.requests}
                      onToTask={toTask}
                      onPreviewImage={setPreviewImg}
                    />
                  ))}
                </>
              )
            }
          </Loadable>
          {data.status === 'ok' && data.data.busy ? <Working d={data.data} name={props.name} isChief={props.isChief} /> : null}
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
        permission={data.status === 'ok' ? data.data.thread.permission : null}
        busy={busy}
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

const LIVE_POLL_MS = 1000;
const LIVE_STEPS = 6;

/** 进行中：在等同目录的其他对话、在等用户处理，或最近几步与正在写的文字 */
function Working(props: { d: ThreadMessages; name: string; isChief: boolean }) {
  const { live, waitingFor, requests, thread } = props.d;
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  if (waitingFor) {
    return (
      <div className="chat-request" data-testid="chat-waiting" role="status">
        <span>{waitingFor.botName}正在同一个目录里工作（{waitingFor.title}）。等它结束后自动开始，避免互相覆盖。</span>
        <div className="chat-request-actions">
          <button type="button" disabled={!canWrite || pending} onClick={() => void run(() => apiPost(`/api/threads/${thread.id}/start-now`, {}), [`thread:${thread.id}`])}>不等了，直接开始</button>
        </div>
        {error ? <ErrorBox message={error} /> : null}
      </div>
    );
  }
  const asking = requests.some((r) => r.status === 'pending');
  const steps = live?.steps ?? [];
  return (
    <div className="thinking-block" data-testid={props.isChief ? 'chief-busy' : 'bot-busy'}>
      {steps.length ? (
        <ol className="live-steps muted small">
          {steps.length > LIVE_STEPS ? <li>前面还有 {steps.length - LIVE_STEPS} 步</li> : null}
          {steps.slice(-LIVE_STEPS).map((s, i) => (
            <li key={steps.length + i}><code>{s.tool}</code> {s.summary}</li>
          ))}
        </ol>
      ) : null}
      {live?.text ? <FileArea owner={{ thread: thread.id }}><RichText text={live.text} /></FileArea> : null}
      <div className="muted thinking">
        <span className="dot busy" aria-hidden="true" />
        {asking ? '正在等你处理上面的请求' : props.isChief ? '协调 Agent 正在思考…' : `${props.name}正在${steps.length ? '工作' : '思考'}…`}
      </div>
    </div>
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
  threadId: string;
  threadKey: string;
  overview: Overview;
  drafts: readonly TaskDraftView[];
  requests: ThreadMessages['requests'];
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
    const requestId = (m.card as { kind?: string; requestId?: string } | null)?.kind === 'chat_request' ? (m.card as { requestId?: string }).requestId : undefined;
    const request = requestId ? props.requests.find((r) => r.id === requestId) : undefined;
    if (request) return <ChatRequestCard request={request} name={props.name} />;
    return (
      <>
      {m.meta?.steps?.length ? <StepBar m={m} /> : null}
      <div className="msg msg-system" data-role="system">
        <span className="event-dot" aria-hidden="true" />
        <span className="pre">{m.content}</span>
        <Card card={m.card} />
        <span className="meta">{fmtTime(m.createdAt)}</span>
      </div>
      </>
    );
  }
  const draftId = (m.card as { kind?: string; draftId?: string } | null)?.kind === 'task_draft' ? (m.card as { draftId?: string }).draftId : undefined;
  const draft = draftId ? props.drafts.find((d) => d.id === draftId) : undefined;
  return (
    <div className={`msg msg-bot msg-${m.role}`} data-role={m.role}>
      <div className="meta">
        <span className={`avatar sm ${avatarTone(props.employeeId, props.isChief)}`} aria-hidden="true">{props.name.slice(0, 1)}</span>
        <strong>{props.name}</strong> · {fmtTime(m.createdAt)}
      </div>
      <StepBar m={m} />
      <FileArea owner={{ thread: props.threadId }} known={m.meta?.outputs ?? []}>
        <RichText text={m.content} />
      </FileArea>
      <FileStrip owner={{ thread: props.threadId }} files={m.meta?.outputs ?? []} label="生成和改动的文件" />
      {draft ? <TaskDraftCard draft={draft} overview={props.overview} /> : null}
      <ReplyActions m={m} prev={props.prev} name={props.name} employeeId={props.employeeId} isChief={props.isChief} projectId={props.projectId} threadKey={props.threadKey} onToTask={props.onToTask} />
    </div>
  );
}

/** 「工作了 Xs · N 步」折叠条：脱敏后的命令与文件、耗时、Token；改动的文件直接列在标题上 */
function StepBar(props: { m: ChatMessage }) {
  const meta = props.m.meta;
  if (!meta || (meta.durationMs === undefined && !meta.steps?.length)) return null;
  const steps = meta.steps ?? [];
  const changed = meta.changed ?? [];
  return (
    <details className="stepbar" data-testid="step-bar">
      <summary>
        <IconClock size={12} />
        <span>工作了 {fmtDuration(meta.durationMs ?? 0)} · {steps.length} 步{changed.length ? ` · 改了 ${changed.length} 个文件` : ''}</span>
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
        {changed.length ? (
          <div className="small" data-testid="changed-files">
            改动的文件：{changed.map((f) => <code key={f} className="file-ref">{f}</code>)}
          </div>
        ) : null}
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
          <option value="company">整个工作区</option>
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
export function currentBotRoute(): { view: 'bot' | 'chat'; id: string | null; thread: string | null } {
  const [p = '', q = ''] = window.location.hash.replace(/^#/, '').split('?');
  const seg = p.split('/').filter(Boolean);
  return seg[0] === 'bot' ? { view: 'bot', id: decodeURIComponent(seg[1] ?? ''), thread: new URLSearchParams(q).get('thread') } : { view: 'chat', id: null, thread: new URLSearchParams(q).get('thread') };
}

const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_COUNT = 6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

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
  permission: 'ask' | 'full' | null;
  busy: boolean;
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
  const [openMenu, setOpenMenu] = useState<'plus' | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const send = useAction();
  const patch = useAction();
  const dispatch = useAction();
  const empPatch = useAction();
  const stop = useAction();
  /** 第一次切到「全部允许」时说明一次 */
  const [fullExplained, setFullExplained] = useStoredFlag('xkeel.chat-full-explained', false);
  const [askFull, setAskFull] = useState(false);
  const setPermission = (permission: 'ask' | 'full') =>
    void patch.run(() => apiPatch(`/api/threads/${props.threadId}`, { permission }), [`thread:${props.threadId}`]);
  const projects = props.overview.projects;
  // 不选项目就是在个人工作区里跑，列表里不重复列出
  const personalId = projects.find(isPersonalProject)?.id;
  const [dispatchProject, setDispatchProject] = useState(props.projectId ?? '');
  const [dispatchGuardError, setDispatchGuardError] = useState<string | null>(null);
  const linkProject = (projectId: string | null) =>
    patch.run(() => apiPatch(`/api/threads/${props.threadId}`, { projectId }), [`thread:${props.threadId}`, `threads:${props.employeeId}`]);
  const repo = useRepoPicker((p) => {
    if (props.mode === 'dispatch' && !props.isChief) {
      setDispatchProject(p.id);
      setDispatchGuardError(null);
    } else void linkProject(p.id);
  });

  useEffect(() => {
    if (props.projectId && !dispatchProject) {
      setDispatchProject(props.projectId);
    }
  }, [props.projectId, dispatchProject]);

  useEffect(() => onDraft(() => {
    const d = takeDraft(props.employeeId);
    if (d !== null) setText(d);
  }), [props.employeeId]);

  // 关闭弹出菜单（点击外部或 Esc）
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: MouseEvent) => {
      if (barRef.current && e.target instanceof Node && barRef.current.contains(e.target)) return;
      setOpenMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenu]);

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

  const selectEngine = (next: EngineChoice) =>
    void empPatch.run(
      () => apiPatch(`/api/employees/${encodeURIComponent(props.employeeId)}`, next),
      ['overview', `threads:${props.employeeId}`, 'workspace'],
    );

  // 项目或档位还在保存时先不发，免得在旧目录、旧档位下开工
  const canSendChat = Boolean(canWrite && !send.pending && !patch.pending && !uploading && !props.isMcp && (text.trim() || images.length > 0));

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
              setDispatchGuardError('请先选择项目或本机仓库');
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
                  ? '描述任务目标：派发后将创建专属隔离 Worktree，等待该 Bot 在 WorkBuddy / IDE 中通过 xkeel_claim_task 认领并交卷'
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
                请先在下方选择项目或本机仓库。
              </div>
            ) : null}
            <UncommittedNotice projectId={dispatchProject} />
          </div>
        ) : props.isMcp ? (
          <div className="mcp-consult-hint" data-testid="mcp-consult-hint">
            <IconPlug size={15} />
            <div>
              <strong>{props.name}</strong> 通过外部 <code>{props.engine}</code>（MCP）接入：自由对话请直接在其桌面端 / IDE 中连接 <code>/mcp/client</code>；如需派发带隔离 Worktree 的正式代码任务，请切到「放到后台跑」。
            </div>
            <button type="button" className="ghost small" onClick={() => props.setMode('dispatch')}>
              切到后台跑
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
              aria-label={props.isChief ? '发给协调 Agent' : `发给${props.name}`}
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
                  ? `说说你想做什么（${sendKey === 'enter' ? 'Enter 发送，Shift + Enter 换行' : '⌘/Ctrl + Enter 发送'}）`
                  : `问问题，或直接说要做什么（${sendKey === 'enter' ? 'Enter 发送，Shift + Enter 换行' : '⌘/Ctrl + Enter 发送'}）`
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

          <EnginePicker
            key={props.employeeId}
            overview={props.overview}
            current={{ adapter: props.adapter, model: props.model ?? '', effort: props.effort ?? '' }}
            disabled={!canWrite || empPatch.pending}
            onSelect={selectEngine}
          />

          {!props.isChief ? (
            <div className="mode-pills" role="group" aria-label="模式">
              <button type="button" className={props.mode === 'consult' ? 'pill active' : 'pill'} aria-pressed={props.mode === 'consult'} onClick={() => props.setMode('consult')}>
                <IconMessage size={12} />
                对话
              </button>
              <button type="button" className={props.mode === 'dispatch' ? 'pill active' : 'pill'} aria-pressed={props.mode === 'dispatch'} aria-label="放到后台跑" title="放到后台跑：在独立的工作目录里执行，做完等你验收" onClick={() => props.setMode('dispatch')}>
                <IconRocket size={12} />
                后台
              </button>
            </div>
          ) : null}
          {!props.isChief && !dispatching ? (
            <select
              aria-label="关联项目"
              className="compact-select"
              value={props.projectId && props.projectId !== personalId ? props.projectId : ''}
              disabled={!canWrite || patch.pending}
              title="Bot 直接在这个项目的目录里工作，没选项目时用个人工作区；切换后会话从新的目录重新开始"
              onChange={(e) => repo.intercept(e.target.value) || void linkProject(e.target.value || null)}
            >
              <option value="">个人工作区</option>
              <ProjectOptions projects={projects.filter((p) => p.id !== personalId)} picked={repo.picked} />
            </select>
          ) : null}
          {!props.isChief && !dispatching && !props.isMcp && props.permission ? (
            <select
              aria-label="权限"
              className={`compact-select ${props.permission === 'full' ? 'perm-full' : ''}`}
              value={props.permission}
              disabled={!canWrite || patch.pending}
              title={props.busy && props.permission === 'full' ? '切回「需要时问我」从下一轮起生效' : '需要时问我：按工具自己的设置询问；全部允许：不询问也不拦截'}
              onChange={(e) => {
                const next = e.target.value as 'ask' | 'full';
                if (next === 'full' && !fullExplained) setAskFull(true);
                else setPermission(next);
              }}
            >
              <option value="ask">需要时问我</option>
              <option value="full">全部允许</option>
            </select>
          ) : null}
          {dispatching ? (
            <select
              aria-label="派活项目"
              className="compact-select"
              value={dispatchProject}
              onChange={(e) => {
                if (repo.intercept(e.target.value)) return;
                setDispatchProject(e.target.value);
                if (e.target.value) setDispatchGuardError(null);
              }}
            >
              <option value="">请选择目标项目…</option>
              <ProjectOptions projects={projects} picked={repo.picked} />
            </select>
          ) : null}
          <div className="composer-bar-end">
            {dispatching ? (
              <button type="submit" className="primary" disabled={!canWrite || dispatch.pending || !dispatchProject || !props.task.title.trim() || !props.task.brief.trim()}>
                <IconRocket size={13} />
                {dispatch.pending ? '派活中…' : '派活'}
              </button>
            ) : (
              <>
              {props.busy ? (
                <button type="button" data-testid="chat-stop" disabled={!canWrite || stop.pending} onClick={() => void stop.run(() => apiPost(`/api/threads/${props.threadId}/stop`, {}), [`thread:${props.threadId}`])}>
                  {stop.pending ? '正在停止…' : '停止'}
                </button>
              ) : null}
              <button type="submit" className="primary composer-send" aria-label={send.pending ? '发送中…' : '发送'} title="发送" disabled={!canSendChat}>
                <IconSend size={14} />
              </button>
              </>
            )}
          </div>
        </div>
        {repo.row}
        {askFull ? (
          <div className="warn-box small" role="alertdialog" aria-label="切换到全部允许" data-testid="full-confirm">
            <span>切换后，Bot 改文件、执行命令都不再问你，XKeel 也不会拦截，和工具自带的跳过权限模式一样。只影响这个对话和之后新开的对话。</span>
            <div className="chat-request-actions">
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setAskFull(false);
                  setFullExplained(true);
                  setPermission('full');
                }}
              >
                切换到全部允许
              </button>
              <button type="button" onClick={() => setAskFull(false)}>取消</button>
            </div>
          </div>
        ) : null}
        {props.adapter === 'codex' && props.permission === 'ask' && !dispatching ? (
          <div className="muted small" data-testid="codex-permission-note">Codex 是否询问以你自己的 config.toml 为准；如果那里设成了不询问，这里也不会问。</div>
        ) : null}
      </form>
      {stop.error ? <ErrorBox message={stop.error} /> : null}
      {uploadError ? <ErrorBox message={uploadError} /> : null}
      {dispatchGuardError ? <ErrorBox message={dispatchGuardError} /> : null}
      {send.error ? <ErrorBox message={send.error} /> : null}
      {patch.error ? <ErrorBox message={patch.error} /> : null}
      {empPatch.error ? <ErrorBox message={empPatch.error} /> : null}
      {dispatch.error ? <ErrorBox message={dispatch.error} /> : null}
    </div>
  );
}
