/**
 * 逐文件改动行数（迁移 v6，docs/20261203-竞品调研-Orca.md §4 P0）：`git diff --numstat -z` 的解析。
 * 用真实 git 仓库生成输出，覆盖改名、路径含制表符 / 换行、二进制、删除。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { DIFF_FILES_MAX, parseNumstatZ } from '../src/runtime/git-ops.ts';
import { git } from './helpers.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe('parseNumstatZ', () => {
  it('普通 / 改名 / 怪路径 / 二进制 / 删除', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'minkgo-numstat-'));
    roots.push(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.com');
    git(dir, 'config', 'user.name', 't');
    writeFileSync(path.join(dir, 'keep.txt'), 'a\nb\nc\n');
    writeFileSync(path.join(dir, 'old.md'), Array.from({ length: 20 }, (_, i) => `第 ${i} 行`).join('\n') + '\n');
    writeFileSync(path.join(dir, 'gone.txt'), 'x\ny\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');

    writeFileSync(path.join(dir, 'keep.txt'), 'a\nB\nc\nd\n'); // +2 −1
    renameSync(path.join(dir, 'old.md'), path.join(dir, 'new.md')); // 改名，内容不变
    writeFileSync(path.join(dir, 'tab\there\nnewline.txt'), '1\n'); // 路径含制表符和换行
    writeFileSync(path.join(dir, 'img.bin'), Buffer.from([0, 0, 1, 2, 255, 0]));
    rmSync(path.join(dir, 'gone.txt'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'change');

    const out = git(dir, 'diff', '--numstat', '-z', '-M', 'HEAD~1...HEAD');
    const files = parseNumstatZ(out).sort((x, y) => (x.path < y.path ? -1 : 1));
    assert.deepEqual(files, [
      { path: 'gone.txt', added: 0, deleted: 2 },
      { path: 'img.bin', added: null, deleted: null },
      { path: 'keep.txt', added: 2, deleted: 1 },
      { path: 'new.md', added: 0, deleted: 0 },
      { path: 'tab\there\nnewline.txt', added: 1, deleted: 0 },
    ]);
  });

  it('空输出、残缺输出不抛错；上限常量合理', () => {
    assert.deepEqual(parseNumstatZ(''), []);
    assert.deepEqual(parseNumstatZ('garbage\0'), []);
    assert.deepEqual(parseNumstatZ('1\t2\t\0only-old\0'), [], '改名记录缺新路径时丢弃');
    assert.ok(DIFF_FILES_MAX >= 100);
  });
});
