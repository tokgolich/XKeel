/**
 * Plan FSM（计划级状态机）—— 对应 RFC v1.0 §4.1。
 * 修改本表须同步更新 RFC 与 `samples/fsm-golden/plan/` 回归用例（AGENTS.md §3.4-2）。
 */
import { assertUniqueRuleIds, step, type Rule, type Snapshot, type StepResult } from './engine.ts';

export const PLAN_STATES = [
  'CREATED',
  'PLANNING',
  'PLAN_PENDING',
  'AWAITING_BOSS',
  'EXECUTING',
  'READY_FOR_BOSS',
  'MERGED',
  'CANCELLED',
  'FAILED',
] as const;
export type PlanState = (typeof PLAN_STATES)[number];

export const PLAN_TERMINAL_STATES: readonly PlanState[] = ['MERGED', 'CANCELLED', 'FAILED'];

export type Reviewer = 'manager' | 'boss';

export interface PlanCtx {
  /** 主管统筹 = manager；老板单兵直派 = boss（RFC §4.2 补充规则） */
  readonly reviewer: Reviewer;
  /** 进入 AWAITING_BOSS 前所处阶段，老板答复后据此恢复 */
  readonly suspendedFrom: 'PLANNING' | 'EXECUTING' | null;
}

export type PlanEvent =
  | { type: 'BOSS_REQUEST' }
  | { type: 'BOSS_DIRECT_DISPATCH' }
  | { type: 'PLAN_PROPOSED' }
  | { type: 'ASK_BOSS' }
  | { type: 'WAKE_LIMIT_REACHED' }
  | { type: 'MANAGER_FAILED' }
  | { type: 'PLAN_APPROVED' }
  | { type: 'REPLAN_REQUESTED' }
  | { type: 'BOSS_CANCEL' }
  | { type: 'BOSS_ANSWERED' }
  /** 全部子任务进入终态（COMPLETED / CANCELLED）；completedCount 为其中 COMPLETED 数 */
  | { type: 'ALL_TASKS_TERMINAL'; completedCount: number }
  | { type: 'MANAGER_SUMMARY_DONE' }
  | { type: 'BOSS_ABANDON' }
  | { type: 'BOSS_MERGE_CONFIRMED' }
  | { type: 'BOSS_SENT_BACK' };

export type PlanEffect =
  | 'ACQUIRE_PLAN_LOCK_AND_WAKE_MANAGER'
  | 'CREATE_INTEGRATION_BRANCH'
  | 'ENQUEUE_READY_TASKS'
  | 'PUSH_PLAN_GATE_CARD'
  | 'PUSH_BOSS_QUESTION_CARD'
  | 'RELEASE_MANAGER_SLOT'
  | 'PAUSE_AUTO_DISPATCH'
  | 'RECORD_BOSS_OVERRIDE'
  | 'WAKE_MANAGER_FOR_SUMMARY'
  | 'PUSH_FINAL_MERGE_CARD'
  | 'KILL_ACTIVE_TASKS'
  | 'ARCHIVE_AND_NOTIFY_BOSS'
  | 'MERGE_INTEGRATION_INTO_TARGET'
  | 'CLEANUP_CLEAN_WORKTREES';

type PlanRule = Rule<PlanState, PlanEvent, PlanCtx, PlanEffect>;

export const PLAN_RULES: readonly PlanRule[] = [
  {
    id: 'plan.created.boss_request',
    from: ['CREATED'],
    event: 'BOSS_REQUEST',
    to: 'PLANNING',
    update: (c) => ({ ...c, reviewer: 'manager' }),
    effects: ['ACQUIRE_PLAN_LOCK_AND_WAKE_MANAGER'],
  },
  {
    id: 'plan.created.direct_dispatch',
    from: ['CREATED'],
    event: 'BOSS_DIRECT_DISPATCH',
    to: 'EXECUTING',
    update: (c) => ({ ...c, reviewer: 'boss' }),
    effects: ['CREATE_INTEGRATION_BRANCH', 'ENQUEUE_READY_TASKS'],
  },
  {
    id: 'plan.planning.proposed',
    from: ['PLANNING'],
    event: 'PLAN_PROPOSED',
    to: 'PLAN_PENDING',
    effects: ['PUSH_PLAN_GATE_CARD', 'RELEASE_MANAGER_SLOT'],
  },
  {
    id: 'plan.planning.ask_boss',
    from: ['PLANNING'],
    event: 'ASK_BOSS',
    to: 'AWAITING_BOSS',
    update: (c) => ({ ...c, suspendedFrom: 'PLANNING' }),
    effects: ['PUSH_BOSS_QUESTION_CARD', 'RELEASE_MANAGER_SLOT'],
  },
  {
    id: 'plan.planning.manager_failed',
    from: ['PLANNING'],
    event: 'MANAGER_FAILED',
    to: 'FAILED',
    effects: ['ARCHIVE_AND_NOTIFY_BOSS'],
  },
  {
    id: 'plan.pending.approved',
    from: ['PLAN_PENDING'],
    event: 'PLAN_APPROVED',
    to: 'EXECUTING',
    effects: ['CREATE_INTEGRATION_BRANCH', 'ENQUEUE_READY_TASKS'],
  },
  {
    id: 'plan.pending.replan',
    from: ['PLAN_PENDING'],
    event: 'REPLAN_REQUESTED',
    to: 'PLANNING',
    effects: ['RECORD_BOSS_OVERRIDE', 'ACQUIRE_PLAN_LOCK_AND_WAKE_MANAGER'],
  },
  {
    id: 'plan.pending.cancel',
    from: ['PLAN_PENDING'],
    event: 'BOSS_CANCEL',
    to: 'CANCELLED',
    effects: ['ARCHIVE_AND_NOTIFY_BOSS'],
  },
  {
    id: 'plan.awaiting.answered',
    from: ['AWAITING_BOSS'],
    event: 'BOSS_ANSWERED',
    to: (c) => c.suspendedFrom ?? 'PLANNING',
    update: (c) => ({ ...c, suspendedFrom: null }),
    effects: ['RECORD_BOSS_OVERRIDE', 'ACQUIRE_PLAN_LOCK_AND_WAKE_MANAGER'],
  },
  {
    id: 'plan.executing.ask_boss',
    from: ['EXECUTING'],
    event: 'ASK_BOSS',
    to: 'AWAITING_BOSS',
    update: (c) => ({ ...c, suspendedFrom: 'EXECUTING' }),
    effects: ['PAUSE_AUTO_DISPATCH', 'PUSH_BOSS_QUESTION_CARD', 'RELEASE_MANAGER_SLOT'],
  },
  {
    id: 'plan.executing.wake_limit',
    from: ['EXECUTING'],
    event: 'WAKE_LIMIT_REACHED',
    to: 'AWAITING_BOSS',
    update: (c) => ({ ...c, suspendedFrom: 'EXECUTING' }),
    effects: ['PAUSE_AUTO_DISPATCH', 'PUSH_BOSS_QUESTION_CARD'],
  },
  {
    id: 'plan.executing.all_terminal_none_completed',
    from: ['EXECUTING'],
    event: 'ALL_TASKS_TERMINAL',
    guard: (_c, e) => e.type === 'ALL_TASKS_TERMINAL' && e.completedCount === 0,
    to: 'FAILED',
    effects: ['ARCHIVE_AND_NOTIFY_BOSS'],
  },
  {
    id: 'plan.executing.all_terminal_boss_reviewer',
    from: ['EXECUTING'],
    event: 'ALL_TASKS_TERMINAL',
    guard: (c) => c.reviewer === 'boss',
    to: 'READY_FOR_BOSS',
    effects: ['PUSH_FINAL_MERGE_CARD'],
  },
  {
    id: 'plan.executing.all_terminal_need_summary',
    from: ['EXECUTING'],
    event: 'ALL_TASKS_TERMINAL',
    guard: (c) => c.reviewer === 'manager',
    to: 'EXECUTING',
    effects: ['WAKE_MANAGER_FOR_SUMMARY'],
  },
  {
    id: 'plan.executing.summary_done',
    from: ['EXECUTING'],
    event: 'MANAGER_SUMMARY_DONE',
    guard: (c) => c.reviewer === 'manager',
    to: 'READY_FOR_BOSS',
    effects: ['PUSH_FINAL_MERGE_CARD', 'RELEASE_MANAGER_SLOT'],
  },
  {
    id: 'plan.executing.cancel',
    from: ['EXECUTING'],
    event: 'BOSS_CANCEL',
    to: 'CANCELLED',
    effects: ['KILL_ACTIVE_TASKS', 'ARCHIVE_AND_NOTIFY_BOSS'],
  },
  {
    id: 'plan.executing.abandon',
    from: ['EXECUTING'],
    event: 'BOSS_ABANDON',
    to: 'FAILED',
    effects: ['KILL_ACTIVE_TASKS', 'ARCHIVE_AND_NOTIFY_BOSS'],
  },
  {
    id: 'plan.ready.merge_confirmed',
    from: ['READY_FOR_BOSS'],
    event: 'BOSS_MERGE_CONFIRMED',
    to: 'MERGED',
    effects: ['MERGE_INTEGRATION_INTO_TARGET', 'CLEANUP_CLEAN_WORKTREES'],
  },
  {
    id: 'plan.ready.sent_back',
    from: ['READY_FOR_BOSS'],
    event: 'BOSS_SENT_BACK',
    to: 'EXECUTING',
    effects: (c) =>
      c.reviewer === 'manager' ? ['RECORD_BOSS_OVERRIDE', 'ACQUIRE_PLAN_LOCK_AND_WAKE_MANAGER'] : ['RECORD_BOSS_OVERRIDE'],
  },
];
assertUniqueRuleIds(PLAN_RULES);

export type PlanSnapshot = Snapshot<PlanState, PlanCtx>;

export function initialPlan(): PlanSnapshot {
  return { state: 'CREATED', ctx: { reviewer: 'manager', suspendedFrom: null } };
}

export function stepPlan(snapshot: PlanSnapshot, event: PlanEvent): StepResult<PlanState, PlanCtx, PlanEffect> {
  return step(PLAN_RULES, snapshot, event);
}
