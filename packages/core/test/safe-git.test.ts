/**
 * 安全 Git 封装：用真实 git 仓库验证
 * ① Daemon 合并时不执行员工分支里的 .husky 钩子（bypass.husky_hook_on_daemon_merge）；
 * ② 禁推只作用于员工 Worktree，不影响用户主工作区；
 * ③ env 白名单不泄露宿主敏感变量。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, before, describe, it } from 'node:test';

import {
  GIT_ENV_ALLOWLIST,
  PUSH_DISABLED_URL,
  disablePushForWorktree,
  isWorktreeClean,
  resolveDisabledHooksPath,
  runGit,
  sanitizedEnv,
  splitGitLines,
} from '../src/git/safe-git.ts';

const ID = { GIT_AUTHOR_NAME: 'xkeel-test', GIT_AUTHOR_EMAIL: 'test@xkeel.invalid', GIT_COMMITTER_NAME: 'xkeel-test', GIT_COMMITTER_EMAIL: 'test@xkeel.invalid' };

/** 测试夹具自身用的普通 git（模拟“用户/员工”的操作，会正常执行钩子） */
function plainGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...ID }, encoding: 'utf8' });
}

let root: string;
let main: string;
let wt: string;
let sentinel: string;

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'xkeel-git-'));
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
  plainGit(main, 'worktree', 'add', '-q', wt, '-b', 'xkeel/task-1');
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
    plainGit(control, 'merge', '-q', '--no-ff', '--no-edit', 'xkeel/task-1');
    assert.ok(existsSync(sentinel), '对照组：普通 git merge 应触发钩子');
    rmSync(sentinel);

    // Daemon 走 runGit 合并到集成分支：钩子不得执行
    const integration = path.join(root, 'integration');
    plainGit(main, 'worktree', 'add', '-q', integration, '-b', 'xkeel/plan-1', 'main');
    await runGit(['merge', '-q', '--no-ff', '--no-edit', 'xkeel/task-1'], { cwd: integration, extraEnv: ID });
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
    const env = sanitizedEnv({ PATH: '/usr/bin', HOME: '/h', GITHUB_TOKEN: 'x', AWS_SECRET_ACCESS_KEY: 'y', XKEEL_SESSION: 'z' });
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
  });

  it('AC-4：sanitizedEnv 大小写不敏感匹配白名单并保留 Windows 必需系统变量，仍丢弃敏感凭据', () => {
    for (const winKey of ['SystemRoot', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
      assert.ok(GIT_ENV_ALLOWLIST.includes(winKey), `GIT_ENV_ALLOWLIST 应包含 ${winKey}`);
    }
    const env = sanitizedEnv({
      Path: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd',
      systemroot: 'C:\\Windows',
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      pathext: '.COM;.EXE;.BAT;.CMD',
      userprofile: 'C:\\Users\\boss',
      appdata: 'C:\\Users\\boss\\AppData\\Roaming',
      localappdata: 'C:\\Users\\boss\\AppData\\Local',
      temp: 'C:\\Temp',
      tmp: 'C:\\Temp',
      GITHUB_TOKEN: 'secret-gh',
      AWS_SECRET_ACCESS_KEY: 'secret-aws',
      XKEEL_SESSION: 'secret-session',
    });
    assert.equal(env.PATH, 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd');
    assert.equal(env.SystemRoot, 'C:\\Windows');
    assert.equal(env.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD');
    assert.equal(env.USERPROFILE, 'C:\\Users\\boss');
    assert.equal(env.APPDATA, 'C:\\Users\\boss\\AppData\\Roaming');
    assert.equal(env.LOCALAPPDATA, 'C:\\Users\\boss\\AppData\\Local');
    assert.equal(env.TEMP, 'C:\\Temp');
    assert.equal(env.TMP, 'C:\\Temp');
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(env.XKEEL_SESSION, undefined);

    // 精确大小写匹配优先于不同大小写键名
    const exactPref = sanitizedEnv({ PATH: '/exact', Path: '/fallback' });
    assert.equal(exactPref.PATH, '/exact');
  });

  it('AC-4：splitGitLines 统一剥离 CRLF / CR、跳过空行并保留 porcelain 状态前导空格', () => {
    assert.deepEqual(splitGitLines('origin\r\nupstream\r\n'), ['origin', 'upstream']);
    assert.deepEqual(splitGitLines('a\nb\r\nc\r\r\n\n   \r\n'), ['a', 'b', 'c']);
    assert.deepEqual(splitGitLines(' M src/a.ts\r\n?? new.ts\r\n'), [' M src/a.ts', '?? new.ts']);
    assert.deepEqual(splitGitLines(''), []);
    assert.deepEqual(splitGitLines('\r\n\r\n'), []);
  });

  it('AC-4：resolveDisabledHooksPath 在 POSIX 返回 /dev/null，在非 POSIX 懒创建/复用只读空目录且真实禁用 git 钩子', () => {
    assert.equal(resolveDisabledHooksPath('darwin'), '/dev/null');
    assert.equal(resolveDisabledHooksPath('linux'), '/dev/null');

    // 默认调用在 win32 下懒创建并复用同一只读空目录
    const cached1 = resolveDisabledHooksPath('win32');
    const cached2 = resolveDisabledHooksPath('win32');
    assert.equal(cached1, cached2);
    assert.ok(lstatSync(cached1).isDirectory() && !lstatSync(cached1).isSymbolicLink());
    assert.deepEqual(readdirSync(cached1), []);

    // 自定义基目录：验证真实 git 传入该空 hooksPath 同样完全禁用 .husky/post-merge
    const customBase = mkdtempSync(path.join(root, 'hooks-base-'));
    const emptyHooksDir = resolveDisabledHooksPath('win32', customBase);
    try {
      assert.ok(lstatSync(emptyHooksDir).isDirectory() && !lstatSync(emptyHooksDir).isSymbolicLink());
      assert.deepEqual(readdirSync(emptyHooksDir), []);

      const winHooksWt = path.join(root, 'integration-empty-hooks');
      plainGit(main, 'worktree', 'add', '-q', winHooksWt, '-b', 'xkeel/plan-empty-hooks', 'main');
      plainGit(winHooksWt, '-c', `core.hooksPath=${emptyHooksDir}`, 'merge', '-q', '--no-ff', '--no-edit', 'xkeel/task-1');
      assert.ok(existsSync(path.join(winHooksWt, 'feature.txt')), '空 hooksPath 合并成功');
      assert.ok(!existsSync(sentinel), '使用非 POSIX 空 hooksPath 时不得执行员工钩子');
    } finally {
      try {
        chmodSync(emptyHooksDir, 0o700);
      } catch {}
      rmSync(customBase, { recursive: true, force: true });
    }
  });
});
