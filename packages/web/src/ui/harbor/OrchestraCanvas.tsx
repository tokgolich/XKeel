/**
 * Harbor 协作图 + 真实时间线双视角组件（T016 / AC-4 / AC-8）：
 * - 双视角切换：「协作图」（多层 DAG 拓扑、拖拽平移、60%–200% 缩放、全屏 Esc 退出、SVG 依赖连线与流动动效）
 *   与「时间线」（完全由真实 GET /api/plans/:id/timeline 驱动，带播放/暂停、滑块、事件点跳转与 .hb-needle 竖线游标）；
 * - 支持与外部（如工作台待办 Top3 卡片）的双向悬停/聚焦高亮联动（highlightedTaskId / onHoverTask）；
 * - 记住每个计划最近选中的节点、视角与回放位置（切计划再返回可恢复）；
 * - 完全依赖后端真实事件流，无计划或无事件时展示诚实空态，绝不内嵌静态演练剧本。
 */
import '../../styles/harbor-flow.css';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';

import { STATE_LABEL, stateTone } from '../../lib/actions.ts';
import { adapterLabel } from '../../lib/adapters.ts';
import { apiGet } from '../../lib/api.ts';
import { DEFAULT_HARBOR_PREFS } from '../../lib/harbor-prefs.ts';
import {
  BAND_KIND_LABEL,
  buildPlanTimeline,
  formatClockTime,
  formatDurationBrief,
  layoutTaskDag,
  snapshotTimelineAtIndex,
  type TimelineBandKind,
  type TimelineEventPoint,
} from '../../lib/harbor-timeline.ts';
import type { Overview, OverviewEmployee, PlanRow, PlanTimelineResponse, TaskRow } from '../../lib/types.ts';
import { ErrorBox } from '../common.tsx';
import { go, useCache, useQuery } from '../hooks.tsx';
import {
  avatarTone,
  IconArrowUpRight,
  IconCheck,
  IconClock,
  IconGauge,
  IconMaximize,
  IconMinimize,
  IconMinus,
  IconMoon,
  IconPause,
  IconPlay,
  IconPlus,
  IconTerminal,
  IconWorkflow,
} from '../Icons.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';

export type OrchestraLens = 'graph' | 'timeline';

export interface OrchestraCanvasProps {
  readonly overview: Overview;
  readonly planId: string | null;
  /** 工作台紧凑模式（单行底部检查器）；协作编排页与全屏模式自动展示完整上下游依赖检查器 */
  readonly compact?: boolean;
  /** 外部高亮的任务 ID（例如工作台待办卡片悬停/聚焦时传入） */
  readonly highlightedTaskId?: string | null;
  /** 悬停/聚焦画布内任务节点或时间线任务名时触发，实现双向联动 */
  readonly onHoverTask?: (taskId: string | null) => void;
  /** 是否在头部展示跳转运行调度的快捷按钮 */
  readonly showScheduleLink?: boolean;
}

interface PlanCanvasMemory {
  selectedNodeId: string | null;
  lens: OrchestraLens;
  /** null 表示跟随最新事件，数字表示停留在某个历史事件下标 */
  cursorIndex: number | null;
}

const PLAN_START_ID = '__plan_start__';
const PLAN_FINISH_ID = '__plan_finish__';
const EMPTY_TASKS: readonly TaskRow[] = [];

function sameWires(a: readonly WirePath[], b: readonly WirePath[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.key !== y.key ||
      x.d !== y.d ||
      x.stroke !== y.stroke ||
      x.dashed !== y.dashed ||
      x.flowing !== y.flowing
    ) {
      return false;
    }
  }
  return true;
}
const MIN_SCALE = 0.6;
const MAX_SCALE = 2.0;
const SCALE_STEP = 0.15;

/** 进程内按计划记忆上次选中的节点、视角与回放位置（切计划返回可恢复） */
const planMemory = new Map<string, PlanCanvasMemory>();

interface GraphNodeMeta {
  readonly id: string;
  readonly kind: 'start' | 'task' | 'finish';
  readonly title: string;
  readonly subtitle: string;
  readonly status: string;
  readonly statusLabel: string;
  readonly tone: 'hot' | 'gold' | 'cold' | 'green' | 'dim';
  readonly scope: string;
  readonly desc: string;
  readonly employee: OverviewEmployee | null;
  readonly task: TaskRow | null;
  readonly hint: string;
}

interface WirePath {
  readonly key: string;
  readonly d: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly stroke: string;
  readonly dashed: boolean;
  readonly flowing: boolean;
}

function harborToneForState(state: string): 'hot' | 'gold' | 'cold' | 'green' | 'dim' {
  if (state === 'COMPLETED' || state === 'MERGED' || state === 'READY_FOR_BOSS') return 'green';
  if (state === 'APPROVAL_PENDING' || state === 'FAILED' || state === 'MERGE_CONFLICT' || state === 'BLOCKED') return 'hot';
  if (state === 'NEEDS_INPUT' || state === 'RATE_LIMITED' || state === 'TIMED_OUT' || state === 'STALE' || state === 'INTERRUPTED' || state === 'AWAITING_BOSS' || state === 'PLAN_PENDING') {
    return 'gold';
  }
  if (state === 'RUNNING' || state === 'VERIFYING' || state === 'REVIEWING' || state === 'EXECUTING' || state === 'PLANNING' || state === 'QUEUED') {
    return 'cold';
  }
  const fallback = stateTone(state);
  if (fallback === 'done') return 'green';
  if (fallback === 'bad') return 'hot';
  if (fallback === 'attention') return 'gold';
  if (fallback === 'active') return 'cold';
  return 'dim';
}

function cssVarForTone(tone: 'hot' | 'gold' | 'cold' | 'green' | 'dim'): string {
  switch (tone) {
    case 'hot':
      return 'var(--hb-hot)';
    case 'gold':
      return 'var(--hb-gold)';
    case 'cold':
      return 'var(--hb-cold)';
    case 'green':
      return 'var(--hb-green)';
    default:
      return 'var(--hb-wire)';
  }
}

function clipText(raw: string, max: number): string {
  const chars = [...raw.trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

function sampleEventTicks(points: readonly TimelineEventPoint[], maxTicks = 6): readonly TimelineEventPoint[] {
  if (points.length <= maxTicks) return points;
  const result: TimelineEventPoint[] = [];
  const used = new Set<number>();
  for (let i = 0; i < maxTicks; i++) {
    const idx = Math.round((i * (points.length - 1)) / (maxTicks - 1));
    if (!used.has(idx)) {
      used.add(idx);
      const pt = points[idx];
      if (pt) result.push(pt);
    }
  }
  return result;
}

function defaultNodeForTasks(tasks: readonly TaskRow[]): string {
  // 优先聚焦待人工介入或正在执行的任务，其次第一个任务
  const attention = tasks.find((t) =>
    ['APPROVAL_PENDING', 'NEEDS_INPUT', 'MERGE_CONFLICT', 'REVIEWING', 'RATE_LIMITED', 'BLOCKED', 'FAILED'].includes(t.state),
  );
  if (attention) return attention.id;
  const running = tasks.find((t) => t.state === 'RUNNING' || t.state === 'VERIFYING');
  if (running) return running.id;
  return tasks[0]?.id ?? PLAN_START_ID;
}

export function OrchestraCanvas(props: OrchestraCanvasProps) {
  const { overview: o, planId, compact = false, highlightedTaskId = null, onHoverTask, showScheduleLink = false } = props;
  const shell = useOptionalHarborShell();
  const cache = useCache();
  const prefs = shell?.prefs ?? DEFAULT_HARBOR_PREFS;

  const openTaskDetail = useCallback(
    (taskId: string) => {
      if (shell) {
        shell.openTask(taskId);
      } else {
        go({ view: 'flow', id: planId, task: taskId });
      }
    },
    [shell, planId],
  );

  // 拉取真实计划时间线（无 planId 时使用哨兵空请求，不打网络）
  const queryKey = planId ? `timeline:${planId}` : 'timeline:__none__';
  const timelineEntry = useQuery<PlanTimelineResponse | null>(queryKey, () =>
    planId ? apiGet<PlanTimelineResponse>(`/api/plans/${encodeURIComponent(planId)}/timeline`) : Promise.resolve(null),
  );

  const [lens, setLensState] = useState<OrchestraLens>(() => (planId ? (planMemory.get(planId)?.lens ?? 'graph') : 'graph'));
  const [selectedNodeId, setSelectedNodeIdState] = useState<string | null>(() =>
    planId ? (planMemory.get(planId)?.selectedNodeId ?? null) : null,
  );
  const [cursorIndex, setCursorIndexState] = useState<number | null>(() =>
    planId ? (planMemory.get(planId)?.cursorIndex ?? null) : null,
  );
  const [playing, setPlaying] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [wires, setWires] = useState<readonly WirePath[]>([]);

  const viewportRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const nodeElMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const dragRef = useRef<{ active: boolean; pointerId: number; startX: number; startY: number; origX: number; origY: number } | null>(null);

  // 切计划时恢复该计划上次记忆的视角/节点，并停止回放与重置平移缩放
  useEffect(() => {
    setPlaying(false);
    setScale(1);
    setPan({ x: 0, y: 0 });
    if (!planId) {
      setLensState('graph');
      setSelectedNodeIdState(null);
      setCursorIndexState(null);
      return;
    }
    const saved = planMemory.get(planId);
    setLensState(saved?.lens ?? 'graph');
    setSelectedNodeIdState(saved?.selectedNodeId ?? null);
    setCursorIndexState(saved?.cursorIndex ?? null);
  }, [planId]);

  const updateMemory = useCallback(
    (patch: Partial<PlanCanvasMemory>) => {
      if (!planId) return;
      const cur = planMemory.get(planId) ?? { selectedNodeId: null, lens: 'graph', cursorIndex: null };
      planMemory.set(planId, { ...cur, ...patch });
    },
    [planId],
  );

  const setLens = useCallback(
    (next: OrchestraLens) => {
      setPlaying(false);
      setLensState(next);
      updateMemory({ lens: next });
    },
    [updateMemory],
  );

  const selectNode = useCallback(
    (nodeId: string) => {
      setSelectedNodeIdState(nodeId);
      updateMemory({ selectedNodeId: nodeId });
    },
    [updateMemory],
  );

  const setCursor = useCallback(
    (idx: number | null) => {
      setCursorIndexState(idx);
      updateMemory({ cursorIndex: idx });
    },
    [updateMemory],
  );

  // 全屏模式 Esc 退出
  useEffect(() => {
    if (!immersive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !shell?.settingsOpen) {
        e.preventDefault();
        setImmersive(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [immersive, shell?.settingsOpen]);

  const timelineData: PlanTimelineResponse | null = timelineEntry.status === 'ok' ? timelineEntry.data : null;
  const plan: PlanRow | null = timelineData?.plan ?? (planId ? (o.plans.find((p) => p.id === planId) ?? null) : null);
  const tasks: readonly TaskRow[] = timelineData?.tasks ?? EMPTY_TASKS;

  const timelineModel = useMemo(() => (timelineData ? buildPlanTimeline(timelineData) : null), [timelineData]);
  const totalPoints = timelineModel?.points.length ?? 0;

  // 当前游标下标（null 表示停在最新事件）
  const effectiveCursorIndex = useMemo(() => {
    if (!timelineModel || !timelineModel.hasEvents) return -1;
    if (cursorIndex === null) return totalPoints - 1;
    return Math.max(0, Math.min(totalPoints - 1, cursorIndex));
  }, [timelineModel, cursorIndex, totalPoints]);

  const isHistoricalReplay = Boolean(timelineModel?.hasEvents && cursorIndex !== null && effectiveCursorIndex < totalPoints - 1);

  const snapshot = useMemo(() => {
    if (!timelineData || !timelineModel) return null;
    return snapshotTimelineAtIndex(timelineModel, timelineData, effectiveCursorIndex);
  }, [timelineData, timelineModel, effectiveCursorIndex]);

  // 播放定时器：从当前游标逐事件推进，到达末条自动停止（避免在 state updater 中产生副作用）
  const cursorRef = useRef(effectiveCursorIndex);
  cursorRef.current = effectiveCursorIndex;
  useEffect(() => {
    if (!playing || !timelineModel || totalPoints <= 1) return;
    const id = window.setInterval(() => {
      const next = cursorRef.current + 1;
      if (next >= totalPoints - 1) {
        setCursor(totalPoints - 1);
        setPlaying(false);
      } else {
        setCursor(next);
      }
    }, 1400);
    return () => window.clearInterval(id);
  }, [playing, timelineModel, totalPoints, setCursor]);

  const empById = useMemo(() => new Map<string, OverviewEmployee>(o.employees.map((e) => [e.id, e])), [o.employees]);
  const project = useMemo(() => (plan ? (o.projects.find((p) => p.id === plan.projectId) ?? null) : null), [o.projects, plan]);
  const managerEmp = useMemo(() => {
    if (!project) return o.chief ? (empById.get(o.chief.id) ?? null) : null;
    return (project.manager ? empById.get(project.manager) : undefined) ?? (o.chief ? (empById.get(o.chief.id) ?? null) : null);
  }, [project, empById, o.chief]);

  const dag = useMemo(() => layoutTaskDag(tasks), [tasks]);

  // 构建图内所有节点（起点 + 分层任务 + 整合交付终点）
  const { columns, nodeMap, edges, parentsByNode, childrenByNode } = useMemo(() => {
    if (!plan || tasks.length === 0) {
      return {
        columns: [] as Array<{ key: string; nodeIds: string[] }>,
        nodeMap: new Map<string, GraphNodeMeta>(),
        edges: [] as Array<{ fromId: string; toId: string }>,
        parentsByNode: new Map<string, string[]>(),
        childrenByNode: new Map<string, string[]>(),
      };
    }

    const planStateNow = isHistoricalReplay && snapshot ? snapshot.planState : plan.state;
    const taskStateOf = (t: TaskRow): string =>
      isHistoricalReplay && snapshot ? (snapshot.taskStates[t.id] ?? t.state) : t.state;

    const map = new Map<string, GraphNodeMeta>();
    const startDone = !['CREATED', 'PLANNING', 'PLAN_PENDING', 'AWAITING_BOSS'].includes(planStateNow);
    const startStatus = startDone ? 'COMPLETED' : planStateNow;

    map.set(PLAN_START_ID, {
      id: PLAN_START_ID,
      kind: 'start',
      title: '确认范围',
      subtitle: plan.ctx.reviewer === 'boss' ? '直接派活' : managerEmp ? `${managerEmp.name} · ${adapterLabel(managerEmp.adapter)}` : '协调 Agent 统筹',
      status: startStatus,
      statusLabel: startDone ? '已确认' : (STATE_LABEL[planStateNow] ?? planStateNow),
      tone: startDone ? 'green' : harborToneForState(planStateNow),
      scope: project ? `${project.name} · ${project.targetBranch ?? 'main'}` : plan.projectId,
      desc: plan.goal ? clipText(plan.goal, 140) : '拆解计划目标并分配任务边界。',
      employee: managerEmp,
      task: null,
      hint: `${tasks.length} 项任务`,
    });

    let completedCount = 0;
    let cancelledCount = 0;
    let unfinishedCount = 0;

    for (const t of tasks) {
      const st = taskStateOf(t);
      if (st === 'COMPLETED') completedCount += 1;
      else if (st === 'CANCELLED') cancelledCount += 1;
      else unfinishedCount += 1;

      const emp = t.employeeId ? (empById.get(t.employeeId) ?? null) : null;
      const scopeText = t.ownedPaths.length > 0 ? t.ownedPaths.join(', ') : (t.worktreePath ?? '独立任务工作区');
      const diffCount = t.diffFiles ? t.diffFiles.length : null;
      const hintParts: string[] = [];
      if (diffCount !== null && diffCount > 0) hintParts.push(`${diffCount} 文件`);
      if (t.ctx.reworkCount > 0) hintParts.push(`返工 #${t.ctx.reworkCount}`);
      if (st === 'RATE_LIMITED' && t.resumeAfterAt) {
        hintParts.push(`待 ${formatClockTime(Date.parse(t.resumeAfterAt))} 续跑`);
      }

      map.set(t.id, {
        id: t.id,
        kind: 'task',
        title: t.title,
        subtitle: emp ? `${emp.name} · ${adapterLabel(emp.adapter)}` : (t.employeeId ?? '未指派'),
        status: st,
        statusLabel: STATE_LABEL[st] ?? st,
        tone: harborToneForState(st),
        scope: scopeText,
        desc:
          st === 'CANCELLED'
            ? '已取消，合并时会自动排除本任务变更。'
            : clipText(t.brief || '在独立 Git Worktree 内执行，点击查看任务详情。', 140),
        employee: emp,
        task: t,
        hint: hintParts.join(' · '),
      });
    }

    const finishStatus = unfinishedCount > 0 && planStateNow === 'EXECUTING' ? 'PENDING' : planStateNow;
    const finishLabel =
      planStateNow === 'MERGED'
        ? '已合并'
        : planStateNow === 'READY_FOR_BOSS'
          ? '待确认合并'
          : planStateNow === 'CANCELLED'
            ? '已取消'
            : planStateNow === 'FAILED'
              ? '失败'
              : unfinishedCount > 0
                ? '等待前置任务'
                : (STATE_LABEL[planStateNow] ?? planStateNow);

    map.set(PLAN_FINISH_ID, {
      id: PLAN_FINISH_ID,
      kind: 'finish',
      title: '整合交付',
      subtitle: '本机沙箱 · 集成分支',
      status: finishStatus,
      statusLabel: finishLabel,
      tone: planStateNow === 'MERGED' || planStateNow === 'READY_FOR_BOSS' ? 'green' : harborToneForState(finishStatus),
      scope: `integration → ${project?.targetBranch ?? 'main'}`,
      desc:
        unfinishedCount > 0
          ? `还有 ${unfinishedCount} 项未收尾（已完成 ${completedCount}${cancelledCount > 0 ? ` · 已取消 ${cancelledCount}` : ''}）。`
          : `已完成 ${completedCount} / ${tasks.length} 项${cancelledCount > 0 ? `（已排除 ${cancelledCount} 项取消任务）` : ''}。`,
      employee: null,
      task: null,
      hint: unfinishedCount > 0 ? `剩 ${unfinishedCount} 项` : `${completedCount}/${tasks.length}`,
    });

    const cols: Array<{ key: string; nodeIds: string[] }> = [
      { key: 'col-start', nodeIds: [PLAN_START_ID] },
      ...dag.columns.map((c) => ({ key: `col-layer-${c.depth}`, nodeIds: c.tasks.map((t) => t.id) })),
      { key: 'col-finish', nodeIds: [PLAN_FINISH_ID] },
    ];

    const allEdges: Array<{ fromId: string; toId: string }> = [];
    const parents = new Map<string, string[]>();
    const children = new Map<string, string[]>();
    const addEdge = (fromId: string, toId: string) => {
      allEdges.push({ fromId, toId });
      const pList = parents.get(toId) ?? [];
      pList.push(fromId);
      parents.set(toId, pList);
      const cList = children.get(fromId) ?? [];
      cList.push(toId);
      children.set(fromId, cList);
    };

    for (const t of tasks) {
      const deps = dag.parentsById[t.id] ?? [];
      if (deps.length === 0) addEdge(PLAN_START_ID, t.id);
      const kids = dag.childrenById[t.id] ?? [];
      if (kids.length === 0) addEdge(t.id, PLAN_FINISH_ID);
    }
    for (const e of dag.edges) {
      addEdge(e.fromId, e.toId);
    }

    return { columns: cols, nodeMap: map, edges: allEdges, parentsByNode: parents, childrenByNode: children };
  }, [plan, tasks, dag, empById, managerEmp, project, isHistoricalReplay, snapshot]);

  // 确保选中节点有效（若未选或已不在当前计划，自动挑默认焦点节点）
  const activeNodeId = useMemo(() => {
    if (selectedNodeId && nodeMap.has(selectedNodeId)) return selectedNodeId;
    if (tasks.length > 0) return defaultNodeForTasks(tasks);
    return null;
  }, [selectedNodeId, nodeMap, tasks]);

  const activeNode = activeNodeId ? (nodeMap.get(activeNodeId) ?? null) : null;

  // 计算 SVG 贝塞尔连线（跟随容器尺寸、缩放与节点结构变化自动重排；值相等时短路避免同步渲染死循环）
  const recomputeWires = useCallback(() => {
    const board = boardRef.current;
    if (!board || lens !== 'graph' || edges.length === 0) {
      setWires((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const mobile = board.clientWidth <= 620;
    if (mobile) {
      setWires((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const rect = board.getBoundingClientRect();
    const effScale = scale > 0 ? scale : 1;
    const nextWires: WirePath[] = [];

    for (const e of edges) {
      const fromEl = nodeElMapRef.current.get(e.fromId);
      const toEl = nodeElMapRef.current.get(e.toId);
      if (!fromEl || !toEl) continue;
      const fr = fromEl.getBoundingClientRect();
      const tr = toEl.getBoundingClientRect();

      const x1 = (fr.right - rect.left) / effScale;
      const y1 = (fr.top + fr.height / 2 - rect.top) / effScale;
      const x2 = (tr.left - rect.left) / effScale;
      const y2 = (tr.top + tr.height / 2 - rect.top) / effScale;
      const midX = (x1 + x2) / 2;
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${midX.toFixed(1)} ${y1.toFixed(1)}, ${midX.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;

      const fromMeta = nodeMap.get(e.fromId);
      const toMeta = nodeMap.get(e.toId);
      const fromDone = fromMeta?.status === 'COMPLETED' || fromMeta?.status === 'MERGED';
      const toRunning = Boolean(toMeta && ['RUNNING', 'VERIFYING', 'REVIEWING', 'QUEUED'].includes(toMeta.status));
      const stroke = fromDone ? cssVarForTone(toRunning && toMeta ? toMeta.tone : 'green') : 'var(--hb-wire)';

      nextWires.push({
        key: `${e.fromId}->${e.toId}`,
        d,
        x1,
        y1,
        x2,
        y2,
        stroke,
        dashed: !fromDone,
        flowing: fromDone && toRunning && prefs.motion,
      });
    }
    setWires((prev) => (sameWires(prev, nextWires) ? prev : nextWires));
  }, [edges, lens, nodeMap, prefs.motion, scale]);

  useLayoutEffect(() => {
    recomputeWires();
  }, [recomputeWires, columns, immersive]);

  useEffect(() => {
    const vp = viewportRef.current;
    const board = boardRef.current;
    if (!vp || !board || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => recomputeWires());
    ro.observe(vp);
    ro.observe(board);
    return () => ro.disconnect();
  }, [recomputeWires]);

  // 鼠标拖拽平移画布
  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const vp = viewportRef.current;
    if (!vp || e.button !== 0 || vp.clientWidth <= 620) return;
    if ((e.target as HTMLElement | null)?.closest('button')) return;
    vp.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const vp = viewportRef.current;
    if (!drag || !drag.active || !vp) return;
    const maxDx = Math.max(120, vp.clientWidth * 0.45 * scale);
    const maxDy = Math.max(100, vp.clientHeight * 0.45 * scale);
    const nx = Math.max(-maxDx, Math.min(maxDx, drag.origX + (e.clientX - drag.startX)));
    const ny = Math.max(-maxDy, Math.min(maxDy, drag.origY + (e.clientY - drag.startY)));
    setPan({ x: nx, y: ny });
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  const adjustScale = (delta: number) => {
    setScale((prev) => Math.round(Math.max(MIN_SCALE, Math.min(MAX_SCALE, prev + delta)) * 100) / 100);
  };

  const resetZoom = () => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  // 空计划状态（绝对不渲染任何假数据）
  if (!planId || !plan) {
    return (
      <section className="hb-studio" data-testid="orchestra-empty">
        <div className="hb-empty">
          <IconWorkflow size={26} />
          <h3>当前暂无进行中的协作计划</h3>
          <p>发起新计划或过夜派发后，这里会实时展示多 Agent 协作拓扑图与基于真实事件的时间线回放。</p>
          <div className="hb-wrap" style={{ justifyContent: 'center', marginTop: 14 }}>
            <button type="button" className="hb-btn hb-btn-primary" onClick={() => go({ view: 'night' })}>
              <IconMoon size={14} />
              发起过夜派发
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-outline"
              onClick={() => (shell ? shell.openCreate('plan') : go({ view: 'projects' }))}
            >
              <IconPlus size={14} />
              新建计划
            </button>
          </div>
        </div>
      </section>
    );
  }

  const showFullInspector = !compact || immersive;
  const activeParents = activeNode ? (parentsByNode.get(activeNode.id) ?? []) : [];
  const activeChildren = activeNode ? (childrenByNode.get(activeNode.id) ?? []) : [];
  const sampledTicks = timelineModel ? sampleEventTicks(timelineModel.points, 6) : [];

  const handleTogglePlay = () => {
    if (!timelineModel || totalPoints <= 1) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (effectiveCursorIndex >= totalPoints - 1) {
      setCursor(0);
    }
    setPlaying(true);
  };

  const planSummaryText = (() => {
    if (isHistoricalReplay && snapshot?.activeEvent) {
      return `回放至 ${formatClockTime(snapshot.atMs, { withSeconds: true })} · ${snapshot.activeEvent.label}`;
    }
    const done = tasks.filter((t) => t.state === 'COMPLETED').length;
    const cancelled = tasks.filter((t) => t.state === 'CANCELLED').length;
    const left = tasks.length - done - cancelled;
    if (tasks.length === 0) return STATE_LABEL[plan.state] ?? plan.state;
    return `${done} / ${tasks.length} 项完成${left > 0 ? ` · 剩余 ${left} 项` : ''}${cancelled > 0 ? ` · 已取消 ${cancelled} 项` : ''}`;
  })();

  const renderPrimaryAction = (node: GraphNodeMeta) => {
    if (node.kind === 'task' && node.task) {
      const st = node.task.state;
      if (st === 'REVIEWING' || st === 'MERGE_CONFLICT') {
        return (
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            onClick={() => go({ view: 'review', id: node.task!.id })}
          >
            去审阅
            <IconArrowUpRight size={14} />
          </button>
        );
      }
      if (st === 'APPROVAL_PENDING') {
        return (
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            onClick={() => go({ view: 'inbox', task: node.task!.id })}
          >
            处理审批
            <IconArrowUpRight size={14} />
          </button>
        );
      }
      if (st === 'NEEDS_INPUT') {
        return (
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            onClick={() => go({ view: 'inbox', task: node.task!.id })}
          >
            前往答复
            <IconArrowUpRight size={14} />
          </button>
        );
      }
      return (
        <button type="button" className="hb-btn hb-btn-primary" onClick={() => openTaskDetail(node.task!.id)}>
          任务详情
          <IconArrowUpRight size={14} />
        </button>
      );
    }
    return (
      <button type="button" className="hb-btn hb-btn-primary" onClick={() => go({ view: 'plan', id: plan.id })}>
        计划详情
        <IconArrowUpRight size={14} />
      </button>
    );
  };

  return (
    <section
      className={`hb-studio ${immersive ? 'is-immersive' : ''}`.trim()}
      data-testid="orchestra-canvas"
      data-plan-id={plan.id}
      aria-label={`协作画布 · ${plan.title}`}
    >
      {/* 画布顶栏：计划标题、状态、视角切换与全屏按钮 */}
      <div className="hb-studiohead">
        <div className="hb-studiohead-meta">
          <strong className="hb-clip">{plan.title}</strong>
          <span className={`hb-badge tone-${isHistoricalReplay ? 'cold' : harborToneForState(plan.state)}`}>
            {isHistoricalReplay ? '历史时刻' : (STATE_LABEL[plan.state] ?? plan.state)}
          </span>
          {plan.overnightEnabled ? <span className="hb-badge tone-purple">过夜续航</span> : null}
          <small className="hb-fine">{planSummaryText}</small>
        </div>

        <div className="hb-studiohead-actions">
          <div className="hb-studio-tabs" role="tablist" aria-label="画布视角切换">
            <button
              type="button"
              role="tab"
              aria-selected={lens === 'graph'}
              className={`hb-btn ${lens === 'graph' ? 'is-chosen' : ''}`}
              data-testid="orchestra-tab-graph"
              onClick={() => setLens('graph')}
            >
              协作图
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={lens === 'timeline'}
              className={`hb-btn ${lens === 'timeline' ? 'is-chosen' : ''}`}
              data-testid="orchestra-tab-timeline"
              onClick={() => setLens('timeline')}
            >
              时间线
            </button>
          </div>

          {isHistoricalReplay ? (
            <button
              type="button"
              className="hb-btn hb-btn-quiet"
              onClick={() => {
                setPlaying(false);
                setCursor(null);
              }}
            >
              回到实时
            </button>
          ) : null}

          {showScheduleLink ? (
            <button type="button" className="hb-btn hb-btn-quiet" onClick={() => go({ view: 'schedule' })}>
              <IconGauge size={14} />
              运行调度
            </button>
          ) : null}

          <button
            type="button"
            className="hb-btn hb-btn-sq"
            data-testid="orchestra-fullscreen-btn"
            aria-label={immersive ? '退出全屏画布' : '全屏沉浸模式'}
            title={immersive ? '退出全屏（Esc）' : '全屏沉浸模式'}
            onClick={() => {
              setImmersive((v) => !v);
              resetZoom();
            }}
          >
            {immersive ? <IconMinimize size={15} /> : <IconMaximize size={15} />}
          </button>
        </div>
      </div>

      {/* 加载与报错态 */}
      {timelineEntry.status === 'loading' ? (
        <div className="hb-graphfield">
          <div className="hb-empty" aria-busy="true">
            正在加载计划真实拓扑与时间线事件…
          </div>
        </div>
      ) : timelineEntry.status === 'error' && timelineEntry.data === undefined ? (
        <div className="hb-graphfield" style={{ padding: 14 }}>
          <ErrorBox message={`时间线加载失败：${timelineEntry.error}`} onRetry={() => cache.invalidate(queryKey)} />
        </div>
      ) : (
        <>
          <div className="hb-graphfield">
            {lens === 'graph' ? (
              tasks.length === 0 ? (
                <div className="hb-empty" data-testid="orchestra-graph-empty">
                  <IconWorkflow size={24} />
                  <h3>该计划尚未拆解出任务节点</h3>
                  <p>
                    当前计划状态为「{STATE_LABEL[plan.state] ?? plan.state}」，待协调 Agent 拆解任务或添加任务后将自动呈现协作拓扑图。
                  </p>
                  <div className="hb-wrap" style={{ justifyContent: 'center', marginTop: 12 }}>
                    <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'plan', id: plan.id })}>
                      查看计划详情
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  ref={viewportRef}
                  className="hb-viewport"
                  data-testid="orchestra-viewport"
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                >
                  <div
                    ref={boardRef}
                    className="hb-boardarea"
                    style={{
                      transform:
                        typeof window !== 'undefined' && viewportRef.current && viewportRef.current.clientWidth <= 620
                          ? 'none'
                          : `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
                    }}
                  >
                    <svg className="hb-wirelayer" aria-hidden="true">
                      {wires.map((w) => (
                        <g key={w.key} fill="none" stroke={w.stroke}>
                          <path
                            d={w.d}
                            strokeWidth={1.6}
                            strokeDasharray={w.dashed ? '5 5' : undefined}
                            opacity={w.dashed ? 0.78 : 0.68}
                          />
                          {w.flowing ? (
                            <path
                              d={w.d}
                              className="hb-flowdash"
                              strokeDasharray="5 31"
                              strokeWidth={2.8}
                              strokeLinecap="round"
                            />
                          ) : null}
                          <circle cx={w.x1} cy={w.y1} r={3.2} strokeWidth={1.5} fill="var(--hb-panel)" />
                          <circle cx={w.x2} cy={w.y2} r={3.2} strokeWidth={1.5} fill="var(--hb-panel)" />
                        </g>
                      ))}
                    </svg>

                    {columns.map((col) => (
                      <div key={col.key} className="hb-stationcol">
                        {col.nodeIds.map((nid) => {
                          const meta = nodeMap.get(nid);
                          if (!meta) return null;
                          const pressed = activeNodeId === nid;
                          const linked = Boolean(meta.task && highlightedTaskId === meta.task.id);
                          const isDone = meta.status === 'COMPLETED' || meta.status === 'MERGED';
                          return (
                            <button
                              key={nid}
                              ref={(el) => {
                                if (el) nodeElMapRef.current.set(nid, el);
                                else nodeElMapRef.current.delete(nid);
                              }}
                              type="button"
                              className={`hb-station tone-${meta.tone} ${linked ? 'is-linked' : ''}`.trim()}
                              aria-pressed={pressed}
                              data-testid={meta.task ? `orchestra-node-${meta.task.id}` : `orchestra-node-${nid}`}
                              data-task-id={meta.task?.id}
                              onClick={() => selectNode(nid)}
                              onMouseEnter={() => {
                                if (meta.task) onHoverTask?.(meta.task.id);
                              }}
                              onMouseLeave={() => {
                                if (meta.task) onHoverTask?.(null);
                              }}
                              onFocus={() => {
                                if (meta.task) onHoverTask?.(meta.task.id);
                              }}
                              onBlur={() => {
                                if (meta.task) onHoverTask?.(null);
                              }}
                            >
                              <span className="hb-station-head">
                                {meta.employee ? (
                                  <span
                                    className={`hb-av ${avatarTone(meta.employee.id, meta.employee.id === o.chief?.id)}`}
                                    aria-hidden="true"
                                  >
                                    {meta.employee.name.slice(0, 1)}
                                  </span>
                                ) : (
                                  <span className="hb-execmark" aria-hidden="true">
                                    <IconTerminal size={15} />
                                  </span>
                                )}
                                <span className="hb-fill">
                                  <strong className="hb-station-title hb-clip">{meta.title}</strong>
                                  <small className="hb-station-sub hb-clip">{meta.subtitle}</small>
                                </span>
                              </span>
                              <span className="hb-station-ribbon">
                                <span className="hb-statepin">
                                  {isDone ? <IconCheck size={11} /> : <i />}
                                  {meta.statusLabel}
                                </span>
                                {meta.hint ? <small className="hb-fine hb-clip">{meta.hint}</small> : null}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>

                  {/* 缩放与重置控件（60%–200%） */}
                  <div className="hb-viewkeys" role="group" aria-label="画布缩放控制">
                    <button
                      type="button"
                      className="hb-btn hb-btn-sq"
                      data-testid="orchestra-zoom-out"
                      aria-label="缩小画布"
                      disabled={scale <= MIN_SCALE}
                      onClick={() => adjustScale(-SCALE_STEP)}
                    >
                      <IconMinus size={14} />
                    </button>
                    <button
                      type="button"
                      className="hb-btn"
                      data-testid="orchestra-zoom-reset"
                      aria-label="重置缩放并适应画布"
                      onClick={resetZoom}
                    >
                      {Math.round(scale * 100)}%
                    </button>
                    <button
                      type="button"
                      className="hb-btn hb-btn-sq"
                      data-testid="orchestra-zoom-in"
                      aria-label="放大画布"
                      disabled={scale >= MAX_SCALE}
                      onClick={() => adjustScale(SCALE_STEP)}
                    >
                      <IconPlus size={14} />
                    </button>
                  </div>
                </div>
              )
            ) : /* 时间线视图（100% 真实事件驱动，无事件渲染诚实空态） */
            !timelineModel || !timelineModel.hasEvents ? (
              <div className="hb-empty" data-testid="orchestra-timeline-empty">
                <IconClock size={24} />
                <h3>暂无真实时间线事件</h3>
                <p>当前计划还没有落库的运行事件。待计划开始拆解或任务产生状态跃迁后，这里会自动重建真实时间线与回放滑块。</p>
              </div>
            ) : (
              <>
                <div className="hb-timesheet" data-testid="orchestra-timesheet">
                  <div className="hb-fine">任务 / 阶段</div>
                  <div className="hb-axislabels" aria-label="时间刻度">
                    {timelineModel.ticks.map((tk, i) => (
                      <small key={`${tk.ms}-${i}`} style={{ left: `${tk.pct}%` }}>
                        {tk.label}
                      </small>
                    ))}
                  </div>

                  {timelineModel.rows.length === 0 ? (
                    <>
                      <div className="hb-fine">计划事件</div>
                      <div className="hb-timebars">
                        {timelineModel.points.map((pt) => (
                          <button
                            key={pt.seq}
                            type="button"
                            className="hb-timeband kind-waiting"
                            aria-pressed={pt.index === effectiveCursorIndex}
                            title={`${formatClockTime(pt.ms, { withSeconds: true })} · ${pt.label}`}
                            style={{ left: `${Math.min(98, pt.pct)}%`, width: '2%' }}
                            onClick={() => {
                              setPlaying(false);
                              setCursor(pt.index);
                            }}
                          />
                        ))}
                        {snapshot ? <span className="hb-needle is-first" style={{ left: `${snapshot.pct}%` }} /> : null}
                      </div>
                    </>
                  ) : (
                    timelineModel.rows.map((row, rowIdx) => {
                      const isChosen = activeNodeId === row.taskId;
                      const isLinked = highlightedTaskId === row.taskId;
                      return (
                        <div key={row.taskId} style={{ display: 'contents' }}>
                          <button
                            type="button"
                            className={`hb-btn hb-timekey hb-clip ${isChosen ? 'is-chosen' : ''} ${isLinked ? 'is-linked' : ''}`.trim()}
                            data-testid={`timeline-row-${row.taskId}`}
                            onClick={() => selectNode(row.taskId)}
                            onMouseEnter={() => onHoverTask?.(row.taskId)}
                            onMouseLeave={() => onHoverTask?.(null)}
                            onFocus={() => onHoverTask?.(row.taskId)}
                            onBlur={() => onHoverTask?.(null)}
                          >
                            <span className="hb-clip">{row.title}</span>
                          </button>
                          <div className="hb-timebars">
                            {row.segments.map((seg, sIdx) => {
                              const pressed = isChosen && seg.eventIndex === effectiveCursorIndex;
                              const showText = seg.widthPct >= 14 && seg.durationMs >= 60_000;
                              return (
                                <button
                                  key={`${seg.taskId}-${sIdx}-${seg.startMs}`}
                                  type="button"
                                  className={`hb-timeband kind-${seg.kind}`}
                                  aria-pressed={pressed}
                                  title={`${row.title} · ${BAND_KIND_LABEL[seg.kind]}（${STATE_LABEL[seg.state] ?? seg.state}）· ${formatDurationBrief(seg.durationMs)}`}
                                  style={{ left: `${seg.startPct}%`, width: `${seg.widthPct}%` }}
                                  onClick={() => {
                                    setPlaying(false);
                                    selectNode(row.taskId);
                                    setCursor(seg.eventIndex);
                                  }}
                                >
                                  {showText ? formatDurationBrief(seg.durationMs) : ''}
                                </button>
                              );
                            })}
                            {snapshot ? (
                              <span
                                className={`hb-needle ${rowIdx === 0 ? 'is-first' : ''}`.trim()}
                                data-testid={rowIdx === 0 ? 'timeline-needle' : undefined}
                                style={{ left: `${snapshot.pct}%` }}
                              />
                            ) : null}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="hb-chartnote">
                  {(
                    [
                      ['running', 'var(--hb-cold)'],
                      ['rate_limited', 'var(--hb-gold)'],
                      ['verifying', 'var(--hb-purple)'],
                      ['waiting', 'var(--hb-dim)'],
                      ['completed', 'var(--hb-green)'],
                      ['cancelled', 'var(--hb-hot)'],
                    ] as ReadonlyArray<[TimelineBandKind, string]>
                  ).map(([k, color]) => (
                    <span key={k} className="hb-legend-dot">
                      <i style={{ background: color }} />
                      {BAND_KIND_LABEL[k]}
                    </span>
                  ))}
                  {timelineModel.truncated ? (
                    <span className="hb-badge tone-gold">事件较多，已展示前 {timelineModel.points.length} 条</span>
                  ) : null}
                </div>

                {/* 真实时间线回放控制器 */}
                <div className="hb-scrub" data-testid="timeline-scrubber">
                  <button
                    type="button"
                    className="hb-btn hb-scrub-play"
                    data-testid="timeline-play-btn"
                    disabled={totalPoints <= 1}
                    onClick={handleTogglePlay}
                  >
                    {playing ? <IconPause size={14} /> : <IconPlay size={14} />}
                    {playing ? '暂停' : '回放'}
                  </button>

                  <div className="hb-steprail">
                    <input
                      type="range"
                      min={0}
                      max={Math.max(0, totalPoints - 1)}
                      step={1}
                      value={Math.max(0, effectiveCursorIndex)}
                      aria-label="逐事件回放滑块"
                      aria-valuetext={
                        snapshot?.activeEvent
                          ? `${formatClockTime(snapshot.atMs, { withSeconds: true })} ${snapshot.activeEvent.label}`
                          : '暂无事件'
                      }
                      disabled={totalPoints <= 1}
                      onChange={(e) => {
                        setPlaying(false);
                        const idx = Number(e.target.value);
                        setCursor(idx);
                        const pt = timelineModel.points[idx];
                        if (pt?.taskId && nodeMap.has(pt.taskId)) {
                          selectNode(pt.taskId);
                        }
                      }}
                    />
                    {sampledTicks.length > 0 ? (
                      <div className="hb-ticks">
                        {sampledTicks.map((pt) => (
                          <button
                            key={pt.seq}
                            type="button"
                            className={`hb-btn ${pt.index === effectiveCursorIndex ? 'is-mark' : ''}`}
                            title={pt.label}
                            onClick={() => {
                              setPlaying(false);
                              setCursor(pt.index);
                              if (pt.taskId && nodeMap.has(pt.taskId)) {
                                selectNode(pt.taskId);
                              }
                            }}
                          >
                            {formatClockTime(pt.ms)}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="hb-scrub-caption">
                    <div className="hb-row" style={{ gap: 8 }}>
                      <b>{snapshot ? formatClockTime(snapshot.atMs, { withSeconds: true }) : '--:--'}</b>
                      <small className="hb-fine">
                        事件 {Math.max(1, effectiveCursorIndex + 1)} / {totalPoints}
                      </small>
                    </div>
                    <small className="hb-fine hb-clip" title={snapshot?.activeEvent?.detail ?? ''}>
                      {snapshot?.activeEvent ? snapshot.activeEvent.label : '暂无事件'}
                    </small>
                  </div>
                </div>
              </>
            )}
          </div>

          {/* 底部节点检查器 */}
          {activeNode ? (
            showFullInspector ? (
              <div className="hb-detailrow hb-inspector" data-testid="orchestra-inspector">
                <div className="hb-inshead">
                  <div className="hb-inshead-main">
                    {activeNode.employee ? (
                      <button
                        type="button"
                        className="hb-btn hb-btn-sq"
                        style={{ padding: 0, borderRadius: '50%' }}
                        title={`查看 ${activeNode.employee.name} 的 Bot 档案`}
                        onClick={() => go({ view: 'profile', id: activeNode.employee!.id })}
                      >
                        <span
                          className={`hb-av ${avatarTone(activeNode.employee.id, activeNode.employee.id === o.chief?.id)}`}
                          aria-hidden="true"
                        >
                          {activeNode.employee.name.slice(0, 1)}
                        </span>
                      </button>
                    ) : (
                      <span className="hb-execmark" aria-hidden="true">
                        <IconTerminal size={15} />
                      </span>
                    )}
                    <div className="hb-fill">
                      <div className="hb-wrap" style={{ gap: 6 }}>
                        <strong>{activeNode.title}</strong>
                        <small className="hb-fine">{activeNode.subtitle}</small>
                      </div>
                      <div className="hb-ins-scope">{activeNode.scope}</div>
                      <div className="hb-fine" style={{ marginTop: 3 }}>
                        {activeNode.desc}
                      </div>
                    </div>
                  </div>
                  <span className={`hb-badge tone-${activeNode.tone}`}>
                    {isHistoricalReplay && snapshot ? `截至 ${formatClockTime(snapshot.atMs)} · ${activeNode.statusLabel}` : activeNode.statusLabel}
                  </span>
                </div>

                <div className="hb-insfoot">
                  <div className="hb-depends">
                    <div className="hb-depgroup">
                      <small className="hb-fine">上游</small>
                      {activeParents.length === 0 ? (
                        <small className="hb-fine">起点</small>
                      ) : (
                        activeParents.map((pid) => {
                          const pMeta = nodeMap.get(pid);
                          if (!pMeta) return null;
                          return (
                            <button
                              key={pid}
                              type="button"
                              className="hb-btn hb-depjump"
                              onClick={() => selectNode(pid)}
                            >
                              {pMeta.title}
                            </button>
                          );
                        })
                      )}
                    </div>
                    <div className="hb-depgroup">
                      <small className="hb-fine">下游</small>
                      {activeChildren.length === 0 ? (
                        <small className="hb-fine">终点</small>
                      ) : (
                        activeChildren.map((cid) => {
                          const cMeta = nodeMap.get(cid);
                          if (!cMeta) return null;
                          return (
                            <button
                              key={cid}
                              type="button"
                              className="hb-btn hb-depjump"
                              onClick={() => selectNode(cid)}
                            >
                              {cMeta.title}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>

                  <div className="hb-insactions">
                    {activeNode.task &&
                    ['REVIEWING', 'MERGE_CONFLICT', 'APPROVAL_PENDING', 'NEEDS_INPUT'].includes(activeNode.task.state) ? (
                      <button
                        type="button"
                        className="hb-btn hb-btn-outline"
                        onClick={() => openTaskDetail(activeNode.task!.id)}
                      >
                        任务详情
                      </button>
                    ) : null}
                    {renderPrimaryAction(activeNode)}
                  </div>
                </div>
              </div>
            ) : (
              <div className="hb-detailrow" data-testid="orchestra-inspector-compact">
                {activeNode.employee ? (
                  <span
                    className={`hb-av ${avatarTone(activeNode.employee.id, activeNode.employee.id === o.chief?.id)}`}
                    aria-hidden="true"
                  >
                    {activeNode.employee.name.slice(0, 1)}
                  </span>
                ) : (
                  <span className="hb-execmark" aria-hidden="true">
                    <IconTerminal size={15} />
                  </span>
                )}
                <div className="hb-fill">
                  <div className="hb-wrap" style={{ gap: 6 }}>
                    <strong>{activeNode.title}</strong>
                    <span className="hb-ins-scope hb-clip">{activeNode.scope}</span>
                  </div>
                  <div className="hb-fine hb-clip">{activeNode.desc}</div>
                </div>
                {renderPrimaryAction(activeNode)}
              </div>
            )
          ) : null}
        </>
      )}
    </section>
  );
}
