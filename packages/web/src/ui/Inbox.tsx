import { useContext, useState } from 'react';

import { planActions, taskActions } from '../lib/actions.ts';
import { apiGet, apiPost } from '../lib/api.ts';
import { TrippedAutomationCard } from './Automations.tsx';
import { buildInbox, KIND_LABEL, type InboxItem, type TrippedAutomation } from '../lib/inbox.ts';
import { frozenPlansCountOf } from '../lib/trust.ts';
import type { ApprovalRow, FrozenPlanInboxItem, Overview, PlanRow, ProposalRow, TaskRow } from '../lib/types.ts';
import { ActionBar, CanWrite, ErrorBox, fmtTime, Json, Loadable, StateBadge } from './common.tsx';
import { go, useAction, useCache, useQuery } from './hooks.tsx';
import { IconInbox, IconLock, IconShieldAlert, IconShieldCheck, IconZap } from './Icons.tsx';
import { PlanTasks } from './Plans.tsx';
import { UnsandboxedProjectsStrip } from './ProjectTrust.tsx';
import { questionOfBossAsk, questionsOfResult } from '../lib/questions.ts';
import { QuestionForm } from './QuestionForm.tsx';

export interface InboxData {
  plans: PlanRow[];
  tasks: TaskRow[];
  proposals: ProposalRow[];
  frozenPlans?: FrozenPlanInboxItem[];
  automationsTripped: TrippedAutomation[];
}

export function Inbox(props: { overview: Overview }) {
  const cache = useCache();
  const inbox = useQuery<InboxData>('inbox', () => apiGet<InboxData>('/api/inbox'));
  const o = props.overview;
  const items = inbox.status === 'ok' ? buildInbox(inbox.data) : [];
  const countKind = (k: InboxItem['kind']) => items.filter((i) => i.kind === k).length;
  const approvals = inbox.status === 'ok' ? countKind('approval') : o.inboxCount.approvals;
  const frozenCount = inbox.status === 'ok' ? countKind('plan_frozen') : frozenPlansCountOf(o);
  const total = inbox.status === 'ok' ? items.length : o.inboxCount.total;
  const questions = countKind('question');
  const proposals = countKind('proposal');
  const planGates = countKind('plan_gate');
  const acceptances = countKind('acceptance');
  const securityHot = approvals + frozenCount;
  return (
    <div className="inbox">
      <div className="page-header">
        <div>
          <h2><IconInbox size={20} />收件箱</h2>
          <div className="page-sub">集中审批高危风控拦截、安全冻结核查解冻、Bot 结构化提问、新项目与新 Bot 提议与交付验收</div>
        </div>
      </div>
      <div className="kpi-grid">
        <div className="kpi-card accent">
          <span className="kpi-label"><IconInbox size={13} />待拍板总计</span>
          <span className="kpi-value">{total}</span>
          <span className="kpi-note">需要你决策的事项</span>
        </div>
        <div className={`kpi-card ${securityHot ? 'danger' : ''}`}>
          <span className="kpi-label">
            {securityHot ? <IconShieldAlert size={13} /> : <IconShieldCheck size={13} />}
            {frozenCount ? '高危拦截 / 安全冻结' : '高危风控拦截'}
          </span>
          <span className="kpi-value">{frozenCount ? securityHot : approvals}</span>
          <span className="kpi-note">
            {frozenCount
              ? `高危审批 ${approvals} · 安全冻结 ${frozenCount}`
              : approvals
                ? '已挂起等待人工放行'
                : '当前无高危挂起'}
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Bot 提问 / 提议</span>
          <span className="kpi-value">{questions + proposals}</span>
          <span className="kpi-note">提问 {questions} · 提议 {proposals}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">计划与交付验收</span>
          <span className="kpi-value">{planGates + acceptances}</span>
          <span className="kpi-note">Plan Gate {planGates} · 验收 {acceptances}</span>
        </div>
      </div>
      <UnsandboxedProjectsStrip overview={o} />
      <Loadable entry={inbox} label="收件箱" retry={() => cache.invalidate('inbox')} empty={(d) => buildInbox(d).length === 0} emptyText="没有需要你拍板的事。">
        {(d) => (
          <ul className="items">
            {buildInbox(d).map((item) => (
              <li key={item.key} className={`item kind-${item.kind}`} data-testid={`inbox-${item.kind}`} data-proposal-kind={item.proposal?.kind}>
                <InboxCard item={item} overview={props.overview} />
              </li>
            ))}
          </ul>
        )}
      </Loadable>
    </div>
  );
}

function InboxCard(props: { item: InboxItem; overview: Overview }) {
  const { item } = props;
  return (
    <>
      <div className="item-head">
        <span className={`kind kind-${item.kind}`}>
          {item.kind === 'approval' ? (
            <IconShieldAlert size={12} />
          ) : item.kind === 'plan_frozen' ? (
            <IconLock size={12} />
          ) : item.kind === 'automation' ? (
            <IconZap size={12} />
          ) : null}
          {KIND_LABEL[item.kind]}
        </span>
        <strong>{item.title}</strong>
        {item.frozen ? <StateBadge state={item.frozen.planState} /> : null}
        {item.plan ? <StateBadge state={item.plan.state} /> : null}
        {item.task ? <StateBadge state={item.task.state} /> : null}
        <span className="muted small">{fmtTime(item.at)}</span>
      </div>
      {item.frozen ? <FrozenPlanCard frozen={item.frozen} overview={props.overview} /> : null}
      {item.proposal ? <ProposalCard p={item.proposal} overview={props.overview} /> : null}
      {item.automation ? <TrippedAutomationCard {...item.automation} /> : null}
      {item.plan ? <PlanCard plan={item.plan} /> : null}
      {item.task ? <TaskCard task={item.task} /> : null}
    </>
  );
}

function FrozenPlanCard(props: { frozen: FrozenPlanInboxItem; overview: Overview }) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const f = props.frozen;
  const project = props.overview.projects.find((p) => p.id === f.projectId);
  const unfreeze = () => {
    void run(() => apiPost(`/api/plans/${encodeURIComponent(f.planId)}/unfreeze`, {}), ['inbox', 'overview', `plan:${f.planId}`]);
  };
  return (
    <div className="body">
      <div className="frozen-box">
        <div className="frozen-banner">
          <IconShieldAlert size={14} />
          <span>主仓事后核对发现异常变更 · 已阻断派发、合并与外部认领</span>
        </div>
        <div className="approval-meta">
          <span>
            项目{' '}
            <button type="button" className="link small" onClick={() => go({ view: 'project', id: f.projectId })}>
              {project?.name ?? f.projectId}
            </button>
          </span>
          <span>计划 ID <code>{f.planId.slice(0, 8)}</code></span>
        </div>
        <div className="pre frozen-reason" data-testid="frozen-reason">{f.frozenReason}</div>
        <div className="small muted frozen-hint">{f.hint}</div>
      </div>
      <div className="row">
        <button type="button" className="danger" data-testid="unfreeze-plan-btn" disabled={!canWrite || pending} onClick={unfreeze}>
          <IconShieldCheck size={14} />
          {pending ? '解冻中…' : '确认核查并解冻'}
        </button>
        <button type="button" className="link" onClick={() => go({ view: 'plan', id: f.planId })}>打开计划核查 →</button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

function ProposalCard(props: { p: ProposalRow; overview: Overview }) {
  const canWrite = useContext(CanWrite);
  const p = props.p;
  const payload = (p.payload ?? {}) as Record<string, unknown>;
  const [adapter, setAdapter] = useState(typeof payload.adapter === 'string' ? payload.adapter : '');
  const [model, setModel] = useState(typeof payload.model === 'string' ? payload.model : '');
  const [note, setNote] = useState('');
  const { run, pending, error } = useAction();
  const decide = (decision: 'approve' | 'reject') => {
    const overrides =
      p.kind === 'hire' && decision === 'approve'
        ? { ...(adapter && adapter !== payload.adapter ? { adapter } : {}), ...(model.trim() && model.trim() !== payload.model ? { model: model.trim() } : {}) }
        : {};
    const body = { decision, ...(note.trim() ? { note: note.trim() } : {}), ...(Object.keys(overrides).length ? { overrides } : {}) };
    void run(() => apiPost(`/api/proposals/${p.id}/decision`, body), ['inbox', 'overview', 'chat']);
  };
  return (
    <div className="body">
      <div className="small muted">由 {p.proposedBy} 提议</div>
      {p.kind === 'hire' ? (
        <dl className="kv">
          <dt>Bot</dt>
          <dd>{String(payload.name ?? '')}（{String(payload.employee_id ?? '')}）</dd>
          <dt>岗位</dt>
          <dd>{String(payload.role ?? '')}</dd>
        </dl>
      ) : (
        <dl className="kv">
          <dt>项目</dt>
          <dd>{String(payload.name ?? payload.project_id ?? '')}（{String(payload.project_id ?? '')}，{payload.workspace === 'external' ? `关联已有仓库 ${String(payload.repo ?? '')}` : '新建托管工作区'}）</dd>
          {payload.plan ? (
            <>
              <dt>首个计划</dt>
              <dd className="pre">{`${String((payload.plan as { title?: unknown }).title ?? '')}\n${String((payload.plan as { goal?: unknown }).goal ?? '')}`}</dd>
            </>
          ) : null}
          {payload.verify_cmd ? (
            <>
              <dt>验证命令</dt>
              <dd><code>{String(payload.verify_cmd)}</code></dd>
            </>
          ) : null}
        </dl>
      )}
      <div className="pre reason">{p.reason}</div>
      {p.kind === 'hire' ? (
        <div className="row small">
          <label>
            工具
            <select aria-label="工具" value={adapter} onChange={(e) => setAdapter(e.target.value)}>
              {[...new Set([adapter, ...props.overview.adapters.map((a) => a.type)])].filter(Boolean).map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
          </label>
          <label>
            模型
            <input aria-label="模型" value={model} onChange={(e) => setModel(e.target.value)} placeholder="默认" />
          </label>
        </div>
      ) : null}
      <input aria-label="批注" placeholder="批注（可选）" value={note} onChange={(e) => setNote(e.target.value)} maxLength={5000} />
      <div className="row">
        <button type="button" className="primary" disabled={!canWrite || pending} onClick={() => decide('approve')}>批准</button>
        <button type="button" className="danger" disabled={!canWrite || pending} onClick={() => decide('reject')}>拒绝</button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

function PlanCard(props: { plan: PlanRow }) {
  const plan = props.plan;
  return (
    <div className="body">
      {plan.state === 'PLAN_PENDING' || plan.state === 'READY_FOR_BOSS' ? <PlanTasks planId={plan.id} compact /> : null}
      <PlanActionBar plan={plan} />
      <button type="button" className="link" onClick={() => go({ view: 'plan', id: plan.id })}>打开计划 →</button>
    </div>
  );
}

/** 计划操作：主管 ask_boss 的问题用结构化答复表单（选项 / 自己写），其余操作照旧 */
export function PlanActionBar(props: { plan: PlanRow; onRequestMerge?: () => void; mergeLabel?: string; mergeTestId?: string }) {
  const plan = props.plan;
  const invalidate = ['inbox', 'overview', `plan:${plan.id}`, `merge-preview:${plan.id}`, `timeline:${plan.id}`, 'deliverables'];
  const questions = plan.state === 'AWAITING_BOSS' ? questionOfBossAsk(plan.bossQuestion) : [];
  const rawActions = planActions(plan.state).filter((a) => !(questions.length && a.event === 'BOSS_ANSWERED'));
  const hasMergeIntercept = Boolean(props.onRequestMerge && plan.state === 'READY_FOR_BOSS');
  const barActions = hasMergeIntercept ? rawActions.filter((a) => a.event !== 'BOSS_MERGE_CONFIRMED') : rawActions;
  const canWrite = useContext(CanWrite);
  return (
    <>
      {questions.length ? (
        <QuestionForm key={plan.updatedAt} questions={questions} asker="协调 Agent" submit={(body) => apiPost(`/api/plans/${plan.id}/events`, body)} invalidate={invalidate} />
      ) : null}
      {hasMergeIntercept ? (
        <div className="row" style={{ marginBottom: barActions.length ? 8 : 0 }}>
          <button
            type="button"
            className="primary"
            data-testid={props.mergeTestId ?? 'open-merge-confirm-btn'}
            disabled={!canWrite}
            onClick={props.onRequestMerge}
          >
            {props.mergeLabel ?? '确认合并'}
          </button>
        </div>
      ) : null}
      <ActionBar
        actions={barActions}
        submit={(p) => apiPost(`/api/plans/${plan.id}/events`, { type: p.event, ...rest(p) })}
        invalidate={invalidate}
      />
    </>
  );
}

function rest(p: { note?: string; saveToKb?: boolean; kbScope?: 'project' | 'company' }) {
  return { ...(p.note ? { note: p.note } : {}), ...(p.saveToKb !== undefined ? { saveToKb: p.saveToKb, kbScope: p.kbScope } : {}) };
}

interface TaskDetail {
  task: TaskRow;
  pendingApproval: ApprovalRow | null;
}

function TaskCard(props: { task: TaskRow }) {
  const t = props.task;
  const cache = useCache();
  const needsDetail = t.state === 'APPROVAL_PENDING';
  return (
    <div className="body">
      {needsDetail ? <ApprovalDetail taskId={t.id} /> : null}
      {/* NEEDS_INPUT 的问题由 TaskActionBar 里的答复表单展示 */}
      <TaskActionBar task={t} onDone={() => cache.invalidate(`task:${t.id}`)} />
      <button type="button" className="link" onClick={() => go({ view: 'plan', id: t.planId, task: t.id })}>查看任务详情 →</button>
    </div>
  );
}

export function ApprovalDetail(props: { taskId: string }) {
  const cache = useCache();
  const detail = useQuery<TaskDetail>(`task:${props.taskId}`, () => apiGet<TaskDetail>(`/api/tasks/${props.taskId}`));
  return (
    <Loadable entry={detail} label="审批详情" retry={() => cache.invalidate(`task:${props.taskId}`)} empty={(d) => !d.pendingApproval} emptyText="审批请求已失效">
      {(d) => {
        const a = d.pendingApproval as ApprovalRow;
        return (
          <div className="approval">
            <div className="approval-banner">
              <IconShieldAlert size={14} />
              <span>零信任风控已拦截高危动作 · 等待人工审批放行</span>
            </div>
            <div className="approval-meta">
              <span>工具 <code>{a.toolName}</code></span>
              <span>规则 <code>{a.riskRule}</code></span>
              <span>{fmtTime(a.createdAt)} 提出</span>
            </div>
            <div className="pre approval-reason">{a.reason}</div>
            <Json value={a.input} />
          </div>
        );
      }}
    </Loadable>
  );
}

/** 任务操作：直派任务的验收走 /review，其余走 /events */
export function TaskActionBar(props: { task: TaskRow; onDone?: () => void }) {
  const t = props.task;
  const invalidate = ['inbox', 'overview', `task:${t.id}`, `plan:${t.planId}`];
  if (t.state === 'REVIEWING' && t.ctx.reviewer === 'boss') {
    // 有代码改动时先看改动，验收只在审阅页进行
    const hasDiff = Boolean(t.diffFiles?.length || t.diffStat);
    return (
      <ActionBar
        {...(hasDiff
          ? {
              lead: (
                <button type="button" className="primary" data-testid="open-review" onClick={() => go({ view: 'review', id: t.id })}>
                  审阅改动
                </button>
              ),
            }
          : {})}
        actions={[
          ...(hasDiff ? [] : [{ event: 'approve', label: '验收通过', primary: true }]),
          { event: 'request_changes', label: '要求修改', note: 'required' },
          ...taskActions(t.state, t.ctx.reviewer),
        ]}
        submit={(p) =>
          p.event === 'BOSS_CANCEL'
            ? apiPost(`/api/tasks/${t.id}/events`, { type: p.event, ...rest(p) })
            : apiPost(`/api/tasks/${t.id}/review`, { decision: p.event, feedback: p.note ?? '' })
        }
        invalidate={invalidate}
        {...(props.onDone ? { onDone: props.onDone } : {})}
      />
    );
  }
  // 员工提问：结构化答复表单（选项按钮 / 员工推荐 / 自己写）替代自由文本的「回答」按钮
  const questions = t.state === 'NEEDS_INPUT' ? questionsOfResult(t.result) : [];
  return (
    <>
      {questions.length ? (
        <QuestionForm
          key={t.updatedAt}
          questions={questions}
          asker="Bot"
          submit={(body) => apiPost(`/api/tasks/${t.id}/events`, body)}
          invalidate={invalidate}
          {...(props.onDone ? { onDone: props.onDone } : {})}
        />
      ) : null}
      <ActionBar
        actions={taskActions(t.state, t.ctx.reviewer).filter((a) => !(questions.length && a.event === 'BOSS_ANSWERED'))}
        submit={(p) => apiPost(`/api/tasks/${t.id}/events`, { type: p.event, ...rest(p) })}
        invalidate={invalidate}
        {...(props.onDone ? { onDone: props.onDone } : {})}
      />
    </>
  );
}

export { rest as eventExtras };
