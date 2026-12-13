/**
 * 安全 Git 封装：用真实 git 仓库验证
 * ① Daemon 合并时不执行员工分支里的 .husky 钩子（bypass.husky_hook_on_daemon_merge）；
 * ② 禁推只作用于员工 Worktree，不影响用户主工作区；
 * ③ env 白名单不泄露宿主敏感变量。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, before, describe, it } from 'node:test';

import { PUSH_DISABLED_URL, disablePushForWorktree, isWorktreeClean, runGit, sanitizedEnv } from '../src/git/safe-git.ts';

const ID = { GIT_AUTHOR_NAME: 'minkgo-test', GIT_AUTHOR_EMAIL: 'test@minkgo.invalid', GIT_COMMITTER_NAME: 'minkgo-test', GIT_COMMITTER_EMAIL: 'test@minkgo.invalid' };

/** 测试夹具自身用的普通 git（模拟“用户/员工”的操作，会正常执行钩子） */
function plainGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...ID }, encoding: 'utf8' });
}

let root: string;
let main: string;
let wt: string;
let sentinel: string;

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'minkgo-git-'));
  main = path.join(root, 'main');
  wt = path.join(root, 'wt-task');
  sentinel = path.join(root, 'HOOK_EXECUTED');
  mkdirSync(main);
  plainGit(main, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(main, 'README.md'), 'hello\n');
  plainGit(main, 'add', '.');
  plainGit(main, 'commit', '-q', '-m', 'init');
  plainGit(main, 'remote', 'add', 'origin', 'https://example.invalid/repo.git');
  // 仓库采用 husky 式配置：钩子目录指向工作树内的 .husky
  plainGit(main, 'config', 'core.hooksPath', '.husky');
  plainGit(main, 'worktree', 'add', '-q', wt, '-b', 'minkgo/task-1');
});

after(() => rmSync(root, { recursive: true, force: true }));

describe('safe-git（RFC §6.2-2 / §6.2-5）', () => {
  it('Daemon 合并员工分支时不执行员工写入的 .husky 钩子', async () => {
    // 员工在自己的分支里埋入 post-merge 钩子
    mkdirSync(path.join(wt, '.husky'));
    const hook = path.join(wt, '.husky', 'post-merge');
    writeFileSync(hook, `#!/bin/sh\ntouch "${sentinel}"\n`);
    chmodSync(hook, 0o755);
    writeFileSync(path.join(wt, 'feature.txt'), 'feature\n');
    await runGit(['add', '.'], { cwd: wt });
    await runGit(['commit', '-q', '-m', 'feat'], { cwd: wt, extraEnv: ID });

    // 对照组：普通 git 合并会执行钩子（证明夹具有效）
    const control = path.join(root, 'control');
    plainGit(main, 'worktree', 'add', '-q', control, '-b', 'control', 'main');
    plainGit(control, 'merge', '-q', '--no-ff', '--no-edit', 'minkgo/task-1');
    assert.ok(existsSync(sentinel), '对照组：普通 git merge 应触发钩子');
    rmSync(sentinel);

    // Daemon 走 runGit 合并到集成分支：钩子不得执行
    const integration = path.join(root, 'integration');
    plainGit(main, 'worktree', 'add', '-q', integration, '-b', 'minkgo/plan-1', 'main');
    await runGit(['merge', '-q', '--no-ff', '--no-edit', 'minkgo/task-1'], { cwd: integration, extraEnv: ID });
    assert.ok(existsSync(path.join(integration, 'feature.txt')), '合并成功');
    assert.ok(!existsSync(sentinel), 'Daemon 合并时执行了员工钩子！');
  });

  it('禁推只写入员工 Worktree 级配置，不影响用户主工作区', async () => {
    await disablePushForWorktree(wt);
    const inWorktree = (await runGit(['config', 'remote.origin.pushurl'], { cwd: wt })).stdout.trim();
    assert.equal(inWorktree, PUSH_DISABLED_URL);
    await assert.rejects(runGit(['config', 'remote.origin.pushurl'], { cwd: main }), '主工作区不应出现 pushurl');
  });

  it('脏检查：有未提交变更时报告不干净', async () => {
    assert.equal(await isWorktreeClean(wt), true);
    writeFileSync(path.join(wt, 'dirty.txt'), 'x');
    assert.equal(await isWorktreeClean(wt), false);
  });

  it('env 白名单不继承宿主敏感变量', () => {
    const env = sanitizedEnv({ PATH: '/usr/bin', HOME: '/h', GITHUB_TOKEN: 'x', AWS_SECRET_ACCESS_KEY: 'y', MINKGO_SESSION: 'z' });
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
  });
});
