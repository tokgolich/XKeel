/**
 * 工作流服务：把 core 的 Plan / Task FSM 接到运行态存储上。
 * 每次转移 = 读快照 → 纯函数计算 → 带乐观锁写回 + 追加事件（同一事务）。
 * 副作用（effects）随事件落盘，并返回给调度器（runtime/orchestrator.ts）执行。
 */
import { randomUUID } from 'node:crypto';

import {
  IllegalTransitionError,
  initialPlan,
  initialTask,
  stepPlan,
  stepTask,
  type ExecutionMode,
  type InputTrust,
  type PlanEffect,
  type PlanEvent,
  type TaskEffect,
  type TaskEvent,
} from '@xkeel/core';

import type { PlanRow, Store, TaskRow } from '../db/store.ts';

export class NotFoundError extends Error {
  constructor(entity: string, id: string) {
    super(`${entity} ${id} 不存在`);
    this.name = 'NotFoundError';
  }
}

export { IllegalTransitionError };

/** 允许由老板通过 HTTP 直接触发的事件；系统事件（如 PLAN_PROPOSED、VERIFY_PASSED）只能由内部服务产生 */
export const BOSS_PLAN_EVENTS = [
  'BOSS_REQUEST',
  'BOSS_DIRECT_DISPATCH',
  'PLAN_APPROVED',
  'REPLAN_REQUESTED',
  'BOSS_CANCEL',
  'BOSS_ANSWERED',
  'BOSS_ABANDON',
  'BOSS_MERGE_CONFIRMED',
  'BOSS_SENT_BACK',
] as const satisfies readonly PlanEvent['type'][];

export const BOSS_TASK_EVENTS = [
  'APPROVAL_ALLOWED',
  'APPROVAL_DENIED',
  'BOSS_INTERRUPT',
  'BOSS_ANSWERED',
  'CONFLICT_REWORK',
  'CONFLICT_RESOLVED_BY_BOSS',
  'STALE_REDO',
  'RETRY',
  'SKIP',
  'BOSS_CANCEL',
] as const satisfies readonly TaskEvent['type'][];

export type BossInboxItemKind = 'approval' | 'plan_frozen' | 'question' | 'plan_gate' | 'acceptance' | 'other';

/** 收件箱待办优先级（数值越小越靠前）：高危审批 → 安全冻结计划 → 提问 → 计划审批 → 验收合并 → 其他 */
export const INBOX_PRIORITY: Readonly<Record<BossInboxItemKind, number>> = {
  approval: 0,
  plan_frozen: 1,
  question: 2,
  plan_gate: 3,
  acceptance: 4,
  other: 5,
};

export interface FrozenPlanInboxItem {
  readonly kind: 'plan_frozen';
  readonly priority: number;
  readonly planId: string;
  readonly projectId: string;
  readonly planTitle: string;
  readonly planState: PlanRow['state'];
  readonly frozenReason: string;
  readonly title: string;
  readonly hint: string;
  readonly updatedAt: string;
}

export interface BossInboxItem {
  readonly key: string;
  readonly kind: BossInboxItemKind;
  readonly priority: number;
  readonly title: string;
  readonly hint?: string;
  readonly at: string;
  readonly planId?: string;
  readonly taskId?: string;
  readonly frozenReason?: string;
  readonly plan?: PlanRow;
  readonly task?: TaskRow;
}

export interface BossInbox {
  readonly plans: PlanRow[];
  readonly tasks: TaskRow[];
  /** 已冻结计划的高优先级待办条目（frozenReason !== null），供控制台与 CLI 显式提示老板核查并解冻 */
  readonly frozenPlans: FrozenPlanInboxItem[];
  /** 按优先级统一排序的老板收件箱条目 */
  readonly items: BossInboxItem[];
}

const PLAN_INBOX_STATES = new Set<PlanRow['state']>(['PLAN_PENDING', 'AWAITING_BOSS', 'READY_FOR_BOSS']);
const TASK_INBOX_STATES = new Set<TaskRow['state']>([
  'APPROVAL_PENDING',
  'NEEDS_INPUT',
  'BLOCKED',
  'RATE_LIMITED',
  'TIMED_OUT',
  'FAILED',
  'INTERRUPTED',
  'MERGE_CONFLICT',
  'STALE',
]);
const FROZEN_PLAN_HINT = '检测到主仓关键配置、钩子或受保护分支异常变更，已阻断派发、合并与外部认领；请核查原因后在控制台手动解冻。';

/**
 * 聚合老板收件箱（纯函数）：
 * - 严格保持既有 plans / tasks 筛选口径与顺序（不将 EXECUTING 等非审批态的冻结计划混入 plans，保证旧 UI 100% 兼容）；
 * - 显式通过 frozenPlans 与 items 暴露全部已冻结计划（frozenReason !== null），排在高危审批之后、常规待办之前。
 */
export function buildBossInbox(allPlans: readonly PlanRow[], allTasks: readonly TaskRow[], scopeWaiting: (task: TaskRow) => boolean = () => false): BossInbox {
  const planTitle = new Map(allPlans.map((p) => [p.id, p.title]));
  const plans = allPlans.filter((p) => PLAN_INBOX_STATES.has(p.state));
  const tasks = allTasks.filter((t) =>
    t.state === 'NEEDS_INPUT' ? t.ctx.reviewer === 'boss' || t.escalatedAt !== null : TASK_INBOX_STATES.has(t.state) || (t.state === 'REVIEWING' && (t.ctx.reviewer === 'boss' || scopeWaiting(t))),
  );

  const frozenPlanRows = allPlans.filter((p): p is PlanRow & { readonly frozenReason: string } => p.frozenReason !== null);
  const frozenIds = new Set(frozenPlanRows.map((p) => p.id));

  const frozenPlans: FrozenPlanInboxItem[] = frozenPlanRows
    .map((p) => ({
      kind: 'plan_frozen' as const,
      priority: INBOX_PRIORITY.plan_frozen,
      planId: p.id,
      projectId: p.projectId,
      planTitle: p.title,
      planState: p.state,
      frozenReason: p.frozenReason,
      title: `安全冻结：${p.title}`,
      hint: FROZEN_PLAN_HINT,
      updatedAt: p.updatedAt,
    }))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.planId.localeCompare(b.planId));

  const items: BossInboxItem[] = [];
  for (const p of frozenPlanRows) {
    items.push({
      key: `plan_frozen:${p.id}`,
      kind: 'plan_frozen',
      priority: INBOX_PRIORITY.plan_frozen,
      title: `安全冻结：${p.title}`,
      hint: FROZEN_PLAN_HINT,
      at: p.updatedAt,
      planId: p.id,
      frozenReason: p.frozenReason,
      plan: p,
    });
  }
  for (const p of plans) {
    if (frozenIds.has(p.id)) continue;
    const kind: BossInboxItemKind = p.state === 'PLAN_PENDING' ? 'plan_gate' : p.state === 'AWAITING_BOSS' ? 'question' : p.state === 'READY_FOR_BOSS' ? 'acceptance' : 'other';
    items.push({
      key: `plan:${p.id}`,
      kind,
      priority: INBOX_PRIORITY[kind],
      title: p.title,
      at: p.updatedAt,
      planId: p.id,
      plan: p,
    });
  }
  for (const t of tasks) {
    const kind: BossInboxItemKind =
      t.state === 'APPROVAL_PENDING'
        ? 'approval'
        : t.state === 'NEEDS_INPUT'
          ? 'question'
          : (t.state === 'REVIEWING' && t.ctx.reviewer === 'boss') || t.state === 'MERGE_CONFLICT'
            ? 'acceptance'
            : 'other';
    items.push({
      key: `task:${t.id}`,
      kind,
      priority: INBOX_PRIORITY[kind],
      title: `${planTitle.get(t.planId) ?? '计划'} · ${t.title}`,
      at: t.updatedAt,
      planId: t.planId,
      taskId: t.id,
      task: t,
    });
  }
  items.sort((a, b) => a.priority - b.priority || a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
  return { plans, tasks, frozenPlans, items };
}

export class Workflow {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  createPlan(input: {
    projectId: string;
    title: string;
    goal: string;
    inputTrust?: InputTrust;
    overnightEnabled?: boolean;
    overnightDeadlineAt?: string | null;
    maxCrashResumes?: number;
  }): PlanRow {
    return this.store.transaction(() => {
      const init = initialPlan();
      const plan = this.store.insertPlan({
        id: randomUUID(),
        projectId: input.projectId,
        title: input.title,
        goal: input.goal,
        state: init.state,
        ctx: init.ctx,
        ...(input.inputTrust !== undefined ? { inputTrust: input.inputTrust } : {}),
        ...(input.overnightEnabled !== undefined ? { overnightEnabled: input.overnightEnabled } : {}),
        ...(input.overnightDeadlineAt !== undefined ? { overnightDeadlineAt: input.overnightDeadlineAt } : {}),
        ...(input.maxCrashResumes !== undefined ? { maxCrashResumes: input.maxCrashResumes } : {}),
      });
      this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.created', payload: { projectId: plan.projectId, title: plan.title } });
      return plan;
    });
  }

  addTask(
    planId: string,
    input: {
      title: string;
      brief: string;
      employeeId: string | null;
      dependsOn: readonly string[];
      ownedPaths?: readonly string[];
      requestedMode?: ExecutionMode | null;
      effectiveMode?: ExecutionMode;
    },
  ): TaskRow {
    return this.store.transaction(() => {
      const plan = this.store.getPlan(planId);
      if (!plan) throw new NotFoundError('Plan', planId);
      for (const dep of input.dependsOn) {
        const d = this.store.getTask(dep);
        if (!d || d.planId !== planId) throw new NotFoundError('同 Plan 下的依赖 Task', dep);
      }
      const init = initialTask(plan.ctx.reviewer);
      const task = this.store.insertTask({ id: randomUUID(), planId, ...input, state: init.state, ctx: init.ctx });
      this.store.appendEvent({ entityType: 'task', entityId: task.id, type: 'task.created', payload: { planId, title: task.title } });
      return task;
    });
  }

  applyPlanEvent(planId: string, event: PlanEvent): PlanRow {
    return this.transitionPlan(planId, event).row;
  }

  /** 状态转移并返回副作用标签，由调度器执行 */
  transitionPlan(planId: string, event: PlanEvent): { row: PlanRow; from: PlanRow['state']; effects: readonly PlanEffect[] } {
    return this.store.transaction(() => {
      const plan = this.store.getPlan(planId);
      if (!plan) throw new NotFoundError('Plan', planId);
      const r = stepPlan({ state: plan.state, ctx: plan.ctx }, event);
      const updated = this.store.updatePlanState(planId, plan.version, r.snapshot.state, r.snapshot.ctx);
      this.store.appendEvent({
        entityType: 'plan',
        entityId: planId,
        type: 'plan.transition',
        payload: { event, from: plan.state, to: updated.state, rule: r.ruleId, effects: r.effects },
      });
      return { row: updated, from: plan.state, effects: r.effects };
    });
  }

  applyTaskEvent(taskId: string, event: TaskEvent): TaskRow {
    return this.transitionTask(taskId, event).row;
  }

  transitionTask(taskId: string, event: TaskEvent): { row: TaskRow; from: TaskRow['state']; effects: readonly TaskEffect[] } {
    return this.store.transaction(() => {
      const task = this.store.getTask(taskId);
      if (!task) throw new NotFoundError('Task', taskId);
      const r = stepTask({ state: task.state, ctx: task.ctx }, event);
      const updated = this.store.updateTaskState(taskId, task.version, r.snapshot.state, r.snapshot.ctx);
      this.store.appendEvent({
        entityType: 'task',
        entityId: taskId,
        type: 'task.transition',
        payload: { event, from: task.state, to: updated.state, rule: r.ruleId, effects: r.effects },
      });
      return { row: updated, from: task.state, effects: r.effects };
    });
  }

  /** Boss Inbox：所有需要老板拍板的计划、冻结告警与任务（RFC §8.1 + M1 AC-4.4） */
  inbox(): BossInbox {
    return buildBossInbox(this.store.listPlans(), this.store.listTasks(), (t) => this.store.scopeWaiting(t));
  }
}
