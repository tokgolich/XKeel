/**
 * Diff 行级批注（docs/20261203-Diff行级批注设计.md）：diff 解析、批注校验与原代码截取、注入文字、已过时计算。
 * 用真实 git 仓库模拟「集成分支 + 任务分支」。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  fileHunks,
  formatReviewFeedback,
  outdatedFlags,
  parseUnifiedDiff,
  resolveComments,
  ReviewCommentError,
  taskDiff,
  type DiffHunk,
  type ResolvedComment,
} from '../src/runtime/diff-review.ts';
import { planBranch, taskBranch } from '../src/runtime/git-ops.ts';
import { git } from './helpers.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const PLAN = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';
const lines = (n: number, tag = 'L') => Array.from({ length: n }, (_, i) => `${tag}${i + 1}`).join('\n') + '\n';

const WEIRD_FILE = process.platform === 'win32' ? 'sp ace (中文)[1].md' : 'sp ace\tx.md';

/** 集成分支：a.ts 20 行、old.md、gone.txt；任务分支：改 a.ts、改名、删除、二进制、怪路径、超大文件 */
function fixture(): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'xkeel-diffreview-'));
  roots.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.ts'), lines(20));
  writeFileSync(path.join(repo, 'old.md'), lines(15, 'M'));
  writeFileSync(path.join(repo, 'gone.txt'), 'x\ny\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'branch', planBranch(PLAN));
  git(repo, 'checkout', '-q', '-b', taskBranch(TASK));
  const a = lines(20).split('\n');
  a[4] = 'L5 changed'; // 第 5 行改
  a.splice(10, 0, 'inserted A', 'inserted B'); // 第 11、12 行新增
  writeFileSync(path.join(repo, 'a.ts'), a.join('\n'));
  renameSync(path.join(repo, 'old.md'), path.join(repo, 'new.md'));
  rmSync(path.join(repo, 'gone.txt'));
  writeFileSync(path.join(repo, 'img.bin'), Buffer.from([0, 1, 2, 0, 255]));
  writeFileSync(path.join(repo, WEIRD_FILE), 'hello\n');
  writeFileSync(path.join(repo, 'big.txt'), lines(3100));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'task');
  return repo;
}

describe('parseUnifiedDiff', () => {
  it('行号推进、元信息行跳过', () => {
    const h = parseUnifiedDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,3 +3,4 @@ fn\n a\n-b\n+B\n+C\n c\n\\ No newline at end of file\n');
    assert.equal(h.length, 1);
    assert.deepEqual(h[0]?.lines, [
      { kind: 'ctx', old: 3, new: 3, text: 'a' },
      { kind: 'del', old: 4, new: null, text: 'b' },
      { kind: 'add', old: null, new: 4, text: 'B' },
      { kind: 'add', old: null, new: 5, text: 'C' },
      { kind: 'ctx', old: 5, new: 6, text: 'c' },
    ]);
    assert.deepEqual(parseUnifiedDiff(''), []);
  });
});

describe('taskDiff / fileHunks（真实 git）', () => {
  it('文件列表：改名带旧路径、删除、二进制、超大、怪路径；hunk 按需取', async () => {
    const repo = fixture();
    const d = await taskDiff(repo, PLAN, TASK);
    assert.ok(d);
    assert.equal(d.head, git(repo, 'rev-parse', taskBranch(TASK)));
    const by = new Map(d.files.map((f) => [f.path, f]));
    assert.equal(by.get('new.md')?.oldPath, 'old.md');
    assert.equal(by.get('gone.txt')?.deleted, 2);
    assert.equal(by.get('img.bin')?.binary, true);
    assert.equal(by.get('big.txt')?.tooLarge, true);
    assert.ok(by.has(WEIRD_FILE));
    assert.equal(await fileHunks(repo, d, by.get('img.bin') as never), null);
    assert.equal(await fileHunks(repo, d, by.get('big.txt') as never), null);
    const ha = (await fileHunks(repo, d, by.get('a.ts') as never)) as DiffHunk[];
    assert.ok(ha.some((h) => h.lines.some((l) => l.kind === 'add' && l.new === 5 && l.text === 'L5 changed')));
    assert.ok(ha.some((h) => h.lines.some((l) => l.kind === 'del' && l.old === 5 && l.text === 'L5')));
    const hs = (await fileHunks(repo, d, by.get(WEIRD_FILE) as never)) as DiffHunk[];
    assert.equal(hs[0]?.lines[0]?.text, 'hello');
    // 改名但内容不变：没有 hunk
    assert.deepEqual(await fileHunks(repo, d, by.get('new.md') as never), []);
    assert.equal(await taskDiff(repo, PLAN, '33333333-3333-4333-8333-333333333333'), null, '任务分支不存在');
  });

  it('任务合并进集成分支后（集成分支又有后续提交）diff 不变，仍是任务自己的改动', async () => {
    const repo = fixture();
    const before = await taskDiff(repo, PLAN, TASK);
    git(repo, 'checkout', '-q', planBranch(PLAN));
    writeFileSync(path.join(repo, 'other.txt'), 'other task\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'another task merged first');
    git(repo, 'merge', '--no-ff', '-q', '-m', `merge ${taskBranch(TASK)}`, taskBranch(TASK));
    writeFileSync(path.join(repo, 'later.txt'), 'later\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'later');
    const after = await taskDiff(repo, PLAN, TASK);
    assert.ok(before && after);
    assert.equal(after.head, before.head);
    assert.deepEqual(after.files.map((f) => f.path).sort(), before.files.map((f) => f.path).sort());
    assert.equal(after.files.some((f) => f.path === 'other.txt' || f.path === 'later.txt'), false);
  });
});

describe('resolveComments / formatReviewFeedback', () => {
  const hunks = parseUnifiedDiff('@@ -3,4 +3,5 @@\n a\n-b\n+B\n+C\n c\n d\n');
  const map = new Map<string, DiffHunk[] | null>([['x.ts', hunks], ['bin', null]]);

  it('new 侧（含上下文行）与 old 侧（只限被删除的行）；原代码由服务端截取', () => {
    const r = resolveComments(map, [
      { path: 'x.ts', side: 'new', line: 4, endLine: 5, body: ' 这里不对 ' },
      { path: 'x.ts', side: 'new', line: 3, body: '上下文行也能批注' },
      { path: 'x.ts', side: 'old', line: 4, body: '别删' },
    ]);
    assert.deepEqual(r[0], { path: 'x.ts', side: 'new', line: 4, endLine: 5, quote: ['B', 'C'], body: '这里不对' });
    assert.deepEqual(r[1]?.quote, ['a']);
    assert.deepEqual(r[2]?.quote, ['b']);
  });

  it('不在 diff 里的文件、二进制、范围外的行、倒序范围、上下文行用 old 侧 → 拒绝', () => {
    const bad: Array<[unknown, RegExp]> = [
      [{ path: 'nope.ts', side: 'new', line: 1, body: 'x' }, /不在本次改动里/],
      [{ path: 'bin', side: 'new', line: 1, body: 'x' }, /二进制或过大/],
      [{ path: 'x.ts', side: 'new', line: 99, body: 'x' }, /第 99 行不在/],
      [{ path: 'x.ts', side: 'new', line: 5, endLine: 4, body: 'x' }, /行范围无效/],
      [{ path: 'x.ts', side: 'old', line: 3, body: 'x' }, /第 3 行不在/],
      [{ path: 'x.ts', side: 'new', line: 3, endLine: 60, body: 'x' }, /行范围无效/],
    ];
    for (const [c, re] of bad) assert.throws(() => resolveComments(map, [c as never]), (e: unknown) => e instanceof ReviewCommentError && re.test(e.message), JSON.stringify(c));
  });

  it('注入文字：确定性格式；超长截断并注明', () => {
    const r = resolveComments(map, [
      { path: 'x.ts', side: 'new', line: 4, body: '要拒绝 PO 信箱' },
      { path: 'x.ts', side: 'old', line: 4, endLine: 4, body: '别删' },
      { path: 'x.ts', side: 'new', line: 4, endLine: 5, body: '两行' },
    ]);
    assert.equal(
      formatReviewFeedback({ who: '老板', round: 2, feedback: '校验不完整', comments: r, head: 'a1b2c3d4e5f6' }),
      [
        '老板审核反馈（第 2 轮）：',
        '总体：校验不完整',
        '',
        '逐行批注（共 3 条，行号对应你上次提交 a1b2c3d）：',
        '1. x.ts 第 4 行：',
        '   代码：B',
        '   批注：要拒绝 PO 信箱',
        '2. x.ts 第 4 行（已删除的代码）：',
        '   代码：b',
        '   批注：别删',
        '3. x.ts 第 4~5 行：',
        '   代码：',
        '     | B',
        '     | C',
        '   批注：两行',
      ].join('\n'),
    );
    const long: ResolvedComment[] = Array.from({ length: 30 }, () => ({ path: 'x.ts', side: 'new', line: 4, endLine: 4, quote: ['B'], body: '长'.repeat(1990) }));
    const t = formatReviewFeedback({ who: '老板', round: 1, feedback: '', comments: long, head: 'abcdef0' });
    assert.ok(t.length <= 20_000 + 50);
    assert.match(t, /另有 \d+ 条批注过长未列出，见控制台/);
    assert.doesNotMatch(t, /总体/);
  });
});

describe('outdatedFlags（真实 git）', () => {
  it('改过被批注的行 / 在范围内插入 → 已过时；没动的 → 仍有效；old 侧看文件有无改动', async () => {
    const repo = fixture();
    const d = (await taskDiff(repo, PLAN, TASK)) as NonNullable<Awaited<ReturnType<typeof taskDiff>>>;
    const c = (line: number, endLine = line, side: 'new' | 'old' = 'new', p = 'a.ts'): ResolvedComment => ({ path: p, side, line, endLine, quote: [], body: 'x' });
    const comments = [c(5), c(11, 12), c(15), c(2, 3), c(1, 1, 'old', 'gone.txt')];
    assert.deepEqual(await outdatedFlags(repo, d.head, d.head, comments), [false, false, false, false, false]);
    // 返工：改第 5 行，在第 2、3 行之间插入一行
    const a = git(repo, 'show', `${d.head}:a.ts`).split('\n');
    a[4] = 'L5 fixed';
    a.splice(2, 0, 'between 2 and 3');
    writeFileSync(path.join(repo, 'a.ts'), a.join('\n') + '\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'rework');
    const head2 = git(repo, 'rev-parse', 'HEAD');
    assert.deepEqual(await outdatedFlags(repo, d.head, head2, comments), [true, false, false, true, false]);
  });
});
