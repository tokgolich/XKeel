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
  type PlanEffect,
  type PlanEvent,
  type TaskEffect,
  type TaskEvent,
} from '@minkgo/core';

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

export class Workflow {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  createPlan(input: { projectId: string; title: string; goal: string }): PlanRow {
    return this.store.transaction(() => {
      const init = initialPlan();
      const plan = this.store.insertPlan({ id: randomUUID(), projectId: input.projectId, title: input.title, goal: input.goal, state: init.state, ctx: init.ctx });
      this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.created', payload: { projectId: plan.projectId, title: plan.title } });
      return plan;
    });
  }

  addTask(planId: string, input: { title: string; brief: string; employeeId: string | null; dependsOn: readonly string[]; ownedPaths?: readonly string[] }): TaskRow {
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

  /** Boss Inbox：所有需要老板拍板的计划与任务（RFC §8.1） */
  inbox(): { plans: PlanRow[]; tasks: TaskRow[] } {
    const planStates = new Set(['PLAN_PENDING', 'AWAITING_BOSS', 'READY_FOR_BOSS']);
    const taskStates = new Set([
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
    return {
      plans: this.store.listPlans().filter((p) => planStates.has(p.state)),
      tasks: this.store
        .listTasks()
        // 主管统筹任务的澄清问题先走升级链（主管查知识库代答），升级后才进老板收件箱
        .filter((t) => (t.state === 'NEEDS_INPUT' ? t.ctx.reviewer === 'boss' || t.escalatedAt !== null : taskStates.has(t.state) || (t.state === 'REVIEWING' && t.ctx.reviewer === 'boss'))),
    };
  }
}
