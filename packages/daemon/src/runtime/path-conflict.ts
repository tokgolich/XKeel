/**
 * 多 Agent 并行协作「事前路径归属与冲突检测」引擎：
 * - 在主管拆解 DAG（plan_propose）或老板审批（Plan Gate）前，分析没有先后依赖关系的并行任务对；
 * - 若两个并行任务声明的文件写入边界（owned_paths）存在重叠或目录包含关系，立即发出确定性预警，
 *   把文件冲突消灭在开工前（与事中 Git Worktree 隔离 + 事后 MERGE_CONFLICT 返工形成三道防线）。
 */

export interface OwnedPathTask {
  readonly id: string;
  readonly title: string;
  readonly employeeId: string | null;
  readonly dependsOn: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly state?: string;
}

export interface PathConflictWarning {
  readonly taskAId: string;
  readonly taskATitle: string;
  readonly taskAEmployee: string | null;
  readonly taskBId: string;
  readonly taskBTitle: string;
  readonly taskBEmployee: string | null;
  readonly overlappingPaths: readonly string[];
  readonly suggestion: string;
}

/** 规范化相对路径（转 POSIX、去 ./、去首尾 /），空或含 .. 越界返回 null */
export function normalizeOwnedPath(raw: string): string | null {
  let p = raw.trim().replaceAll('\\', '/');
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '').replace(/\/+/g, '/').replace(/\/+$/, '');
  if (!p || p.split('/').includes('..')) return null;
  return p;
}

/** 去掉末尾通配符（/**、/*、*），得到用于前缀包含判断的目录/文件锚点 */
function baseAnchor(norm: string): { base: string; isGlob: boolean } {
  const starIdx = norm.indexOf('*');
  if (starIdx === -1) return { base: norm, isGlob: false };
  const prefix = norm.slice(0, starIdx).replace(/\/+$/, '');
  return { base: prefix, isGlob: true };
}

function isSameOrParent(parent: string, child: string): boolean {
  if (!parent) return true; // 例如 "*" 或 "**" 覆盖全仓库
  return child === parent || child.startsWith(`${parent}/`);
}

/** 判断两条文件写入边界声明是否存在重叠风险 */
export function pathsOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeOwnedPath(rawA);
  const b = normalizeOwnedPath(rawB);
  if (!a || !b) return false;
  if (a === b) return true;

  const anchorA = baseAnchor(a);
  const anchorB = baseAnchor(b);

  if (anchorA.isGlob && isSameOrParent(anchorA.base, anchorB.base)) return true;
  if (anchorB.isGlob && isSameOrParent(anchorB.base, anchorA.base)) return true;
  // 即使不写通配符，目录与目录内文件（如 src/auth 与 src/auth/login.ts）也视为重叠
  if (isSameOrParent(anchorA.base, anchorB.base) || isSameOrParent(anchorB.base, anchorA.base)) return true;
  return false;
}

/** 计算每个任务的全部传递祖先（直接或间接 dependsOn） */
function buildAncestors(tasks: readonly OwnedPathTask[]): Map<string, Set<string>> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, Set<string>>();
  const visit = (id: string, stack = new Set<string>()): Set<string> => {
    const cached = memo.get(id);
    if (cached) return cached;
    const out = new Set<string>();
    const task = byId.get(id);
    if (!task || stack.has(id)) return out;
    stack.add(id);
    for (const dep of task.dependsOn) {
      out.add(dep);
      for (const anc of visit(dep, stack)) out.add(anc);
    }
    stack.delete(id);
    memo.set(id, out);
    return out;
  };
  for (const t of tasks) visit(t.id);
  return memo;
}

/** 扫描同一 Plan 下所有可能并行执行的任务对，返回存在文件写入边界重叠的预警列表 */
export function detectParallelPathConflicts(tasks: readonly OwnedPathTask[]): PathConflictWarning[] {
  const active = tasks.filter((t) => t.state !== 'CANCELLED' && t.ownedPaths.length > 0);
  if (active.length < 2) return [];

  const ancestors = buildAncestors(tasks);
  const warnings: PathConflictWarning[] = [];

  for (let i = 0; i < active.length; i++) {
    const a = active[i] as OwnedPathTask;
    const ancA = ancestors.get(a.id) ?? new Set<string>();
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j] as OwnedPathTask;
      const ancB = ancestors.get(b.id) ?? new Set<string>();
      // 有先后依赖关系的任务串行执行，不构成并行写入冲突
      if (ancA.has(b.id) || ancB.has(a.id)) continue;

      const overlaps = new Set<string>();
      for (const pa of a.ownedPaths) {
        for (const pb of b.ownedPaths) {
          if (pathsOverlap(pa, pb)) {
            overlaps.add(pa === pb ? pa : `${pa} ∩ ${pb}`);
          }
        }
      }
      if (overlaps.size > 0) {
        const list = [...overlaps];
        warnings.push({
          taskAId: a.id,
          taskATitle: a.title,
          taskAEmployee: a.employeeId,
          taskBId: b.id,
          taskBTitle: b.title,
          taskBEmployee: b.employeeId,
          overlappingPaths: list,
          suggestion: `并行任务「${a.title}」与「${b.title}」在 ${list.join('、')} 存在写入重叠：建议增加串行依赖或拆分目录归属（若继续并行，合并冲突将由 Worktree + MERGE_CONFLICT 闭环自动兜底）。`,
        });
      }
    }
  }
  return warnings;
}
