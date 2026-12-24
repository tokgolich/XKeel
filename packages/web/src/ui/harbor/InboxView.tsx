/**
 * Harbor 收件箱页面（T017 / AC-5 & AC-8）：
 * - 严格复用 lib/inbox.ts 的风险优先级排序（高危审批 → 安全冻结 → 问题/熔断 → 提议 → 计划审批 → 验收合并 → 其他）；
 * - 支持 5 组快捷筛选；
 * - 无损承接高危审批详情、安全冻结卡片（含可选 M1.5 verdict 解冻）、结构化提问 QuestionForm、提议审批、Plan Gate 审批与合并确认（拉起 MergeConfirmModal）；
 * - 顶部呈现真实无沙箱项目警示条（及接口异常状态未知提示，防假安全），保留关键 data-testid 便于 E2E 兼容。
 */
import '../../styles/harbor-work.css';

import { useContext, useMemo, useState } from 'react';

import { apiDelete, apiGet, apiPost } from '../../lib/api.ts';
import { buildInbox, KIND_LABEL, type InboxItem } from '../../lib/inbox.ts';
import { frozenPlansCountOf, projectTrustCacheKey } from '../../lib/trust.ts';
import type {
  FreezeVerdict,
  FrozenPlanInboxItem,
  Overview,
  PlanRow,
  ProposalRow,
  TaskRow,
} from '../../lib/types.ts';
import { TrippedAutomationCard } from '../Automations.tsx';
import { CanWrite, ErrorBox, fmtTime, Loadable, StateBadge } from '../common.tsx';
import { go, useAction, useCache, useQuery } from '../hooks.tsx';
import {
  IconAlertTriangle,
  IconArrowUpRight,
  IconCircleCheck,
  IconFileCode,
  IconGitMerge,
  IconInbox,
  IconLock,
  IconShieldAlert,
  IconShieldCheck,
  IconZap,
} from '../Icons.tsx';
import { ApprovalDetail, PlanActionBar, TaskActionBar, type InboxData } from '../Inbox.tsx';
import { PlanTasks } from '../Plans.tsx';
import { FREEZE_VERDICT_OPTIONS, UnsandboxedBadge, useCachedProjectTrusts } from '../ProjectTrust.tsx';
import { MergeConfirmModal } from './MergeConfirmModal.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';
import { TaskModal } from './TaskModal.tsx';

type InboxFilter = 'all' | 'approval' | 'frozen' | 'question' | 'acceptance';

const FILTER_TABS: ReadonlyArray<{ readonly key: InboxFilter; readonly label: string }> = [
  { key: 'all', label: '全部待处理' },
  { key: 'approval', label: '高危审批' },
  { key: 'frozen', label: '冻结与异常' },
  { key: 'question', label: '提问与提议' },
  { key: 'acceptance', label: '待验收合并' },
];

function matchFilter(item: InboxItem, filter: InboxFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'approval':
      return item.kind === 'approval';
    case 'frozen':
      return item.kind === 'plan_frozen' || item.kind === 'automation' || item.kind === 'other';
    case 'question':
      return item.kind === 'question' || item.kind === 'proposal';
    case 'acceptance':
      return item.kind === 'plan_gate' || item.kind === 'acceptance';
  }
}

export function InboxView(props: { overview: Overview }) {
  const o = props.overview;
  const cache = useCache();
  const shell = useOptionalHarborShell();
  const inbox = useQuery<InboxData>('inbox', () => apiGet<InboxData>('/api/inbox'));

  const [filter, setFilter] = useState<InboxFilter>('all');
  const [mergeTarget, setMergeTarget] = useState<{ planId: string; planTitle: string } | null>(null);
  const [localTaskId, setLocalTaskId] = useState<string | null>(null);

  const openTask = (taskId: string) => {
    if (shell) shell.openTask(taskId);
    else setLocalTaskId(taskId);
  };

  const allItems = useMemo(() => (inbox.status === 'ok' ? buildInbox(inbox.data) : []), [inbox]);
  const visibleItems = useMemo(() => allItems.filter((item) => matchFilter(item, filter)), [allItems, filter]);

  const countFilter = (f: InboxFilter) => allItems.filter((item) => matchFilter(item, f)).length;
  const approvalsCount = inbox.status === 'ok' ? countFilter('approval') : o.inboxCount.approvals;
  const frozenCount =
    inbox.status === 'ok' ? allItems.filter((i) => i.kind === 'plan_frozen').length : frozenPlansCountOf(o);
  const totalCount = inbox.status === 'ok' ? allItems.length : o.inboxCount.total;
  const securityHot = approvalsCount + frozenCount;

  return (
    <div className="hb-work-page" data-testid="inbox-page">
      <div className="hb-work-head">
        <div>
          <h1>
            <IconInbox size={20} />
            收件箱
          </h1>
          <p>按风险优先级排列：高危风控审批、安全冻结核查、Bot 结构化提问、新项目与新 Bot 提议、计划审批与本地合并确认。</p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'trust' })}>
            <IconShieldCheck size={14} />
            执行权限
          </button>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'projects' })}>
            项目与任务
          </button>
        </div>
      </div>

      {/* 核心待决计数摘要 */}
      <div className="hb-stats-grid">
        <div className="hb-stat-card is-green">
          <span className="hb-stat-label">
            <IconInbox size={13} /> 待处理总计
          </span>
          <strong className="hb-stat-val">{totalCount}</strong>
          <span className="hb-stat-note">需你决策的事项</span>
        </div>
        <div className={`hb-stat-card ${securityHot > 0 ? 'is-hot' : ''}`}>
          <span className="hb-stat-label">
            {securityHot > 0 ? <IconShieldAlert size={13} /> : <IconShieldCheck size={13} />}
            高危审批 / 冻结
          </span>
          <strong className="hb-stat-val">{securityHot}</strong>
          <span className="hb-stat-note">
            审批 {approvalsCount} · 安全冻结 {frozenCount}
          </span>
        </div>
        <div className="hb-stat-card">
          <span className="hb-stat-label">提问与提议</span>
          <strong className="hb-stat-val">{countFilter('question')}</strong>
          <span className="hb-stat-note">提问 / 新 Bot / 新项目</span>
        </div>
        <div className="hb-stat-card">
          <span className="hb-stat-label">待验收与合并</span>
          <strong className="hb-stat-val">{countFilter('acceptance')}</strong>
          <span className="hb-stat-note">Plan Gate / 验收 / 本地合并</span>
        </div>
      </div>

      {/* 顶部无沙箱警示条（含权限拉取失败提示，防止假安全态） */}
      <InboxTrustStrip overview={o} />

      {/* 筛选 Tabs */}
      <div className="hb-tabs" role="tablist" aria-label="收件箱筛选" data-testid="inbox-filter-tabs">
        {FILTER_TABS.map((t) => {
          const count = countFilter(t.key);
          const chosen = filter === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={chosen}
              className={`hb-btn ${chosen ? 'is-chosen' : ''}`}
              data-testid={`inbox-filter-${t.key}`}
              onClick={() => setFilter(t.key)}
            >
              <span>{t.label}</span>
              {count > 0 ? <span className="hb-badge tone-dim hb-tabular">{count}</span> : null}
            </button>
          );
        })}
      </div>

      {/* 列表主体 */}
      <Loadable
        entry={inbox}
        label="收件箱"
        retry={() => cache.invalidate('inbox')}
        empty={(d) => buildInbox(d).length === 0}
        emptyText="没有需要你拍板的事。"
      >
        {() =>
          visibleItems.length === 0 ? (
            <div className="hb-card hb-empty">
              <IconCircleCheck size={28} />
              <h3>当前筛选下已清空</h3>
              <p>切换至「全部待处理」可查看其余待办事项。</p>
            </div>
          ) : (
            <ul className="hb-inbox-list items" data-testid="inbox-list">
              {visibleItems.map((item) => (
                <li
                  key={item.key}
                  className={`hb-inbox-card kind-${item.kind}`}
                  data-testid={`inbox-${item.kind}`}
                  data-proposal-kind={item.proposal?.kind}
                >
                  <InboxItemCard
                    item={item}
                    overview={o}
                    onOpenTask={openTask}
                    onRequestMerge={(plan) => setMergeTarget({ planId: plan.id, planTitle: plan.title })}
                  />
                </li>
              ))}
            </ul>
          )
        }
      </Loadable>

      {/* 本地合并确认弹窗 */}
      {mergeTarget ? (
        <MergeConfirmModal
          planId={mergeTarget.planId}
          planTitle={mergeTarget.planTitle}
          open={Boolean(mergeTarget)}
          onClose={() => setMergeTarget(null)}
          onMerged={() => {
            cache.invalidate('inbox');
            cache.invalidate('overview');
          }}
        />
      ) : null}

      {/* 无 HarborShellProvider 时的本地任务模态框兜底 */}
      {!shell ? <TaskModal taskId={localTaskId} open={localTaskId !== null} onClose={() => setLocalTaskId(null)} /> : null}
    </div>
  );
}

function InboxTrustStrip(props: { overview: Overview }) {
  const canWrite = useContext(CanWrite);
  const cache = useCache();
  const { unsandboxed, unknown } = useCachedProjectTrusts(props.overview);
  const { run, pending, error } = useAction();

  if (unsandboxed.length === 0 && unknown.length === 0) return null;

  return (
    <div className="hb-stack" style={{ gap: 10 }}>
      {unsandboxed.length > 0 ? (
        <div
          className="hb-trust-strip"
          role="alert"
          data-testid="unsandboxed-inbox-strip"
        >
          <div className="hb-spread" data-testid="unsandboxed-projects-strip">
            <div className="hb-row" style={{ gap: 8, color: 'var(--hb-hot)' }}>
              <IconShieldAlert size={16} />
              <strong>无沙箱警示：当前有 {unsandboxed.length} 个项目处于无沙箱模式</strong>
            </div>
            <button type="button" className="hb-btn hb-btn-link" onClick={() => go({ view: 'trust' })}>
              管理全部权限 →
            </button>
          </div>
          <div className="hb-stack" style={{ gap: 8 }}>
            {unsandboxed.map(({ projectId, projectName, view }) => {
              const invalidate = [projectTrustCacheKey(projectId), 'overview', 'inbox'];
              return (
                <div key={projectId} className="hb-trust-strip-row" data-testid={`unsandboxed-strip-${projectId}`}>
                  <div className="hb-wrap" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="hb-btn hb-btn-link"
                      onClick={() => go({ view: 'project', id: projectId })}
                    >
                      <strong>{projectName}</strong>
                    </button>
                    <UnsandboxedBadge remainingLabel={view.remainingLabel} expiringSoon={view.expiringSoon} compact />
                    {view.effectiveExpiresAt ? (
                      <span className="small hb-dim">有效至 {fmtTime(view.effectiveExpiresAt)}</span>
                    ) : null}
                  </div>
                  <div className="hb-wrap" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="hb-btn hb-btn-danger"
                      data-testid={`strip-revoke-${projectId}`}
                      disabled={!canWrite || pending}
                      onClick={() =>
                        void run(
                          () => apiDelete(`/api/projects/${encodeURIComponent(projectId)}/trust/unsandboxed`),
                          invalidate,
                        )
                      }
                    >
                      {pending ? '处理中…' : '一键撤销'}
                    </button>
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      data-testid={`strip-renew-${projectId}`}
                      disabled={!canWrite || pending}
                      onClick={() =>
                        void run(
                          () => apiPost(`/api/projects/${encodeURIComponent(projectId)}/trust/unsandboxed`, {}),
                          invalidate,
                        )
                      }
                    >
                      续期 30 天
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          {error ? <ErrorBox message={error} /> : null}
        </div>
      ) : null}

      {unknown.length > 0 ? (
        <div className="hb-notice" role="alert" data-testid="trust-unknown-inbox-strip">
          <div className="hb-spread">
            <span className="hb-notice-title">
              <IconAlertTriangle size={15} />
              部分项目执行权限状态未知（{unknown.map((u) => u.projectName).join('、')}）
            </span>
            <button
              type="button"
              className="hb-btn hb-btn-outline"
              onClick={() => {
                for (const u of unknown) cache.invalidate(projectTrustCacheKey(u.projectId));
              }}
            >
              重试查询
            </button>
          </div>
          <div className="small hb-dim">无法确认这些项目的沙箱状态，切勿假定处于安全受控态。</div>
        </div>
      ) : null}
    </div>
  );
}

function kindBadgeTone(kind: InboxItem['kind']): string {
  switch (kind) {
    case 'approval':
    case 'plan_frozen':
      return 'tone-hot';
    case 'question':
    case 'automation':
      return 'tone-gold';
    case 'proposal':
      return 'tone-cold';
    case 'plan_gate':
    case 'acceptance':
      return 'tone-green';
    default:
      return 'tone-dim';
  }
}

function InboxItemCard(props: {
  item: InboxItem;
  overview: Overview;
  onOpenTask: (taskId: string) => void;
  onRequestMerge: (plan: PlanRow) => void;
}) {
  const { item, overview, onOpenTask, onRequestMerge } = props;
  return (
    <>
      <div className="hb-inbox-card-head">
        <span className={`hb-badge ${kindBadgeTone(item.kind)}`}>
          {item.kind === 'approval' ? (
            <IconShieldAlert size={12} />
          ) : item.kind === 'plan_frozen' ? (
            <IconLock size={12} />
          ) : item.kind === 'automation' ? (
            <IconZap size={12} />
          ) : null}
          {KIND_LABEL[item.kind]}
        </span>
        <strong className="hb-inbox-card-title">{item.title}</strong>
        {item.frozen ? <StateBadge state={item.frozen.planState} /> : null}
        {item.plan ? <StateBadge state={item.plan.state} /> : null}
        {item.task ? <StateBadge state={item.task.state} /> : null}
        <span className="small hb-dim hb-tabular">{fmtTime(item.at)}</span>
      </div>

      {item.frozen ? <HarborFrozenPlanCard frozen={item.frozen} overview={overview} /> : null}
      {item.proposal ? <HarborProposalCard proposal={item.proposal} overview={overview} /> : null}
      {item.automation ? <TrippedAutomationCard {...item.automation} /> : null}
      {item.plan ? <HarborPlanCard plan={item.plan} overview={overview} onRequestMerge={onRequestMerge} /> : null}
      {item.task ? <HarborTaskCard task={item.task} onOpenTask={onOpenTask} /> : null}
    </>
  );
}

function HarborFrozenPlanCard(props: { frozen: FrozenPlanInboxItem; overview: Overview }) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [verdict, setVerdict] = useState<'' | FreezeVerdict>('');
  const f = props.frozen;
  const project = props.overview.projects.find((p) => p.id === f.projectId);

  const unfreeze = () => {
    const body = verdict ? { verdict } : {};
    void run(
      () => apiPost(`/api/plans/${encodeURIComponent(f.planId)}/unfreeze`, body),
      ['inbox', 'overview', `plan:${f.planId}`, `merge-preview:${f.planId}`],
    );
  };

  return (
    <div className="hb-stack" style={{ gap: 10 }} data-testid="frozen-plan-card">
      <div className="hb-danger-box" role="alert">
        <div className="hb-danger-title">
          <IconShieldAlert size={14} />
          <span>主仓事后核对发现异常变更 · 已阻断派发、合并与外部认领</span>
        </div>
        <div className="hb-wrap small" style={{ gap: 10 }}>
          <span>
            项目{' '}
            <button
              type="button"
              className="hb-btn hb-btn-link"
              onClick={() => go({ view: 'project', id: f.projectId })}
            >
              {project?.name ?? f.projectId}
            </button>
          </span>
          <span>
            计划 ID <code>{f.planId.slice(0, 8)}</code>
          </span>
        </div>
        <div className="hb-codeblock" data-testid="frozen-reason">
          {f.frozenReason}
        </div>
        <div className="small hb-dim">{f.hint}</div>
      </div>

      <div className="hb-wrap" style={{ gap: 8 }}>
        <select
          aria-label="安全冻结人工核查结论"
          data-testid="unfreeze-verdict-select"
          value={verdict}
          disabled={!canWrite || pending}
          onChange={(e) => setVerdict(e.target.value as '' | FreezeVerdict)}
        >
          {FREEZE_VERDICT_OPTIONS.map((opt) => (
            <option key={opt.value || 'none'} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="hb-btn hb-btn-danger"
          data-testid="unfreeze-plan-btn"
          disabled={!canWrite || pending}
          onClick={unfreeze}
        >
          <IconShieldCheck size={14} />
          {pending ? '解冻中…' : '确认核查并解冻'}
        </button>
        <button
          type="button"
          className="hb-btn hb-btn-outline"
          onClick={() => go({ view: 'plan', id: f.planId })}
        >
          打开计划核查 →
        </button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

function HarborProposalCard(props: { proposal: ProposalRow; overview: Overview }) {
  const canWrite = useContext(CanWrite);
  const p = props.proposal;
  const payload = (p.payload ?? {}) as Record<string, unknown>;
  const [adapter, setAdapter] = useState(typeof payload.adapter === 'string' ? payload.adapter : '');
  const [model, setModel] = useState(typeof payload.model === 'string' ? payload.model : '');
  const [note, setNote] = useState('');
  const { run, pending, error } = useAction();

  const decide = (decision: 'approve' | 'reject') => {
    const overrides =
      p.kind === 'hire' && decision === 'approve'
        ? {
            ...(adapter && adapter !== payload.adapter ? { adapter } : {}),
            ...(model.trim() && model.trim() !== payload.model ? { model: model.trim() } : {}),
          }
        : {};
    const body = {
      decision,
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(Object.keys(overrides).length ? { overrides } : {}),
    };
    void run(() => apiPost(`/api/proposals/${encodeURIComponent(p.id)}/decision`, body), ['inbox', 'overview', 'chat']);
  };

  return (
    <div className="hb-stack" style={{ gap: 10 }}>
      <div className="small hb-dim">由 {p.proposedBy} 提议</div>
      {p.kind === 'hire' ? (
        <dl className="hb-kv">
          <dt>Bot</dt>
          <dd>
            {String(payload.name ?? '')}（<code>{String(payload.employee_id ?? '')}</code>）
          </dd>
          <dt>岗位</dt>
          <dd>{String(payload.role ?? '')}</dd>
        </dl>
      ) : (
        <dl className="hb-kv">
          <dt>项目</dt>
          <dd>
            {String(payload.name ?? payload.project_id ?? '')}（<code>{String(payload.project_id ?? '')}</code>，
            {payload.workspace === 'external'
              ? `关联已有仓库 ${String(payload.repo ?? '')}`
              : '新建托管工作区'}
            ）
          </dd>
          {payload.plan ? (
            <>
              <dt>首个计划</dt>
              <dd className="hb-pre">
                {`${String((payload.plan as { title?: unknown }).title ?? '')}\n${String((payload.plan as { goal?: unknown }).goal ?? '')}`}
              </dd>
            </>
          ) : null}
          {payload.verify_cmd ? (
            <>
              <dt>验证命令</dt>
              <dd>
                <code>{String(payload.verify_cmd)}</code>
              </dd>
            </>
          ) : null}
        </dl>
      )}
      <div className="hb-info hb-pre">{p.reason}</div>
      {p.kind === 'hire' ? (
        <div className="hb-wrap small" style={{ gap: 10 }}>
          <label className="hb-row" style={{ gap: 6 }}>
            <span>工具</span>
            <select aria-label="工具" value={adapter} onChange={(e) => setAdapter(e.target.value)}>
              {[...new Set([adapter, ...props.overview.adapters.map((a) => a.type)])]
                .filter(Boolean)
                .map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
            </select>
          </label>
          <label className="hb-row" style={{ gap: 6 }}>
            <span>模型</span>
            <input
              aria-label="模型"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="默认"
            />
          </label>
        </div>
      ) : null}
      <input
        aria-label="批注"
        placeholder="批注（可选）"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        maxLength={5000}
      />
      <div className="hb-wrap" style={{ gap: 8 }}>
        <button
          type="button"
          className="hb-btn hb-btn-primary"
          disabled={!canWrite || pending}
          onClick={() => decide('approve')}
        >
          批准
        </button>
        <button
          type="button"
          className="hb-btn hb-btn-danger"
          disabled={!canWrite || pending}
          onClick={() => decide('reject')}
        >
          拒绝
        </button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

function HarborPlanCard(props: {
  plan: PlanRow;
  overview: Overview;
  onRequestMerge: (plan: PlanRow) => void;
}) {
  const { plan, overview, onRequestMerge } = props;
  const canWrite = useContext(CanWrite);
  return (
    <div className="hb-stack" style={{ gap: 10 }}>
      {plan.state === 'PLAN_PENDING' || plan.state === 'READY_FOR_BOSS' ? (
        <div className="hb-table-wrap">
          <PlanTasks planId={plan.id} compact employees={overview.employees} />
        </div>
      ) : null}
      {plan.state === 'READY_FOR_BOSS' ? (
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="inbox-open-merge-btn"
            disabled={!canWrite}
            onClick={() => onRequestMerge(plan)}
          >
            <IconGitMerge size={14} />
            查看并合并
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            onClick={() => go({ view: 'plan', id: plan.id })}
          >
            打开计划详情 →
          </button>
        </div>
      ) : (
        <>
          <PlanActionBar plan={plan} />
          <div>
            <button
              type="button"
              className="hb-btn hb-btn-link"
              onClick={() => go({ view: 'plan', id: plan.id })}
            >
              打开计划详情 →
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function HarborTaskCard(props: { task: TaskRow; onOpenTask: (taskId: string) => void }) {
  const t = props.task;
  const cache = useCache();
  const isBossReview = t.state === 'REVIEWING' && t.ctx.reviewer === 'boss';

  return (
    <div className="hb-stack" style={{ gap: 10 }}>
      {t.state === 'APPROVAL_PENDING' ? (
        <div className="hb-approval-box">
          <ApprovalDetail taskId={t.id} />
        </div>
      ) : null}
      <TaskActionBar task={t} onDone={() => cache.invalidate(`task:${t.id}`)} />
      <div className="hb-wrap" style={{ gap: 8 }}>
        <button
          type="button"
          className="hb-btn hb-btn-outline"
          onClick={() => props.onOpenTask(t.id)}
        >
          查看任务详情
        </button>
        {isBossReview !== Boolean(t.diffFiles?.length || t.diffStat) ? (
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            onClick={() => go({ view: 'review', id: t.id })}
          >
            <IconFileCode size={14} />
            审阅改动并批注
            <IconArrowUpRight size={13} />
          </button>
        ) : null}
        <button
          type="button"
          className="hb-btn hb-btn-link"
          onClick={() => go({ view: 'plan', id: t.planId })}
        >
          所属计划 →
        </button>
      </div>
    </div>
  );
}
