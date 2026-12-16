/**
 * Task FSM（工单级状态机）—— 对应 RFC v1.0 §4.2（含三审补充规则）。
 * 修改本表须同步更新 RFC 与 `samples/fsm-golden/task/` 回归用例（AGENTS.md §3.4-2）。
 */
import { assertUniqueRuleIds, step, type Rule, type Snapshot, type StepResult } from './engine.ts';
import type { Reviewer } from './plan-fsm.ts';

export const TASK_STATES = [
  'PENDING',
  'QUEUED',
  'RUNNING',
  'APPROVAL_PENDING',
  'NEEDS_INPUT',
  'BLOCKED',
  'RATE_LIMITED',
  'TIMED_OUT',
  'FAILED',
  'INTERRUPTED',
  'VERIFYING',
  'REVIEWING',
  'MERGE_CONFLICT',
  'STALE',
  'COMPLETED',
  'CANCELLED',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** 终态只有 COMPLETED / CANCELLED；其余失败类状态默认为“待裁决态”（仅过夜模式由 Daemon 受控触发 AUTO_RESUME，不消耗 reworkCount） */
export const TASK_TERMINAL_STATES: readonly TaskState[] = ['COMPLETED', 'CANCELLED'];

/** 单任务打回 / 重做上限（RFC §4.4，含 Verify 自修 + 审查打回 + 冲突返工） */
export const MAX_REWORK = 3;

export interface TaskCtx {
  readonly reviewer: Reviewer;
  /** 已发生的重做次数 */
  readonly reworkCount: number;
}

export type TaskEvent =
  | { type: 'DEPS_MERGED' }
  | { type: 'SLOT_ACQUIRED' }
  | { type: 'RISK_ASK_BOSS' }
  | { type: 'APPROVAL_ALLOWED' }
  | { type: 'APPROVAL_DENIED' }
  | { type: 'APPROVAL_WAIT_EXPIRED' }
  | { type: 'BOSS_INTERRUPT' }
  | { type: 'RESULT_NEEDS_INPUT' }
  | { type: 'BOSS_ANSWERED' }
  /** 主管带依据代答（task_answer，公司模型修订 §7.3）；只适用于主管统筹的任务 */
  | { type: 'MANAGER_ANSWERED' }
  | { type: 'RESULT_BLOCKED' }
  | { type: 'RATE_LIMIT_HIT' }
  | { type: 'WALL_CLOCK_TIMEOUT' }
  | { type: 'PROCESS_FAILED' }
  | { type: 'ORPHAN_DETECTED' }
  | { type: 'RESULT_COMPLETED' }
  | { type: 'VERIFY_FAILED' }
  | { type: 'VERIFY_PASSED' }
  | { type: 'REVIEW_APPROVED_MERGED' }
  | { type: 'REVIEW_APPROVED_CONFLICT' }
  | { type: 'REVIEW_CHANGES_REQUESTED' }
  | { type: 'REVIEW_ESCALATED' }
  | { type: 'CONFLICT_REWORK' }
  | { type: 'CONFLICT_RESOLVED_BY_BOSS' }
  | { type: 'UPSTREAM_REWORKED' }
  | { type: 'STALE_REDO' }
  | { type: 'RETRY' }
  /** 过夜续航自动续跑（ADR-0001 / M1）：不消耗 reworkCount，由 Daemon 分离计数与过夜截止时间护栏约束 */
  | { type: 'AUTO_RESUME' }
  | { type: 'SKIP' }
  | { type: 'BOSS_CANCEL' };

export type TaskEffect =
  | 'CREATE_WORKTREE_FROM_INTEGRATION'
  | 'SNAPSHOT_EMPLOYEE'
  | 'START_TURN'
  | 'RESUME_TURN'
  | 'PAUSE_WALL_CLOCK'
  | 'RESUME_WALL_CLOCK'
  | 'PUSH_APPROVAL_CARD'
  | 'RETURN_ALLOW'
  | 'RETURN_DENY'
  | 'RETURN_DENY_WITH_TIMEOUT_HINT'
  | 'KILL_PROCESS_GROUP'
  | 'RECORD_BOSS_OVERRIDE'
  | 'RELEASE_SLOT'
  | 'PUSH_QUESTION_CARD'
  | 'INJECT_NOTE'
  | 'WAKE_MANAGER'
  | 'PUSH_REVIEW_CARD'
  | 'NOTIFY_BOSS'
  | 'INCREMENT_ADAPTER_FAILURES'
  | 'RUN_VERIFY_IN_SANDBOX'
  | 'COLLECT_DIFF_STAT'
  | 'INJECT_VERIFY_ERRORS'
  | 'BUILD_TASK_RESULT'
  | 'MERGE_INTO_INTEGRATION'
  | 'MARK_DOWNSTREAM_STALE'
  | 'ABORT_MERGE'
  | 'INJECT_REVIEW_FEEDBACK'
  | 'REBASE_ON_INTEGRATION'
  | 'VERIFY_NO_CONFLICT_MARKERS';

type TaskRule = Rule<TaskState, TaskEvent, TaskCtx, TaskEffect>;

const underLimit = (c: TaskCtx): boolean => c.reworkCount < MAX_REWORK;
const atLimit = (c: TaskCtx): boolean => c.reworkCount >= MAX_REWORK;
const bumpRework = (c: TaskCtx): TaskCtx => ({ ...c, reworkCount: c.reworkCount + 1 });
/** 唤醒审核人：主管统筹唤醒主管；直派任务推老板验收卡（RFC §4.2 补充规则） */
const wakeReviewer = (c: TaskCtx): readonly TaskEffect[] => (c.reviewer === 'manager' ? ['WAKE_MANAGER'] : ['PUSH_REVIEW_CARD']);

/** 已开工（已切 Worktree）且未终结的状态：上游返工时会被标记为 STALE */
const STARTED_NON_TERMINAL: readonly TaskState[] = [
  'QUEUED',
  'RUNNING',
  'APPROVAL_PENDING',
  'NEEDS_INPUT',
  'BLOCKED',
  'RATE_LIMITED',
  'TIMED_OUT',
  'FAILED',
  'INTERRUPTED',
  'VERIFYING',
  'REVIEWING',
  'MERGE_CONFLICT',
];

const ALL_NON_TERMINAL: readonly TaskState[] = TASK_STATES.filter((s) => !TASK_TERMINAL_STATES.includes(s));

export const TASK_RULES: readonly TaskRule[] = [
  {
    id: 'task.pending.deps_merged',
    from: ['PENDING'],
    event: 'DEPS_MERGED',
    to: 'QUEUED',
    effects: ['CREATE_WORKTREE_FROM_INTEGRATION'],
  },
  {
    id: 'task.queued.slot_acquired',
    from: ['QUEUED'],
    event: 'SLOT_ACQUIRED',
    to: 'RUNNING',
    effects: ['SNAPSHOT_EMPLOYEE', 'START_TURN'],
  },
  {
    id: 'task.running.risk_ask_boss',
    from: ['RUNNING'],
    event: 'RISK_ASK_BOSS',
    to: 'APPROVAL_PENDING',
    effects: ['PAUSE_WALL_CLOCK', 'PUSH_APPROVAL_CARD'],
  },
  {
    id: 'task.approval.allowed',
    from: ['APPROVAL_PENDING'],
    event: 'APPROVAL_ALLOWED',
    to: 'RUNNING',
    effects: ['RETURN_ALLOW', 'RESUME_WALL_CLOCK'],
  },
  {
    id: 'task.approval.denied',
    from: ['APPROVAL_PENDING'],
    event: 'APPROVAL_DENIED',
    to: 'RUNNING',
    effects: ['RETURN_DENY', 'RESUME_WALL_CLOCK'],
  },
  {
    id: 'task.approval.wait_expired',
    from: ['APPROVAL_PENDING'],
    event: 'APPROVAL_WAIT_EXPIRED',
    to: 'RUNNING',
    effects: ['RETURN_DENY_WITH_TIMEOUT_HINT', 'RESUME_WALL_CLOCK'],
  },
  {
    id: 'task.running.boss_interrupt',
    from: ['RUNNING'],
    event: 'BOSS_INTERRUPT',
    to: 'QUEUED',
    effects: ['KILL_PROCESS_GROUP', 'RECORD_BOSS_OVERRIDE', 'RELEASE_SLOT'],
  },
  {
    id: 'task.running.needs_input',
    from: ['RUNNING'],
    event: 'RESULT_NEEDS_INPUT',
    to: 'NEEDS_INPUT',
    // 升级链（公司模型修订 §7.3）：主管统筹的任务先唤醒主管查知识库代答，答不了再由 Daemon 升级给老板；直派任务直接问老板
    effects: (c) => ['RELEASE_SLOT', ...(c.reviewer === 'manager' ? (['WAKE_MANAGER'] as const) : (['PUSH_QUESTION_CARD'] as const))],
  },
  {
    id: 'task.needs_input.answered',
    from: ['NEEDS_INPUT'],
    event: 'BOSS_ANSWERED',
    to: 'QUEUED',
    effects: ['INJECT_NOTE'],
  },
  {
    id: 'task.needs_input.manager_answered',
    from: ['NEEDS_INPUT'],
    event: 'MANAGER_ANSWERED',
    guard: (c) => c.reviewer === 'manager',
    to: 'QUEUED',
    effects: ['INJECT_NOTE'],
  },
  {
    id: 'task.running.blocked',
    from: ['RUNNING'],
    event: 'RESULT_BLOCKED',
    to: 'BLOCKED',
    effects: (c) => ['RELEASE_SLOT', ...wakeReviewer(c)],
  },
  {
    id: 'task.running.rate_limited',
    from: ['RUNNING'],
    event: 'RATE_LIMIT_HIT',
    to: 'RATE_LIMITED',
    effects: ['RELEASE_SLOT', 'NOTIFY_BOSS'],
  },
  {
    id: 'task.running.timeout',
    from: ['RUNNING'],
    event: 'WALL_CLOCK_TIMEOUT',
    to: 'TIMED_OUT',
    effects: (c) => ['KILL_PROCESS_GROUP', 'RELEASE_SLOT', 'NOTIFY_BOSS', ...(c.reviewer === 'manager' ? (['WAKE_MANAGER'] as const) : [])],
  },
  {
    id: 'task.running.process_failed',
    from: ['RUNNING'],
    event: 'PROCESS_FAILED',
    to: 'FAILED',
    effects: ['RELEASE_SLOT', 'INCREMENT_ADAPTER_FAILURES', 'NOTIFY_BOSS'],
  },
  {
    id: 'task.orphan_detected',
    from: ['RUNNING', 'VERIFYING'],
    event: 'ORPHAN_DETECTED',
    to: 'INTERRUPTED',
    effects: ['NOTIFY_BOSS'],
  },
  {
    id: 'task.running.completed',
    from: ['RUNNING'],
    event: 'RESULT_COMPLETED',
    to: 'VERIFYING',
    effects: ['RELEASE_SLOT', 'RUN_VERIFY_IN_SANDBOX', 'COLLECT_DIFF_STAT'],
  },
  {
    id: 'task.verifying.failed_retry',
    from: ['VERIFYING'],
    event: 'VERIFY_FAILED',
    guard: underLimit,
    to: 'QUEUED',
    update: bumpRework,
    effects: ['INJECT_VERIFY_ERRORS'],
  },
  {
    id: 'task.verifying.failed_exhausted',
    from: ['VERIFYING'],
    event: 'VERIFY_FAILED',
    guard: atLimit,
    to: 'FAILED',
    effects: (c) => ['NOTIFY_BOSS', ...wakeReviewer(c)],
  },
  {
    id: 'task.verifying.passed',
    from: ['VERIFYING'],
    event: 'VERIFY_PASSED',
    to: 'REVIEWING',
    effects: (c) => ['BUILD_TASK_RESULT', ...wakeReviewer(c)],
  },
  {
    id: 'task.reviewing.approved_merged',
    from: ['REVIEWING'],
    event: 'REVIEW_APPROVED_MERGED',
    to: 'COMPLETED',
    effects: ['MERGE_INTO_INTEGRATION'],
  },
  {
    id: 'task.reviewing.approved_conflict',
    from: ['REVIEWING'],
    event: 'REVIEW_APPROVED_CONFLICT',
    to: 'MERGE_CONFLICT',
    effects: ['ABORT_MERGE', 'NOTIFY_BOSS'],
  },
  {
    id: 'task.merge_conflict.rework',
    from: ['MERGE_CONFLICT'],
    event: 'CONFLICT_REWORK',
    guard: underLimit,
    to: 'QUEUED',
    update: bumpRework,
    effects: ['REBASE_ON_INTEGRATION'],
  },
  {
    id: 'task.merge_conflict.rework_exhausted',
    from: ['MERGE_CONFLICT'],
    event: 'CONFLICT_REWORK',
    guard: atLimit,
    to: 'BLOCKED',
    effects: ['NOTIFY_BOSS'],
  },
  {
    id: 'task.merge_conflict.resolved_by_boss',
    from: ['MERGE_CONFLICT'],
    event: 'CONFLICT_RESOLVED_BY_BOSS',
    to: 'COMPLETED',
    effects: ['VERIFY_NO_CONFLICT_MARKERS'],
  },
  {
    id: 'task.reviewing.changes_requested',
    from: ['REVIEWING'],
    event: 'REVIEW_CHANGES_REQUESTED',
    guard: underLimit,
    to: 'QUEUED',
    update: bumpRework,
    effects: ['INJECT_REVIEW_FEEDBACK', 'MARK_DOWNSTREAM_STALE'],
  },
  {
    id: 'task.reviewing.changes_exhausted',
    from: ['REVIEWING'],
    event: 'REVIEW_CHANGES_REQUESTED',
    guard: atLimit,
    to: 'BLOCKED',
    effects: ['NOTIFY_BOSS'],
  },
  {
    id: 'task.reviewing.escalated',
    from: ['REVIEWING'],
    event: 'REVIEW_ESCALATED',
    to: 'BLOCKED',
    effects: ['NOTIFY_BOSS'],
  },
  {
    id: 'task.upstream_reworked',
    from: STARTED_NON_TERMINAL,
    event: 'UPSTREAM_REWORKED',
    to: 'STALE',
    effects: (c) => ['KILL_PROCESS_GROUP', 'RELEASE_SLOT', ...wakeReviewer(c)],
  },
  {
    id: 'task.stale.redo',
    from: ['STALE'],
    event: 'STALE_REDO',
    to: 'QUEUED',
    effects: ['REBASE_ON_INTEGRATION'],
  },
  {
    id: 'task.blocked.retry',
    from: ['BLOCKED'],
    event: 'RETRY',
    to: 'QUEUED',
    effects: ['INJECT_NOTE'],
  },
  {
    id: 'task.rate_limited.retry',
    from: ['RATE_LIMITED'],
    event: 'RETRY',
    to: 'QUEUED',
    effects: ['SNAPSHOT_EMPLOYEE', 'INJECT_NOTE'],
  },
  {
    /** 老板手动重试不受上限阻拦（上限只约束自动重试），但计入重做次数（RFC §4.2） */
    id: 'task.failed_like.retry',
    from: ['TIMED_OUT', 'FAILED', 'INTERRUPTED'],
    event: 'RETRY',
    to: 'QUEUED',
    update: bumpRework,
    effects: ['RESUME_TURN'],
  },
  {
    /** 过夜限流自动续跑（不消耗 reworkCount，RFC §4.2 M1 增量） */
    id: 'task.rate_limited.auto_resume',
    from: ['RATE_LIMITED'],
    event: 'AUTO_RESUME',
    to: 'QUEUED',
    effects: ['RESUME_TURN'],
  },
  {
    /** 过夜崩溃中断自动续跑（不消耗 reworkCount） */
    id: 'task.interrupted.auto_resume',
    from: ['INTERRUPTED'],
    event: 'AUTO_RESUME',
    to: 'QUEUED',
    effects: ['RESUME_TURN'],
  },
  {
    /** 过夜墙钟超时自动续跑（不消耗 reworkCount，受 Daemon crash_resume 上限约束） */
    id: 'task.timed_out.auto_resume',
    from: ['TIMED_OUT'],
    event: 'AUTO_RESUME',
    to: 'QUEUED',
    effects: ['RESUME_TURN'],
  },
  {
    /** 过夜非致命失败自动续跑（不消耗 reworkCount，账单类致命错误不得触发） */
    id: 'task.failed.auto_resume',
    from: ['FAILED'],
    event: 'AUTO_RESUME',
    to: 'QUEUED',
    effects: ['RESUME_TURN'],
  },
  {
    /** VERIFYING 阶段崩溃重启后仅重跑沙箱验证，不重跑员工 */
    id: 'task.verifying.auto_resume',
    from: ['VERIFYING'],
    event: 'AUTO_RESUME',
    to: 'VERIFYING',
    effects: ['RUN_VERIFY_IN_SANDBOX'],
  },
  {
    id: 'task.skip',
    from: ['BLOCKED', 'STALE'],
    event: 'SKIP',
    to: 'CANCELLED',
    effects: ['NOTIFY_BOSS'],
  },
  {
    id: 'task.boss_cancel',
    from: ALL_NON_TERMINAL,
    event: 'BOSS_CANCEL',
    to: 'CANCELLED',
    effects: ['KILL_PROCESS_GROUP', 'RELEASE_SLOT'],
  },
];
assertUniqueRuleIds(TASK_RULES);

export type TaskSnapshot = Snapshot<TaskState, TaskCtx>;

export function initialTask(reviewer: Reviewer): TaskSnapshot {
  return { state: 'PENDING', ctx: { reviewer, reworkCount: 0 } };
}

export function stepTask(snapshot: TaskSnapshot, event: TaskEvent): StepResult<TaskState, TaskCtx, TaskEffect> {
  return step(TASK_RULES, snapshot, event);
}
