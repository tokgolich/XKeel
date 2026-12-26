/**
 * Harbor 项目总览与项目详情页面（T017 / AC-5 & AC-8）：
 * - ProjectsView：三 Tab（「所有项目」「任务列表」「待验收」）+ 老板新建项目弹窗（POST /api/projects 支持 external / managed）+ 新建计划 / 直派任务入口；无沙箱项目显式标红「无沙箱」并展示剩余租期；
 * - ProjectDetailView：四 Tab（「任务」「计划与依赖」「交付文件」「执行权限与设置」），完整承接 PATCH /api/projects/:id 切换 guarded ↔ auto_in_sandbox 与单项目 auditLevel、以及 ProjectTrustPanel 无沙箱授权/续期/撤销，绝不显示假安全态。
 */
import '../../styles/harbor-work.css';

import { useContext, useEffect, useMemo, useRef, useState } from 'react';

import { adapterLabel } from '../../lib/adapters.ts';
import { apiGet, apiPatch, apiPost } from '../../lib/api.ts';
import { parseHarborHash } from '../../lib/route.ts';
import {
  EXECUTION_MODE_LABEL,
  overviewSupportsTrustApi,
  projectTrustCacheKey,
} from '../../lib/trust.ts';
import type {
  AuditLevel,
  DeliverablesResponse,
  DiagnosticsResponse,
  Overview,
  OverviewProject,
  PlanRow,
  ProjectConfigSummary,
  ProjectCreateRequest,
  ProjectCreateResponse,
  ProjectPatchRequest,
  ProjectPatchResponse,
  ProjectTask,
} from '../../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime, Loadable, StateBadge } from '../common.tsx';
import { go, useAction, useCache, useQuery } from '../hooks.tsx';
import {
  IconArrowUpRight,
  IconCheck,
  IconChevronRight,
  IconColumns,
  IconFileCode,
  IconFolder,
  IconGitBranch,
  IconGitMerge,
  IconLayers,
  IconLock,
  IconMoon,
  IconPlus,
  IconSend,
  IconShieldAlert,
  IconShieldCheck,
  IconWorkflow,
  IconX,
} from '../Icons.tsx';
import { ProjectTrustBanner, ProjectTrustPanel, UnsandboxedBadge, useCachedProjectTrusts } from '../ProjectTrust.tsx';
import { CoordinatorNotice, managerText, needsCoordinator } from './Coordinator.tsx';
import { MergeConfirmModal } from './MergeConfirmModal.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';
import { TaskModal } from './TaskModal.tsx';
import { UncommittedNotice } from '../UncommittedNotice.tsx';

type ProjectsTab = 'projects' | 'tasks' | 'review';
type DetailTab = 'tasks' | 'plans' | 'files' | 'settings';

interface CompanyConfigSnapshot {
  readonly projects: readonly ProjectConfigSummary[];
}

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

const AUDIT_LEVEL_OPTIONS: ReadonlyArray<{ readonly value: '' | AuditLevel; readonly label: string }> = [
  { value: '', label: '继承工作区默认档位' },
  { value: 'off', label: '关闭（off）' },
  { value: 'metrics', label: '指标审计（metrics）' },
  { value: 'full', label: '全量脱敏帧（full）' },
];

function isPlanActive(state: string): boolean {
  return !['MERGED', 'CANCELLED', 'FAILED'].includes(state);
}

/* ── 1. 项目与任务总览（ProjectsView） ── */

export function ProjectsView(props: { overview: Overview }) {
  const o = props.overview;
  const canWrite = useContext(CanWrite);
  const shell = useOptionalHarborShell();
  const trustSummary = useCachedProjectTrusts(o);

  const [tab, setTab] = useState<ProjectsTab>('projects');
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [quickModal, setQuickModal] = useState<'plan' | 'dispatch' | null>(null);
  const [mergeTarget, setMergeTarget] = useState<{ planId: string; planTitle: string } | null>(null);
  const [localTaskId, setLocalTaskId] = useState<string | null>(null);

  const openTask = (taskId: string) => {
    if (shell) shell.openTask(taskId);
    else setLocalTaskId(taskId);
  };

  const pendingReviewTasks = useMemo(
    () =>
      o.projectTasks.filter(
        (t) => t.state === 'REVIEWING' || t.state === 'MERGE_CONFLICT' || t.needsBoss,
      ),
    [o.projectTasks],
  );
  const readyToMergePlans = useMemo(
    () => o.plans.filter((p) => p.state === 'READY_FOR_BOSS'),
    [o.plans],
  );
  const reviewBadgeCount = pendingReviewTasks.length + readyToMergePlans.length;

  return (
    <div className="hb-work-page" data-testid="projects-page">
      {/* 快捷链路条 */}
      <div className="hb-xbar">
        <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'board' })}>
          <IconColumns size={14} /> 任务看板
        </button>
        <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'flow' })}>
          <IconWorkflow size={14} /> 协作编排
        </button>
        <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'night' })}>
          <IconMoon size={14} /> 过夜派发
        </button>
        <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'trust' })}>
          <IconShieldCheck size={14} /> 执行权限
        </button>
      </div>

      {/* 页头 */}
      <div className="hb-work-head">
        <div>
          <h1>
            <IconLayers size={20} />
            项目与任务
          </h1>
          <p>管理本地托管与关联仓库项目，跟踪进行中计划、单兵直派与交付验收状态。</p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            data-testid="new-project-btn"
            disabled={!canWrite}
            onClick={() => setCreateProjectOpen(true)}
          >
            <IconPlus size={14} /> 新建项目
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            data-testid="projects-new-plan-btn"
            disabled={!canWrite || o.projects.length === 0}
            onClick={() => setQuickModal('plan')}
          >
            <IconWorkflow size={14} /> 新建计划
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="projects-dispatch-btn"
            disabled={!canWrite || o.projects.length === 0 || o.employees.length === 0}
            onClick={() => setQuickModal('dispatch')}
          >
            <IconSend size={14} /> 直派任务
          </button>
        </div>
      </div>

      {/* 三 Tab */}
      <div className="hb-tabs" role="tablist" aria-label="项目与任务视图" data-testid="projects-tabs">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'projects'}
          className={`hb-btn ${tab === 'projects' ? 'is-chosen' : ''}`}
          data-testid="projects-tab-all"
          onClick={() => setTab('projects')}
        >
          所有项目 <span className="hb-badge tone-dim hb-tabular">{o.projects.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tasks'}
          className={`hb-btn ${tab === 'tasks' ? 'is-chosen' : ''}`}
          data-testid="projects-tab-tasks"
          onClick={() => setTab('tasks')}
        >
          任务列表 <span className="hb-badge tone-dim hb-tabular">{o.projectTasks.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'review'}
          className={`hb-btn ${tab === 'review' ? 'is-chosen' : ''}`}
          data-testid="projects-tab-review"
          onClick={() => setTab('review')}
        >
          待验收
          {reviewBadgeCount > 0 ? (
            <span className="hb-badge tone-gold hb-tabular">{reviewBadgeCount}</span>
          ) : null}
        </button>
      </div>

      {/* Tab 1：所有项目 */}
      {tab === 'projects' ? (
        <div className="hb-stack">
          {o.projects.length === 0 ? (
            <div className="hb-card hb-empty">
              <IconFolder size={28} />
              <h3>还没有项目</h3>
              <p>新建一个托管工作区或关联本地 Git 仓库，即可开始规划与派发任务。</p>
              <div style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="hb-btn hb-btn-primary"
                  disabled={!canWrite}
                  onClick={() => setCreateProjectOpen(true)}
                >
                  <IconPlus size={14} /> 新建第一个项目
                </button>
              </div>
            </div>
          ) : (
            <div className="hb-projects-grid" data-testid="projects-grid">
              {o.projects.map((p) => {
                const tasks = o.projectTasks.filter((t) => t.projectId === p.id);
                const done = tasks.filter((t) => t.state === 'COMPLETED').length;
                const plans = o.plans.filter((x) => x.projectId === p.id);
                const frozenInProject = plans.filter((x) => Boolean(x.frozenReason)).length;
                const trustView = trustSummary.views.get(p.id);
                const trustErr = trustSummary.errors.get(p.id);
                const trustPending = overviewSupportsTrustApi(o) && !trustView && !trustErr;
                const isUnsandboxed = Boolean(trustView?.isUnsandboxed);
                const pct = tasks.length > 0 ? Math.round((done / tasks.length) * 100) : 0;

                return (
                  <article
                    key={p.id}
                    className={`hb-project-card ${isUnsandboxed ? 'is-unsandboxed' : ''}`}
                    data-testid={`project-card-${p.id}`}
                  >
                    <div className="hb-project-card-head">
                      <button
                        type="button"
                        className="hb-project-card-title"
                        onClick={() => go({ view: 'project', id: p.id })}
                      >
                        <span className="hb-tile" aria-hidden="true">
                          <IconFolder size={17} />
                        </span>
                        <div className="hb-fill">
                          <strong className="hb-clip" style={{ display: 'block' }}>
                            {p.name}
                          </strong>
                          <small className="hb-clip" style={{ display: 'block' }}>
                            {p.kind === 'managed' ? '托管工作区' : '关联仓库'} · {managerText(o, p.manager)}
                            {p.targetBranch ? ` · ${p.targetBranch}` : ''}
                          </small>
                        </div>
                      </button>
                      <div className="hb-wrap" style={{ gap: 5, justifyContent: 'flex-end' }}>
                        {isUnsandboxed && trustView ? (
                          <span
                            className="hb-badge tone-hot"
                            data-testid={`project-card-unsandboxed-${p.id}`}
                            title="该项目处于无沙箱模式"
                          >
                            <IconShieldAlert size={11} />
                            无沙箱
                            {trustView.remainingLabel ? ` · 剩 ${trustView.remainingLabel}` : ''}
                          </span>
                        ) : trustErr ? (
                          <span className="hb-badge tone-gold" title={trustErr}>
                            权限未知
                          </span>
                        ) : trustPending ? (
                          <span className="hb-badge tone-dim" data-testid={`project-card-trust-loading-${p.id}`}>
                            查询中…
                          </span>
                        ) : (
                          <span className="hb-badge tone-green">
                            {EXECUTION_MODE_LABEL[trustView?.effectiveMode ?? p.executionMode ?? 'guarded']}
                          </span>
                        )}
                        {frozenInProject > 0 ? (
                          <span className="hb-badge tone-hot">
                            <IconLock size={11} /> {frozenInProject} 冻结
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="small hb-dim hb-clip" title={p.repo}>
                      <code>{p.repo}</code>
                    </div>

                    <div className="hb-meter">
                      <div style={{ width: `${pct}%` }} />
                    </div>

                    <div className="hb-spread small">
                      <span className="hb-dim hb-tabular">
                        进行中计划 {p.activePlans} · 全部计划 {plans.length} · 活跃任务 {done}/{tasks.length}
                      </span>
                      <button
                        type="button"
                        className="hb-btn hb-btn-link"
                        onClick={() => go({ view: 'project', id: p.id })}
                      >
                        进入项目 <IconChevronRight size={13} />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {/* 最近活跃任务 */}
          {o.projectTasks.length > 0 ? (
            <section className="hb-stack" style={{ gap: 8 }}>
              <div className="hb-spread">
                <h2>最近活跃任务</h2>
                <button type="button" className="hb-btn hb-btn-quiet" onClick={() => setTab('tasks')}>
                  查看全部 {o.projectTasks.length} 项 <IconChevronRight size={13} />
                </button>
              </div>
              <TaskListCard tasks={o.projectTasks.slice(0, 6)} overview={o} onOpenTask={openTask} />
            </section>
          ) : null}
        </div>
      ) : null}

      {/* Tab 2：任务列表 */}
      {tab === 'tasks' ? (
        o.projectTasks.length === 0 ? (
          <div className="hb-card hb-empty">
            <h3>当前没有进行中的任务</h3>
            <p>新建计划或直派任务后，任务进度会实时汇总在这里。</p>
          </div>
        ) : (
          <TaskListCard tasks={o.projectTasks} overview={o} onOpenTask={openTask} />
        )
      ) : null}

      {/* Tab 3：待验收 */}
      {tab === 'review' ? (
        <div className="hb-stack">
          {readyToMergePlans.length > 0 ? (
            <section className="hb-stack" style={{ gap: 8 }}>
              <h2>待确认合并的计划（{readyToMergePlans.length}）</h2>
              <div className="hb-card">
                {readyToMergePlans.map((plan) => {
                  const proj = o.projects.find((p) => p.id === plan.projectId);
                  return (
                    <div key={plan.id} className="hb-rule">
                      <div className="hb-fill">
                        <strong>{plan.title}</strong>
                        <small>
                          {proj?.name ?? plan.projectId} · 更新于 {fmtTime(plan.updatedAt)}
                        </small>
                      </div>
                      <div className="hb-wrap" style={{ gap: 6 }}>
                        <StateBadge state={plan.state} />
                        <button
                          type="button"
                          className="hb-btn hb-btn-primary"
                          disabled={!canWrite}
                          onClick={() => setMergeTarget({ planId: plan.id, planTitle: plan.title })}
                        >
                          <IconGitMerge size={14} /> 确认合并
                        </button>
                        <button
                          type="button"
                          className="hb-btn hb-btn-outline"
                          onClick={() => go({ view: 'plan', id: plan.id })}
                        >
                          计划详情
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          <section className="hb-stack" style={{ gap: 8 }}>
            <h2>待处理与验收任务（{pendingReviewTasks.length}）</h2>
            {pendingReviewTasks.length === 0 ? (
              <div className="hb-card hb-empty">
                <p>当前没有待验收或待人工介入的任务。</p>
              </div>
            ) : (
              <TaskListCard tasks={pendingReviewTasks} overview={o} onOpenTask={openTask} showReviewCta />
            )}
          </section>
        </div>
      ) : null}

      {/* 老板新建项目弹窗 */}
      <CreateProjectModal
        overview={o}
        open={createProjectOpen}
        onClose={() => setCreateProjectOpen(false)}
      />

      {/* 新建计划 / 单兵直派弹窗 */}
      <QuickPlanOrDispatchModal
        overview={o}
        mode={quickModal}
        onClose={() => setQuickModal(null)}
      />

      {/* 合并确认弹窗 */}
      {mergeTarget ? (
        <MergeConfirmModal
          planId={mergeTarget.planId}
          planTitle={mergeTarget.planTitle}
          open={Boolean(mergeTarget)}
          onClose={() => setMergeTarget(null)}
        />
      ) : null}

      {!shell ? <TaskModal taskId={localTaskId} open={localTaskId !== null} onClose={() => setLocalTaskId(null)} /> : null}
    </div>
  );
}

/* ── 2. 项目详情（ProjectDetailView） ── */

export function ProjectDetailView(props: { id: string; overview: Overview }) {
  const { id, overview: o } = props;
  const canWrite = useContext(CanWrite);
  const shell = useOptionalHarborShell();
  const project = o.projects.find((p) => p.id === id);
  const trustSummary = useCachedProjectTrusts(o);
  const companyEntry = useQuery<CompanyConfigSnapshot>('company', () => apiGet<CompanyConfigSnapshot>('/api/company'));
  const companyProject =
    companyEntry.status === 'ok' ? companyEntry.data.projects.find((p) => p.id === id) ?? null : null;

  const initialTab = (): DetailTab => {
    if (typeof window === 'undefined') return 'tasks';
    const raw = parseHarborHash(window.location.hash).tab;
    if (raw === 'plans' || raw === 'files' || raw === 'settings') return raw;
    if (raw === 'trust') return 'settings';
    return 'tasks';
  };

  const [tab, setTab] = useState<DetailTab>(initialTab);
  const [quickModal, setQuickModal] = useState<'plan' | 'dispatch' | null>(null);
  const [localTaskId, setLocalTaskId] = useState<string | null>(null);

  if (!project) {
    return (
      <div className="hb-work-page" data-testid="project-detail-page">
        <ErrorBox message={`项目「${id}」不存在`} />
        <div>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'projects' })}>
            返回项目列表
          </button>
        </div>
      </div>
    );
  }

  const openTask = (taskId: string) => {
    if (shell) shell.openTask(taskId);
    else setLocalTaskId(taskId);
  };

  const trustView = trustSummary.views.get(project.id);
  const trustErr = trustSummary.errors.get(project.id);
  const trustPending = overviewSupportsTrustApi(o) && !trustView && !trustErr;
  const resolvedTargetBranch = companyProject?.targetBranch ?? project.targetBranch ?? 'main';
  const plans = [...o.plans]
    .filter((p) => p.projectId === project.id)
    .sort((a, b) => Number(isPlanActive(b.state)) - Number(isPlanActive(a.state)) || (a.updatedAt < b.updatedAt ? 1 : -1));
  const tasks = o.projectTasks.filter((t) => t.projectId === project.id);

  // 按计划分组活跃任务
  const tasksByPlan = new Map<string, ProjectTask[]>();
  for (const t of tasks) {
    const arr = tasksByPlan.get(t.planId) ?? [];
    arr.push(t);
    tasksByPlan.set(t.planId, arr);
  }

  return (
    <div className="hb-work-page" data-testid="project-detail-page">
      <div className="hb-crumbs">
        <button type="button" className="hb-btn hb-btn-link" onClick={() => go({ view: 'projects' })}>
          项目与任务
        </button>
        <span>/</span>
        <span>{project.name}</span>
      </div>

      <div className="hb-work-head">
        <div>
          <h1>
            <IconFolder size={20} />
            {project.name}
            {trustView?.isUnsandboxed ? (
              <UnsandboxedBadge remainingLabel={trustView.remainingLabel} expiringSoon={trustView.expiringSoon} />
            ) : trustErr ? (
              <span className="hb-badge tone-gold">权限状态未知</span>
            ) : trustPending ? (
              <span className="hb-badge tone-dim" data-testid="project-detail-trust-loading">
                查询中…
              </span>
            ) : (
              <span className="hb-badge tone-green">
                {EXECUTION_MODE_LABEL[trustView?.effectiveMode ?? project.executionMode ?? 'guarded']}
              </span>
            )}
          </h1>
          <p>
            {project.kind === 'external' ? '关联本地仓库' : '托管工作区'} <code>{project.repo}</code> · 目标分支{' '}
            <code>{resolvedTargetBranch}</code> · {managerText(o, project.manager)}
          </p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            onClick={() => setTab('settings')}
          >
            <IconShieldCheck size={14} /> 执行权限与设置
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            disabled={!canWrite}
            onClick={() => setQuickModal('plan')}
          >
            <IconPlus size={14} /> 新建计划
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            disabled={!canWrite || o.employees.length === 0}
            onClick={() => setQuickModal('dispatch')}
          >
            <IconSend size={14} /> 直派任务
          </button>
        </div>
      </div>

      {/* 无沙箱或自动回落顶部警示横幅 */}
      <ProjectTrustBanner
        projectId={project.id}
        projectName={project.name}
        fallbackYamlMode={project.executionMode === 'auto_in_sandbox' ? 'auto_in_sandbox' : 'guarded'}
        autoQuery={overviewSupportsTrustApi(o)}
      />

      {/* 四 Tab */}
      <div className="hb-tabs" role="tablist" aria-label="项目详情标签" data-testid="project-detail-tabs">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tasks'}
          className={`hb-btn ${tab === 'tasks' ? 'is-chosen' : ''}`}
          data-testid="project-tab-tasks"
          onClick={() => setTab('tasks')}
        >
          任务 <span className="hb-badge tone-dim hb-tabular">{tasks.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'plans'}
          className={`hb-btn ${tab === 'plans' ? 'is-chosen' : ''}`}
          data-testid="project-tab-plans"
          onClick={() => setTab('plans')}
        >
          计划与依赖 <span className="hb-badge tone-dim hb-tabular">{plans.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'files'}
          className={`hb-btn ${tab === 'files' ? 'is-chosen' : ''}`}
          data-testid="project-tab-files"
          onClick={() => setTab('files')}
        >
          交付文件
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'settings'}
          className={`hb-btn ${tab === 'settings' ? 'is-chosen' : ''}`}
          data-testid="project-tab-settings"
          onClick={() => setTab('settings')}
        >
          执行权限与设置
        </button>
      </div>

      {/* Tab 1：任务 */}
      {tab === 'tasks' ? (
        tasks.length === 0 ? (
          <div className="hb-card hb-empty">
            <h3>该项目暂无进行中的任务</h3>
            <p>可点击右上角「新建计划」让主控 Bot 拆解任务，或「直派任务」安排 Bot 独立完成。</p>
          </div>
        ) : (
          <div className="hb-stack">
            {[...tasksByPlan.entries()].map(([planId, list]) => {
              const planTitle = list[0]?.planTitle ?? '计划';
              return (
                <section key={planId} className="hb-stack" style={{ gap: 8 }}>
                  <div className="hb-spread">
                    <h2>{planTitle}</h2>
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      onClick={() => go({ view: 'plan', id: planId })}
                    >
                      计划详情 <IconChevronRight size={13} />
                    </button>
                  </div>
                  <TaskListCard tasks={list} overview={o} onOpenTask={openTask} showReviewCta />
                </section>
              );
            })}
          </div>
        )
      ) : null}

      {/* Tab 2：计划与依赖 */}
      {tab === 'plans' ? (
        <div className="hb-stack">
          {plans.length === 0 ? (
            <div className="hb-card hb-empty">
              <h3>这个项目还没有计划</h3>
              <p>新建计划后，由主控 Bot 拆解任务依赖并提交审批。</p>
            </div>
          ) : (
            <div className="hb-card">
              {plans.map((p) => (
                <div key={p.id} className="hb-rule">
                  <div className="hb-fill">
                    <div className="hb-wrap" style={{ gap: 7 }}>
                      <strong>{p.title}</strong>
                      <StateBadge state={p.state} />
                      {p.frozenReason ? (
                        <span className="hb-badge tone-hot">
                          <IconLock size={11} /> 安全冻结
                        </span>
                      ) : null}
                      {p.overnightEnabled ? (
                        <span className="hb-badge tone-cold">
                          <IconMoon size={11} /> 过夜续航
                        </span>
                      ) : null}
                    </div>
                    <small>更新于 {fmtTime(p.updatedAt)}</small>
                  </div>
                  <div className="hb-wrap" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      onClick={() => go({ view: 'flow', id: p.id })}
                    >
                      <IconWorkflow size={13} /> 协作图
                    </button>
                    <button
                      type="button"
                      className="hb-btn hb-btn-primary"
                      onClick={() => go({ view: 'plan', id: p.id })}
                    >
                      打开计划
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* Tab 3：交付文件（真实 GET /api/deliverables?projectId=...） */}
      {tab === 'files' ? <ProjectDeliverablesTab projectId={project.id} onOpenTask={openTask} /> : null}

      {/* Tab 4：执行权限与设置（PATCH /api/projects/:id + 完整 ProjectTrustPanel） */}
      {tab === 'settings' ? <ProjectSettingsAndTrustTab key={project.id} project={project} employees={o.employees} /> : null}

      <QuickPlanOrDispatchModal
        overview={o}
        mode={quickModal}
        defaultProjectId={project.id}
        onClose={() => setQuickModal(null)}
      />

      {!shell ? <TaskModal taskId={localTaskId} open={localTaskId !== null} onClose={() => setLocalTaskId(null)} /> : null}
    </div>
  );
}

/* ── 辅助子组件：任务列表卡 ── */

function TaskListCard(props: {
  tasks: readonly ProjectTask[];
  overview: Overview;
  onOpenTask: (taskId: string) => void;
  showReviewCta?: boolean;
}) {
  const projName = new Map(props.overview.projects.map((p) => [p.id, p.name]));
  return (
    <div className="hb-card">
      {props.tasks.map((t) => (
        <div key={t.id} className="hb-rule" data-testid={`project-task-row-${t.id}`}>
          <button
            type="button"
            className="hb-btn hb-fill"
            style={{ justifyContent: 'flex-start', padding: 0 }}
            onClick={() => props.onOpenTask(t.id)}
          >
            <div className="hb-fill">
              <strong style={{ display: 'block' }}>{t.title}</strong>
              <small>
                {projName.get(t.projectId) ?? t.projectId} · {t.planTitle} · {t.employeeName ?? '未指派'}
                {t.adapter ? `（${adapterLabel(t.adapter)}）` : ''}
                {t.diffFilesCount ? ` · ${t.diffFilesCount} 个文件` : ''}
                {t.resumeAfterAt ? ` · 预计 ${fmtTime(t.resumeAfterAt)} 续跑` : ''}
              </small>
            </div>
          </button>
          <div className="hb-wrap" style={{ gap: 6 }}>
            {t.suspicionsCount && t.suspicionsCount > 0 ? (
              <span className="hb-badge tone-hot">{t.suspicionsCount} 疑点</span>
            ) : null}
            <StateBadge state={t.state} />
            {props.showReviewCta && (t.state === 'REVIEWING' || (t.diffFilesCount ?? 0) > 0) ? (
              <button
                type="button"
                className="hb-btn hb-btn-outline"
                onClick={() => go({ view: 'review', id: t.id })}
              >
                审阅 <IconArrowUpRight size={13} />
              </button>
            ) : null}
            <button
              type="button"
              className="hb-btn hb-btn-quiet"
              onClick={() => props.onOpenTask(t.id)}
            >
              详情
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

/* ── 辅助子组件：项目交付文件 Tab ── */

function ProjectDeliverablesTab(props: { projectId: string; onOpenTask: (taskId: string) => void }) {
  const cache = useCache();
  const key = `deliverables:project:${props.projectId}`;
  const entry = useQuery<DeliverablesResponse>(key, () =>
    apiGet<DeliverablesResponse>(`/api/deliverables?projectId=${encodeURIComponent(props.projectId)}`),
  );

  return (
    <Loadable
      entry={entry}
      label="项目交付文件"
      retry={() => cache.invalidate(key)}
      empty={(d) => d.deliverables.length === 0}
      emptyText="该项目还没有已产出的代码交付文件。"
    >
      {(d) => (
        <div className="hb-card" data-testid="project-deliverables-list">
          {d.deliverables.map((item) => (
            <div key={item.id} className="hb-rule">
              <div className="hb-fill">
                <div className="hb-wrap" style={{ gap: 7 }}>
                  <IconFileCode size={14} />
                  <strong>{item.title}</strong>
                  <StateBadge state={item.state} />
                  {item.verifyOk === true ? (
                    <span className="hb-badge tone-green">
                      <IconCheck size={11} /> verify 通过
                    </span>
                  ) : item.verifyOk === false ? (
                    <span className="hb-badge tone-hot">verify 失败</span>
                  ) : null}
                  {item.suspicionsCount > 0 ? (
                    <span className="hb-badge tone-hot">{item.suspicionsCount} 条疑点</span>
                  ) : null}
                </div>
                <small>
                  {item.planTitle} · {item.employeeName ?? '未指派'} · {item.diffFilesCount} 个文件{' '}
                  <span className="diff-add">+{item.addedLines}</span>{' '}
                  <span className="diff-del">−{item.deletedLines}</span> · {fmtTime(item.updatedAt)}
                </small>
              </div>
              <div className="hb-wrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="hb-btn hb-btn-outline"
                  onClick={() => props.onOpenTask(item.id)}
                >
                  详情
                </button>
                <button
                  type="button"
                  className="hb-btn hb-btn-primary"
                  onClick={() => go({ view: 'review', id: item.id })}
                >
                  去审阅 <IconArrowUpRight size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </Loadable>
  );
}

/* ── 辅助子组件：项目执行权限与设置 Tab ── */

function ProjectSettingsAndTrustTab(props: { project: OverviewProject; employees: Overview['employees'] }) {
  const { project } = props;
  const cache = useCache();
  const companyEntry = useQuery<CompanyConfigSnapshot>('company', () => apiGet<CompanyConfigSnapshot>('/api/company'));
  const defaultMode: 'guarded' | 'auto_in_sandbox' =
    project.executionMode === 'auto_in_sandbox' ? 'auto_in_sandbox' : 'guarded';

  // 进入设置页或概览配置变化时，若已有缓存则主动刷新 /api/company（冷加载不重复发请求）
  useEffect(() => {
    if (cache.get('company')?.status === 'ok') {
      cache.invalidate('company');
    }
  }, [cache, project.id, project.name, project.executionMode]);

  return (
    <div className="hb-stack">
      {/* 项目配置写入（真实从 GET /api/company 回显并经 PATCH /api/projects/:id 持久化，避免误清空既有 verify_cmd / auditLevel） */}
      <Loadable
        entry={companyEntry}
        label="项目配置"
        retry={() => cache.invalidate('company')}
        empty={(d) => !d.projects.some((p) => p.id === project.id)}
        emptyText={`未在工作区配置中找到项目「${project.id}」，请刷新重试。`}
      >
        {(d) => {
          const cfg = d.projects.find((p) => p.id === project.id)!;
          return <ProjectSettingsForm key={cfg.id} config={cfg} employees={props.employees} />;
        }}
      </Loadable>

      {/* 完整承接 ProjectTrustPanel（无沙箱租期授权 / 续期 / 一键撤销 / 优雅降级 / 防假安全） */}
      <ProjectTrustPanel
        projectId={project.id}
        projectName={project.name}
        fallbackYamlMode={defaultMode}
      />
    </div>
  );
}

function ProjectSettingsForm(props: { config: ProjectConfigSummary; employees: Overview['employees'] }) {
  const { config: cfg } = props;
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();

  // 拉取诊断接口以获知审计环境变量急停态（如 XKEEL_AUDIT_LEVEL=off）
  const diag = useQuery<DiagnosticsResponse>('diagnostics', () => apiGet<DiagnosticsResponse>('/api/diagnostics'));
  const auditStatus = diag.status === 'ok' ? diag.data.auditStatus : null;
  const auditEnvLocked = Boolean(auditStatus?.envLocked);

  const [name, setName] = useState(cfg.name);
  const [executionMode, setExecutionMode] = useState<'guarded' | 'auto_in_sandbox'>(cfg.executionMode);
  const [auditLevel, setAuditLevel] = useState<'' | AuditLevel>(cfg.auditLevel ?? '');
  const [verifyCmd, setVerifyCmd] = useState(cfg.verify_cmd ?? '');
  const [reviewer, setReviewer] = useState(cfg.review?.by[0] ?? '');
  const [reviewWhen, setReviewWhen] = useState<'risk' | 'always'>(cfg.review?.when ?? 'risk');
  const reviewers = props.employees.filter((e) => !e.adapter.startsWith('mcp-'));
  const configured = cfg.review?.by ?? [];
  const backups = (configured.includes(reviewer) ? configured : configured.slice(1)).filter((id) => id !== reviewer && reviewers.some((e) => e.id === id));
  const reviewerTool = reviewers.find((e) => e.id === reviewer)?.adapter;
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    setName(cfg.name);
    setExecutionMode(cfg.executionMode);
    setAuditLevel(cfg.auditLevel ?? '');
    setVerifyCmd(cfg.verify_cmd ?? '');
    setReviewer(cfg.review?.by[0] ?? '');
    setReviewWhen(cfg.review?.when ?? 'risk');
  }, [cfg.id, cfg.name, cfg.executionMode, cfg.auditLevel, cfg.verify_cmd, cfg.review?.by[0], cfg.review?.when]);

  const submitPatch = async () => {
    setSavedNotice(null);
    const auditChanged = auditLevel !== (cfg.auditLevel ?? '');
    const body: ProjectPatchRequest = {
      name: name.trim(),
      executionMode,
      ...(!auditEnvLocked && auditChanged ? { auditLevel: auditLevel === '' ? null : auditLevel } : {}),
      verifyCmd: verifyCmd.trim() === '' ? null : verifyCmd.trim(),
      ...(reviewer !== (cfg.review?.by[0] ?? '') || (reviewer && reviewWhen !== cfg.review?.when)
        ? // 换了首选审查员时保留配置里的其他备选；已归档或不能当审查员的不带上，否则会保存失败
          { review: reviewer ? { by: [reviewer, ...backups], when: reviewWhen, max_rounds: cfg.review?.max_rounds ?? 2 } : null }
        : {}),
    };
    const res = await run(
      () => apiPatch<ProjectPatchResponse>(`/api/projects/${encodeURIComponent(cfg.id)}`, body),
      ['company', 'overview', projectTrustCacheKey(cfg.id), 'diagnostics', 'audit-status'],
    );
    if (res) {
      setSavedNotice(
        `项目设置已写入 .xkeel/projects/${cfg.id}.yaml 并热重载（当前生效审计档位：${res.effectiveAudit.level}）。`,
      );
    }
  };

  return (
    <form
      className="hb-card hb-pad hb-stack"
      data-testid="project-settings-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submitPatch();
      }}
    >
      <div className="hb-spread">
        <div>
          <h2>项目设置与默认沙箱档位</h2>
          <small>写入工作区仓库配置并自动提交 Git 热重载；此处仅允许在受控沙箱与沙箱免打扰间切换。</small>
        </div>
        <span className="hb-badge tone-dim">
          <IconGitBranch size={11} /> {cfg.targetBranch}
        </span>
      </div>

      <div className="hb-form-grid">
        <label className="hb-field">
          <span>项目名称</span>
          <input
            aria-label="项目名称"
            data-testid="project-settings-name"
            value={name}
            maxLength={100}
            disabled={!canWrite || pending}
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        <label className="hb-field">
          <span>YAML 默认沙箱执行模式</span>
          <select
            aria-label="YAML 默认沙箱执行模式"
            data-testid="project-settings-mode"
            value={executionMode}
            disabled={!canWrite || pending}
            onChange={(e) => setExecutionMode(e.target.value as 'guarded' | 'auto_in_sandbox')}
          >
            <option value="guarded">受控沙箱（guarded · 默认）</option>
            <option value="auto_in_sandbox">沙箱免打扰（auto_in_sandbox）</option>
          </select>
          <small>严禁通过 YAML 配置文件直接设无沙箱；如需开启无沙箱请在下方独立治理区授权。</small>
        </label>

        <label className="hb-field">
          <span>单项目本地审计级别</span>
          <select
            aria-label="单项目本地审计级别"
            data-testid="project-settings-audit"
            value={auditLevel}
            disabled={!canWrite || pending || auditEnvLocked}
            onChange={(e) => setAuditLevel(e.target.value as '' | AuditLevel)}
          >
            {AUDIT_LEVEL_OPTIONS.map((opt) => (
              <option key={opt.value || 'inherit'} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          {auditEnvLocked ? (
            <small style={{ color: 'var(--hb-gold)' }}>
              环境变量 <code>XKEEL_AUDIT_LEVEL={auditStatus?.level}</code> 急停生效中，无法在界面突破（保存时保留原配置不覆盖）。
            </small>
          ) : (
            <small>默认继承工作区设置（当前工作区生效档位：{auditStatus?.level ?? 'off'}）。</small>
          )}
        </label>

        <label className="hb-field">
          <span>基线验证命令（verify_cmd，可选）</span>
          <input
            aria-label="基线验证命令"
            data-testid="project-settings-verify"
            value={verifyCmd}
            placeholder="例如 npm run check"
            disabled={!canWrite || pending}
            onChange={(e) => setVerifyCmd(e.target.value)}
          />
          <small>留空表示不自动运行基线验证（合并前会提示存在未验证项）。</small>
        </label>

        <label className="hb-field">
          <span>独立审查</span>
          <select
            aria-label="独立审查"
            data-testid="project-settings-reviewer"
            value={reviewer}
            disabled={!canWrite || pending}
            onChange={(e) => setReviewer(e.target.value)}
          >
            <option value="">不审查（默认）</option>
            {reviewers.map((e) => (
              <option key={e.id} value={e.id}>
                由 {e.name} 审查（{adapterLabel(e.adapter)}）
              </option>
            ))}
            {reviewer && !reviewers.some((e) => e.id === reviewer) ? <option value={reviewer}>{reviewer}（已不可用）</option> : null}
          </select>
          <small data-testid="project-settings-review-note">
            {reviewer
              ? `开启后，这个项目的代码会交给 ${reviewerTool ? adapterLabel(reviewerTool) : '审查员的工具'} 阅读，并增加用量。审查员和写代码的 Bot 用同一款工具时不会审查。`
              : 'Bot 交付后，换一个用不同工具的 Bot 只读检查改动。发现必须修的问题会先自动打回一次。'}
          </small>
        </label>

        {reviewer ? (
          <label className="hb-field">
            <span>什么时候审查</span>
            <select
              aria-label="什么时候审查"
              data-testid="project-settings-review-when"
              value={reviewWhen}
              disabled={!canWrite || pending}
              onChange={(e) => setReviewWhen(e.target.value as 'risk' | 'always')}
            >
              <option value="risk">只审有风险的交付（推荐）</option>
              <option value="always">每次交付都审</option>
            </select>
            <small>有风险指：改动较大，任务说明提到安全要求，改到依赖、CI、数据库迁移或权限，删减测试，没有配置测试，或核对时发现疑点。</small>
          </label>
        ) : null}
      </div>

      <div className="hb-wrap" style={{ gap: 8 }}>
        <button
          type="submit"
          className="hb-btn hb-btn-primary"
          data-testid="project-settings-save"
          disabled={!canWrite || pending || !name.trim()}
        >
          {pending ? '保存中…' : '保存项目设置'}
        </button>
      </div>

      {savedNotice ? (
        <div className="hb-ok-box" role="status" data-testid="project-settings-saved">
          <span className="hb-ok-title">
            <IconCheck size={14} /> {savedNotice}
          </span>
        </div>
      ) : null}
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}

/* ── 老板新建项目弹窗（POST /api/projects） ── */

function CreateProjectModal(props: { overview: Overview; open: boolean; onClose: () => void }) {
  const { overview: o, open, onClose } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const canWrite = useContext(CanWrite);
  const { run, pending, error, clearError } = useAction();

  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'managed' | 'external'>('managed');
  const [repo, setRepo] = useState('');
  const [targetBranch, setTargetBranch] = useState('main');
  /** 空：交给主控 Bot；没有主控 Bot 时项目只能直接派活 */
  const [manager, setManager] = useState('');
  const [executionMode, setExecutionMode] = useState<'guarded' | 'auto_in_sandbox'>('guarded');
  const [verifyCmd, setVerifyCmd] = useState('');

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      clearError();
      setManager('');
      if (!dlg.open) {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute('open', '');
        }
      }
    } else if (dlg.open) {
      dlg.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const idValid = PROJECT_ID_RE.test(id.trim());
  const canSubmit =
    canWrite &&
    !pending &&
    idValid &&
    name.trim().length > 0 &&
    (kind === 'managed' || repo.trim().length > 0);

  const submit = async () => {
    if (!canSubmit) return;
    const body: ProjectCreateRequest = {
      id: id.trim(),
      name: name.trim(),
      kind,
      ...(kind === 'external' ? { repo: repo.trim() } : {}),
      ...(targetBranch.trim() ? { targetBranch: targetBranch.trim() } : {}),
      ...(manager ? { manager } : {}),
      executionMode,
      ...(verifyCmd.trim() ? { verifyCmd: verifyCmd.trim() } : {}),
    };
    const res = await run(() => apiPost<ProjectCreateResponse>('/api/projects', body), ['company', 'overview', 'project-trust']);
    if (res) {
      setId('');
      setName('');
      setRepo('');
      setVerifyCmd('');
      onClose();
      go({ view: 'project', id: res.project.id });
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="xkharbor-modal hb-modal"
      data-testid="create-project-modal"
      aria-label="新建项目"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {open ? (
        <>
          <div className="hb-modal-head">
            <h2>新建项目</h2>
            <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭新建项目弹窗" onClick={onClose}>
              <IconX size={16} />
            </button>
          </div>
          <form
            className="hb-modal-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="hb-modal-body hb-stack">
              <div className="hb-tabs" style={{ margin: 0 }}>
                <button
                  type="button"
                  className={`hb-btn ${kind === 'managed' ? 'is-chosen' : ''}`}
                  data-testid="create-project-kind-managed"
                  onClick={() => setKind('managed')}
                >
                  新建托管工作区（managed）
                </button>
                <button
                  type="button"
                  className={`hb-btn ${kind === 'external' ? 'is-chosen' : ''}`}
                  data-testid="create-project-kind-external"
                  onClick={() => setKind('external')}
                >
                  关联已有 Git 仓库（external）
                </button>
              </div>

              <div className="hb-form-grid">
                <label className="hb-field">
                  <span>项目 ID（唯一标识）</span>
                  <input
                    aria-label="项目 ID"
                    data-testid="create-project-id"
                    placeholder="例如 web-site"
                    value={id}
                    onChange={(e) => setId(e.target.value)}
                    disabled={pending}
                  />
                  <small>仅小写字母、数字和连字符（如 <code>my-app</code>）。</small>
                </label>

                <label className="hb-field">
                  <span>项目名称</span>
                  <input
                    aria-label="项目名称"
                    data-testid="create-project-name"
                    placeholder="例如 官网"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={100}
                    disabled={pending}
                  />
                </label>

                {kind === 'external' ? (
                  <label className="hb-field hb-form-span">
                    <span>本地 Git 仓库绝对路径</span>
                    <input
                      aria-label="本地仓库绝对路径"
                      data-testid="create-project-repo"
                      placeholder="/Users/you/workspace/my-repo"
                      value={repo}
                      onChange={(e) => setRepo(e.target.value)}
                      disabled={pending}
                    />
                    <small>必须为已存在的 Git 仓库绝对路径，且不得与工作区目录或受保护目录重叠。</small>
                  </label>
                ) : null}

                <label className="hb-field">
                  <span>目标分支</span>
                  <input
                    aria-label="目标分支"
                    data-testid="create-project-branch"
                    value={targetBranch}
                    onChange={(e) => setTargetBranch(e.target.value)}
                    placeholder="main"
                    disabled={pending}
                  />
                </label>

                <label className="hb-field">
                  <span>主控 Bot</span>
                  <select
                    aria-label="主控 Bot"
                    data-testid="create-project-manager"
                    value={manager}
                    onChange={(e) => setManager(e.target.value)}
                    disabled={pending}
                  >
                    <option value="">{o.chief ? `${o.chief.name}（主控 Bot）` : '不用主控 Bot（直接派活）'}</option>
                    {o.employees
                      .filter((e) => e.id !== o.chief?.id)
                      .map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.name}（{e.roleName}）
                        </option>
                      ))}
                  </select>
                </label>

                <label className="hb-field">
                  <span>初始执行模式</span>
                  <select
                    aria-label="初始执行模式"
                    value={executionMode}
                    onChange={(e) => setExecutionMode(e.target.value as 'guarded' | 'auto_in_sandbox')}
                    disabled={pending}
                  >
                    <option value="guarded">受控沙箱（guarded）</option>
                    <option value="auto_in_sandbox">沙箱免打扰（auto_in_sandbox）</option>
                  </select>
                </label>

                <label className="hb-field">
                  <span>基线验证命令（可选）</span>
                  <input
                    aria-label="验证命令"
                    placeholder="例如 npm run check"
                    value={verifyCmd}
                    onChange={(e) => setVerifyCmd(e.target.value)}
                    disabled={pending}
                  />
                </label>
              </div>

              {error ? <ErrorBox message={error} /> : null}
            </div>
            <div className="hb-modal-foot">
              <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={onClose}>
                取消
              </button>
              <button
                type="submit"
                className="hb-btn hb-btn-primary"
                data-testid="create-project-submit"
                disabled={!canSubmit}
              >
                {pending ? '创建中…' : '创建项目'}
              </button>
            </div>
          </form>
        </>
      ) : null}
    </dialog>
  );
}

/* ── 新建计划 / 单兵直派弹窗 ── */

function QuickPlanOrDispatchModal(props: {
  overview: Overview;
  mode: 'plan' | 'dispatch' | null;
  defaultProjectId?: string;
  onClose: () => void;
}) {
  const { overview: o, mode, defaultProjectId, onClose } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const canWrite = useContext(CanWrite);
  const { run, pending, error, clearError } = useAction();

  const [projectId, setProjectId] = useState(defaultProjectId ?? o.projects[0]?.id ?? '');
  const [employeeId, setEmployeeId] = useState(
    o.employees.find((e) => e.id !== o.chief?.id)?.id ?? o.employees[0]?.id ?? '',
  );
  const [title, setTitle] = useState('');
  const [bodyText, setBodyText] = useState('');

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (mode) {
      clearError();
      if (defaultProjectId) setProjectId(defaultProjectId);
      else if (!projectId && o.projects[0]) setProjectId(o.projects[0].id);
      if (!employeeId && o.employees[0]) {
        setEmployeeId(o.employees.find((e) => e.id !== o.chief?.id)?.id ?? o.employees[0].id);
      }
      if (!dlg.open) {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute('open', '');
        }
      }
    } else if (dlg.open) {
      dlg.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, defaultProjectId]);

  const submit = async () => {
    if (!mode || !projectId || !title.trim() || !bodyText.trim()) return;
    if (mode === 'plan') {
      const created = await run(
        () => apiPost<{ plan: PlanRow }>('/api/plans', { projectId, title: title.trim(), goal: bodyText.trim() }),
        ['overview'],
      );
      if (!created) return;
      const started = await run(
        () => apiPost(`/api/plans/${encodeURIComponent(created.plan.id)}/events`, { type: 'BOSS_REQUEST' }),
        ['overview', 'inbox'],
      );
      if (started !== undefined) {
        setTitle('');
        setBodyText('');
        onClose();
        go({ view: 'plan', id: created.plan.id });
      }
    } else {
      if (!employeeId) return;
      const res = await run(
        () =>
          apiPost<{ plan: PlanRow; task: { id: string } }>('/api/direct-dispatch', {
            projectId,
            title: title.trim(),
            brief: bodyText.trim(),
            employeeId,
          }),
        ['overview', 'inbox'],
      );
      if (res) {
        setTitle('');
        setBodyText('');
        onClose();
        go({ view: 'plan', id: res.plan.id, task: res.task.id });
      }
    }
  };

  const blocked = mode === 'plan' && needsCoordinator(o, projectId);

  return (
    <dialog
      ref={dialogRef}
      className="xkharbor-modal hb-modal"
      data-testid={mode === 'dispatch' ? 'quick-dispatch-modal' : 'quick-plan-modal'}
      aria-label={mode === 'dispatch' ? '直派任务' : '新建计划'}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {mode ? (
        <>
          <div className="hb-modal-head">
            <h2>{mode === 'dispatch' ? '直派任务（单兵执行）' : '新建项目计划'}</h2>
            <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭弹窗" onClick={onClose}>
              <IconX size={16} />
            </button>
          </div>
          <form
            className="hb-modal-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="hb-modal-body hb-stack">
              <label className="hb-field">
                <span>目标项目</span>
                <select
                  aria-label="目标项目"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  disabled={pending}
                >
                  {o.projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>

              {blocked ? <CoordinatorNotice onNavigate={onClose} /> : null}
              {mode === 'dispatch' ? (
                <label className="hb-field">
                  <span>指派 Bot</span>
                  <select
                    aria-label="指派 Bot"
                    value={employeeId}
                    onChange={(e) => setEmployeeId(e.target.value)}
                    disabled={pending}
                  >
                    {o.employees.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.name}（{e.roleName} · {adapterLabel(e.adapter)}）
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              <label className="hb-field">
                <span>{mode === 'dispatch' ? '任务标题' : '计划标题'}</span>
                <input
                  aria-label={mode === 'dispatch' ? '任务标题' : '计划标题'}
                  placeholder={mode === 'dispatch' ? '例如 修复登录页焦点样式' : '例如 官网首页改版'}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  maxLength={200}
                  disabled={pending}
                />
              </label>

              <label className="hb-field">
                <span>{mode === 'dispatch' ? '任务说明与验收标准' : '计划目标'}</span>
                <textarea
                  aria-label={mode === 'dispatch' ? '任务说明' : '计划目标'}
                  placeholder="写明要完成的交付范围、约束与验证要求…"
                  value={bodyText}
                  onChange={(e) => setBodyText(e.target.value)}
                  rows={4}
                  disabled={pending}
                />
              </label>

              <div className="hb-info small">
                {mode === 'dispatch'
                  ? '直派任务将在所选项目的独立 Git Worktree 中由指定 Bot 执行，完成后由你验收。'
                  : '创建后将立即交由主控 Bot 拆解任务 DAG 并在执行前提交 Plan Gate 供你审阅。'}
              </div>
              {mode === 'dispatch' ? <UncommittedNotice projectId={projectId} /> : null}

              {error ? <ErrorBox message={error} /> : null}
            </div>
            <div className="hb-modal-foot">
              <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={onClose}>
                取消
              </button>
              <button
                type="submit"
                className="hb-btn hb-btn-primary"
                disabled={!canWrite || pending || blocked || !projectId || !title.trim() || !bodyText.trim()}
              >
                {pending ? '提交中…' : mode === 'dispatch' ? '确认直派' : '创建并交给主控 Bot'}
              </button>
            </div>
          </form>
        </>
      ) : null}
    </dialog>
  );
}
