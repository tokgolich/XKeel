/**
 * Harbor 计划详情页面（T017 / AC-5 & AC-8）：
 * - 完整承接 PlanView 全部能力：安全冻结横幅（支持可选 M1.5 verdict 解冻）、inputTrust !== 'trusted_local' 降级横幅、
 *   Plan Gate 审批/重规划/取消、过夜续航开关与 POST /api/plans/:id/readiness 睡前就绪检查、DAG 依赖图与 pathConflicts 冲突提示、
 *   老板手动追加任务（POST /api/plans/:id/tasks）、各任务行内操作与 TaskModal、用量合计；
 * - 处于 READY_FOR_BOSS 时点击「确认本地合并」拉起 MergeConfirmModal（真实呈现已排除取消项与总 Diff 摘要）。
 */
import '../../styles/harbor-work.css';

import { useContext, useState } from 'react';

import { adapterLabel, isMcpAdapter } from '../../lib/adapters.ts';
import { apiPost } from '../../lib/api.ts';
import { overviewSupportsTrustApi } from '../../lib/trust.ts';
import type { ExecutionMode, Overview, PlanRow, ReadinessItem, TaskRow } from '../../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime, Loadable, StateBadge } from '../common.tsx';
import { go, useAction, useCache } from '../hooks.tsx';
import {
  IconAlertTriangle,
  IconArrowUpRight,
  IconCheck,
  IconCircleAlert,
  IconCircleCheck,
  IconFileCode,
  IconGitBranch,
  IconLock,
  IconMoon,
  IconPlus,
  IconShieldCheck,
  IconWorkflow,
} from '../Icons.tsx';
import { PlanActionBar, TaskActionBar } from '../Inbox.tsx';
import { PlanDagGraph } from '../PlanDagGraph.tsx';
import { usePlan } from '../Plans.tsx';
import { PlanFrozenBanner, ProjectTrustBanner } from '../ProjectTrust.tsx';
import { fmtCost, fmtDuration, fmtTokens } from '../Usage.tsx';
import { MergeConfirmModal } from './MergeConfirmModal.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';
import { TaskModal } from './TaskModal.tsx';

interface PlanReadinessResult {
  readonly ok: boolean;
  readonly stage: 'pre_dispatch' | 'pre_execute';
  readonly blockers: readonly ReadinessItem[];
  readonly warnings: readonly ReadinessItem[];
  readonly checks: Readonly<Record<string, unknown>>;
}

const TERMINAL_PLAN_STATES = new Set(['MERGED', 'CANCELLED', 'FAILED']);

export function PlanDetailView(props: { id: string; overview: Overview }) {
  const { id, overview: o } = props;
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const shell = useOptionalHarborShell();
  const data = usePlan(id);

  const [mergeOpen, setMergeOpen] = useState(false);
  const [localTaskId, setLocalTaskId] = useState<string | null>(null);
  const [expandedActionTaskId, setExpandedActionTaskId] = useState<string | null>(null);
  const [addTaskOpen, setAddTaskOpen] = useState(false);

  const openTask = (taskId: string) => {
    if (shell) shell.openTask(taskId);
    else setLocalTaskId(taskId);
  };

  return (
    <div className="hb-work-page" data-testid="plan-detail-page">
      <Loadable entry={data} label="计划" retry={() => cache.invalidate(`plan:${id}`)}>
        {({ plan, tasks, pathConflicts = [], usage }) => {
          const project = o.projects.find((p) => p.id === plan.projectId);
          const doneCount = tasks.filter((t) => t.state === 'COMPLETED').length;
          const cancelledCount = tasks.filter((t) => t.state === 'CANCELLED').length;
          const effectiveTotal = Math.max(0, tasks.length - cancelledCount);
          const pct = effectiveTotal > 0 ? Math.round((doneCount / effectiveTotal) * 100) : tasks.length > 0 ? 100 : 0;
          const canAddTask = canWrite && !TERMINAL_PLAN_STATES.has(plan.state);
          const empById = new Map(o.employees.map((e) => [e.id, e]));
          const titleById = new Map(tasks.map((t) => [t.id, t.title]));

          return (
            <>
              {/* 面包屑 */}
              <div className="hb-crumbs">
                <button type="button" className="hb-btn hb-btn-link" onClick={() => go({ view: 'projects' })}>
                  项目与任务
                </button>
                <span>/</span>
                <button
                  type="button"
                  className="hb-btn hb-btn-link"
                  onClick={() => go({ view: 'project', id: plan.projectId })}
                >
                  {project?.name ?? plan.projectId}
                </button>
                <span>/</span>
                <span>{plan.title}</span>
              </div>

              {/* 页头 */}
              <div className="hb-work-head">
                <div>
                  <h1>
                    {plan.title}
                    <StateBadge state={plan.state} />
                    {plan.frozenReason ? (
                      <span className="hb-badge tone-hot" data-testid="plan-frozen-badge">
                        <IconLock size={11} /> 安全冻结
                      </span>
                    ) : null}
                    {plan.overnightEnabled ? (
                      <span className="hb-badge tone-cold">
                        <IconMoon size={11} /> 过夜续航
                      </span>
                    ) : null}
                    {data.status === 'ok' && data.refreshing ? (
                      <small className="hb-dim">刷新中…</small>
                    ) : null}
                  </h1>
                  <p>
                    {plan.ctx.reviewer === 'boss' ? '老板直派' : `主管 ${project?.manager ?? ''} 统筹`} · 主管唤醒{' '}
                    {plan.managerWakes} 次 · 创建于 {fmtTime(plan.createdAt)}
                  </p>
                </div>
                <div className="hb-wrap" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="hb-btn hb-btn-outline"
                    onClick={() => go({ view: 'flow', id: plan.id })}
                  >
                    <IconWorkflow size={14} /> 在协作图中查看
                  </button>
                  <button
                    type="button"
                    className="hb-btn hb-btn-outline"
                    onClick={() => go({ view: 'project', id: plan.projectId })}
                  >
                    返回项目
                  </button>
                </div>
              </div>

              {/* 安全冻结横幅（支持可选 M1.5 verdict 解冻） */}
              <PlanFrozenBanner plan={plan} allowVerdict />

              {/* 项目无沙箱 / 回落横幅 */}
              <ProjectTrustBanner
                projectId={plan.projectId}
                {...(project?.name ? { projectName: project.name } : {})}
                fallbackYamlMode={project?.executionMode === 'auto_in_sandbox' ? 'auto_in_sandbox' : 'guarded'}
                autoQuery={overviewSupportsTrustApi(o)}
              />

              {/* 外部不可信输入降级横幅 */}
              {plan.inputTrust && plan.inputTrust !== 'trusted_local' ? (
                <div className="hb-notice" role="alert" data-testid="plan-untrusted-input-banner">
                  <div className="hb-notice-title">
                    <IconShieldCheck size={15} />
                    <span>外部不可信输入降级保护生效中</span>
                  </div>
                  <div className="small">
                    来源信任为 <code>{plan.inputTrust}</code>：本计划全部任务已强制锁定受控沙箱（
                    <code>guarded</code>），且禁止外部 MCP 员工认领。
                  </div>
                </div>
              ) : null}

              {/* 计划汇总进度条 + 目标 + 用量 */}
              <div className="hb-card hb-pad hb-stack" style={{ gap: 12 }}>
                <div className="hb-plan-summary">
                  <StateBadge state={plan.state} />
                  <div className="hb-meter">
                    <div style={{ width: `${pct}%` }} />
                  </div>
                  <strong className="hb-tabular">{pct}%</strong>
                  <small className="hb-tabular">
                    已完成 {doneCount}/{effectiveTotal}
                    {cancelledCount > 0 ? ` · 已取消 ${cancelledCount}` : ''}
                  </small>
                </div>

                <div className="hb-pre">{plan.goal}</div>

                <div className="hb-spread small hb-dim" data-testid="plan-usage">
                  <span>
                    本计划用量：{usage.turns} 个轮次 · 输入 {fmtTokens(usage.inputTokens)} / 输出{' '}
                    {fmtTokens(usage.outputTokens)} Token · {fmtCost(usage)} · 耗时 {fmtDuration(usage.durationMs)}
                  </span>
                  {plan.integrationPath ? (
                    <span className="hb-row" style={{ gap: 5 }}>
                      <IconGitBranch size={13} />
                      <code>{plan.integrationPath}</code>
                    </span>
                  ) : null}
                </div>
              </div>

              {/* Plan Gate / 合并确认操作区 */}
              <div className="hb-card hb-pad hb-stack" style={{ gap: 10 }}>
                {plan.state === 'READY_FOR_BOSS' ? (
                  <div>
                    <strong>所有可执行任务已就绪，等待老板确认本地合并</strong>
                    <small style={{ display: 'block', marginTop: 3 }}>
                      {cancelledCount > 0
                        ? `本计划含 ${cancelledCount} 项已取消任务，合并预览将明确排除已取消任务的改动。`
                        : '点击确认本地合并可预览集成分支 Diff、验证状态与快进检查。'}
                    </small>
                  </div>
                ) : null}
                <PlanActionBar
                  plan={plan}
                  {...(plan.state === 'READY_FOR_BOSS'
                    ? {
                        onRequestMerge: () => setMergeOpen(true),
                        mergeLabel: '确认本地合并',
                        mergeTestId: 'plan-open-merge-btn',
                      }
                    : {})}
                />
              </div>

              {/* 过夜续航开关与睡前就绪检查 */}
              <PlanOvernightAndReadinessCard key={plan.id} plan={plan} overview={o} />

              {/* 事前并行文件冲突预警 */}
              {pathConflicts.length > 0 ? (
                <div className="hb-notice" role="alert" data-testid="path-conflicts-banner">
                  <div className="hb-spread">
                    <span className="hb-notice-title">
                      <IconAlertTriangle size={15} />
                      事前并行文件冲突预警（发现 {pathConflicts.length} 处写入边界重叠）
                    </span>
                    <span className="hb-badge tone-gold">Worktree + MERGE_CONFLICT 兜底</span>
                  </div>
                  <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                    {pathConflicts.map((c) => (
                      <li key={`${c.taskAId}:${c.taskBId}`}>
                        <strong>{c.taskATitle}</strong> 与 <strong>{c.taskBTitle}</strong> 在{' '}
                        {c.overlappingPaths.map((p) => (
                          <code key={p}>{p}</code>
                        ))}{' '}
                        存在并行重叠——建议增加串行依赖或拆分目录归属。
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* DAG 协作拓扑图 */}
              {tasks.length > 0 ? (
                <div className="hb-dag-wrap">
                  <PlanDagGraph
                    tasks={tasks}
                    employees={o.employees}
                    pathConflicts={pathConflicts}
                    onSelectTask={openTask}
                  />
                </div>
              ) : null}

              {/* 任务明细表 + 老板手动追加任务 */}
              <section className="hb-stack" style={{ gap: 10 }}>
                <div className="hb-spread">
                  <h2>任务明细（{tasks.length}）</h2>
                  {canAddTask ? (
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      data-testid="plan-add-task-btn"
                      onClick={() => setAddTaskOpen((v) => !v)}
                    >
                      <IconPlus size={14} /> {addTaskOpen ? '收起追加表单' : '手动追加任务'}
                    </button>
                  ) : null}
                </div>

                {addTaskOpen && canAddTask ? (
                  <AddPlanTaskForm
                    planId={plan.id}
                    tasks={tasks}
                    overview={o}
                    onAdded={() => setAddTaskOpen(false)}
                    onCancel={() => setAddTaskOpen(false)}
                  />
                ) : null}

                {tasks.length === 0 ? (
                  <div className="hb-card hb-empty">
                    <p>{plan.state === 'PLANNING' ? '主管正在拆解任务…' : '该计划还没有任务。'}</p>
                  </div>
                ) : (
                  <div className="hb-table-wrap">
                    <table className="hb-table" data-testid="plan-tasks">
                      <thead>
                        <tr>
                          <th>任务与写入边界</th>
                          <th>状态</th>
                          <th>负责人</th>
                          <th>依赖</th>
                          <th>重做</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {tasks.map((t) => {
                          const emp = t.employeeId ? empById.get(t.employeeId) : undefined;
                          const mcp = emp ? isMcpAdapter(emp.adapter) : false;
                          const actionsOpen = expandedActionTaskId === t.id;
                          return (
                            <tr key={t.id} className="is-clickable">
                              <td>
                                <button
                                  type="button"
                                  className="hb-btn hb-btn-link"
                                  style={{ padding: 0, textAlign: 'left', fontWeight: 600 }}
                                  onClick={() => openTask(t.id)}
                                >
                                  {t.title}
                                </button>
                                {t.ownedPaths?.length ? (
                                  <div className="hb-owned-paths">
                                    {t.ownedPaths.map((p) => (
                                      <code key={p}>{p}</code>
                                    ))}
                                  </div>
                                ) : null}
                                {actionsOpen ? (
                                  <div style={{ marginTop: 10 }}>
                                    <TaskActionBar
                                      task={t}
                                      onDone={() => {
                                        cache.invalidate(`task:${t.id}`);
                                        cache.invalidate(`plan:${plan.id}`);
                                      }}
                                    />
                                  </div>
                                ) : null}
                              </td>
                              <td>
                                <div className="hb-wrap" style={{ gap: 5 }}>
                                  <StateBadge state={t.state} />
                                  {t.effectiveMode === 'unsandboxed' ? (
                                    <span className="hb-badge tone-hot">无沙箱</span>
                                  ) : null}
                                </div>
                                {mcp && t.state === 'QUEUED' ? (
                                  <div className="small hb-dim">待 IDE 认领</div>
                                ) : null}
                              </td>
                              <td>
                                {emp ? (
                                  <span className="hb-wrap" style={{ gap: 5 }}>
                                    <span>{emp.name}</span>
                                    {mcp ? (
                                      <span className="hb-badge tone-cold" title={adapterLabel(emp.adapter)}>
                                        MCP
                                      </span>
                                    ) : null}
                                  </span>
                                ) : (
                                  t.employeeId ?? <span className="hb-dim">未指派</span>
                                )}
                              </td>
                              <td className="small">
                                {t.dependsOn.map((d) => titleById.get(d) ?? d.slice(0, 8)).join('、') || '—'}
                              </td>
                              <td className="hb-tabular">{t.ctx.reworkCount}</td>
                              <td>
                                <div className="hb-wrap" style={{ gap: 5 }}>
                                  <button
                                    type="button"
                                    className="hb-btn hb-btn-outline"
                                    onClick={() => openTask(t.id)}
                                  >
                                    详情
                                  </button>
                                  {t.diffFiles?.length || t.diffStat ? (
                                    <button
                                      type="button"
                                      className="hb-btn hb-btn-outline"
                                      onClick={() => go({ view: 'review', id: t.id })}
                                    >
                                      <IconFileCode size={12} /> 审阅 <IconArrowUpRight size={12} />
                                    </button>
                                  ) : null}
                                  {t.state !== 'COMPLETED' && t.state !== 'CANCELLED' ? (
                                    <button
                                      type="button"
                                      className="hb-btn hb-btn-quiet"
                                      onClick={() => setExpandedActionTaskId(actionsOpen ? null : t.id)}
                                    >
                                      {actionsOpen ? '收起操作' : '操作'}
                                    </button>
                                  ) : null}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 合并确认弹窗 */}
              <MergeConfirmModal
                planId={plan.id}
                planTitle={plan.title}
                open={mergeOpen}
                onClose={() => setMergeOpen(false)}
              />
            </>
          );
        }}
      </Loadable>

      {!shell ? <TaskModal taskId={localTaskId} open={localTaskId !== null} onClose={() => setLocalTaskId(null)} /> : null}
    </div>
  );
}

/* ── 过夜续航开关与两阶段睡前就绪检查 ── */

function PlanOvernightAndReadinessCard(props: { plan: PlanRow; overview: Overview }) {
  const { plan, overview: o } = props;
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();

  const [hours, setHours] = useState(12);
  const [maxCrashResumes, setMaxCrashResumes] = useState(plan.maxCrashResumes ?? 3);
  const [stage, setStage] = useState<'pre_dispatch' | 'pre_execute'>(
    plan.state === 'EXECUTING' ? 'pre_execute' : 'pre_dispatch',
  );
  const [skipVerifyProbe, setSkipVerifyProbe] = useState(false);
  const [readiness, setReadiness] = useState<PlanReadinessResult | null>(null);

  const isTerminal = TERMINAL_PLAN_STATES.has(plan.state);

  const toggleOvernight = (enabled: boolean) => {
    const safeHours = Math.max(1, Math.min(48, Math.round(Number.isFinite(hours) ? hours : 12)));
    const safeCrashResumes = Math.max(0, Math.min(20, Math.round(Number.isFinite(maxCrashResumes) ? maxCrashResumes : 0)));
    const body = enabled
      ? { enabled: true, maxOvernightMs: Math.round(safeHours * 3600_000), maxCrashResumes: safeCrashResumes }
      : { enabled: false };
    void run(
      () => apiPost(`/api/plans/${encodeURIComponent(plan.id)}/overnight`, body),
      ['overview', `plan:${plan.id}`, 'diagnostics'],
    );
  };

  const runReadiness = async () => {
    const res = await run(() =>
      apiPost<PlanReadinessResult>(`/api/plans/${encodeURIComponent(plan.id)}/readiness`, {
        stage,
        skipVerifyProbe,
      }),
    );
    if (res) setReadiness(res);
  };

  return (
    <section className="hb-card hb-pad hb-stack" style={{ gap: 12 }} data-testid="plan-overnight-panel">
      <div className="hb-spread">
        <div className="hb-row" style={{ gap: 8 }}>
          <IconMoon size={16} />
          <div>
            <h3>过夜续航与睡前就绪检查</h3>
            <small>
              {plan.overnightEnabled
                ? `已开启过夜续航${plan.overnightDeadlineAt ? ` · 截止至 ${fmtTime(plan.overnightDeadlineAt)}` : ''} · 最多崩溃续跑 ${plan.maxCrashResumes ?? 3} 次`
                : '关闭状态：按常规时长与默认重试策略执行'}
              {o.sleepGuard
                ? ` · 防休眠守卫：${o.sleepGuard.active ? '生效中' : o.sleepGuard.supported ? '待命' : '当前系统不支持'}`
                : ''}
            </small>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={Boolean(plan.overnightEnabled)}
          aria-label="切换过夜续航"
          data-testid="plan-overnight-toggle"
          className={`hb-btn hb-switch ${plan.overnightEnabled ? 'is-on' : ''}`}
          disabled={!canWrite || pending || isTerminal}
          onClick={() => toggleOvernight(!plan.overnightEnabled)}
        >
          <span />
        </button>
      </div>

      {!isTerminal ? (
        <div className="hb-wrap small" style={{ gap: 10 }}>
          <label className="hb-row" style={{ gap: 6 }}>
            <span>过夜窗口（小时）</span>
            <input
              type="number"
              min={1}
              max={48}
              step={1}
              style={{ width: 72 }}
              value={hours}
              disabled={!canWrite || pending}
              onChange={(e) => {
                const n = Number(e.target.value);
                setHours(Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(48, Math.round(n))) : 12);
              }}
            />
          </label>
          <label className="hb-row" style={{ gap: 6 }}>
            <span>最大崩溃续跑</span>
            <input
              type="number"
              min={0}
              max={20}
              step={1}
              style={{ width: 64 }}
              value={maxCrashResumes}
              disabled={!canWrite || pending}
              onChange={(e) => {
                const n = Number(e.target.value);
                setMaxCrashResumes(Number.isFinite(n) ? Math.max(0, Math.min(20, Math.round(n))) : 0);
              }}
            />
          </label>
          {plan.overnightEnabled ? (
            <button
              type="button"
              className="hb-btn hb-btn-outline"
              disabled={!canWrite || pending}
              onClick={() => toggleOvernight(true)}
            >
              更新过夜参数
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="hb-spread" style={{ borderTop: '1px solid var(--hb-line)', paddingTop: 10 }}>
        <div className="hb-wrap small" style={{ gap: 10 }}>
          <select
            aria-label="就绪检查阶段"
            value={stage}
            disabled={pending}
            onChange={(e) => setStage(e.target.value as 'pre_dispatch' | 'pre_execute')}
          >
            <option value="pre_dispatch">派发前检查（pre_dispatch）</option>
            <option value="pre_execute">开跑前检查（pre_execute）</option>
          </select>
          <label className="hb-row" style={{ gap: 5 }}>
            <input
              type="checkbox"
              checked={skipVerifyProbe}
              disabled={pending}
              onChange={(e) => setSkipVerifyProbe(e.target.checked)}
            />
            <span>跳过 verify_cmd 探活</span>
          </label>
        </div>
        <button
          type="button"
          className="hb-btn hb-btn-outline"
          data-testid="plan-readiness-btn"
          disabled={!canWrite || pending}
          onClick={() => void runReadiness()}
        >
          <IconShieldCheck size={14} />
          {pending ? '检查中…' : '执行就绪检查'}
        </button>
      </div>

      {readiness ? (
        <div className="hb-stack" style={{ gap: 8 }} data-testid="plan-readiness-result">
          <div className={readiness.ok ? 'hb-ok-box' : 'hb-danger-box'}>
            <div className={readiness.ok ? 'hb-ok-title' : 'hb-danger-title'}>
              {readiness.ok ? <IconCircleCheck size={15} /> : <IconCircleAlert size={15} />}
              <span>
                {readiness.ok
                  ? `就绪检查通过（${readiness.stage}）`
                  : `发现 ${readiness.blockers.length} 项阻断问题（${readiness.stage}）`}
              </span>
            </div>
            {readiness.blockers.length > 0 ? (
              <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                {readiness.blockers.map((b, i) => (
                  <li key={`${b.code}-${i}`}>
                    <strong>{b.message}</strong>
                    {b.hint ? <span className="hb-dim"> · {b.hint}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          {readiness.warnings.length > 0 ? (
            <div className="hb-notice">
              <div className="hb-notice-title">
                <IconAlertTriangle size={14} />
                <span>注意事项（{readiness.warnings.length}）</span>
              </div>
              <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                {readiness.warnings.map((w, i) => (
                  <li key={`${w.code}-${i}`}>
                    {w.message}
                    {w.hint ? <span className="hb-dim"> · {w.hint}</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? <ErrorBox message={error} /> : null}
    </section>
  );
}

/* ── 老板手动追加任务表单（POST /api/plans/:id/tasks） ── */

function AddPlanTaskForm(props: {
  planId: string;
  tasks: readonly TaskRow[];
  overview: Overview;
  onAdded: () => void;
  onCancel: () => void;
}) {
  const { planId, tasks, overview: o, onAdded, onCancel } = props;
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();

  const [title, setTitle] = useState('');
  const [brief, setBrief] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [requestedMode, setRequestedMode] = useState<'' | ExecutionMode>('');

  const toggleDep = (taskId: string) => {
    setDependsOn((prev) => (prev.includes(taskId) ? prev.filter((x) => x !== taskId) : [...prev, taskId]));
  };

  const submit = async () => {
    if (!title.trim() || !brief.trim()) return;
    const body = {
      title: title.trim(),
      brief: brief.trim(),
      employeeId: employeeId || null,
      dependsOn,
      ...(requestedMode ? { requestedMode } : {}),
    };
    const res = await run(
      () => apiPost(`/api/plans/${encodeURIComponent(planId)}/tasks`, body),
      [`plan:${planId}`, 'overview', `timeline:${planId}`, `merge-preview:${planId}`],
    );
    if (res !== undefined) {
      setTitle('');
      setBrief('');
      setDependsOn([]);
      onAdded();
    }
  };

  return (
    <form
      className="hb-card hb-pad hb-stack"
      data-testid="plan-add-task-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h3>向当前计划追加任务</h3>
      <div className="hb-form-grid">
        <label className="hb-field">
          <span>任务标题</span>
          <input
            aria-label="追加任务标题"
            placeholder="例如 补齐单元测试"
            value={title}
            maxLength={200}
            disabled={pending}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>

        <label className="hb-field">
          <span>指派员工（可选）</span>
          <select
            aria-label="指派员工"
            value={employeeId}
            disabled={pending}
            onChange={(e) => setEmployeeId(e.target.value)}
          >
            <option value="">暂不指派（由主管安排）</option>
            {o.employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}（{e.roleName}）
              </option>
            ))}
          </select>
        </label>

        <label className="hb-field hb-form-span">
          <span>任务说明与验收标准</span>
          <textarea
            aria-label="追加任务说明"
            placeholder="描述需要完成的工作内容与交付要求…"
            value={brief}
            rows={3}
            disabled={pending}
            onChange={(e) => setBrief(e.target.value)}
          />
        </label>

        <label className="hb-field">
          <span>请求执行档位（可选，受项目权限上限约束）</span>
          <select
            aria-label="请求执行档位"
            value={requestedMode}
            disabled={pending}
            onChange={(e) => setRequestedMode(e.target.value as '' | ExecutionMode)}
          >
            <option value="">跟随项目默认</option>
            <option value="guarded">受控沙箱（guarded）</option>
            <option value="auto_in_sandbox">沙箱免打扰（auto_in_sandbox）</option>
            <option value="unsandboxed">无沙箱（需项目已授予有效租期）</option>
          </select>
        </label>

        {tasks.length > 0 ? (
          <div className="hb-field hb-form-span">
            <span>前置依赖任务（可选，最多 10 项）</span>
            <div className="hb-wrap" style={{ gap: 6 }}>
              {tasks.map((t) => {
                const checked = dependsOn.includes(t.id);
                return (
                  <button
                    key={t.id}
                    type="button"
                    className={`hb-btn hb-btn-outline ${checked ? 'is-chosen' : ''}`}
                    disabled={pending || (!checked && dependsOn.length >= 10)}
                    onClick={() => toggleDep(t.id)}
                  >
                    {checked ? <IconCheck size={12} /> : null}
                    {t.title}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      <div className="hb-wrap" style={{ gap: 8 }}>
        <button
          type="submit"
          className="hb-btn hb-btn-primary"
          data-testid="plan-add-task-submit"
          disabled={!canWrite || pending || !title.trim() || !brief.trim()}
        >
          {pending ? '追加中…' : '确认追加任务'}
        </button>
        <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={onCancel}>
          取消
        </button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}
