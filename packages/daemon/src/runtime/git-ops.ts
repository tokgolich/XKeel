/**
 * 集成分支与任务 Worktree 的 Git 操作（RFC §4.3、§6.1、§6.2-2）。
 * 全部经过 core 的 runGit（禁仓库钩子 + env 白名单）；永不修改、检出或覆写用户主工作区，永不 --force。
 */
import { copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { GitError, disablePushForWorktree, isWorktreeClean, runGit } from '@minkgo/core';

export const planBranch = (planId: string): string => `minkgo/plan-${planId}`;
export const taskBranch = (taskId: string): string => `minkgo/task-${taskId}`;

/** Daemon 自身提交（集成分支上的合并提交）使用的身份，不借用用户的 git 身份 */
export const DAEMON_IDENTITY = {
  GIT_AUTHOR_NAME: 'MinkGo Daemon',
  GIT_AUTHOR_EMAIL: 'daemon@minkgo.invalid',
  GIT_COMMITTER_NAME: 'MinkGo Daemon',
  GIT_COMMITTER_EMAIL: 'daemon@minkgo.invalid',
};

async function revParse(cwd: string, ref: string): Promise<string> {
  return (await runGit(['rev-parse', '--verify', `${ref}^{commit}`], { cwd })).stdout.trim();
}

/** 基于目标分支最新提交创建集成分支与专用集成 Worktree */
export async function createIntegrationWorktree(repo: string, targetBranch: string, planId: string, worktreePath: string): Promise<void> {
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runGit(['worktree', 'add', '-q', '-b', planBranch(planId), worktreePath, targetBranch], { cwd: repo });
  await disablePushForWorktree(worktreePath);
}

/** 从集成分支最新提交切出任务 Worktree，并复制审计白名单内的文件（如 .env.local） */
export async function createTaskWorktree(
  repo: string,
  planId: string,
  taskId: string,
  worktreePath: string,
  copyFiles: readonly string[],
): Promise<{ copied: string[]; missing: string[] }> {
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runGit(['worktree', 'add', '-q', '-b', taskBranch(taskId), worktreePath, planBranch(planId)], { cwd: repo });
  await disablePushForWorktree(worktreePath);
  const copied: string[] = [];
  const missing: string[] = [];
  for (const rel of copyFiles) {
    const src = path.join(repo, rel);
    if (!existsSync(src)) {
      missing.push(rel);
      continue;
    }
    // 复制项必须被 .gitignore 忽略，防止凭据被员工提交进分支
    const ignored = await runGit(['check-ignore', '-q', rel], { cwd: worktreePath }).then(
      () => true,
      () => false,
    );
    if (!ignored) throw new Error(`worktree.copy 中的 ${rel} 未被 .gitignore 忽略，拒绝复制（防止凭据入库）`);
    mkdirSync(path.dirname(path.join(worktreePath, rel)), { recursive: true });
    copyFileSync(src, path.join(worktreePath, rel));
    copied.push(rel);
  }
  return { copied, missing };
}

/** 任务分支相对集成分支的变更统计（Daemon 客观采集，不依赖员工自述） */
export async function diffStat(taskWorktree: string, planId: string): Promise<string> {
  return (await runGit(['diff', '--stat', `${planBranch(planId)}...HEAD`], { cwd: taskWorktree })).stdout.trim();
}

/** 存入台账的文件数上限：超大改动只记前 N 个，界面另显示总数 */
export const DIFF_FILES_MAX = 300;

/**
 * 逐文件改动行数（`git diff --numstat -z`，Daemon 客观采集）。解析规则：
 * 普通文件 `added\tdeleted\tpath\0`；改名 `added\tdeleted\t\0旧路径\0新路径\0`（记新路径）；二进制文件行数为 `-`（记 null）。
 */
export function parseNumstatZ(out: string): Array<{ path: string; added: number | null; deleted: number | null }> {
  const parts = out.split('\0');
  const files: Array<{ path: string; added: number | null; deleted: number | null }> = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i] ?? '');
    if (!m) continue;
    let file = m[3] as string;
    if (file === '') {
      // 改名 / 复制：后面两段是旧路径、新路径
      file = parts[i + 2] ?? '';
      i += 2;
    }
    if (!file) continue;
    files.push({ path: file, added: m[1] === '-' ? null : Number(m[1]), deleted: m[2] === '-' ? null : Number(m[2]) });
  }
  return files;
}

export async function diffFiles(taskWorktree: string, planId: string): Promise<Array<{ path: string; added: number | null; deleted: number | null }>> {
  const out = (await runGit(['diff', '--numstat', '-z', '-M', `${planBranch(planId)}...HEAD`], { cwd: taskWorktree })).stdout;
  return parseNumstatZ(out).slice(0, DIFF_FILES_MAX);
}

/** 任务 Worktree 是否有未提交改动（员工交卷前应自行提交） */
export async function hasUncommittedChanges(taskWorktree: string): Promise<boolean> {
  return !(await isWorktreeClean(taskWorktree));
}

export type MergeOutcome = { ok: true; commit: string } | { ok: false; conflictFiles: string[] };

/** 在集成 Worktree 中把任务分支合并进集成分支；冲突时 merge --abort 保留现场 */
export async function mergeTaskIntoIntegration(integrationPath: string, taskId: string, title: string): Promise<MergeOutcome> {
  try {
    await runGit(['merge', '--no-ff', '-m', `merge ${taskBranch(taskId)}: ${title}`, taskBranch(taskId)], {
      cwd: integrationPath,
      extraEnv: DAEMON_IDENTITY,
    });
    return { ok: true, commit: await revParse(integrationPath, 'HEAD') };
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    const unmerged = (await runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: integrationPath })).stdout.trim();
    await runGit(['merge', '--abort'], { cwd: integrationPath }).catch(() => undefined);
    if (!unmerged) throw e;
    return { ok: false, conflictFiles: unmerged.split('\n') };
  }
}

/** 把最新集成分支合并进任务 Worktree（冲突返工 / 基线过期时使用）；有冲突则保留冲突标记交给员工解决 */
export async function syncTaskWithIntegration(taskWorktree: string, planId: string): Promise<{ conflicts: string[] }> {
  try {
    await runGit(['merge', '--no-edit', planBranch(planId)], { cwd: taskWorktree, extraEnv: DAEMON_IDENTITY });
    return { conflicts: [] };
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    const unmerged = (await runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: taskWorktree })).stdout.trim();
    if (!unmerged) throw e;
    return { conflicts: unmerged.split('\n') };
  }
}

/** 老板在 IDE 中手动解决冲突后：集成分支已包含任务分支，且没有未解决的冲突 */
export async function integrationContainsTask(integrationPath: string, taskId: string): Promise<boolean> {
  const unmerged = (await runGit(['ls-files', '-u'], { cwd: integrationPath })).stdout.trim();
  if (unmerged) return false;
  return runGit(['merge-base', '--is-ancestor', taskBranch(taskId), 'HEAD'], { cwd: integrationPath }).then(
    () => true,
    () => false,
  );
}

function samePath(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

async function branchCheckedOutSomewhere(repo: string, branch: string): Promise<string | null> {
  const out = (await runGit(['worktree', 'list', '--porcelain'], { cwd: repo })).stdout;
  let current: string | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice(9);
    if (line === `branch refs/heads/${branch}`) return current;
  }
  return null;
}

export type FinalMergeOutcome =
  | { status: 'already_merged' }
  | { status: 'fast_forwarded'; commit: string }
  | { status: 'manual_merge_required'; reason: string };

/**
 * 最终合并（RFC §4.3）：Daemon 永不碰用户主工作区。
 * - 目标分支已包含集成分支 → 视为老板已手动合并；
 * - 目标分支未被任何 Worktree 检出、且可快进 → update-ref 快进（带旧值校验，防并发覆盖）；
 * - 托管工作区（MinkGo 自己建的，RFC §3.4 判定 23）：目标分支检出在工作区本身、工作区完全干净（含未跟踪文件）且可快进
 *   → 在工作区里 `merge --ff-only`（禁钩子）；有任何改动或已分叉一律拒绝，不做合并提交、不覆盖；
 * - 其余情况（目标分支正被检出 / 已分叉）→ 要求老板在自己的工作区手动合并。
 */
export async function finalizeIntoTarget(repo: string, targetBranch: string, planId: string, opts: { managed?: boolean } = {}): Promise<FinalMergeOutcome> {
  const plan = await revParse(repo, planBranch(planId));
  const target = await revParse(repo, targetBranch);
  const isAncestor = (a: string, b: string): Promise<boolean> =>
    runGit(['merge-base', '--is-ancestor', a, b], { cwd: repo }).then(
      () => true,
      () => false,
    );
  if (await isAncestor(plan, target)) return { status: 'already_merged' };

  const checkedOutAt = await branchCheckedOutSomewhere(repo, targetBranch);
  if (checkedOutAt && opts.managed && samePath(checkedOutAt, repo)) {
    if (!(await isAncestor(target, plan))) {
      return { status: 'manual_merge_required', reason: `托管工作区的 ${targetBranch} 已有新的提交，无法快进；请在 ${repo} 中手动合并 ${planBranch(planId)} 后再确认。` };
    }
    if (!(await isWorktreeClean(repo))) {
      return { status: 'manual_merge_required', reason: `托管工作区 ${repo} 有未提交的改动，MinkGo 不会覆盖。请先提交或清理后再确认。` };
    }
    try {
      await runGit(['merge', '--ff-only', '--no-edit', plan], { cwd: repo });
    } catch (e) {
      return { status: 'manual_merge_required', reason: `托管工作区快进失败：${e instanceof Error ? e.message : String(e)}` };
    }
    return { status: 'fast_forwarded', commit: plan };
  }
  if (checkedOutAt) {
    return {
      status: 'manual_merge_required',
      reason: `目标分支 ${targetBranch} 正在 ${checkedOutAt} 中检出，MinkGo 不会改动你的工作区。请在那里执行 \`git merge ${planBranch(planId)}\` 后再确认。`,
    };
  }
  if (!(await isAncestor(target, plan))) {
    return { status: 'manual_merge_required', reason: `目标分支 ${targetBranch} 已有新的提交，无法快进；请手动合并 ${planBranch(planId)} 后再确认。` };
  }
  await runGit(['update-ref', `refs/heads/${targetBranch}`, plan, target], { cwd: repo });
  return { status: 'fast_forwarded', commit: plan };
}

/** 清理干净的 Worktree（不加 --force：有未提交改动的工作区一律保留） */
export async function removeWorktreeIfClean(repo: string, worktreePath: string): Promise<'removed' | 'kept_dirty' | 'missing'> {
  if (!existsSync(worktreePath)) return 'missing';
  if (!(await isWorktreeClean(worktreePath))) return 'kept_dirty';
  await runGit(['worktree', 'remove', worktreePath], { cwd: repo });
  return 'removed';
}
