/**
 * T016 Harbor 时间线重建、百分比定位、任意时刻快照与 DAG 分层布局纯函数单测：
 * - 验证时间刻度、任务时段条带（running / rate_limited / verifying / waiting / completed / cancelled）与游标对齐；
 * - 验证任意滑块时刻 t 与事件下标下的确定性状态还原；
 * - 验证多层 DAG、并行分支、空态、缺失依赖、自环与互环防御。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildPlanTimeline,
  formatClockTime,
  formatDurationBrief,
  layoutTaskDag,
  mapTaskStateToBandKind,
  percentAtTime,
  percentSpan,
  snapshotTimelineAtIndex,
  snapshotTimelineAtTime,
  summarizeTimelineEvent,
} from '../src/lib/harbor-timeline.ts';
import type { PlanRow, PlanTimelineResponse, StoredEvent, TaskRow } from '../src/lib/types.ts';

function makePlan(overrides: Partial<PlanRow> = {}): PlanRow {
  return {
    id: 'plan-1',
    projectId: 'proj-a',
    title: '认证重构计划',
    goal: '重构登录接口与页面',
    state: 'EXECUTING',
    ctx: { reviewer: 'manager', suspendedFrom: null },
    version: 1,
    managerSessionId: null,
    managerWakes: 1,
    integrationPath: null,
    bossQuestion: null,
    inputTrust: 'trusted_local',
    overnightEnabled: true,
    overnightDeadlineAt: null,
    maxCrashResumes: 3,
    frozenReason: null,
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T01:00:00.000Z',
    ...overrides,
  };
}

function makeTask(id: string, overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id,
    planId: 'plan-1',
    title: `任务 ${id}`,
    brief: `完成 ${id}`,
    employeeId: 'dev-1',
    dependsOn: [],
    ownedPaths: ['src/**'],
    state: 'PENDING',
    ctx: { reviewer: 'manager', reworkCount: 0 },
    version: 1,
    employeeSnapshot: null,
    worktreePath: null,
    sessionId: null,
    sessionAdapter: null,
    requestedMode: null,
    effectiveMode: 'guarded',
    activePgid: null,
    activeProcStartedAt: null,
    activeProcCmdSig: null,
    preRunGitSnapshotJson: null,
    resumeAfterAt: null,
    rateLimitResumeCount: 0,
    crashResumeCount: 0,
    sandboxDenials: [],
    result: null,
    verify: null,
    diffStat: null,
    diffFiles: null,
    wallClockMs: null,
    pendingNote: null,
    escalatedAt: null,
    createdAt: '2026-12-21T00:05:00.000Z',
    updatedAt: '2026-12-21T01:00:00.000Z',
    ...overrides,
  };
}

function makeEvent(
  seq: number,
  ts: string,
  entityType: StoredEvent['entityType'],
  entityId: string,
  type: string,
  payload: unknown = {},
): StoredEvent {
  return { seq, ts, entityType, entityId, type, payload };
}

describe('时间线百分比定位与格式化纯函数', () => {
  it('percentAtTime 精确对齐且对越界和零时长安全钳制', () => {
    assert.equal(percentAtTime(1000, 1000, 2000), 0);
    assert.equal(percentAtTime(1500, 1000, 2000), 50);
    assert.equal(percentAtTime(2000, 1000, 2000), 100);
    assert.equal(percentAtTime(500, 1000, 2000), 0);
    assert.equal(percentAtTime(3000, 1000, 2000), 100);
    assert.equal(percentAtTime(1000, 1000, 1000), 0);
    assert.equal(percentAtTime(Number.NaN, 1000, 2000), 0);
  });

  it('percentSpan 保证最小可见宽度且左起点+宽度不超过 100%', () => {
    const mid = percentSpan(1250, 1750, 1000, 2000, 2);
    assert.equal(mid.leftPct, 25);
    assert.equal(mid.widthPct, 50);

    const endPoint = percentSpan(2000, 2000, 1000, 2000, 2);
    assert.equal(endPoint.leftPct + endPoint.widthPct <= 100, true);
    assert.equal(endPoint.widthPct, 2);
    assert.equal(endPoint.leftPct, 98);

    const zeroSpan = percentSpan(1000, 1000, 1000, 1000, 1.5);
    assert.deepEqual(zeroSpan, { leftPct: 0, widthPct: 1.5 });
  });

  it('mapTaskStateToBandKind 覆盖全部 6 类时段并格式化时长与时间', () => {
    assert.equal(mapTaskStateToBandKind('RUNNING'), 'running');
    assert.equal(mapTaskStateToBandKind('RATE_LIMITED'), 'rate_limited');
    assert.equal(mapTaskStateToBandKind('VERIFYING'), 'verifying');
    assert.equal(mapTaskStateToBandKind('COMPLETED'), 'completed');
    assert.equal(mapTaskStateToBandKind('CANCELLED'), 'cancelled');
    assert.equal(mapTaskStateToBandKind('PENDING'), 'waiting');
    assert.equal(mapTaskStateToBandKind('APPROVAL_PENDING'), 'waiting');
    assert.equal(mapTaskStateToBandKind('NEEDS_INPUT'), 'waiting');
    assert.equal(mapTaskStateToBandKind('REVIEWING'), 'waiting');

    assert.equal(formatDurationBrief(0), '<1 秒');
    assert.equal(formatDurationBrief(42_000), '42 秒');
    assert.equal(formatDurationBrief(125_000), '2 分 5 秒');
    assert.equal(formatDurationBrief(3_600_000), '1 小时');
    assert.equal(formatDurationBrief(5_400_000), '1 小时 30 分');
    assert.match(formatClockTime(Date.parse('2026-12-21T08:30:15.000Z'), { withSeconds: true }), /^\d{2}:\d{2}:\d{2}$/);
  });
});

describe('buildPlanTimeline 与任意时刻状态快照', () => {
  const t0 = '2026-12-21T00:00:00.000Z';
  const t1 = '2026-12-21T00:10:00.000Z';
  const t2 = '2026-12-21T00:20:00.000Z';
  const t3 = '2026-12-21T00:30:00.000Z';
  const t4 = '2026-12-21T00:40:00.000Z';
  const t5 = '2026-12-21T00:50:00.000Z';
  const t6 = '2026-12-21T01:00:00.000Z';

  const rawTimeline: PlanTimelineResponse = {
    plan: makePlan({ state: 'READY_FOR_BOSS', createdAt: t0, updatedAt: t6 }),
    tasks: [
      makeTask('task-a', { title: '登录接口', state: 'COMPLETED', createdAt: t1, updatedAt: t5 }),
      makeTask('task-b', { title: '旧版兼容脚本', state: 'CANCELLED', createdAt: t1, updatedAt: t4 }),
    ],
    // 故意打乱 seq 顺序，验证 buildPlanTimeline 会确定性按 seq 升序排序
    events: [
      makeEvent(7, t5, 'task', 'task-a', 'task.transition', { from: 'VERIFYING', to: 'COMPLETED' }),
      makeEvent(1, t0, 'plan', 'plan-1', 'plan.created', { title: '认证重构计划' }),
      makeEvent(2, t1, 'plan', 'plan-1', 'plan.transition', { from: 'CREATED', to: 'EXECUTING' }),
      makeEvent(3, t1, 'task', 'task-a', 'task.transition', { from: 'PENDING', to: 'RUNNING' }),
      makeEvent(4, t2, 'task', 'task-a', 'task.transition', { from: 'RUNNING', to: 'RATE_LIMITED' }),
      makeEvent(5, t3, 'task', 'task-a', 'task.transition', { from: 'RATE_LIMITED', to: 'RUNNING' }),
      makeEvent(6, t4, 'task', 'task-a', 'task.transition', { from: 'RUNNING', to: 'VERIFYING' }),
      makeEvent(8, t4, 'task', 'task-b', 'task.transition', { from: 'PENDING', to: 'CANCELLED' }),
      makeEvent(9, t6, 'plan', 'plan-1', 'plan.transition', { from: 'EXECUTING', to: 'READY_FOR_BOSS' }),
    ],
    sleepGuardActive: true,
    truncated: false,
  };

  it('确定性重建全部 6 类时段且刻度、事件点与条带百分比一致', () => {
    const model = buildPlanTimeline(rawTimeline);
    assert.equal(model.hasEvents, true);
    assert.equal(model.durationMs, 3_600_000);
    assert.equal(model.ticks.length, 4);
    assert.equal(model.ticks[0]!.pct, 0);
    assert.equal(model.ticks[3]!.pct, 100);
    assert.equal(model.points.length, 9);
    assert.deepEqual(
      model.points.map((p) => p.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
    );

    const rowA = model.rows.find((r) => r.taskId === 'task-a')!;
    const kindsA = rowA.segments.map((s) => s.kind);
    assert.deepEqual(kindsA, ['running', 'rate_limited', 'running', 'verifying', 'completed']);
    // 10 分钟 = 1/6 总时长 = 16.667%
    assert.equal(rowA.segments[0]!.startPct, percentAtTime(Date.parse(t1), Date.parse(t0), Date.parse(t6)));
    assert.equal(rowA.segments[1]!.kind, 'rate_limited');
    assert.equal(rowA.segments[1]!.durationMs, 600_000);

    const rowB = model.rows.find((r) => r.taskId === 'task-b')!;
    assert.deepEqual(
      rowB.segments.map((s) => s.kind),
      ['waiting', 'cancelled'],
    );
  });

  it('snapshotTimelineAtIndex 与 snapshotTimelineAtTime 准确还原中间时刻状态', () => {
    const model = buildPlanTimeline(rawTimeline);

    // 事件下标 3（seq=4，t2）：task-a 处于限流，task-b 仍为 PENDING，计划 EXECUTING
    const snapIdx = snapshotTimelineAtIndex(model, rawTimeline, 3);
    assert.equal(snapIdx.planState, 'EXECUTING');
    assert.equal(snapIdx.taskStates['task-a'], 'RATE_LIMITED');
    assert.equal(snapIdx.taskStates['task-b'], 'PENDING');
    assert.equal(snapIdx.pct, percentAtTime(Date.parse(t2), Date.parse(t0), Date.parse(t6)));

    // 时刻 t = 00:35:00Z（介于 t3 和 t4 之间）：task-a 已从限流恢复 RUNNING
    const midMs = Date.parse('2026-12-21T00:35:00.000Z');
    const snapTime = snapshotTimelineAtTime(model, rawTimeline, midMs);
    assert.equal(snapTime.planState, 'EXECUTING');
    assert.equal(snapTime.taskStates['task-a'], 'RUNNING');
    assert.equal(snapTime.taskStates['task-b'], 'PENDING');
    assert.equal(snapTime.pct, percentAtTime(midMs, Date.parse(t0), Date.parse(t6)));

    // 末尾下标：plan=READY_FOR_BOSS，task-a=COMPLETED，task-b=CANCELLED
    const snapEnd = snapshotTimelineAtIndex(model, rawTimeline, 999);
    assert.equal(snapEnd.eventIndex, 8);
    assert.equal(snapEnd.planState, 'READY_FOR_BOSS');
    assert.equal(snapEnd.taskStates['task-a'], 'COMPLETED');
    assert.equal(snapEnd.taskStates['task-b'], 'CANCELLED');
  });

  it('无事件时诚实返回空时间线且不伪造条带', () => {
    const emptyRaw: PlanTimelineResponse = {
      plan: makePlan({ state: 'CREATED' }),
      tasks: [makeTask('task-empty', { state: 'PENDING' })],
      events: [],
      sleepGuardActive: false,
      truncated: false,
    };
    const model = buildPlanTimeline(emptyRaw);
    assert.equal(model.hasEvents, false);
    assert.equal(model.points.length, 0);
    assert.equal(model.rows[0]!.segments.length, 0);

    const snap = snapshotTimelineAtIndex(model, emptyRaw, 0);
    assert.equal(snap.eventIndex, -1);
    assert.equal(snap.activeEvent, null);
    assert.equal(snap.planState, 'CREATED');
    assert.equal(snap.taskStates['task-empty'], 'PENDING');
  });

  it('长跨度超过 24 小时刻度包含日期，且早于/晚于边界的时刻快照安全钳制', () => {
    const start = '2026-12-20T00:00:00.000Z';
    const end = '2026-12-22T00:00:00.000Z';
    const longRaw: PlanTimelineResponse = {
      plan: makePlan({ state: 'EXECUTING', createdAt: start, updatedAt: end }),
      tasks: [makeTask('task-long', { state: 'RUNNING', createdAt: start, updatedAt: end })],
      events: [
        makeEvent(1, start, 'plan', 'plan-1', 'plan.created', { title: '跨天计划' }),
        makeEvent(2, end, 'task', 'task-long', 'task.transition', { from: 'PENDING', to: 'RUNNING' }),
      ],
      sleepGuardActive: true,
      truncated: true,
    };
    const model = buildPlanTimeline(longRaw);
    assert.equal(model.truncated, true);
    assert.match(model.ticks[0]!.label, /^\d{2}\/\d{2} \d{2}:\d{2}$/);

    const beforeSnap = snapshotTimelineAtTime(model, longRaw, Date.parse(start) - 60_000);
    assert.equal(beforeSnap.pct, 0);
    assert.equal(beforeSnap.taskStates['task-long'], 'PENDING');

    const afterSnap = snapshotTimelineAtTime(model, longRaw, Date.parse(end) + 60_000);
    assert.equal(afterSnap.pct, 100);
    assert.equal(afterSnap.taskStates['task-long'], 'RUNNING');
  });

  it('summarizeTimelineEvent 输出纯文本中文摘要', () => {
    const taskMap = new Map([['task-a', makeTask('task-a', { title: '登录接口' })]]);
    const s = summarizeTimelineEvent(
      makeEvent(1, t1, 'task', 'task-a', 'task.transition', { from: 'RUNNING', to: 'RATE_LIMITED' }),
      taskMap,
    );
    assert.equal(s.label, '登录接口 → 限流');
    assert.equal(s.detail, '进行中 → 限流');
  });
});

describe('layoutTaskDag 拓扑分层与环路防御', () => {
  it('空任务返回零层空布局', () => {
    const layout = layoutTaskDag([]);
    assert.equal(layout.totalLayers, 0);
    assert.deepEqual(layout.columns, []);
    assert.deepEqual(layout.edges, []);
    assert.equal(layout.hasCycle, false);
  });

  it('支持多层并行分支与菱形汇聚，且忽略缺失的外部依赖', () => {
    const tA = makeTask('A', { dependsOn: ['missing-id'] });
    const tB = makeTask('B', { dependsOn: ['A'] });
    const tC = makeTask('C', { dependsOn: ['A'] });
    const tD = makeTask('D', { dependsOn: ['B', 'C'] });
    const tE = makeTask('E', { dependsOn: ['D'] });

    const layout = layoutTaskDag([tA, tB, tC, tD, tE]);
    assert.equal(layout.hasCycle, false);
    assert.equal(layout.totalLayers, 4);
    assert.deepEqual(
      layout.columns.map((c) => c.tasks.map((t) => t.id)),
      [['A'], ['B', 'C'], ['D'], ['E']],
    );
    assert.deepEqual(layout.parentsById['A'], []);
    assert.deepEqual(layout.childrenById['A'], ['B', 'C']);
    assert.deepEqual(layout.parentsById['D'], ['B', 'C']);
    assert.equal(layout.edges.length, 5);
  });

  it('防御自环与多节点互环：不死循环、标记 hasCycle 且全部节点入列', () => {
    const selfLoop = makeTask('S', { dependsOn: ['S'] });
    const c1 = makeTask('C1', { dependsOn: ['C2'] });
    const c2 = makeTask('C2', { dependsOn: ['C1'] });

    const layout = layoutTaskDag([selfLoop, c1, c2]);
    assert.equal(layout.hasCycle, true);
    const placedIds = layout.columns.flatMap((c) => c.tasks.map((t) => t.id)).sort();
    assert.deepEqual(placedIds, ['C1', 'C2', 'S']);
    assert.deepEqual(layout.parentsById['S'], []);
  });
});
