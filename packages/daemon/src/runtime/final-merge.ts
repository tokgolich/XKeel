/**
 * 最终合并（ADR-0005，RFC §3.4 判定 9 / 23、§4.3）：
 * - 只在用户点击后执行；只做快进，绝不覆盖用户没提交的改动、未跟踪文件或已忽略文件，不 stash、不切分支、不推送；
 * - 目标分支有新提交时返回 target_moved，由调用方先在 XKeel 自己的目录里合好再来；
 * - 预检只为给出看得懂的原因；预检与合并之间文件又变时，由 Git 自己拒绝。
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { GitError, splitGitLines } from '@xkeel/core';

import { DAEMON_IDENTITY, planBranch, recordRefWrite, runSafeGit, type GitWriteContext } from './git-ops.ts';

const FF_TIMEOUT_MS = 10 * 60_000;
const FILES_MAX = 50;

export type MergeBlockCode =
  | 'local_changes_overlap'
  | 'repo_busy'
  | 'operation_in_progress'
  | 'conflict'
  | 'verify_failed'
  | 'risks_unacknowledged'
  | 'out_of_scope'
  | 'delivery_changed'
  | 'target_kept_moving'
  | 'git_refused';

export interface MergeBlock {
  readonly code: MergeBlockCode;
  readonly reason: string;
  readonly files: readonly string[];
}

export interface TargetInspection {
  readonly alreadyMerged: boolean;
  /** 目标分支有交付里没有的新提交，需要先合好 */
  readonly targetMoved: boolean;
  readonly targetOid: string;
  readonly checkedOutAt: string | null;
  readonly block: MergeBlock | null;
}

export type FinalMergeOutcome =
  | { readonly status: 'already_merged' }
  | { readonly status: 'fast_forwarded'; readonly commit: string; readonly previous: string }
  | { readonly status: 'target_moved'; readonly targetOid: string }
  | { readonly status: 'blocked'; readonly block: MergeBlock };

/** 某个目录里是否有 Bot 正在对话干活；有则返回它的名字 */
export type DirectoryBusy = (dir: string) => string | null;

const out = async (args: readonly string[], cwd: string): Promise<string> => (await runSafeGit(args, { cwd })).stdout;
const names = (stdout: string): string[] => stdout.split('\0').filter(Boolean);

export async function commitOf(cwd: string, ref: string): Promise<string> {
  return (await out(['rev-parse', '--verify', `${ref}^{commit}`], cwd)).trim();
}

async function isAncestor(repo: string, a: string, b: string): Promise<boolean> {
  try {
    await runSafeGit(['merge-base', '--is-ancestor', a, b], { cwd: repo });
    return true;
  } catch (e) {
    if (e instanceof GitError && e.exitCode === 1) return false;
    throw e;
  }
}

interface WorktreeEntry {
  readonly dir: string;
  readonly branch: string | null;
}

async function worktrees(repo: string): Promise<WorktreeEntry[]> {
  const list: Array<{ dir: string; branch: string | null }> = [];
  for (const line of splitGitLines(await out(['worktree', 'list', '--porcelain'], repo))) {
    if (line.startsWith('worktree ')) list.push({ dir: line.slice(9).trim(), branch: null });
    const last = list.at(-1);
    if (last && line.startsWith('branch ')) last.branch = line.slice(7).trim();
  }
  return list.filter((w) => existsSync(w.dir)); // 目录已被删掉的登记不算检出
}

/** 目录里没做完的 Git 操作。变基时 HEAD 是游离的，分支名记在 rebase-*\/head-name 里 */
async function unfinishedOperation(w: WorktreeEntry, targetRef: string): Promise<boolean> {
  const gitDir = (await out(['rev-parse', '--absolute-git-dir'], w.dir)).trim();
  for (const d of ['rebase-merge', 'rebase-apply']) {
    const head = path.join(gitDir, d, 'head-name');
    if (existsSync(head) && readFileSync(head, 'utf8').trim() === targetRef) return true;
  }
  if (w.branch !== targetRef) return false;
  return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some((f) => existsSync(path.join(gitDir, f)));
}

const onDisk = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** 交付要写的文件，上级目录在本地却是链接或文件：写下去会落到别处。Windows 的目录联接 Git 不一定会拦，必须自己查 */
function misplacedParents(dir: string, files: readonly string[], gone: ReadonlySet<string>): string[] {
  const bad = new Set<string>();
  const checked = new Set<string>();
  for (const f of files) {
    for (let p = path.posix.dirname(f); p !== '.' && !checked.has(p); p = path.posix.dirname(p)) {
      checked.add(p);
      if (gone.has(p.toLowerCase())) continue; // 交付自己删掉的，由 Git 处理
      const st = lstatSync(path.join(dir, p), { throwIfNoEntry: false });
      if (st && !st.isDirectory()) bad.add(p);
    }
  }
  return [...bad].sort();
}

/** 交付会写到的文件里，用户目录中有本地内容的那些（已改 / 已暂存 / 未跟踪 / 已忽略），以及位置被占的上级目录 */
async function overlappingFiles(dir: string, targetOid: string, source: string): Promise<{ files: string[]; parents: string[] }> {
  const diff = (extra: readonly string[], range: readonly string[]): Promise<string[]> =>
    out(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', ...extra, ...range], dir).then(names);
  const [incoming, added, deleted, local] = await Promise.all([
    diff([], [`${targetOid}...${source}`]),
    diff(['--diff-filter=A'], [targetOid, source]),
    diff(['--diff-filter=D'], [targetOid, source]),
    diff([], ['HEAD']),
  ]);
  const changed = new Set(local);
  // 只改大小写的重命名：不区分大小写的磁盘上旧文件就是新文件，交给 Git 判断
  const gone = new Set(deleted.map((f) => f.toLowerCase()));
  const parents = misplacedParents(dir, incoming, gone);
  const under = (f: string): boolean => parents.some((p) => f.startsWith(`${p}/`));
  const files = [...new Set([...incoming.filter((f) => changed.has(f)), ...added.filter((f) => !gone.has(f.toLowerCase()) && !under(f) && onDisk(path.join(dir, f)))])].sort();
  return { files, parents };
}

const overlap = (files: readonly string[]): MergeBlock => ({
  code: 'local_changes_overlap',
  reason: `你本地有 ${files.length} 个文件和这次交付重叠，还没提交或不在 Git 里。为了不覆盖它们，这次没有合并。请先提交或移走这些文件，再点一次。`,
  files: files.slice(0, FILES_MAX),
});

/** 只读检查：source 能不能进目标分支。不改动任何文件与引用 */
export async function inspectTarget(repo: string, targetBranch: string, source: string, busy?: DirectoryBusy): Promise<TargetInspection> {
  const targetOid = await commitOf(repo, `refs/heads/${targetBranch}`);
  const targetRef = `refs/heads/${targetBranch}`;
  const trees = await worktrees(repo);
  const checkedOutAt = trees.find((w) => w.branch === targetRef)?.dir ?? null;
  const base = { targetOid, checkedOutAt };
  if (await isAncestor(repo, source, targetOid)) return { ...base, alreadyMerged: true, targetMoved: false, block: null };
  const targetMoved = !(await isAncestor(repo, targetOid, source));
  const blocked = (block: MergeBlock): TargetInspection => ({ ...base, alreadyMerged: false, targetMoved, block });
  for (const w of trees) {
    if (await unfinishedOperation(w, targetRef)) {
      return blocked({ code: 'operation_in_progress', reason: `${w.dir} 里有没做完的 Git 操作（合并、变基或拣选）。请先完成或取消它，再点一次。`, files: [] });
    }
  }
  if (checkedOutAt) {
    const who = busy?.(checkedOutAt);
    if (who) return blocked({ code: 'repo_busy', reason: `「${who}」正在这个项目目录里干活。等它结束后再点一次。`, files: [] });
    const { files, parents } = await overlappingFiles(checkedOutAt, targetOid, source);
    if (files.length) return blocked(overlap(files));
    if (parents.length) return blocked({ code: 'git_refused', reason: `这次交付要在 ${parents.slice(0, 3).join('、')} 里写文件，但你本地这个位置是链接或文件，不是普通目录。请先移走它，再点一次。`, files: parents.slice(0, FILES_MAX) });
  }
  return { ...base, alreadyMerged: false, targetMoved, block: null };
}

/** 把集成分支快进到目标分支 */
export async function finalizeIntoTarget(
  repo: string,
  targetBranch: string,
  planId: string,
  opts: { writeCtx?: GitWriteContext; busy?: DirectoryBusy } = {},
): Promise<FinalMergeOutcome> {
  const source = await commitOf(repo, planBranch(planId));
  const seen = await inspectTarget(repo, targetBranch, source, opts.busy);
  if (seen.alreadyMerged) return { status: 'already_merged' };
  if (seen.block) return { status: 'blocked', block: seen.block };
  if (seen.targetMoved) return { status: 'target_moved', targetOid: seen.targetOid };
  if (seen.checkedOutAt) {
    try {
      await runSafeGit(
        // 用户可能给分支配了 --squash 之类的默认合并选项：这里一律不采用
        ['-c', `branch.${targetBranch}.mergeoptions=`, 'merge', '--ff-only', '--no-squash', '--no-autostash', '--no-overwrite-ignore', source],
        { cwd: seen.checkedOutAt, timeoutMs: FF_TIMEOUT_MS },
      );
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      const again = await inspectTarget(repo, targetBranch, source, opts.busy);
      return {
        status: 'blocked',
        block: again.block ?? {
          code: 'git_refused',
          reason: `Git 拒绝了这次合并。你可以在 ${seen.checkedOutAt} 里执行 \`git merge ${planBranch(planId)}\` 查看原因，合好后再点一次。`,
          files: [],
        },
      };
    }
  } else {
    await runSafeGit(['update-ref', `refs/heads/${targetBranch}`, source, seen.targetOid], { cwd: repo });
  }
  recordRefWrite(opts.writeCtx, targetBranch, source);
  return { status: 'fast_forwarded', commit: source, previous: seen.targetOid };
}

/** 在 XKeel 自己的 Worktree 里合入一个提交；冲突时撤回，目录保持原样 */
export async function mergeCommitInto(
  worktree: string,
  oid: string,
  message: string,
  writeCtx?: GitWriteContext,
): Promise<{ ok: true; commit: string } | { ok: false; conflictFiles: string[] }> {
  try {
    await runSafeGit(['merge', '--no-edit', '-m', message, oid], { cwd: worktree, extraEnv: DAEMON_IDENTITY });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    const conflictFiles = names(await out(['diff', '--name-only', '-z', '--diff-filter=U'], worktree));
    await runSafeGit(['merge', '--abort'], { cwd: worktree }).catch(() => undefined);
    if (!conflictFiles.length) throw e;
    return { ok: false, conflictFiles };
  }
  const commit = await commitOf(worktree, 'HEAD');
  const ref = (await out(['symbolic-ref', '--quiet', 'HEAD'], worktree)).trim();
  recordRefWrite(writeCtx, ref, commit);
  return { ok: true, commit };
}

export interface UncommittedFiles {
  /** 当前检出的分支；游离状态为 null */
  readonly branch: string | null;
  readonly files: readonly string[];
  readonly total: number;
}

/** 用户目录里没提交的改动（不含已忽略文件），只读 */
export async function uncommittedFiles(repo: string, max = 200, everyFile = false): Promise<UncommittedFiles> {
  const entries = names(await out(['status', '--porcelain=v1', '-z', '--no-renames', `--untracked-files=${everyFile ? 'all' : 'normal'}`], repo)).map((e) => e.slice(3));
  const branch = await out(['symbolic-ref', '--quiet', '--short', 'HEAD'], repo).then((s) => s.trim() || null, () => null);
  return { branch, files: entries.slice(0, max), total: entries.length };
}
