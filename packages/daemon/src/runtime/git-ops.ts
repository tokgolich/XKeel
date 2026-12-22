/**
 * 集成分支与任务 Worktree 的 Git 操作（RFC §4.3、§6.1、§6.2-2，M1 AC-4.4 & AC-8.1）。
 * - 全部经过 runSafeGit（在 core.hooksPath=/dev/null 基础上叠加 core.fsmonitor=，防止恶意仓配置在 Daemon 侧执行）；
 * - 永不修改、检出或覆写用户主工作区，永不 --force（除专用只读临时探活 Worktree 清理外）；
 * - 每次 Daemon 写入集成分支 / 任务分支 / 目标分支后调用 store.recordDaemonGitWrite 登记合法写入，
 *   防止并行任务推进 refs/heads/xkeel/* 触发无沙箱事后核对误冻结。
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { GitError, disablePushForWorktree, normalizePathForComparison, runGit, splitGitLines, stripWindowsVerbatimPrefix, type GitResult, type RunGitOptions } from '@xkeel/core';

export const planBranch = (planId: string): string => `xkeel/plan-${planId}`;
export const taskBranch = (taskId: string): string => `xkeel/task-${taskId}`;

/** Daemon 自身提交（集成分支上的合并提交）使用的身份，不借用用户的 git 身份 */
export const DAEMON_IDENTITY = {
  GIT_AUTHOR_NAME: 'XKeel Daemon',
  GIT_AUTHOR_EMAIL: 'daemon@xkeel.invalid',
  GIT_COMMITTER_NAME: 'XKeel Daemon',
  GIT_COMMITTER_EMAIL: 'daemon@xkeel.invalid',
};

export interface DaemonGitWriteRecorder {
  recordDaemonGitWrite(entry: { projectId: string; refName: string; newOid: string; recordedAt?: string }): unknown;
}

export interface GitWriteContext {
  readonly recorder?: DaemonGitWriteRecorder | undefined;
  readonly projectId?: string | undefined;
}

/** 叠加 `-c core.fsmonitor=`（core 的 runGit 已自带 `-c core.hooksPath=/dev/null`）的安全 Git 调用 */
export function runSafeGit(args: readonly string[], options: RunGitOptions): Promise<GitResult> {
  return runGit(['-c', 'core.fsmonitor=', ...args], options);
}

async function revParse(cwd: string, ref: string): Promise<string> {
  return (await runSafeGit(['rev-parse', '--verify', `${ref}^{commit}`], { cwd })).stdout.trim();
}

async function currentFullRef(cwd: string): Promise<string | null> {
  try {
    const ref = (await runSafeGit(['rev-parse', '--symbolic-full-name', 'HEAD'], { cwd })).stdout.trim();
    return ref && ref !== 'HEAD' ? ref : null;
  } catch {
    return null;
  }
}

function recordRefWrite(writeCtx: GitWriteContext | undefined, refName: string, newOid: string): void {
  if (!writeCtx?.recorder || !writeCtx.projectId || !refName || !newOid) return;
  const fullRef = refName.startsWith('refs/') ? refName : `refs/heads/${refName}`;
  writeCtx.recorder.recordDaemonGitWrite({ projectId: writeCtx.projectId, refName: fullRef, newOid });
}

async function isCleanSafe(worktreePath: string): Promise<boolean> {
  const { stdout } = await runSafeGit(['status', '--porcelain'], { cwd: worktreePath });
  return splitGitLines(stdout).length === 0;
}

/** 基于目标分支最新提交创建集成分支与专用集成 Worktree */
export async function createIntegrationWorktree(
  repo: string,
  targetBranch: string,
  planId: string,
  worktreePath: string,
  writeCtx?: GitWriteContext,
): Promise<void> {
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runSafeGit(['worktree', 'add', '-q', '-b', planBranch(planId), worktreePath, targetBranch], { cwd: repo });
  const oid = await revParse(worktreePath, 'HEAD');
  recordRefWrite(writeCtx, planBranch(planId), oid);
  await disablePushForWorktree(worktreePath);
}

/** 从集成分支最新提交切出任务 Worktree，并复制审计白名单内的文件（如 .env.local） */
export async function createTaskWorktree(
  repo: string,
  planId: string,
  taskId: string,
  worktreePath: string,
  copyFiles: readonly string[],
  writeCtx?: GitWriteContext,
): Promise<{ copied: string[]; missing: string[] }> {
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runSafeGit(['worktree', 'add', '-q', '-b', taskBranch(taskId), worktreePath, planBranch(planId)], { cwd: repo });
  const oid = await revParse(worktreePath, 'HEAD');
  recordRefWrite(writeCtx, taskBranch(taskId), oid);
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
    const ignored = await runSafeGit(['check-ignore', '-q', rel], { cwd: worktreePath }).then(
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

/**
 * 在独立临时分离头（detached HEAD）Worktree 中执行探活回调（供 readiness.ts 基线 verify_cmd 使用，AC-8.1）：
 * - 绝不触碰用户主工作区；
 * - 使用 `--detach` 不创建任何新分支、不修改 `.git/config` 或 `config.worktree`；
 * - 无论回调成功或抛错，结束后自动移除临时 Worktree、删除临时目录并执行 `git worktree prune`。
 */
export async function withTempVerifyWorktree<T>(
  repo: string,
  ref: string,
  fn: (worktreePath: string) => Promise<T>,
  opts?: { readonly tempRoot?: string; readonly copyFiles?: readonly string[] },
): Promise<T> {
  const baseTmp = opts?.tempRoot
    ? (mkdirSync(opts.tempRoot, { recursive: true }), stripWindowsVerbatimPrefix(realpathSync.native(opts.tempRoot)))
    : stripWindowsVerbatimPrefix(realpathSync.native(tmpdir()));
  const probeRoot = mkdtempSync(path.join(baseTmp, 'xkeel-verify-probe-'));
  const wtPath = path.join(probeRoot, 'wt');
  let added = false;
  try {
    await runSafeGit(['worktree', 'add', '--detach', '-q', wtPath, ref], { cwd: repo });
    added = true;
    for (const rel of opts?.copyFiles ?? []) {
      const src = path.join(repo, rel);
      if (!existsSync(src)) continue;
      const ignored = await runSafeGit(['check-ignore', '-q', rel], { cwd: wtPath }).then(
        () => true,
        () => false,
      );
      if (!ignored) continue;
      mkdirSync(path.dirname(path.join(wtPath, rel)), { recursive: true });
      copyFileSync(src, path.join(wtPath, rel));
    }
    return await fn(wtPath);
  } finally {
    if (added) {
      await runSafeGit(['worktree', 'remove', '--force', wtPath], { cwd: repo }).catch(() => undefined);
    }
    rmSync(probeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await runSafeGit(['worktree', 'prune'], { cwd: repo }).catch(() => undefined);
  }
}

/** 采集任务 Worktree 当前已有改动摘要（供会话失效冷启动降级注入，AC-10.3） */
export async function getWorktreeChangeSummary(
  worktreePath: string,
  baseRef?: string,
): Promise<{ readonly gitStatus: string; readonly gitDiffStat: string }> {
  let gitStatus = '';
  let gitDiffStat = '';
  try {
    gitStatus = splitGitLines((await runSafeGit(['status', '--short'], { cwd: worktreePath })).stdout).join('\n');
  } catch {
    gitStatus = '';
  }
  const statParts: string[] = [];
  if (baseRef) {
    try {
      const committed = splitGitLines((await runSafeGit(['diff', '--stat', `${baseRef}...HEAD`], { cwd: worktreePath })).stdout).join('\n');
      if (committed) statParts.push(committed);
    } catch {
      // 基线不存在时忽略
    }
  }
  try {
    const unstaged = splitGitLines((await runSafeGit(['diff', '--stat'], { cwd: worktreePath })).stdout).join('\n');
    if (unstaged) statParts.push(`（未提交改动）\n${unstaged}`);
  } catch {
    // 忽略
  }
  gitDiffStat = statParts.join('\n');
  return { gitStatus, gitDiffStat };
}

/** 任务分支相对集成分支的变更统计（Daemon 客观采集，不依赖员工自述；自动剥离 Windows CRLF） */
export async function diffStat(taskWorktree: string, planId: string): Promise<string> {
  return splitGitLines((await runSafeGit(['diff', '--stat', `${planBranch(planId)}...HEAD`], { cwd: taskWorktree })).stdout).join('\n');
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
  const out = (await runSafeGit(['diff', '--numstat', '-z', '-M', `${planBranch(planId)}...HEAD`], { cwd: taskWorktree })).stdout;
  return parseNumstatZ(out).slice(0, DIFF_FILES_MAX);
}

/** 任务 Worktree 是否有未提交改动（员工交卷前应自行提交） */
export async function hasUncommittedChanges(taskWorktree: string): Promise<boolean> {
  return !(await isCleanSafe(taskWorktree));
}

export type MergeOutcome = { ok: true; commit: string } | { ok: false; conflictFiles: string[] };

/** 在集成 Worktree 中把任务分支合并进集成分支；冲突时 merge --abort 保留现场 */
export async function mergeTaskIntoIntegration(
  integrationPath: string,
  taskId: string,
  title: string,
  writeCtx?: GitWriteContext,
): Promise<MergeOutcome> {
  try {
    await runSafeGit(['merge', '--no-ff', '-m', `merge ${taskBranch(taskId)}: ${title}`, taskBranch(taskId)], {
      cwd: integrationPath,
      extraEnv: DAEMON_IDENTITY,
    });
    const commit = await revParse(integrationPath, 'HEAD');
    const ref = await currentFullRef(integrationPath);
    if (ref) recordRefWrite(writeCtx, ref, commit);
    return { ok: true, commit };
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    const conflictFiles = splitGitLines((await runSafeGit(['diff', '--name-only', '--diff-filter=U'], { cwd: integrationPath })).stdout);
    await runSafeGit(['merge', '--abort'], { cwd: integrationPath }).catch(() => undefined);
    if (!conflictFiles.length) throw e;
    return { ok: false, conflictFiles };
  }
}

/** 把最新集成分支合并进任务 Worktree（冲突返工 / 基线过期时使用）；有冲突则保留冲突标记交给员工解决 */
export async function syncTaskWithIntegration(
  taskWorktree: string,
  planId: string,
  writeCtx?: GitWriteContext,
): Promise<{ conflicts: string[] }> {
  try {
    await runSafeGit(['merge', '--no-edit', planBranch(planId)], { cwd: taskWorktree, extraEnv: DAEMON_IDENTITY });
    const commit = await revParse(taskWorktree, 'HEAD');
    const ref = await currentFullRef(taskWorktree);
    if (ref) recordRefWrite(writeCtx, ref, commit);
    return { conflicts: [] };
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    const conflicts = splitGitLines((await runSafeGit(['diff', '--name-only', '--diff-filter=U'], { cwd: taskWorktree })).stdout);
    if (!conflicts.length) throw e;
    return { conflicts };
  }
}

/** 老板在 IDE 中手动解决冲突后：集成分支已包含任务分支，且没有未解决的冲突 */
export async function integrationContainsTask(integrationPath: string, taskId: string): Promise<boolean> {
  const unmerged = splitGitLines((await runSafeGit(['ls-files', '-u'], { cwd: integrationPath })).stdout);
  if (unmerged.length > 0) return false;
  return runSafeGit(['merge-base', '--is-ancestor', taskBranch(taskId), 'HEAD'], { cwd: integrationPath }).then(
    () => true,
    () => false,
  );
}

function samePath(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return stripWindowsVerbatimPrefix(realpathSync.native(p));
    } catch {
      return path.resolve(p);
    }
  };
  return normalizePathForComparison(real(a)) === normalizePathForComparison(real(b));
}

/** 解析 `git worktree list --porcelain` 输出，查找指定分支所在 Worktree 路径（自动剥离 Windows CRLF） */
export function parseWorktreeBranchPath(porcelainOutput: string, branch: string): string | null {
  let current: string | null = null;
  for (const line of splitGitLines(porcelainOutput)) {
    if (line.startsWith('worktree ')) current = line.slice(9).trim();
    if (line === `branch refs/heads/${branch}`) return current;
  }
  return null;
}

/** 解析 `git diff --name-only --diff-filter=U` 冲突文件列表（自动剥离 Windows CRLF） */
export function parseConflictFiles(stdout: string): string[] {
  return splitGitLines(stdout);
}

async function branchCheckedOutSomewhere(repo: string, branch: string): Promise<string | null> {
  const out = (await runSafeGit(['worktree', 'list', '--porcelain'], { cwd: repo })).stdout;
  return parseWorktreeBranchPath(out, branch);
}

export type FinalMergeOutcome =
  | { status: 'already_merged' }
  | { status: 'fast_forwarded'; commit: string }
  | { status: 'manual_merge_required'; reason: string };

/**
 * 最终合并（RFC §4.3）：Daemon 永不碰用户主工作区。
 * - 目标分支已包含集成分支 → 视为老板已手动合并；
 * - 目标分支未被任何 Worktree 检出、且可快进 → update-ref 快进（带旧值校验，防并发覆盖）；
 * - 托管工作区（XKeel 自己建的，RFC §3.4 判定 23）：目标分支检出在工作区本身、工作区完全干净（含未跟踪文件）且可快进
 *   → 在工作区里 `merge --ff-only`（禁钩子）；有任何改动或已分叉一律拒绝，不做合并提交、不覆盖；
 * - 其余情况（目标分支正被检出 / 已分叉）→ 要求老板在自己的工作区手动合并。
 */
export async function finalizeIntoTarget(
  repo: string,
  targetBranch: string,
  planId: string,
  opts: { managed?: boolean; writeCtx?: GitWriteContext } = {},
): Promise<FinalMergeOutcome> {
  const plan = await revParse(repo, planBranch(planId));
  const target = await revParse(repo, targetBranch);
  const isAncestor = (a: string, b: string): Promise<boolean> =>
    runSafeGit(['merge-base', '--is-ancestor', a, b], { cwd: repo }).then(
      () => true,
      () => false,
    );
  if (await isAncestor(plan, target)) return { status: 'already_merged' };

  const checkedOutAt = await branchCheckedOutSomewhere(repo, targetBranch);
  if (checkedOutAt && opts.managed && samePath(checkedOutAt, repo)) {
    if (!(await isAncestor(target, plan))) {
      return { status: 'manual_merge_required', reason: `托管工作区的 ${targetBranch} 已有新的提交，无法快进；请在 ${repo} 中手动合并 ${planBranch(planId)} 后再确认。` };
    }
    if (!(await isCleanSafe(repo))) {
      return { status: 'manual_merge_required', reason: `托管工作区 ${repo} 有未提交的改动，XKeel 不会覆盖。请先提交或清理后再确认。` };
    }
    try {
      await runSafeGit(['merge', '--ff-only', '--no-edit', plan], { cwd: repo });
    } catch (e) {
      return { status: 'manual_merge_required', reason: `托管工作区快进失败：${e instanceof Error ? e.message : String(e)}` };
    }
    recordRefWrite(opts.writeCtx, targetBranch, plan);
    return { status: 'fast_forwarded', commit: plan };
  }
  if (checkedOutAt) {
    return {
      status: 'manual_merge_required',
      reason: `目标分支 ${targetBranch} 正在 ${checkedOutAt} 中检出，XKeel 不会改动你的工作区。请在那里执行 \`git merge ${planBranch(planId)}\` 后再确认。`,
    };
  }
  if (!(await isAncestor(target, plan))) {
    return { status: 'manual_merge_required', reason: `目标分支 ${targetBranch} 已有新的提交，无法快进；请手动合并 ${planBranch(planId)} 后再确认。` };
  }
  await runSafeGit(['update-ref', `refs/heads/${targetBranch}`, plan, target], { cwd: repo });
  recordRefWrite(opts.writeCtx, targetBranch, plan);
  return { status: 'fast_forwarded', commit: plan };
}

/** 清理干净的 Worktree（不加 --force：有未提交改动的工作区一律保留） */
export async function removeWorktreeIfClean(repo: string, worktreePath: string): Promise<'removed' | 'kept_dirty' | 'missing'> {
  if (!existsSync(worktreePath)) return 'missing';
  if (!(await isCleanSafe(worktreePath))) return 'kept_dirty';
  await runSafeGit(['worktree', 'remove', worktreePath], { cwd: repo });
  return 'removed';
}
