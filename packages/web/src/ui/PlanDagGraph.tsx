/**
 * 多 Agent DAG 协作拓扑图（零外部依赖 SVG 分层布局）：
 * - 按 dependsOn 自动拓扑分层，从左到右画出贝塞尔依赖箭头；
 * - 节点展示任务标题、实时状态色条、负责员工与载体（CLI / MCP）及首个文件写入边界；
 * - 若存在事前并行路径冲突，在冲突节点间叠加琥珀色虚线与重叠路径徽标；
 * - 点击任意节点直接打开右侧任务详情检查器。
 */
import { adapterLabel, isMcpAdapter } from '../lib/adapters.ts';
import type { Overview, TaskRow } from '../lib/types.ts';
import { IconGitBranch } from './Icons.tsx';

export interface DagPathConflict {
  readonly taskAId: string;
  readonly taskBId: string;
  readonly overlappingPaths: readonly string[];
}

const NODE_W = 232;
const NODE_H = 84;
const COL_GAP = 64;
const ROW_GAP = 28;
const PAD_X = 20;
const PAD_Y = 20;

const STATE_LABEL: Record<string, string> = {
  PENDING: '待依赖',
  QUEUED: '排队中',
  RUNNING: '执行中',
  APPROVAL_PENDING: '待审批',
  NEEDS_INPUT: '有问题',
  VERIFYING: '验证中',
  REVIEWING: '待验收',
  MERGE_CONFLICT: '合并冲突',
  STALE: '基线过期',
  COMPLETED: '已完成',
  CANCELLED: '已取消',
  BLOCKED: '阻塞',
  FAILED: '失败',
  TIMED_OUT: '超时',
  RATE_LIMITED: '限流',
  INTERRUPTED: '中断',
};

function stateColor(state: string): string {
  if (state === 'COMPLETED') return 'var(--ok)';
  if (state === 'RUNNING' || state === 'VERIFYING') return 'var(--accent)';
  if (state === 'APPROVAL_PENDING' || state === 'MERGE_CONFLICT' || state === 'FAILED' || state === 'BLOCKED') return 'var(--danger)';
  if (state === 'NEEDS_INPUT' || state === 'REVIEWING' || state === 'STALE' || state === 'RATE_LIMITED' || state === 'TIMED_OUT') return 'var(--warn)';
  return 'var(--text-muted)';
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

export function PlanDagGraph(props: {
  tasks: readonly TaskRow[];
  employees: Overview['employees'];
  pathConflicts: readonly DagPathConflict[];
  onSelectTask: (taskId: string) => void;
}) {
  const tasks = props.tasks;
  if (!tasks.length) return null;

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const empById = new Map(props.employees.map((e) => [e.id, e]));

  // 1. 拓扑分层（带环保护）
  const depthMemo = new Map<string, number>();
  const depthOf = (id: string, stack = new Set<string>()): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    const t = byId.get(id);
    if (!t || !t.dependsOn.length || stack.has(id)) {
      depthMemo.set(id, 0);
      return 0;
    }
    stack.add(id);
    let maxDep = -1;
    for (const d of t.dependsOn) {
      if (byId.has(d)) maxDep = Math.max(maxDep, depthOf(d, stack));
    }
    stack.delete(id);
    const d = maxDep + 1;
    depthMemo.set(id, d);
    return d;
  };

  const cols = new Map<number, TaskRow[]>();
  let maxCol = 0;
  for (const t of tasks) {
    const d = depthOf(t.id);
    maxCol = Math.max(maxCol, d);
    const list = cols.get(d) ?? [];
    list.push(t);
    cols.set(d, list);
  }

  let maxRows = 1;
  for (const list of cols.values()) maxRows = Math.max(maxRows, list.length);

  const width = PAD_X * 2 + (maxCol + 1) * NODE_W + maxCol * COL_GAP;
  const contentH = maxRows * NODE_H + (maxRows - 1) * ROW_GAP;
  const height = PAD_Y * 2 + contentH;

  // 2. 计算节点坐标（每列垂直居中）
  const pos = new Map<string, { x: number; y: number; col: number; row: number }>();
  for (let c = 0; c <= maxCol; c++) {
    const list = cols.get(c) ?? [];
    const colH = list.length * NODE_H + Math.max(0, list.length - 1) * ROW_GAP;
    const startY = PAD_Y + (contentH - colH) / 2;
    list.forEach((t, row) => {
      pos.set(t.id, {
        x: PAD_X + c * (NODE_W + COL_GAP),
        y: startY + row * (NODE_H + ROW_GAP),
        col: c,
        row,
      });
    });
  }

  const conflictNodeIds = new Set<string>();
  for (const c of props.pathConflicts) {
    conflictNodeIds.add(c.taskAId);
    conflictNodeIds.add(c.taskBId);
  }

  return (
    <section className="dag-card" data-testid="plan-dag-graph" aria-label="多 Agent DAG 协作拓扑图">
      <div className="dag-head">
        <div className="row" style={{ margin: 0, gap: 6 }}>
          <IconGitBranch size={14} />
          <strong>多 Agent DAG 协作拓扑</strong>
          <span className="tag-mini">{maxCol + 1} 层流水线 · {tasks.length} 个隔离 Worktree 节点</span>
        </div>
        <div className="dag-legend small muted">
          <span><i style={{ background: 'var(--ok)' }} />已完成</span>
          <span><i style={{ background: 'var(--accent)' }} />执行中</span>
          <span><i style={{ background: 'var(--danger)' }} />待审批/拦截</span>
          <span><i style={{ background: 'var(--warn)' }} />待澄清/冲突</span>
        </div>
      </div>

      <div className="dag-scroll">
        <svg className="dag-svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label="任务依赖与并行冲突拓扑">
          <defs>
            <marker id="dag-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 1 1 L 9 5 L 1 9 z" fill="var(--border-strong)" />
            </marker>
            <marker id="dag-arrow-done" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 1 1 L 9 5 L 1 9 z" fill="var(--ok)" />
            </marker>
          </defs>

          {/* 依赖有向边 */}
          {tasks.flatMap((t) =>
            t.dependsOn.map((depId) => {
              const from = pos.get(depId);
              const to = pos.get(t.id);
              if (!from || !to) return null;
              const x1 = from.x + NODE_W;
              const y1 = from.y + NODE_H / 2;
              const x2 = to.x - 3;
              const y2 = to.y + NODE_H / 2;
              const dx = Math.max(26, (x2 - x1) * 0.5);
              const depDone = byId.get(depId)?.state === 'COMPLETED';
              return (
                <path
                  key={`${depId}->${t.id}`}
                  d={`M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`}
                  fill="none"
                  stroke={depDone ? 'var(--ok)' : 'var(--border-strong)'}
                  strokeOpacity={depDone ? 0.65 : 0.85}
                  strokeWidth={1.6}
                  markerEnd={depDone ? 'url(#dag-arrow-done)' : 'url(#dag-arrow)'}
                />
              );
            }),
          )}

          {/* 并行路径冲突虚线警示 */}
          {props.pathConflicts.map((c) => {
            const pA = pos.get(c.taskAId);
            const pB = pos.get(c.taskBId);
            if (!pA || !pB) return null;
            const sameCol = pA.col === pB.col;
            const top = pA.y <= pB.y ? pA : pB;
            const bot = pA.y <= pB.y ? pB : pA;
            const x1 = sameCol ? top.x + NODE_W / 2 : top.x + NODE_W / 2;
            const y1 = sameCol ? top.y + NODE_H : top.y + NODE_H / 2;
            const x2 = sameCol ? bot.x + NODE_W / 2 : bot.x + NODE_W / 2;
            const y2 = sameCol ? bot.y : bot.y + NODE_H / 2;
            const midX = (x1 + x2) / 2;
            const midY = (y1 + y2) / 2;
            const badgeText = `⚠ ${clip(c.overlappingPaths[0] ?? '路径重叠', 24)}`;
            const badgeW = Math.min(200, Math.max(108, badgeText.length * 7.2 + 16));
            return (
              <g key={`conflict:${c.taskAId}:${c.taskBId}`} className="dag-conflict-edge">
                <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--warn)" strokeWidth={1.6} strokeDasharray="4 3" />
                <rect x={midX - badgeW / 2} y={midY - 10} width={badgeW} height={20} rx={10} fill="var(--bg-surface)" stroke="var(--warn)" strokeWidth={1} />
                <text x={midX} y={midY + 3.5} textAnchor="middle" fontSize="10.5" fontWeight="600" fill="var(--warn)">
                  {badgeText}
                </text>
              </g>
            );
          })}

          {/* 任务节点卡片 */}
          {tasks.map((t) => {
            const p = pos.get(t.id)!;
            const emp = t.employeeId ? empById.get(t.employeeId) : undefined;
            const color = stateColor(t.state);
            const hasConflict = conflictNodeIds.has(t.id);
            const mcp = emp ? isMcpAdapter(emp.adapter) : false;
            const ownerLine = emp
              ? `${emp.name} · ${clip(adapterLabel(emp.adapter), 14)}`
              : t.employeeId ?? '未指派';
            const pathHint = t.ownedPaths?.length
              ? `${clip(t.ownedPaths[0] ?? '', 22)}${t.ownedPaths.length > 1 ? ` +${t.ownedPaths.length - 1}` : ''}`
              : '未声明边界';
            const statusText = STATE_LABEL[t.state] ?? t.state;
            return (
              <g
                key={t.id}
                className="dag-node"
                transform={`translate(${p.x}, ${p.y})`}
                role="button"
                tabIndex={0}
                aria-label={`查看任务 ${t.title}`}
                onClick={() => props.onSelectTask(t.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    props.onSelectTask(t.id);
                  }
                }}
              >
                <rect
                  width={NODE_W}
                  height={NODE_H}
                  rx={11}
                  fill="var(--bg-surface)"
                  stroke={hasConflict ? 'var(--warn)' : 'var(--border-subtle)'}
                  strokeWidth={hasConflict ? 1.35 : 1}
                />
                {/* 左侧状态色条 */}
                <rect x={0} y={8} width={3.5} height={NODE_H - 16} rx={2} fill={color} />
                {/* 标题 */}
                <text x={13} y={24} fontSize="12.5" fontWeight="600" fill="var(--text-primary)">
                  {clip(t.title, 13)}
                </text>
                {/* 右上状态文字 */}
                <text x={NODE_W - 10} y={23} textAnchor="end" fontSize="10.5" fontWeight="600" fill={color}>
                  {statusText}
                </text>
                {/* 负责人与载体 */}
                <text x={13} y={46} fontSize="11" fill="var(--text-secondary)">
                  {ownerLine}
                </text>
                {mcp ? (
                  <g transform={`translate(${NODE_W - 44}, 35)`}>
                    <rect width={34} height={15} rx={7} fill="var(--accent-soft)" stroke="var(--accent-ring)" strokeWidth={0.8} />
                    <text x={17} y={11} textAnchor="middle" fontSize="9.5" fontWeight="600" fill="var(--accent)">MCP</text>
                  </g>
                ) : null}
                {/* 底部文件写入边界 */}
                <rect x={13} y={56} width={NODE_W - 24} height={19} rx={6} fill="var(--bg-canvas)" />
                <text x={20} y={69} fontSize="10.5" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace" fill="var(--text-muted)">
                  {pathHint}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </section>
  );
}
