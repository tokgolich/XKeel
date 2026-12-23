/**
 * Harbor 协作图拓扑分层与真实时间线回放纯函数引擎（零 React / DOM 依赖）：
 * - 将 `GET /api/plans/:id/timeline` 的 `{ plan, tasks, events }` 确定性重建为时间线刻度、
 *   各任务时段区间（running / rate_limited / verifying / waiting / completed / cancelled）
 *   以及任意时刻 `t` 或事件下标下的计划/任务状态快照；
 * - 提供统一的百分比定位函数，保证时间轴刻度、任务时段条带与 `.hb-needle` 竖线游标精确对齐；
 * - 提供任务 DAG 分层布局算法，支持任意多层、并行分支、空态与自环/互环防御。
 */
import { STATE_LABEL } from './actions.ts';
import type { PlanTimelineResponse, StoredEvent, TaskRow } from './types.ts';

export type TimelineBandKind = 'running' | 'rate_limited' | 'verifying' | 'waiting' | 'completed' | 'cancelled';

export interface TimelineSegment {
  readonly taskId: string;
  readonly kind: TimelineBandKind;
  readonly state: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly startPct: number;
  readonly widthPct: number;
  readonly durationMs: number;
  readonly eventIndex: number;
}

export interface TimelineTick {
  readonly pct: number;
  readonly ms: number;
  readonly label: string;
}

export interface TimelineEventPoint {
  readonly index: number;
  readonly seq: number;
  readonly ts: string;
  readonly ms: number;
  readonly pct: number;
  readonly entityType: StoredEvent['entityType'];
  readonly entityId: string;
  readonly type: string;
  readonly label: string;
  readonly detail: string;
  readonly taskId: string | null;
}

export interface TaskTimelineRow {
  readonly taskId: string;
  readonly title: string;
  readonly employeeId: string | null;
  readonly finalState: string;
  readonly segments: readonly TimelineSegment[];
  readonly firstActiveMs: number | null;
  readonly lastMs: number | null;
}

export interface PlanTimelineModel {
  readonly planId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly hasEvents: boolean;
  readonly truncated: boolean;
  readonly sleepGuardActive: boolean;
  readonly ticks: readonly TimelineTick[];
  readonly points: readonly TimelineEventPoint[];
  readonly rows: readonly TaskTimelineRow[];
  readonly planStateAtEnd: string;
}

export interface TimelineSnapshot {
  readonly atMs: number;
  readonly pct: number;
  readonly eventIndex: number;
  readonly planState: string;
  readonly taskStates: Readonly<Record<string, string>>;
  readonly activeEvent: TimelineEventPoint | null;
}

export interface DagLayerColumn {
  readonly depth: number;
  readonly tasks: readonly TaskRow[];
}

export interface DagEdge {
  readonly fromId: string;
  readonly toId: string;
}

export interface DagLayout {
  readonly columns: readonly DagLayerColumn[];
  readonly edges: readonly DagEdge[];
  readonly depthById: Readonly<Record<string, number>>;
  readonly parentsById: Readonly<Record<string, readonly string[]>>;
  readonly childrenById: Readonly<Record<string, readonly string[]>>;
  readonly hasCycle: boolean;
  readonly totalLayers: number;
}

const TERMINAL_PLAN_STATES = new Set(['MERGED', 'CANCELLED', 'FAILED']);
const TERMINAL_TASK_STATES = new Set(['COMPLETED', 'CANCELLED']);

function parseTsMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}

function roundPct(value: number): number {
  return Math.round(clampPct(value) * 1000) / 1000;
}

/** 将时刻毫秒数映射为 [0, 100] 百分比定位（刻度、条带与游标唯一共享源） */
export function percentAtTime(ms: number, startMs: number, endMs: number): number {
  if (!Number.isFinite(ms) || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  const span = endMs - startMs;
  if (span <= 0) return 0;
  return roundPct(((ms - startMs) / span) * 100);
}

/** 计算区间 [segStartMs, segEndMs] 在总时间窗内的百分比起点与宽度（确保不越出 100%） */
export function percentSpan(
  segStartMs: number,
  segEndMs: number,
  startMs: number,
  endMs: number,
  minWidthPct = 1.6,
): { readonly leftPct: number; readonly widthPct: number } {
  const safeMin = Math.max(0, Math.min(100, Number.isFinite(minWidthPct) ? minWidthPct : 1.6));
  if (endMs <= startMs) {
    return { leftPct: 0, widthPct: safeMin };
  }
  const s = Math.max(startMs, Math.min(endMs, segStartMs));
  const e = Math.max(s, Math.min(endMs, segEndMs));
  const rawLeft = percentAtTime(s, startMs, endMs);
  const rawRight = percentAtTime(e, startMs, endMs);
  let width = Math.max(safeMin, roundPct(rawRight - rawLeft));
  let left = rawLeft;
  if (left + width > 100) {
    left = roundPct(Math.max(0, 100 - width));
    width = roundPct(Math.min(width, 100 - left));
  }
  return { leftPct: left, widthPct: width };
}

/** 将后端 TaskState 归类为时间线 6 类着色段 */
export function mapTaskStateToBandKind(state: string): TimelineBandKind {
  switch (state) {
    case 'RUNNING':
      return 'running';
    case 'RATE_LIMITED':
      return 'rate_limited';
    case 'VERIFYING':
      return 'verifying';
    case 'COMPLETED':
      return 'completed';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'waiting';
  }
}

export const BAND_KIND_LABEL: Readonly<Record<TimelineBandKind, string>> = {
  running: '执行中',
  rate_limited: '限流等待',
  verifying: '验证中',
  waiting: '等待与审阅',
  completed: '已完成',
  cancelled: '已取消',
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 格式化时钟刻度（默认按本机时区；支持秒/日期切换） */
export function formatClockTime(ms: number, opts: { readonly withSeconds?: boolean; readonly withDate?: boolean } = {}): string {
  if (!Number.isFinite(ms)) return '--:--';
  const d = new Date(ms);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const time = opts.withSeconds ? `${hm}:${pad2(d.getSeconds())}` : hm;
  if (opts.withDate) {
    return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${time}`;
  }
  return time;
}

/** 简洁中文耗时格式化 */
export function formatDurationBrief(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '<1 秒';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${Math.max(1, totalSec)} 秒`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin} 分 ${remSec} 秒` : `${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours} 小时 ${remMin} 分` : `${hours} 小时`;
}

function stateLabel(state: string | null | undefined): string {
  if (!state) return '未知';
  return STATE_LABEL[state] ?? state;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

/** 提取一条落库事件的纯文本中文摘要（零 HTML） */
export function summarizeTimelineEvent(
  ev: StoredEvent,
  taskById: ReadonlyMap<string, TaskRow>,
): { readonly label: string; readonly detail: string } {
  const p = asObj(ev.payload);
  const task = ev.entityType === 'task' ? taskById.get(ev.entityId) : undefined;
  const taskName = task?.title ?? asStr(p.title) ?? (ev.entityType === 'task' ? `任务 ${ev.entityId.slice(0, 8)}` : null);

  switch (ev.type) {
    case 'plan.created':
      return { label: '创建计划', detail: asStr(p.title) ?? '计划已初始化' };
    case 'plan.transition': {
      const from = asStr(p.from);
      const to = asStr(p.to);
      return {
        label: `计划进入「${stateLabel(to)}」`,
        detail: from && to ? `${stateLabel(from)} → ${stateLabel(to)}` : stateLabel(to),
      };
    }
    case 'plan.auto_approved':
      return { label: '自动批准计划', detail: '按工作区自主权规则放行进入执行' };
    case 'plan.overnight_updated':
      return {
        label: p.enabled ? '启用过夜续航' : '关闭过夜续航',
        detail: asStr(p.deadlineAt) ? `截止至 ${formatClockTime(parseTsMs(asStr(p.deadlineAt)) ?? 0, { withDate: true })}` : '过夜配置已更新',
      };
    case 'plan.overnight_deadline_reached':
      return { label: '到达过夜截止时间', detail: '不再启动新轮次，已运行任务等待收尾' };
    case 'plan.security_frozen':
      return { label: '计划安全冻结', detail: asStr(p.reason) ?? '检测到主仓异常改动，已阻断派发与合并' };
    case 'plan.security_unfrozen':
      return { label: '解除安全冻结', detail: asStr(p.verdict) ? `裁决：${asStr(p.verdict)}` : '你已核查并恢复计划' };
    case 'plan.final_merge':
      return { label: '计划完成合并', detail: '集成分支已并入目标分支' };
    case 'plan.manager_turn_started':
      return { label: '协调 Agent 开始统筹', detail: asStr(p.summary) ?? '协调 Agent 检查计划与任务进度' };
    case 'plan.manager_turn_ended':
      return { label: '协调 Agent 完成本轮统筹', detail: asStr(p.status) ?? '本轮统筹结束' };
    case 'plan.manager_rate_limited':
      return { label: '协调 Agent 触发限流', detail: '等待引擎限流冷却后自动恢复' };
    case 'task.created':
      return { label: `新建任务「${taskName ?? '未命名'}」`, detail: '已纳入计划 DAG 编排' };
    case 'task.transition': {
      const from = asStr(p.from);
      const to = asStr(p.to);
      return {
        label: `${taskName ?? '任务'} → ${stateLabel(to)}`,
        detail: from && to ? `${stateLabel(from)} → ${stateLabel(to)}` : stateLabel(to),
      };
    }
    case 'task.worktree_created':
      return { label: `${taskName ?? '任务'} 建立隔离工作区`, detail: 'Git Worktree 准备就绪' };
    case 'task.turn_started':
      return { label: `${taskName ?? '任务'} 开始执行轮次`, detail: '引擎已拉起运行' };
    case 'task.risk':
      return { label: `${taskName ?? '任务'} 触发高危拦截`, detail: asStr(p.reason) ?? '等待你审批放行' };
    case 'task.question_escalated':
      return { label: `${taskName ?? '任务'} 升级提问给你`, detail: asStr(p.reason) ?? '需要你明确方案后继续' };
    case 'task.sandbox_denials':
      return { label: `${taskName ?? '任务'} 记录沙箱拒绝`, detail: '越界路径访问已被 OS 沙箱拦截' };
    case 'task.timeout':
      return { label: `${taskName ?? '任务'} 执行超时`, detail: '单轮墙钟时间已到' };
    case 'task.auto_commit':
      return { label: `${taskName ?? '任务'} 自动提交改动`, detail: '工作区变更已落盘到任务分支' };
    case 'agent.rate_limited':
      return { label: '引擎触发限流', detail: '已释放并发槽，等待冷却结束后原会话续跑' };
    case 'agent.usage':
      return { label: '记录模型用量', detail: '已采集本轮实测 Token 与耗时' };
    default:
      return {
        label: taskName ? `${taskName} · ${ev.type}` : ev.type,
        detail: asStr(p.reason) ?? asStr(p.message) ?? asStr(p.status) ?? ev.type,
      };
  }
}

interface RawTaskChange {
  readonly ms: number;
  readonly state: string;
  readonly eventIndex: number;
}

function extractTransitionFrom(ev: StoredEvent): string | null {
  const p = asObj(ev.payload);
  return asStr(p.from);
}

function extractTransitionTo(ev: StoredEvent): string | null {
  const p = asObj(ev.payload);
  return asStr(p.to);
}

/**
 * 将 `GET /api/plans/:id/timeline` 响应确定性重建为时间线模型：
 * - 升序排列事件；
 * - 计算统一时间轴起止窗与 4 个均匀刻度；
 * - 为每个任务重建真实时段数组（running / rate_limited / verifying / waiting / completed / cancelled）。
 */
export function buildPlanTimeline(data: PlanTimelineResponse, nowMs?: number): PlanTimelineModel {
  const sortedEvents = [...data.events].sort((a, b) => a.seq - b.seq);
  const taskById = new Map<string, TaskRow>(data.tasks.map((t) => [t.id, t]));
  const hasEvents = sortedEvents.length > 0;

  // 1. 汇总全部有效时间戳确定窗口 [startMs, endMs]
  const timestamps: number[] = [];
  const planCreatedMs = parseTsMs(data.plan.createdAt);
  const planUpdatedMs = parseTsMs(data.plan.updatedAt);
  if (planCreatedMs !== null) timestamps.push(planCreatedMs);
  if (planUpdatedMs !== null) timestamps.push(planUpdatedMs);
  for (const t of data.tasks) {
    const tc = parseTsMs(t.createdAt);
    const tu = parseTsMs(t.updatedAt);
    if (tc !== null) timestamps.push(tc);
    if (tu !== null) timestamps.push(tu);
  }
  const eventMsList: number[] = [];
  for (const ev of sortedEvents) {
    const ms = parseTsMs(ev.ts) ?? planCreatedMs ?? 0;
    eventMsList.push(ms);
    timestamps.push(ms);
  }

  let startMs = timestamps.length > 0 ? Math.min(...timestamps) : (nowMs ?? 0);
  let endMs = timestamps.length > 0 ? Math.max(...timestamps) : startMs;

  if (nowMs !== undefined && Number.isFinite(nowMs) && !TERMINAL_PLAN_STATES.has(data.plan.state)) {
    endMs = Math.max(endMs, nowMs);
  }
  if (endMs < startMs) endMs = startMs;
  const durationMs = endMs - startMs;

  // 2. 构建 4 个刻度（0%, 33.333%, 66.667%, 100%），与 CSS 背景竖线严格一致
  const withDate = durationMs >= 24 * 3600_000;
  const withSeconds = durationMs > 0 && durationMs < 2 * 60_000;
  const ticks: TimelineTick[] = [0, 1, 2, 3].map((idx) => {
    const ratio = idx / 3;
    const ms = Math.round(startMs + durationMs * ratio);
    return {
      pct: roundPct(ratio * 100),
      ms,
      label: formatClockTime(ms, { withDate, withSeconds }),
    };
  });

  // 3. 构建全部事件点位
  const points: TimelineEventPoint[] = sortedEvents.map((ev, index) => {
    const ms = eventMsList[index] ?? startMs;
    const { label, detail } = summarizeTimelineEvent(ev, taskById);
    return {
      index,
      seq: ev.seq,
      ts: ev.ts,
      ms,
      pct: percentAtTime(ms, startMs, endMs),
      entityType: ev.entityType,
      entityId: ev.entityId,
      type: ev.type,
      label,
      detail,
      taskId: ev.entityType === 'task' ? ev.entityId : null,
    };
  });

  // 4. 逐任务确定性重建状态跃迁与时段条带
  const taskEventsMap = new Map<string, Array<{ readonly ev: StoredEvent; readonly ms: number; readonly index: number }>>();
  for (let i = 0; i < sortedEvents.length; i++) {
    const ev = sortedEvents[i]!;
    if (ev.entityType !== 'task') continue;
    const arr = taskEventsMap.get(ev.entityId) ?? [];
    arr.push({ ev, ms: eventMsList[i] ?? startMs, index: i });
    taskEventsMap.set(ev.entityId, arr);
  }

  const rows: TaskTimelineRow[] = data.tasks.map((task) => {
    const evs = taskEventsMap.get(task.id) ?? [];
    const createdMs = parseTsMs(task.createdAt) ?? startMs;
    const updatedMs = parseTsMs(task.updatedAt) ?? endMs;
    const transitions = evs.filter((x) => x.ev.type === 'task.transition');
    const createdEvent = evs.find((x) => x.ev.type === 'task.created');

    const changes: RawTaskChange[] = [];
    if (transitions.length > 0) {
      const firstT = transitions[0]!;
      const initState = extractTransitionFrom(firstT.ev) ?? 'PENDING';
      const initMs = Math.min(createdEvent?.ms ?? createdMs, firstT.ms);
      changes.push({ ms: initMs, state: initState, eventIndex: createdEvent?.index ?? firstT.index });
      for (const tr of transitions) {
        const nextState = extractTransitionTo(tr.ev);
        if (!nextState) continue;
        changes.push({ ms: tr.ms, state: nextState, eventIndex: tr.index });
      }
    } else if (hasEvents) {
      // 该任务尚无 task.transition 事件，但计划有事件流：诚实展示当前态（自创建起）
      const initMs = createdEvent?.ms ?? createdMs;
      changes.push({ ms: initMs, state: task.state, eventIndex: createdEvent?.index ?? 0 });
    } else {
      // 无事件流时不凭空编造时间带
      return {
        taskId: task.id,
        title: task.title,
        employeeId: task.employeeId,
        finalState: task.state,
        segments: [],
        firstActiveMs: null,
        lastMs: null,
      };
    }

    const segments: TimelineSegment[] = [];
    for (let i = 0; i < changes.length; i++) {
      const cur = changes[i]!;
      const next = changes[i + 1];
      const segStart = Math.max(startMs, cur.ms);
      let segEnd: number;
      if (next) {
        segEnd = Math.max(segStart, next.ms);
      } else if (TERMINAL_TASK_STATES.has(cur.state)) {
        // 终态作为里程碑落点，保留一个最小可见标记
        segEnd = Math.max(segStart, Math.min(endMs, updatedMs));
      } else {
        segEnd = Math.max(segStart, endMs);
      }

      const kind = mapTaskStateToBandKind(cur.state);
      // 跳过纯零时长过渡（终态点位除外）
      if (next && segEnd === segStart && !TERMINAL_TASK_STATES.has(cur.state)) {
        continue;
      }

      const span = percentSpan(segStart, segEnd, startMs, endMs, TERMINAL_TASK_STATES.has(cur.state) ? 1.8 : 1.6);
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === kind && prev.state === cur.state && !TERMINAL_TASK_STATES.has(cur.state)) {
        const mergedEnd = Math.max(prev.endMs, segEnd);
        const mergedSpan = percentSpan(prev.startMs, mergedEnd, startMs, endMs, 1.6);
        segments[segments.length - 1] = {
          ...prev,
          endMs: mergedEnd,
          durationMs: Math.max(0, mergedEnd - prev.startMs),
          startPct: mergedSpan.leftPct,
          widthPct: mergedSpan.widthPct,
        };
      } else {
        segments.push({
          taskId: task.id,
          kind,
          state: cur.state,
          startMs: segStart,
          endMs: segEnd,
          startPct: span.leftPct,
          widthPct: span.widthPct,
          durationMs: Math.max(0, segEnd - segStart),
          eventIndex: cur.eventIndex,
        });
      }
    }

    return {
      taskId: task.id,
      title: task.title,
      employeeId: task.employeeId,
      finalState: task.state,
      segments,
      firstActiveMs: segments.length > 0 ? segments[0]!.startMs : null,
      lastMs: segments.length > 0 ? segments[segments.length - 1]!.endMs : null,
    };
  });

  return {
    planId: data.plan.id,
    startMs,
    endMs,
    durationMs,
    hasEvents,
    truncated: data.truncated,
    sleepGuardActive: data.sleepGuardActive,
    ticks,
    points,
    rows,
    planStateAtEnd: data.plan.state,
  };
}

/** 内部共用：将事件回放到指定上限（按 index 或按时刻 ms）得到确定性状态快照 */
function replayStates(
  model: PlanTimelineModel,
  raw: PlanTimelineResponse,
  predicate: (pt: TimelineEventPoint, ev: StoredEvent) => boolean,
  targetMs: number,
  activeIndex: number,
): TimelineSnapshot {
  const sortedEvents = [...raw.events].sort((a, b) => a.seq - b.seq);

  // 推导每个实体的初始状态（优先取首条 transition.from，否则 CREATED / PENDING）
  let planState: string = raw.plan.state;
  const firstPlanTr = sortedEvents.find((e) => e.entityType === 'plan' && e.type === 'plan.transition');
  if (firstPlanTr) {
    planState = extractTransitionFrom(firstPlanTr) ?? 'CREATED';
  } else if (sortedEvents.some((e) => e.entityType === 'plan' && e.type === 'plan.created')) {
    planState = 'CREATED';
  }

  const taskStates: Record<string, string> = {};
  for (const t of raw.tasks) {
    const firstTr = sortedEvents.find((e) => e.entityType === 'task' && e.entityId === t.id && e.type === 'task.transition');
    if (firstTr) {
      taskStates[t.id] = extractTransitionFrom(firstTr) ?? 'PENDING';
    } else if (sortedEvents.length === 0) {
      taskStates[t.id] = t.state;
    } else {
      taskStates[t.id] = 'PENDING';
    }
  }

  let matchedIndex = -1;
  for (let i = 0; i < sortedEvents.length; i++) {
    const ev = sortedEvents[i]!;
    const pt = model.points[i];
    if (!pt) continue;
    if (!predicate(pt, ev)) break;
    matchedIndex = i;
    if (ev.entityType === 'plan') {
      if (ev.type === 'plan.created') planState = 'CREATED';
      else if (ev.type === 'plan.transition') {
        const to = extractTransitionTo(ev);
        if (to) planState = to;
      }
    } else if (ev.entityType === 'task') {
      if (ev.type === 'task.created' && !(ev.entityId in taskStates)) {
        taskStates[ev.entityId] = 'PENDING';
      } else if (ev.type === 'task.transition') {
        const to = extractTransitionTo(ev);
        if (to) taskStates[ev.entityId] = to;
      }
    }
  }

  // 若已经走到最后一条事件（或完全无跃迁），对于从未出现过 transition 的任务保持当前态
  if (matchedIndex === sortedEvents.length - 1) {
    if (!sortedEvents.some((e) => e.entityType === 'plan' && e.type === 'plan.transition')) {
      planState = raw.plan.state;
    }
    for (const t of raw.tasks) {
      if (!sortedEvents.some((e) => e.entityType === 'task' && e.entityId === t.id && e.type === 'task.transition')) {
        taskStates[t.id] = t.state;
      }
    }
  }

  const resolvedIndex = activeIndex >= 0 ? activeIndex : matchedIndex;
  const activeEvent = resolvedIndex >= 0 && resolvedIndex < model.points.length ? model.points[resolvedIndex]! : null;
  const clampedMs = Math.max(model.startMs, Math.min(model.endMs, targetMs));

  return {
    atMs: clampedMs,
    pct: percentAtTime(clampedMs, model.startMs, model.endMs),
    eventIndex: resolvedIndex,
    planState,
    taskStates,
    activeEvent,
  };
}

/** 按事件下标获取确定性状态快照（常用于滑块按事件步进回放） */
export function snapshotTimelineAtIndex(
  model: PlanTimelineModel,
  raw: PlanTimelineResponse,
  eventIndex: number,
): TimelineSnapshot {
  if (!model.points.length) {
    const taskStates: Record<string, string> = {};
    for (const t of raw.tasks) taskStates[t.id] = t.state;
    return {
      atMs: model.endMs,
      pct: 0,
      eventIndex: -1,
      planState: raw.plan.state,
      taskStates,
      activeEvent: null,
    };
  }
  const idx = Math.max(0, Math.min(model.points.length - 1, Math.floor(eventIndex)));
  const pt = model.points[idx]!;
  return replayStates(model, raw, (p) => p.index <= idx, pt.ms, idx);
}

/** 按任意毫秒时刻 `t` 获取确定性状态快照 */
export function snapshotTimelineAtTime(
  model: PlanTimelineModel,
  raw: PlanTimelineResponse,
  atMs: number,
): TimelineSnapshot {
  if (!model.points.length) {
    const taskStates: Record<string, string> = {};
    for (const t of raw.tasks) taskStates[t.id] = t.state;
    return {
      atMs: Number.isFinite(atMs) ? atMs : model.endMs,
      pct: 0,
      eventIndex: -1,
      planState: raw.plan.state,
      taskStates,
      activeEvent: null,
    };
  }
  const safeMs = Number.isFinite(atMs) ? atMs : model.endMs;
  return replayStates(model, raw, (p) => p.ms <= safeMs, safeMs, -1);
}

/**
 * 任务 DAG 拓扑分层布局纯函数：
 * - 处理无任务空态；
 * - 处理任意多层、并行分支与跨层边；
 * - 显式防御自环与多节点环（标记 hasCycle = true，保证确定性终止且所有节点均入列）。
 */
export function layoutTaskDag(tasks: readonly TaskRow[]): DagLayout {
  if (tasks.length === 0) {
    return {
      columns: [],
      edges: [],
      depthById: {},
      parentsById: {},
      childrenById: {},
      hasCycle: false,
      totalLayers: 0,
    };
  }

  const byId = new Map<string, TaskRow>(tasks.map((t) => [t.id, t]));
  const parentsMap = new Map<string, string[]>();
  const childrenMap = new Map<string, string[]>();
  const edges: DagEdge[] = [];
  let hasCycle = false;

  for (const t of tasks) {
    parentsMap.set(t.id, []);
    childrenMap.set(t.id, []);
  }

  for (const t of tasks) {
    const seenDeps = new Set<string>();
    for (const depId of t.dependsOn) {
      if (depId === t.id) {
        hasCycle = true;
        continue;
      }
      if (!byId.has(depId) || seenDeps.has(depId)) continue;
      seenDeps.add(depId);
      parentsMap.get(t.id)!.push(depId);
      childrenMap.get(depId)!.push(t.id);
      edges.push({ fromId: depId, toId: t.id });
    }
  }

  // DFS 记忆化求最长路径深度 + 环检测安全截断
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();

  const computeDepth = (id: string): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) {
      hasCycle = true;
      return 0;
    }
    visiting.add(id);
    const deps = parentsMap.get(id) ?? [];
    let maxParent = -1;
    for (const depId of deps) {
      if (visiting.has(depId)) {
        hasCycle = true;
        continue;
      }
      maxParent = Math.max(maxParent, computeDepth(depId));
    }
    visiting.delete(id);
    const depth = maxParent + 1;
    depthMemo.set(id, depth);
    return depth;
  };

  const buckets = new Map<number, TaskRow[]>();
  let maxDepth = 0;
  for (const t of tasks) {
    const d = computeDepth(t.id);
    maxDepth = Math.max(maxDepth, d);
    const list = buckets.get(d) ?? [];
    list.push(t);
    buckets.set(d, list);
  }

  const columns: DagLayerColumn[] = [];
  for (let depth = 0; depth <= maxDepth; depth++) {
    const colTasks = buckets.get(depth) ?? [];
    if (colTasks.length > 0) {
      columns.push({ depth, tasks: colTasks });
    }
  }

  const depthById: Record<string, number> = {};
  const parentsById: Record<string, readonly string[]> = {};
  const childrenById: Record<string, readonly string[]> = {};
  for (const t of tasks) {
    depthById[t.id] = depthMemo.get(t.id) ?? 0;
    parentsById[t.id] = parentsMap.get(t.id) ?? [];
    childrenById[t.id] = childrenMap.get(t.id) ?? [];
  }

  return {
    columns,
    edges,
    depthById,
    parentsById,
    childrenById,
    hasCycle,
    totalLayers: columns.length,
  };
}
