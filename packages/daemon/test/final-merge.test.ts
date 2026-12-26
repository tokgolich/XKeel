/**
 * 最终合并（ADR-0005）：只快进；用户本地没提交的改动、未跟踪文件、已忽略文件一个字节都不能变。
 * 规则变更（规格 20261224-accept-and-merge，用户 2026-12-24 确认）：原「目标分支被检出一律拒绝」改为不重叠即可快进。
 */
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { finalizeIntoTarget, uncommittedFiles } from '../src/runtime/final-merge.ts';
import { planBranch } from '../src/runtime/git-ops.ts';
import { git, makeRepo } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-final-merge-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

/** main 在主工作区检出；计划分支改了 README.md、新增 index.html；notes.md 与交付无关 */
function setup() {
  const repo = makeRepo(path.join(root, `r${n++}`));
  const put = (f: string, s: string) => writeFileSync(path.join(repo, f), s);
  const read = (f: string) => readFileSync(path.join(repo, f), 'utf8');
  put('notes.md', 'n\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'notes');
  const planId = `p${n}`;
  const wt = path.join(root, `wt${n}`);
  git(repo, 'worktree', 'add', '-q', '-b', planBranch(planId), wt);
  writeFileSync(path.join(wt, 'index.html'), '<h1>官网</h1>\n');
  writeFileSync(path.join(wt, 'README.md'), '# 新说明\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'plan work');
  const before = git(repo, 'rev-parse', 'main');
  return { repo, planId, put, read, before, merge: (busy?: (d: string) => string | null) => finalizeIntoTarget(repo, 'main', planId, busy ? { busy } : {}) };
}

async function refused(t: ReturnType<typeof setup>, code: string, files?: string[]) {
  const status = git(t.repo, 'status', '--porcelain', '--ignored');
  const r = await t.merge();
  assert.equal(r.status, 'blocked');
  assert.ok(r.status === 'blocked');
  assert.equal(r.block.code, code);
  if (files) assert.deepEqual(r.block.files, files);
  assert.equal(git(t.repo, 'rev-parse', 'main'), t.before, '目标分支不变');
  assert.equal(git(t.repo, 'status', '--porcelain', '--ignored'), status, '工作区状态不变');
  assert.equal(git(t.repo, 'stash', 'list'), '');
}

describe('最终合并', () => {
  it('检出且干净 → 快进，文件同步更新；再来一次是已合并', async () => {
    const t = setup();
    const r = await t.merge();
    assert.ok(r.status === 'fast_forwarded');
    assert.equal(r.previous, t.before);
    assert.equal(git(t.repo, 'rev-parse', 'main'), r.commit);
    assert.match(t.read('index.html'), /官网/);
    assert.equal(git(t.repo, 'status', '--porcelain'), '');
    assert.equal((await t.merge()).status, 'already_merged');
  });

  it('不重叠的改动、暂存和未跟踪文件原样保留', async () => {
    const t = setup();
    t.put('notes.md', '我的草稿\n');
    t.put('staged.md', '暂存\n');
    git(t.repo, 'add', 'staged.md');
    t.put('todo.txt', '未跟踪\n');
    t.put('.env.local', 'KEEP=1\n');
    const status = git(t.repo, 'status', '--porcelain', '--ignored');
    assert.equal((await t.merge()).status, 'fast_forwarded');
    assert.deepEqual([t.read('notes.md'), t.read('staged.md'), t.read('todo.txt'), t.read('.env.local')], ['我的草稿\n', '暂存\n', '未跟踪\n', 'KEEP=1\n']);
    assert.equal(git(t.repo, 'status', '--porcelain', '--ignored'), status);
  });

  it('改了同一个文件（含已暂存、标记为不检查的）→ 不合并', async () => {
    for (const mark of [[], ['add', 'README.md'], ['update-index', '--assume-unchanged', 'README.md'], ['update-index', '--skip-worktree', 'README.md']]) {
      const t = setup();
      t.put('README.md', '我的改动\n');
      if (mark.length) git(t.repo, ...mark);
      await refused(t, mark[0] === 'update-index' ? 'git_refused' : 'local_changes_overlap', mark[0] === 'update-index' ? undefined : ['README.md']);
      assert.equal(t.read('README.md'), '我的改动\n');
    }
  });

  it('同名未跟踪、同名已忽略文件 → 不合并，内容不变', async () => {
    const a = setup();
    a.put('index.html', '我的首页\n');
    await refused(a, 'local_changes_overlap', ['index.html']);
    assert.equal(a.read('index.html'), '我的首页\n');

    const b = setup();
    writeFileSync(path.join(b.repo, '.git/info/exclude'), 'index.html\n');
    b.put('index.html', '被忽略但重要\n');
    await refused(b, 'local_changes_overlap', ['index.html']);
    assert.equal(b.read('index.html'), '被忽略但重要\n');
  });

  it('交付要建目录的位置上有本地软链接或文件（含已忽略）→ 不合并，也不会写到链接外面', async () => {
    for (const kind of ['link', 'file'] as const) {
      for (const ignored of [false, true]) {
        const t = setup();
        const wt = path.join(root, `wt${n}`);
        mkdirSync(path.join(wt, 'lib'));
        writeFileSync(path.join(wt, 'lib/x.txt'), 'x\n');
        git(wt, 'add', '-A');
        git(wt, 'commit', '-q', '-m', 'lib');
        const outside = path.join(root, `outside${n}`);
        mkdirSync(outside);
        if (ignored) writeFileSync(path.join(t.repo, '.git/info/exclude'), 'lib\n');
        if (kind === 'link') symlinkSync(outside, path.join(t.repo, 'lib'), 'junction');
        else t.put('lib', '我的文件\n');
        await refused(t, 'git_refused', ['lib']);
        assert.deepEqual(readdirSync(outside), []);
        assert.equal(lstatSync(path.join(t.repo, 'lib')).isDirectory(), false);
      }
    }
  });

  it('检出目标分支的 Worktree 目录已被删掉 → 按没检出处理', async () => {
    const t = setup();
    git(t.repo, 'checkout', '-q', '--detach');
    const gone = path.join(root, `gone${n}`);
    git(t.repo, 'worktree', 'add', '-q', gone, 'main');
    rmSync(gone, { recursive: true });
    assert.equal((await t.merge()).status, 'fast_forwarded');
  });

  it('用户配了 autoStash、--squash 等默认选项也不受影响', async () => {
    const t = setup();
    git(t.repo, 'config', 'merge.autoStash', 'true');
    git(t.repo, 'config', 'branch.main.mergeoptions', '--squash');
    t.put('README.md', '我的改动\n');
    await refused(t, 'local_changes_overlap');
    git(t.repo, 'checkout', '-q', '--', 'README.md');
    assert.equal((await t.merge()).status, 'fast_forwarded');
    assert.equal(git(t.repo, 'status', '--porcelain'), '');
  });

  it('仓库钩子不会执行', async () => {
    const t = setup();
    writeFileSync(path.join(t.repo, '.git/hooks/post-merge'), '#!/bin/sh\ntouch hook-ran\n', { mode: 0o755 });
    assert.equal((await t.merge()).status, 'fast_forwarded');
    assert.equal(existsSync(path.join(t.repo, 'hook-ran')), false);
  });

  it('正在合并或变基 → 不合并；变基中分支看似没检出，也不能动', async () => {
    const t = setup();
    git(t.repo, 'checkout', '-q', '-b', 'side');
    t.put('notes.md', 'side\n');
    git(t.repo, 'commit', '-qam', 'side');
    git(t.repo, 'checkout', '-q', 'main');
    git(t.repo, 'merge', '-q', '--no-ff', '--no-commit', 'side');
    await refused(t, 'operation_in_progress');

    const u = setup();
    git(u.repo, 'checkout', '-q', '-b', 'side');
    u.put('notes.md', 'side\n');
    git(u.repo, 'commit', '-qam', 'side');
    git(u.repo, 'checkout', '-q', 'main');
    u.put('notes.md', 'main\n');
    git(u.repo, 'commit', '-qam', 'main');
    assert.throws(() => git(u.repo, 'rebase', 'side'));
    const head = git(u.repo, 'rev-parse', 'main');
    const r = await u.merge();
    assert.ok(r.status === 'blocked');
    assert.equal(r.block.code, 'operation_in_progress');
    assert.equal(git(u.repo, 'rev-parse', 'main'), head);
  });

  it('有 Bot 正在目录里干活 → 不合并，并说明是谁', async () => {
    const t = setup();
    const r = await t.merge(() => '小克');
    assert.ok(r.status === 'blocked');
    assert.equal(r.block.code, 'repo_busy');
    assert.match(r.block.reason, /小克/);
    assert.equal(git(t.repo, 'rev-parse', 'main'), t.before);
  });

  it('目标分支有新提交 → 交给调用方先合好，不在用户目录里合并', async () => {
    const t = setup();
    t.put('other.md', 'x\n');
    git(t.repo, 'add', '-A');
    git(t.repo, 'commit', '-q', '-m', '老板直接提交');
    const before = git(t.repo, 'rev-parse', 'main');
    assert.deepEqual(await t.merge(), { status: 'target_moved', targetOid: before });
    assert.equal(git(t.repo, 'rev-parse', 'main'), before);
  });

  it('目标分支没检出 → 只移动分支；检出在别的 Worktree → 在那里快进', async () => {
    const t = setup();
    git(t.repo, 'checkout', '-q', '--detach');
    const other = path.join(root, `other${n}`);
    git(t.repo, 'worktree', 'add', '-q', other, 'main');
    assert.equal((await t.merge()).status, 'fast_forwarded');
    assert.equal(existsSync(path.join(other, 'index.html')), true);
    assert.equal(existsSync(path.join(t.repo, 'index.html')), false);

    const u = setup();
    git(u.repo, 'checkout', '-q', '--detach');
    assert.equal((await u.merge()).status, 'fast_forwarded');
    assert.equal(existsSync(path.join(u.repo, 'index.html')), false);
  });

  it('列出未提交的文件与当前分支', async () => {
    const t = setup();
    assert.deepEqual(await uncommittedFiles(t.repo), { branch: 'main', files: [], total: 0 });
    t.put('README.md', 'x\n');
    t.put('空 格.txt', 'x\n');
    assert.deepEqual(await uncommittedFiles(t.repo), { branch: 'main', files: ['README.md', '空 格.txt'], total: 2 });
    assert.equal((await uncommittedFiles(t.repo, 1)).files.length, 1);
  });
});
