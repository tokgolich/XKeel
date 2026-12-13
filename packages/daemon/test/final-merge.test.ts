/**
 * 最终合并（RFC §4.3 + 判定 23）：用户仓库永不改动工作区；托管工作区（MinkGo 自己建的）在干净、可快进时由 Daemon 直接快进。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { finalizeIntoTarget, planBranch } from '../src/runtime/git-ops.ts';
import { git, makeRepo } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'minkgo-final-merge-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

/** main 在主工作区检出；计划分支比 main 多一个提交 */
function setup(): { repo: string; planId: string } {
  const repo = makeRepo(path.join(root, `r${n++}`));
  const planId = `p${n}`;
  git(repo, 'branch', planBranch(planId));
  const wt = path.join(root, `wt${n}`);
  git(repo, 'worktree', 'add', '-q', wt, planBranch(planId));
  writeFileSync(path.join(wt, 'index.html'), '<h1>官网</h1>\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'plan work');
  git(repo, 'worktree', 'remove', wt);
  return { repo, planId };
}

describe('最终合并', () => {
  it('用户仓库：目标分支被检出时一律拒绝并给出手动命令，工作区不动', async () => {
    const { repo, planId } = setup();
    const r = await finalizeIntoTarget(repo, 'main', planId);
    assert.equal(r.status, 'manual_merge_required');
    assert.match((r as { reason: string }).reason, /git merge minkgo\/plan-/);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.throws(() => readFileSync(path.join(repo, 'index.html')));
  });

  it('托管工作区：干净且可快进 → Daemon 直接快进，工作区文件同步更新', async () => {
    const { repo, planId } = setup();
    const r = await finalizeIntoTarget(repo, 'main', planId, { managed: true });
    assert.equal(r.status, 'fast_forwarded');
    assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', planBranch(planId)));
    assert.match(readFileSync(path.join(repo, 'index.html'), 'utf8'), /官网/);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.equal((await finalizeIntoTarget(repo, 'main', planId, { managed: true })).status, 'already_merged');
  });

  it('托管工作区有未提交改动（含未跟踪文件）→ 拒绝，改动原样保留', async () => {
    for (const dirty of ['modified', 'untracked'] as const) {
      const { repo, planId } = setup();
      if (dirty === 'modified') writeFileSync(path.join(repo, 'README.md'), '老板手改\n');
      else writeFileSync(path.join(repo, 'notes.txt'), '草稿\n');
      const before = git(repo, 'rev-parse', 'main');
      const r = await finalizeIntoTarget(repo, 'main', planId, { managed: true });
      assert.equal(r.status, 'manual_merge_required', dirty);
      assert.match((r as { reason: string }).reason, /未提交的改动/);
      assert.equal(git(repo, 'rev-parse', 'main'), before);
      assert.notEqual(git(repo, 'status', '--porcelain'), '');
    }
  });

  it('托管工作区的 main 已分叉 → 拒绝（不做真正的合并提交）', async () => {
    const { repo, planId } = setup();
    writeFileSync(path.join(repo, 'other.md'), 'x\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', '老板直接提交');
    const before = git(repo, 'rev-parse', 'main');
    const r = await finalizeIntoTarget(repo, 'main', planId, { managed: true });
    assert.equal(r.status, 'manual_merge_required');
    assert.equal(git(repo, 'rev-parse', 'main'), before);
  });

  it('托管项目但 main 检出在别的 Worktree（不是托管工作区本身）→ 仍然拒绝', async () => {
    const { repo, planId } = setup();
    git(repo, 'checkout', '-q', '--detach');
    const other = path.join(root, `other${n}`);
    git(repo, 'worktree', 'add', '-q', other, 'main');
    const r = await finalizeIntoTarget(repo, 'main', planId, { managed: true });
    assert.equal(r.status, 'manual_merge_required');
    assert.match((r as { reason: string }).reason, new RegExp(path.basename(other)));
  });
});
