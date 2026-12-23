/**
 * 右栏检查器（多 Bot 聊天工作台设计 §2、§4.1）：围绕当前员工的 4 Tab（概览 / 能力 / 会话 / 文件），
 * 数据全部来自 /api/employees/:id/workspace 与线程接口；URL 带 ?task= 时切到任务详情（可返回 4 Tab）。
 */
import { useContext, useEffect, useState } from 'react';

import { adapterLabel, CLI_ADAPTER_OPTIONS, IDE_MCP_OPTIONS, isMcpAdapter } from '../lib/adapters.ts';
import { apiDelete, apiGet, apiPatch, apiPost } from '../lib/api.ts';
import type { EmployeeWorkspace, ThreadView, UsageTotals } from '../lib/types.ts';
import { useThreads } from './BotChatPane.tsx';
import { CanWrite, ErrorBox, fmtTime, Json, Loadable, StateBadge } from './common.tsx';
import { go, useAction, useCache, useQuery, type Route } from './hooks.tsx';
import { WorktreeActions } from './HostActions.tsx';
import { avatarTone } from './Icons.tsx';
import { TaskDetail } from './TaskDetail.tsx';
import { fmtCost, fmtTokens } from './Usage.tsx';
import { ProfileTab } from './ProfileTab.tsx';
import '../styles/harbor-chat-settings.css';

export type InspectorTab = 'overview' | 'capability' | 'threads' | 'files' | 'profile';
const TABS: ReadonlyArray<[InspectorTab, string]> = [
  ['overview', '概览'],
  ['capability', '能力'],
  ['threads', '会话'],
  ['files', '文件'],
  ['profile', '人设与记忆'],
];

export function Inspector(props: { route: Route; employeeId: string | null; threadId: string | null }) {
  const r = props.route;
  const back = () => go({ view: r.view, id: r.id, thread: r.thread });
  if (r.task) {
    return (
      <aside className="inspector" aria-label="任务详情">
        <TaskDetail id={r.task} onClose={back} {...(props.employeeId ? { backLabel: '返回 Bot' } : {})} />
      </aside>
    );
  }
  if (!props.employeeId) return null;
  return (
    <aside className="inspector" aria-label="Bot 检查器">
      <EmployeeTabs employeeId={props.employeeId} threadId={props.threadId} />
    </aside>
  );
}

export function EmployeeTabs(props: {
  employeeId: string;
  threadId: string | null;
  initialTab?: InspectorTab;
  activeTab?: InspectorTab;
  onTabChange?: (tab: InspectorTab) => void;
  hideTabs?: boolean;
  onOpenFullProfile?: () => void;
  onArchived?: () => void;
}) {
  const [internalTab, setInternalTab] = useState<InspectorTab>(props.initialTab ?? 'overview');
  useEffect(() => {
    if (props.initialTab) setInternalTab(props.initialTab);
  }, [props.initialTab, props.employeeId]);
  const tab = props.activeTab ?? internalTab;
  const setTab = (next: InspectorTab) => {
    setInternalTab(next);
    props.onTabChange?.(next);
  };
  const threads = useThreads(props.employeeId);
  const list = threads.status === 'ok' ? threads.data.threads : [];
  const current = list.find((t) => t.id === props.threadId) ?? list.find((t) => t.isPrimary) ?? null;
  const projectId = current?.projectId ?? null;
  const key = `workspace:${props.employeeId}:${projectId ?? '-'}`;
  const ws = useQuery<EmployeeWorkspace>(key, () => apiGet<EmployeeWorkspace>(`/api/employees/${encodeURIComponent(props.employeeId)}/workspace${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`));
  const cache = useCache();
  return (
    <>
      {!props.hideTabs ? (
        <div className="inspector-tabs" role="tablist" aria-label="Bot 检查器">
          {TABS.map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} className={`tab ${tab === k ? 'active' : ''}`} data-testid={`inspector-tab-${k}`} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
        </div>
      ) : null}
      {props.onOpenFullProfile ? (
        <div className="hb-inspector-profile-bar">
          <span className="hb-fine">右侧快捷检查器</span>
          <button type="button" className="hb-btn hb-btn-link" data-testid="inspector-open-profile" onClick={props.onOpenFullProfile}>
            查看完整档案 →
          </button>
        </div>
      ) : null}
      <div className="inspector-body" data-testid={`inspector-panel-${tab}`}>
        {tab === 'profile' ? (
          <ProfileTab employeeId={props.employeeId} name={ws.status === 'ok' ? ws.data.employee.name : props.employeeId} />
        ) : tab === 'threads' ? (
          <Loadable entry={threads} label="会话" retry={() => cache.invalidate(`threads:${props.employeeId}`)}>
            {(d) => <ThreadsTab employeeId={props.employeeId} threads={d.threads} current={current?.id ?? null} />}
          </Loadable>
        ) : (
          <Loadable entry={ws} label="Bot 信息" retry={() => cache.invalidate(key)}>
            {(w) =>
              tab === 'overview' ? (
                <OverviewTab w={w} {...(props.onArchived ? { onArchived: props.onArchived } : {})} />
              ) : tab === 'capability' ? (
                <CapabilityTab w={w} />
              ) : (
                <FilesTab w={w} projectId={projectId} />
              )
            }
          </Loadable>
        )}
      </div>
    </>
  );
}

const openTask = (id: string) => {
  const [p = '', q = ''] = window.location.hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(q);
  params.set('task', id);
  window.location.hash = `#${p || '/chat'}?${params.toString()}`;
};

function UsageLine(props: { label: string; u: UsageTotals }) {
  return (
    <div className="kv-row tabular">
      <span className="muted">{props.label}</span>
      <span>
        {props.u.turns} 轮 · {fmtTokens(props.u.inputTokens + props.u.outputTokens)} Token · {fmtCost(props.u)}
      </span>
    </div>
  );
}

export function OverviewTab(props: { w: EmployeeWorkspace; onArchived?: () => void }) {
  const { employee: e, attention: a, tasks } = props.w;
  const canWrite = useContext(CanWrite);
  const cache = useCache();
  const { run, pending, error } = useAction();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(e.name);
  const [adapter, setAdapter] = useState(e.adapter);
  const [model, setModel] = useState(e.model ?? '');
  const [tagsText, setTagsText] = useState(e.capabilityTags.join(', '));
  const [confirmArchive, setConfirmArchive] = useState(false);

  const mcp = isMcpAdapter(e.adapter);
  const active = tasks.filter((t) => !['COMPLETED', 'CANCELLED'].includes(t.state));
  const nothing = !a.approvals.length && !a.questions.length && !a.reviews.length;

  const openEdit = () => {
    setName(e.name);
    setAdapter(e.adapter);
    setModel(e.model ?? '');
    setTagsText(e.capabilityTags.join(', '));
    setConfirmArchive(false);
    setEditing(true);
  };

  const knownAdapterIds = new Set([...CLI_ADAPTER_OPTIONS.map((x) => x.id), ...IDE_MCP_OPTIONS.map((x) => x.id)]);
  const domesticClis = CLI_ADAPTER_OPTIONS.filter((x) => x.group === 'domestic');
  const globalClis = CLI_ADAPTER_OPTIONS.filter((x) => x.group === 'global');

  return (
    <>
      <section className="emp-card">
        <span className={`avatar lg ${avatarTone(e.id, e.isChief)}`} aria-hidden="true">{e.name.slice(0, 1)}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="emp-name" style={{ justifyContent: 'space-between' }}>
            <span className="row" style={{ margin: 0, gap: 6 }}>
              <span>{e.name}</span>
              {e.isChief ? <span className="tag-mini accent">协调 Agent</span> : null}
              {mcp ? <span className="tag-mini accent">IDE / MCP</span> : null}
            </span>
            {canWrite && !editing ? (
              <button type="button" className="ghost small" data-testid="emp-edit-btn" onClick={openEdit}>
                编辑配置
              </button>
            ) : null}
          </div>
          <div className="muted small">
            {e.roleName} · {adapterLabel(e.adapter)}
            {e.model ? ` · ${e.model}` : ''} ·{' '}
            <span className={e.adapterOnline ? 'ok-text' : 'danger-text'}>
              {mcp ? 'MCP 桌面端就绪' : e.adapterOnline ? '工具在线' : '工具离线 / 熔断'}
            </span>
          </div>
          {e.capabilityTags.length ? <div className="tags">{e.capabilityTags.map((t) => <span key={t} className="tag-mini">{t}</span>)}</div> : null}
        </div>
      </section>
      {editing ? (
        <form
          className="emp-edit-form"
          data-testid="emp-edit-form"
          onSubmit={(ev) => {
            ev.preventDefault();
            const capability_tags = tagsText
              .split(/[,，\s]+/)
              .map((s) => s.trim())
              .filter(Boolean);
            void run(
              () =>
                apiPatch(`/api/employees/${encodeURIComponent(e.id)}`, {
                  name: name.trim(),
                  adapter,
                  model: isMcpAdapter(adapter) ? null : model.trim() || null,
                  capability_tags,
                }),
              ['overview', `workspace:${e.id}`],
            ).then((res) => {
              if (res) {
                cache.invalidate('overview');
                cache.invalidate(`workspace:${e.id}`);
                setEditing(false);
              }
            });
          }}
        >
          <label className="small">
            姓名
            <input aria-label="编辑 Bot 名字" value={name} onChange={(ev) => setName(ev.target.value)} required maxLength={100} />
          </label>
          <label className="small">
            运行载体（支持在线切换 CLI ↔ IDE/MCP）
            <select aria-label="切换运行载体" value={adapter} onChange={(ev) => setAdapter(ev.target.value)}>
              <optgroup label="国产 CLI / ACP 引擎">
                {domesticClis.map((o) => (
                  <option key={o.id} value={o.id}>{o.label} ({o.id})</option>
                ))}
              </optgroup>
              <optgroup label="国际 CLI / ACP 引擎">
                {globalClis.map((o) => (
                  <option key={o.id} value={o.id}>{o.label} ({o.id})</option>
                ))}
              </optgroup>
              {!e.isChief ? (
                <optgroup label="IDE / 桌面端 (MCP)">
                  {IDE_MCP_OPTIONS.map((o) => (
                    <option key={o.id} value={o.id}>{o.label} ({o.id})</option>
                  ))}
                </optgroup>
              ) : null}
              {!knownAdapterIds.has(adapter) ? <option value={adapter}>{adapter}</option> : null}
            </select>
          </label>
          {!isMcpAdapter(adapter) ? (
            <label className="small">
              指定模型（留空用默认）
              <input aria-label="编辑指定模型" value={model} onChange={(ev) => setModel(ev.target.value)} placeholder="留空使用引擎默认模型" maxLength={100} />
            </label>
          ) : null}
          <label className="small">
            能力标签（逗号分隔）
            <input aria-label="编辑能力标签" value={tagsText} onChange={(ev) => setTagsText(ev.target.value)} maxLength={300} />
          </label>
          {error ? <ErrorBox message={error} /> : null}
          <div className="row" style={{ margin: 0, justifyContent: 'space-between' }}>
            {!e.isChief ? (
              confirmArchive ? (
                <button
                  type="button"
                  className="danger small"
                  data-testid="emp-archive-confirm"
                  disabled={pending}
                  onClick={() =>
                    void run(() => apiPatch(`/api/employees/${encodeURIComponent(e.id)}`, { archived: true }), ['overview']).then((res) => {
                      if (res) {
                        cache.invalidate('overview');
                        if (props.onArchived) props.onArchived();
                        else go({ view: 'chat' });
                      }
                    })
                  }
                >
                  确认归档停用
                </button>
              ) : (
                <button type="button" className="ghost small danger" data-testid="emp-archive-btn" disabled={pending} onClick={() => setConfirmArchive(true)}>
                  归档 Bot
                </button>
              )
            ) : <span />}
            <div className="row" style={{ margin: 0 }}>
              <button type="button" className="ghost small" onClick={() => setEditing(false)}>取消</button>
              <button type="submit" className="primary small" data-testid="emp-edit-save" disabled={pending || !name.trim()}>
                {pending ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </form>
      ) : null}
      <section>
        <h4>当前事项</h4>
        {nothing ? <div className="muted small">没有需要你处理的事。</div> : null}
        {a.approvals.map((x) => (
          <button key={x.id} type="button" className="attention danger" onClick={() => openTask(x.taskId)}>
            待审批：<code>{x.toolName}</code> {x.reason}
          </button>
        ))}
        {a.questions.map((t) => (
          <button key={t.id} type="button" className="attention warn" onClick={() => openTask(t.id)}>
            有问题等你回答：{t.title}
          </button>
        ))}
        {a.reviews.map((t) => (
          <button key={t.id} type="button" className="attention ok" onClick={() => openTask(t.id)}>
            待你验收：{t.title}
          </button>
        ))}
        {active.length ? (
          <>
            <h4>进行中的任务</h4>
            <ul className="plain">
              {active.map((t) => (
                <li key={t.id}>
                  <button type="button" className="link-row" onClick={() => openTask(t.id)}>
                    <span className="truncate">{t.title}</span> <StateBadge state={t.state} />
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
      <section>
        <h4>用量</h4>
        <UsageLine label="今天" u={props.w.usage.today} />
        <UsageLine label="近 7 天" u={props.w.usage.week} />
      </section>
    </>
  );
}

export function CapabilityTab(props: { w: EmployeeWorkspace }) {
  const { role, mcpTools, sandboxSummary, employee } = props.w;
  const mcp = isMcpAdapter(employee.adapter);
  const toolList = (list: readonly string[]) => (list.length ? list.map((t) => <code key={t}>{t}</code>) : <span className="muted small">不挂 XKeel 工具</span>);
  return (
    <>
      <section>
        <h4>岗位职责</h4>
        {role ? (
          <>
            <div className="pre small">{role.duty}</div>
            <h4>交付标准</h4>
            <div className="pre small">{role.deliverable}</div>
            <h4>岗位权限</h4>
            <div className="tags">{role.permissions.length ? role.permissions.map((p) => <code key={p}>{p}</code>) : <span className="muted small">无</span>}</div>
          </>
        ) : (
          <div className="muted small">没有岗位说明文件</div>
        )}
      </section>
      <section>
        <h4>挂载的工具</h4>
        <div className="kv-row"><span className="muted">{mcp ? '外部 MCP 工具' : employee.isChief ? '协调 Agent 对话' : '自由咨询'}</span><span className="tags">{toolList(mcpTools.chat)}</span></div>
        <div className="kv-row"><span className="muted">担任协调 Agent</span><span className="tags">{toolList(mcpTools.manager)}</span></div>
        <div className="kv-row"><span className="muted">执行任务</span><span className="tags">{toolList(mcpTools.task)}</span></div>
      </section>
      <section>
        <h4>沙箱边界</h4>
        <div className="small pre">{sandboxSummary}</div>
        <div className="small">
          工具状态：
          <span className={employee.adapterOnline ? 'ok-text' : 'danger-text'}>
            {mcp ? 'MCP 服务端就绪 (/mcp/client)' : employee.adapterOnline ? '在线' : '离线 / 已熔断（可在底部状态条恢复）'}
          </span>
        </div>
      </section>
    </>
  );
}

export function ThreadsTab(props: { employeeId: string; threads: readonly ThreadView[]; current: string | null }) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const inval = [`threads:${props.employeeId}`];
  return (
    <>
      <button
        type="button"
        disabled={!canWrite || pending}
        onClick={() =>
          void run(() => apiPost<{ thread: { id: string } }>(`/api/employees/${encodeURIComponent(props.employeeId)}/threads`, {}), inval).then((r) => {
            if (r) go({ view: 'bot', id: props.employeeId, thread: r.thread.id });
          })
        }
      >
        ＋ 新建专题会话
      </button>
      <ul className="plain threads" data-testid="thread-list">
        {props.threads.map((t) => (
          <li key={t.id} className={`thread-item ${t.id === props.current ? 'current' : ''}`} data-testid={t.isPrimary ? 'thread-primary' : 'thread-topic'}>
            {editing === t.id ? (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(() => apiPatch(`/api/threads/${t.id}`, { title }), inval).then((r) => {
                    if (r) setEditing(null);
                  });
                }}
              >
                <input aria-label="会话标题" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} autoFocus />
                <button type="submit" className="primary" disabled={!title.trim() || pending}>保存</button>
                <button type="button" onClick={() => setEditing(null)}>取消</button>
              </form>
            ) : (
              <button type="button" className="link-row" onClick={() => go({ view: 'bot', id: props.employeeId, thread: t.isPrimary ? null : t.id })}>
                <span className="truncate">
                  {t.busy ? <span className="dot busy" aria-hidden="true" /> : null} {t.isPrimary ? '主聊天' : t.title}
                </span>
                <span className="muted small">{t.messageCount} 条</span>
              </button>
            )}
            <div className="muted small">
              {t.projectId ? `关联项目 ${t.projectId}` : '未关联项目'} · {fmtTime(t.updatedAt)}
            </div>
            <div className="row">
              {!t.isPrimary ? (
                <button type="button" className="ghost small" disabled={!canWrite} onClick={() => { setEditing(t.id); setTitle(t.title); }}>
                  重命名
                </button>
              ) : null}
              <button type="button" className="ghost small" disabled={!canWrite || pending || !t.adapterSessionId} title="下一轮重新开会话（带最近 20 条历史）" onClick={() => void run(() => apiPatch(`/api/threads/${t.id}`, { resetSession: true }), inval)}>
                重置上下文
              </button>
              {!t.isPrimary ? (
                <button
                  type="button"
                  className="ghost small danger"
                  disabled={!canWrite || pending}
                  onClick={() =>
                    void run(() => apiDelete(`/api/threads/${t.id}`), inval).then((r) => {
                      if (r && t.id === props.current) go({ view: 'bot', id: props.employeeId });
                    })
                  }
                >
                  删除
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {error ? <ErrorBox message={error} /> : null}
    </>
  );
}

export function FilesTab(props: { w: EmployeeWorkspace; projectId: string | null }) {
  const { tasks, knowledge } = props.w;
  return (
    <>
      <section>
        <h4>近期任务改动</h4>
        {tasks.length === 0 ? <div className="muted small">还没有任务</div> : null}
        <ul className="plain">
          {tasks.map((t) => (
            <li key={t.id} className="file-task">
              <button type="button" className="link-row" onClick={() => openTask(t.id)}>
                <span className="truncate">{t.title}</span> <StateBadge state={t.state} />
              </button>
              <div className="muted small">{t.planTitle ?? t.planId} · {fmtTime(t.updatedAt)}</div>
              {t.suspicionsCount ? <div className="danger-text small">⚠ Daemon 核对疑点 {t.suspicionsCount} 条</div> : null}
              {t.diffStat ? <pre className="json small">{t.diffStat}</pre> : null}
              {t.verify ? <details><summary className="small">verify 输出</summary><Json value={t.verify} /></details> : null}
              {t.worktreePath ? (
                <div className="row small">
                  <code className="truncate">{t.worktreePath}</code>
                  <WorktreeActions taskId={t.id} path={t.worktreePath} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h4>知识库（整个工作区{props.projectId ? ` + ${props.projectId}` : ''}）</h4>
        {knowledge.length === 0 ? <div className="muted small">没有适用的知识条目</div> : null}
        <ul className="plain">
          {knowledge.map((k) => (
            <li key={k.id} className="kb-item">
              <div className="small"><strong>{k.title}</strong> <span className="muted">{k.scope}{k.date ? ` · ${k.date}` : ''}</span></div>
              <div className="muted small clamp">{k.excerpt}</div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
