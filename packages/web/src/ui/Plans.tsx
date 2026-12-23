import { useContext, useState } from 'react';

import { adapterLabel, isMcpAdapter } from '../lib/adapters.ts';
import { apiGet, apiPost } from '../lib/api.ts';
import { overviewSupportsTrustApi } from '../lib/trust.ts';
import type { Overview, PlanRow, TaskRow, UsageTotals } from '../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime, Loadable, StateBadge } from './common.tsx';
import { CoordinatorNotice, managerText } from './harbor/Coordinator.tsx';
import { go, useAction, useCache, useQuery } from './hooks.tsx';
import { IconAlertTriangle, IconFolder, IconGitBranch, IconLayers, IconSparkles } from './Icons.tsx';
import { PlanActionBar } from './Inbox.tsx';
import { PlanDagGraph } from './PlanDagGraph.tsx';
import { PlanFrozenBanner, ProjectTrustBanner, ProjectTrustPanel } from './ProjectTrust.tsx';
import { fmtCost, fmtDuration, fmtTokens } from './Usage.tsx';

export interface PathConflictWarning {
  readonly taskAId: string;
  readonly taskATitle: string;
  readonly taskAEmployee: string | null;
  readonly taskBId: string;
  readonly taskBTitle: string;
  readonly taskBEmployee: string | null;
  readonly overlappingPaths: readonly string[];
  readonly suggestion: string;
}

export interface PlanData {
  plan: PlanRow;
  tasks: TaskRow[];
  pathConflicts?: PathConflictWarning[];
  usage: UsageTotals;
}

export function usePlan(id: string) {
  return useQuery<PlanData>(`plan:${id}`, () => apiGet<PlanData>(`/api/plans/${id}`));
}

export function PlanView(props: { id: string; overview: Overview }) {
  const cache = useCache();
  const data = usePlan(props.id);
  return (
    <div className="plan">
      <Loadable entry={data} label="计划" retry={() => cache.invalidate(`plan:${props.id}`)}>
        {({ plan, tasks, pathConflicts = [], usage }) => {
          const project = props.overview.projects.find((p) => p.id === plan.projectId);
          const doneCount = tasks.filter((t) => t.state === 'COMPLETED').length;
          const pct = tasks.length ? Math.round((doneCount / tasks.length) * 100) : 0;
          return (
            <>
              <div className="crumbs">
                <button type="button" className="link" onClick={() => go({ view: 'project', id: plan.projectId })}>{project?.name ?? plan.projectId}</button> /
              </div>
              <h2>
                {plan.title} <StateBadge state={plan.state} />
                {plan.frozenReason ? <span className="badge tone-bad" data-testid="plan-frozen-badge">安全冻结</span> : null}
                {data.status === 'ok' && data.refreshing ? <span className="muted small"> 刷新中…</span> : null}
              </h2>
              <PlanFrozenBanner plan={plan} />
              <ProjectTrustBanner
                projectId={plan.projectId}
                {...(project?.name ? { projectName: project.name } : {})}
                fallbackYamlMode={project?.executionMode === 'auto_in_sandbox' ? 'auto_in_sandbox' : 'guarded'}
                autoQuery={overviewSupportsTrustApi(props.overview)}
              />
              {plan.inputTrust && plan.inputTrust !== 'trusted_local' ? (
                <div className="warn small" data-testid="plan-untrusted-input-banner">
                  来源信任为外部不可信（<code>{plan.inputTrust}</code>）：本计划全部任务已强制锁定受控沙箱（<code>guarded</code>），且禁止外部 MCP Bot 认领。
                </div>
              ) : null}
              <div className="pre goal">{plan.goal}</div>
              <div className="muted small">
                {plan.ctx.reviewer === 'boss' ? '直接派活' : `协调 Agent ${project?.manager ?? ''} 统筹 · 唤醒 ${plan.managerWakes} 次`} · 创建于 {fmtTime(plan.createdAt)}
              </div>
              <div className="muted small" data-testid="plan-usage">
                本计划用量：{usage.turns} 个轮次 · 输入 {fmtTokens(usage.inputTokens)} / 输出 {fmtTokens(usage.outputTokens)} Token · {fmtCost(usage)} · 耗时 {fmtDuration(usage.durationMs)}
              </div>
              {plan.integrationPath ? (
                <div className="small row">
                  <IconGitBranch size={13} />
                  <span>集成分支工作区：</span>
                  <code className="copy">{plan.integrationPath}</code>
                </div>
              ) : null}
              {pathConflicts.length > 0 ? (
                <div className="conflict-banner" data-testid="path-conflicts-banner">
                  <div className="conflict-banner-head">
                    <IconAlertTriangle size={15} />
                    <strong>事前并行文件冲突预警（发现 {pathConflicts.length} 处写入边界重叠）</strong>
                    <span className="tag-mini">Worktree + MERGE_CONFLICT 兜底</span>
                  </div>
                  <ul className="plain">
                    {pathConflicts.map((c) => (
                      <li key={`${c.taskAId}:${c.taskBId}`} className="small">
                        <strong>{c.taskATitle}</strong> 与 <strong>{c.taskBTitle}</strong> 在{' '}
                        {c.overlappingPaths.map((p) => <code key={p}>{p}</code>)}{' '}
                        存在并行重叠——建议增加串行依赖或拆分目录归属。
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {tasks.length > 0 ? (
                <div className="progress-wrap">
                  <div className="progress-head">
                    <span>DAG 任务交付进度</span>
                    <span className="tabular">{doneCount}/{tasks.length} 已完成（{pct}%）</span>
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              ) : null}
              <PlanActionBar plan={plan} />
              <PlanDagGraph
                tasks={tasks}
                employees={props.overview.employees}
                pathConflicts={pathConflicts}
                onSelectTask={(taskId) => go({ view: 'plan', id: plan.id, task: taskId })}
              />
              <h3>任务明细</h3>
              <PlanTasks planId={plan.id} employees={props.overview.employees} />
            </>
          );
        }}
      </Loadable>
    </div>
  );
}

/** 计划下的任务列表（计划审批时 compact 只读展示） */
export function PlanTasks(props: { planId: string; compact?: boolean; employees?: Overview['employees'] }) {
  const cache = useCache();
  const data = usePlan(props.planId);
  const empById = new Map((props.employees ?? []).map((e) => [e.id, e]));
  return (
    <Loadable entry={data} label="任务" retry={() => cache.invalidate(`plan:${props.planId}`)} empty={(d) => d.tasks.length === 0} emptyText={data.status === 'ok' && data.data.plan.state === 'PLANNING' ? '协调 Agent 正在拆解…' : '还没有任务'}>
      {({ tasks, pathConflicts = [] }) => {
        const titles = new Map(tasks.map((t) => [t.id, t.title]));
        return (
          <>
            {props.compact && pathConflicts.length > 0 ? (
              <div className="conflict-banner" data-testid="path-conflicts-banner">
                <div className="conflict-banner-head">
                  <IconAlertTriangle size={14} />
                  <strong>并行路径冲突预警（{pathConflicts.length} 处）</strong>
                </div>
                <div className="small">{pathConflicts[0]?.suggestion}</div>
              </div>
            ) : null}
            <table className="table tasks" data-testid="plan-tasks">
              <thead>
                <tr>
                  <th>任务与写入边界</th>
                  <th>状态</th>
                  <th>负责人</th>
                  <th>依赖</th>
                  {props.compact ? null : <th>重做</th>}
                </tr>
              </thead>
              <tbody>
                {tasks.map((t) => {
                  const emp = t.employeeId ? empById.get(t.employeeId) : undefined;
                  const mcp = emp ? isMcpAdapter(emp.adapter) : false;
                  return (
                    <tr key={t.id} className="clickable" onClick={() => go({ view: 'plan', id: props.planId, task: t.id })}>
                      <td>
                        <div>{t.title}</div>
                        {t.ownedPaths?.length ? (
                          <div className="owned-paths">
                            {t.ownedPaths.map((p) => (
                              <code key={p}>{p}</code>
                            ))}
                          </div>
                        ) : null}
                        {props.compact ? <div className="pre small muted">{t.brief}</div> : null}
                      </td>
                      <td>
                        <StateBadge state={t.state} />
                        {t.effectiveMode === 'unsandboxed' ? <span className="tag-mini danger" title="该任务生效档位为无沙箱">无沙箱</span> : null}
                        {mcp && t.state === 'QUEUED' ? <div className="small muted">待 IDE 认领</div> : null}
                      </td>
                      <td>
                        {emp ? (
                          <span className="row" style={{ margin: 0, gap: 5 }}>
                            <span>{emp.name}</span>
                            {mcp ? <span className="tag-mini accent" title={adapterLabel(emp.adapter)}>MCP</span> : null}
                          </span>
                        ) : (
                          t.employeeId ?? <span className="muted">未指派</span>
                        )}
                      </td>
                      <td className="small">{t.dependsOn.map((d) => titles.get(d) ?? d.slice(0, 8)).join('、') || '—'}</td>
                      {props.compact ? null : <td>{t.ctx.reworkCount}</td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        );
      }}
    </Loadable>
  );
}

/** 全部计划总览（#/plans）：按项目分组，进行中在前 */
export function PlansOverview(props: { overview: Overview }) {
  const o = props.overview;
  const active = (s: string) => !['MERGED', 'CANCELLED', 'FAILED'].includes(s);
  const activeCount = o.plans.filter((p) => active(p.state)).length;
  const mergedCount = o.plans.filter((p) => p.state === 'MERGED').length;
  return (
    <div className="page plans-overview">
      <div className="page-header">
        <div>
          <h2><IconLayers size={20} />计划与任务</h2>
          <div className="page-sub">由协调 Agent 拆解 DAG 依赖并在独立 Git Worktree 集成分支并行交付</div>
        </div>
      </div>
      <div className="kpi-grid">
        <div className="kpi-card accent">
          <span className="kpi-label"><IconLayers size={13} />进行中计划</span>
          <span className="kpi-value">{activeCount}</span>
          <span className="kpi-note">共 {o.plans.length} 个计划 · 已合入 {mergedCount}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label"><IconFolder size={13} />项目工作区</span>
          <span className="kpi-value">{o.projects.length}</span>
          <span className="kpi-note">独立 Worktree 物理隔离</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label"><IconSparkles size={13} />可用的 Bot</span>
          <span className="kpi-value">{o.employees.length}</span>
          <span className="kpi-note">并发槽 {o.concurrency.used}/{o.concurrency.limit}</span>
        </div>
      </div>
      {o.plans.length === 0 ? <div className="muted empty">还没有计划：和协调 Agent 聊聊要做什么，或在项目里新建计划。</div> : null}
      {o.projects.map((p) => {
        const plans = o.plans.filter((x) => x.projectId === p.id).sort((a, b) => Number(active(b.state)) - Number(active(a.state)) || (a.updatedAt < b.updatedAt ? 1 : -1));
        if (!plans.length) return null;
        return (
          <section key={p.id} className="card">
            <div className="row">
              <button type="button" className="link" onClick={() => go({ view: 'project', id: p.id })}><strong>{p.name}</strong></button>
              <span className="tag-mini">{p.kind === 'managed' ? '托管工作区' : '关联仓库'}</span>
            </div>
            <ul className="plans">
              {plans.map((x) => (
                <li key={x.id}>
                  <button type="button" className="nav" onClick={() => go({ view: 'plan', id: x.id })}>
                    <span className="truncate">{x.title}</span> <StateBadge state={x.state} />{' '}
                    {x.frozenReason ? <span className="badge tone-bad">安全冻结</span> : null}{' '}
                    <span className="muted small">{fmtTime(x.updatedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export function ProjectView(props: { id: string; overview: Overview }) {
  const project = props.overview.projects.find((p) => p.id === props.id);
  if (!project) return <ErrorBox message={`项目「${props.id}」不存在`} />;
  const plans = props.overview.plans.filter((p) => p.projectId === project.id);
  return (
    <div className="project">
      <h2>{project.name}</h2>
      <div className="muted small">
        {project.kind === 'external' ? '关联仓库' : '托管工作区'} <code>{project.repo}</code> · {managerText(props.overview, project.manager)}
      </div>
      <ProjectTrustPanel
        projectId={project.id}
        projectName={project.name}
        fallbackYamlMode={project.executionMode === 'auto_in_sandbox' ? 'auto_in_sandbox' : 'guarded'}
      />
      {project.manager === null ? <CoordinatorNotice /> : <NewPlanForm projectId={project.id} />}
      <h3>计划</h3>
      {plans.length === 0 ? <div className="muted empty">这个项目还没有计划</div> : null}
      <ul className="plans">
        {[...plans].reverse().map((p) => (
          <li key={p.id}>
            <button type="button" className="nav" onClick={() => go({ view: 'plan', id: p.id })}>
              {p.title} <StateBadge state={p.state} />{' '}
              {p.frozenReason ? <span className="badge tone-bad">安全冻结</span> : null}{' '}
              <span className="muted small">{fmtTime(p.updatedAt)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function NewPlanForm(props: { projectId: string }) {
  const canWrite = useContext(CanWrite);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const { run, pending, error } = useAction();
  if (!open) return <button type="button" disabled={!canWrite} onClick={() => setOpen(true)}>＋ 新建计划</button>;
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        void (async () => {
          const created = await run(() => apiPost<{ plan: PlanRow }>('/api/plans', { projectId: props.projectId, title, goal }), ['overview']);
          if (!created) return;
          // 新建后直接交给主管拆解
          const r = await run(() => apiPost(`/api/plans/${created.plan.id}/events`, { type: 'BOSS_REQUEST' }), ['overview']);
          if (r) go({ view: 'plan', id: created.plan.id });
        })();
      }}
    >
      <input aria-label="计划标题" placeholder="计划标题" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
      <textarea aria-label="计划目标" placeholder="目标：要做成什么样" value={goal} onChange={(e) => setGoal(e.target.value)} rows={3} />
      {error ? <ErrorBox message={error} /> : null}
      <div className="row">
        <button type="submit" className="primary" disabled={!canWrite || pending || !title.trim() || !goal.trim()}>{pending ? '提交中…' : '创建并交给协调 Agent'}</button>
        <button type="button" onClick={() => setOpen(false)}>取消</button>
      </div>
    </form>
  );
}
