/**
 * Diff 行级批注（docs/20261203-Diff行级批注设计.md）：
 * - 只读 diff：在项目仓库里比较 merge-base(集成分支, 任务分支) 与任务分支 HEAD，不依赖 Worktree（清理后照样能看）；
 * - 批注校验：路径必须在 diff 里、行号必须落在该侧存在的行上；被批注的原代码由服务端从 diff 截取，不信任客户端；
 * - 注入员工的返工清单由服务端确定性生成；「已过时」按批注时的 HEAD 与当前 HEAD 的 diff 只读计算。
 * 所有 git 调用都是参数数组（不经 Shell），路径放在 `--` 之后。
 */
import { planBranch, runSafeGit, taskBranch } from './git-ops.ts';

/** 单文件超过这么多行（增 + 删）或输出超过 512 KB 时不返回内容 */
export const DIFF_FILE_MAX_LINES = 3000;
export const DIFF_FILE_MAX_BYTES = 512 * 1024;
export const REVIEW_MAX_COMMENTS = 50;
export const REVIEW_MAX_SPAN = 50;
export const QUOTE_MAX_LINES = 10;
export const QUOTE_LINE_MAX_CHARS = 300;
export const REVIEW_NOTE_MAX_CHARS = 20_000;

export interface DiffFileEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly added: number | null;
  readonly deleted: number | null;
  readonly binary: boolean;
  readonly tooLarge: boolean;
}

export interface DiffLine {
  readonly kind: 'add' | 'del' | 'ctx';
  readonly old: number | null;
  readonly new: number | null;
  readonly text: string;
}

export interface DiffHunk {
  readonly header: string;
  readonly lines: readonly DiffLine[];
}

export interface TaskDiff {
  readonly base: string;
  readonly head: string;
  readonly files: readonly DiffFileEntry[];
}

export class ReviewCommentError extends Error {}

/** `git diff --numstat -z -M` 的完整解析（含改名的旧路径） */
export function parseNumstatZFull(out: string): Array<{ path: string; oldPath?: string; added: number | null; deleted: number | null }> {
  const parts = out.split('\0');
  const files: Array<{ path: string; oldPath?: string; added: number | null; deleted: number | null }> = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i] ?? '');
    if (!m) continue;
    let file = m[3] as string;
    let oldPath: string | undefined;
    if (file === '') {
      oldPath = parts[i + 1] ?? '';
      file = parts[i + 2] ?? '';
      i += 2;
    }
    if (!file) continue;
    files.push({ path: file, ...(oldPath ? { oldPath } : {}), added: m[1] === '-' ? null : Number(m[1]), deleted: m[2] === '-' ? null : Number(m[2]) });
  }
  return files;
}

/** 解析单个文件的 unified diff（`git diff` 输出），只取 hunk；`\ No newline at end of file` 等元信息行跳过 */
export function parseUnifiedDiff(text: string): DiffHunk[] {
  const hunks: Array<{ header: string; lines: DiffLine[] }> = [];
  let cur: { header: string; lines: DiffLine[] } | null = null;
  let oldNo = 0;
  let newNo = 0;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) {
      cur = { header: line, lines: [] };
      hunks.push(cur);
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      continue;
    }
    if (!cur) continue; // 文件头（diff --git / index / --- / +++）
    const c = line[0];
    if (c === '+') cur.lines.push({ kind: 'add', old: null, new: newNo++, text: line.slice(1) });
    else if (c === '-') cur.lines.push({ kind: 'del', old: oldNo++, new: null, text: line.slice(1) });
    else if (c === ' ') cur.lines.push({ kind: 'ctx', old: oldNo++, new: newNo++, text: line.slice(1) });
    // '\' 开头的元信息行、空行（不可能出现在 hunk 内）忽略
  }
  return hunks;
}

async function revParse(repo: string, ref: string): Promise<string | null> {
  try {
    return (await runSafeGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repo })).stdout.trim() || null;
  } catch {
    return null; // 分支不存在（任务还没建 Worktree）
  }
}

/**
 * diff 的起点：未合并时是 merge-base(集成分支, 任务 HEAD)。
 * 任务已合并进集成分支后，merge-base 就等于任务 HEAD（diff 会变空），所以改为找集成分支首父链上「第二父提交 = 任务 HEAD」的合并提交，
 * 用它的第一父提交（合并前的集成分支）求 merge-base。
 */
async function diffBase(repo: string, plan: string, head: string): Promise<string> {
  const mergeBase = (await runSafeGit(['merge-base', plan, head], { cwd: repo })).stdout.trim();
  if (mergeBase !== head) return mergeBase;
  const merges = (await runSafeGit(['rev-list', '--first-parent', '--merges', '--parents', plan], { cwd: repo })).stdout.split('\n');
  for (const line of merges) {
    const [, first, ...others] = line.trim().split(' ');
    if (first && others.includes(head)) return (await runSafeGit(['merge-base', first, head], { cwd: repo })).stdout.trim();
  }
  return mergeBase; // 快进合并等找不到合并提交的情况：如实返回空 diff
}

/** 任务改动的起止提交；任务分支或集成分支不存在时返回 null */
export async function taskRange(repo: string, planId: string, taskId: string): Promise<{ base: string; head: string } | null> {
  const head = await revParse(repo, taskBranch(taskId));
  const plan = await revParse(repo, planBranch(planId));
  return head && plan ? { base: await diffBase(repo, plan, head), head } : null;
}

/** 任务 diff 的文件列表与头信息；任务分支或集成分支不存在时返回 null */
export async function taskDiff(repo: string, planId: string, taskId: string, maxFiles = 300): Promise<TaskDiff | null> {
  const range = await taskRange(repo, planId, taskId);
  if (!range) return null;
  const { base, head } = range;
  const out = (await runSafeGit(['diff', '--numstat', '-z', '-M', '--no-ext-diff', base, head], { cwd: repo })).stdout;
  const files = parseNumstatZFull(out)
    .slice(0, maxFiles)
    .map((f) => {
      const binary = f.added === null || f.deleted === null;
      return { ...f, binary, tooLarge: !binary && (f.added ?? 0) + (f.deleted ?? 0) > DIFF_FILE_MAX_LINES };
    });
  return { base, head, files };
}

/** 单个文件的 hunk；path 必须在 diff 列表里（调用方已校验），二进制 / 超大返回 null */
export async function fileHunks(repo: string, diff: TaskDiff, file: DiffFileEntry, from = diff.base, to = diff.head, context = 3): Promise<DiffHunk[] | null> {
  if (file.binary || file.tooLarge) return null;
  const paths = file.oldPath ? [file.oldPath, file.path] : [file.path];
  const out = (await runSafeGit(['diff', '--no-color', '--no-ext-diff', '-M', `-U${context}`, from, to, '--', ...paths], { cwd: repo })).stdout;
  if (Buffer.byteLength(out) > DIFF_FILE_MAX_BYTES) return null;
  return parseUnifiedDiff(out);
}

/** 给主管 / 审查员分段阅读的文本；行首是旧行号与新行号，过长的行截断 */
export const DIFF_PAGE_LINES = 400;
export const DIFF_PAGE_CHARS = 60_000;
const DIFF_LINE_CHARS = 1000;

export function renderHunks(hunks: readonly DiffHunk[]): string[] {
  const sign = { add: '+', del: '-', ctx: ' ' } as const;
  const no = (n: number | null): string => String(n ?? '').padStart(5);
  return hunks.flatMap((h) => [
    h.header.slice(0, DIFF_LINE_CHARS),
    ...h.lines.map((l) => `${no(l.old)} ${no(l.new)} ${sign[l.kind]}${l.text.length > DIFF_LINE_CHARS ? `${l.text.slice(0, DIFF_LINE_CHARS)}…（本行过长，已截断）` : l.text}`),
  ]);
}

export function pageLines(lines: readonly string[], offset: number): { content: string; total: number; next: number | null } {
  let end = offset;
  for (let size = 0; end < lines.length && end - offset < DIFF_PAGE_LINES; end++) {
    size += (lines[end] as string).length + 1;
    if (size > DIFF_PAGE_CHARS && end > offset) break;
  }
  return { content: lines.slice(offset, end).join('\n'), total: lines.length, next: end < lines.length ? end : null };
}

export interface ReviewCommentInput {
  readonly path: string;
  readonly side: 'new' | 'old';
  readonly line: number;
  readonly endLine?: number | undefined;
  readonly body: string;
}

export interface ResolvedComment {
  readonly path: string;
  readonly side: 'new' | 'old';
  readonly line: number;
  readonly endLine: number;
  /** 服务端从 diff 截取的被批注代码 */
  readonly quote: readonly string[];
  readonly body: string;
}

/** 校验批注落在 diff 的某个 hunk 内该侧存在的行上，并截取原代码 */
export function resolveComments(hunksByPath: ReadonlyMap<string, readonly DiffHunk[] | null>, comments: readonly ReviewCommentInput[]): ResolvedComment[] {
  if (comments.length > REVIEW_MAX_COMMENTS) throw new ReviewCommentError(`批注最多 ${REVIEW_MAX_COMMENTS} 条`);
  return comments.map((c, i) => {
    const n = i + 1;
    const hunks = hunksByPath.get(c.path);
    if (hunks === undefined) throw new ReviewCommentError(`第 ${n} 条批注的文件不在本次改动里：${c.path}`);
    if (hunks === null) throw new ReviewCommentError(`第 ${n} 条批注的文件是二进制或过大，不能逐行批注：${c.path}`);
    const end = c.endLine ?? c.line;
    if (end < c.line || end - c.line > REVIEW_MAX_SPAN) throw new ReviewCommentError(`第 ${n} 条批注的行范围无效（最多连续 ${REVIEW_MAX_SPAN + 1} 行）`);
    const bySide = new Map<number, string>();
    for (const h of hunks) {
      for (const l of h.lines) {
        const no = c.side === 'new' ? l.new : l.kind === 'ctx' ? null : l.old; // old 侧只批注被删除的行；上下文行按 new 侧批注
        if (no !== null) bySide.set(no, l.text);
      }
    }
    const quote: string[] = [];
    for (let k = c.line; k <= end; k++) {
      const text = bySide.get(k);
      if (text === undefined) throw new ReviewCommentError(`第 ${n} 条批注的第 ${k} 行不在 ${c.path} 的改动范围内（${c.side === 'new' ? '改后' : '被删除的'}代码）`);
      if (quote.length < QUOTE_MAX_LINES) quote.push(text.length > QUOTE_LINE_MAX_CHARS ? `${text.slice(0, QUOTE_LINE_MAX_CHARS)}…` : text);
    }
    if (end - c.line + 1 > QUOTE_MAX_LINES) quote.push('…');
    return { path: c.path, side: c.side, line: c.line, endLine: end, quote, body: c.body.trim() };
  });
}

/** 注入员工的返工反馈（确定性文字）；超长按批注顺序截断并注明 */
export function formatReviewFeedback(o: { who: string; round: number; feedback: string; comments: readonly ResolvedComment[]; head: string }): string {
  const head = `${o.who}审核反馈（第 ${o.round} 轮）：`;
  const parts = [head];
  if (o.feedback.trim()) parts.push(`总体：${o.feedback.trim()}`);
  if (!o.comments.length) return parts.join('\n');
  parts.push('', `逐行批注（共 ${o.comments.length} 条，行号对应你上次提交 ${o.head.slice(0, 7)}）：`);
  let text = parts.join('\n');
  for (let i = 0; i < o.comments.length; i++) {
    const c = o.comments[i] as ResolvedComment;
    const range = c.endLine > c.line ? `第 ${c.line}~${c.endLine} 行` : `第 ${c.line} 行`;
    const code = c.quote.length === 1 ? `   代码：${c.quote[0]}` : `   代码：\n${c.quote.map((q) => `     | ${q}`).join('\n')}`;
    const block = `${i + 1}. ${c.path} ${range}${c.side === 'old' ? '（已删除的代码）' : ''}：\n${code}\n   批注：${c.body}`;
    if (text.length + block.length + 2 > REVIEW_NOTE_MAX_CHARS) {
      text += `\n（另有 ${o.comments.length - i} 条批注过长未列出，见控制台）`;
      break;
    }
    text += `\n${block}`;
  }
  return text;
}

/**
 * 批注是否已过时（返工后员工动过被批注的行）：
 * - new 侧：批注时 HEAD → 当前 HEAD 的 diff 里，被批注行（作为旧侧行号）被删改，或文件已不存在；
 * - old 侧（被删除的代码）：文件在两次 HEAD 之间有任何改动即视为已过时。
 */
export async function outdatedFlags(repo: string, fromHead: string, toHead: string, comments: readonly ResolvedComment[]): Promise<boolean[]> {
  if (fromHead === toHead) return comments.map(() => false);
  const cache = new Map<string, DiffHunk[]>();
  const out: boolean[] = [];
  for (const c of comments) {
    let hunks = cache.get(c.path);
    if (!hunks) {
      const raw = (await runSafeGit(['diff', '--no-color', '--no-ext-diff', '-U0', fromHead, toHead, '--', c.path], { cwd: repo })).stdout;
      hunks = parseUnifiedDiff(raw);
      cache.set(c.path, hunks);
    }
    if (c.side === 'old') {
      out.push(hunks.length > 0);
      continue;
    }
    // -U0：删除行带旧行号；纯插入的 hunk 头 `-a,0` 表示插在第 a 行之后，插在批注范围内部也算改动
    const touched = hunks.some((h) => {
      if (h.lines.some((l) => l.kind === 'del' && l.old !== null && l.old >= c.line && l.old <= c.endLine)) return true;
      const m = /^@@ -(\d+),0 /.exec(h.header);
      return m ? Number(m[1]) >= c.line && Number(m[1]) < c.endLine : false;
    });
    out.push(touched);
  }
  return out;
}
