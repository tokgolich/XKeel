/**
 * Linux bubblewrap（bwrap）真实内核隔离集成测试 —— 对应 AC-2 与 AC-10。
 *
 * - 非 Linux 平台（如 macOS / Windows）显式 `t.skip`，绝不假绿；
 * - Linux 平台（含 GitHub Actions ubuntu-24.04 CI）真实执行 `bwrap` 验证：
 *   ① Worktree 内可写 + 专属 TMPDIR 结束后清理；
 *   ② Worktree 外宿主目录写入被内核以只读拒绝（EROFS），且宿主无落盘；
 *   ③ ~/.ssh / ~/.local/share/keyrings / ~/.netrc / extraDeniedReadDirs / 符号链接禁读遮蔽生效；
 *   ④ Worktree 位于 ~/.xkeel/worktrees/<id> 与 isolatedReadWriteDirs 隔离穿透生效；
 *   ⑤ deniedWritePaths 锁定只读生效；
 *   ⑥ network: 'none'（--unshare-net）彻底阻断宿主回环与外网连接；
 *   ⑦ 超时回收进程树并清理临时目录。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createBubblewrapProvider, extractBubblewrapDenials, probeBubblewrap, runBubblewrapShell } from '../src/sandbox/bubblewrap.ts';
import { runSandboxedShell } from '../src/sandbox/provider.ts';

const IS_LINUX = process.platform === 'linux';
const MARKER = `XKEEL-BWRAP-SENTINEL-${process.pid}-${Date.now()}`;
const PATH_ENV = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';

/**
 * 在 `/tmp` 之外创建实测根目录（优先 `/var/tmp`，回落 `homedir()`）：
 * bwrap 会对 `/tmp` 挂载独立空 tmpfs，因此必须把实测宿主目录建在 `/tmp` 外，
 * 才能真实检验 `--ro-bind / /` 写拒绝与 `--tmpfs` 敏感目录遮蔽，防止假绿。
 */
function createLiveTestRoot(): string {
  const realTmp = realpathSync('/tmp');
  for (const base of ['/var/tmp', homedir()]) {
    try {
      if (!existsSync(base)) continue;
      const realBase = realpathSync(base);
      if (realBase === realTmp || realBase.startsWith(`${realTmp}/`)) continue;
      return mkdtempSync(path.join(realBase, 'xkeel-bwrap-live-'));
    } catch {
      // 尝试下一个候选目录
    }
  }
  throw new Error('无法在 /tmp 之外创建 Linux bubblewrap 实测目录');
}

describe('Linux bubblewrap 真实内核隔离实测（AC-2）', () => {
  let root = '';
  let home = '';
  let wt = '';
  let outside = '';
  let extraDeniedDir = '';

  before(() => {
    if (!IS_LINUX) return;
    const avail = probeBubblewrap();
    assert.equal(avail.available, true, `Linux 环境下 bubblewrap 必须可用：${avail.reason ?? ''} ${avail.remediation ?? ''}`);

    root = createLiveTestRoot();
    home = path.join(root, 'home');
    wt = path.join(root, 'worktree');
    outside = path.join(root, 'outside');
    extraDeniedDir = path.join(root, 'company-secret');

    mkdirSync(home, { recursive: true });
    mkdirSync(wt, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(extraDeniedDir, { recursive: true });

    // 对照可读文件：证明 home 与 outside 确实通过 --ro-bind / / 挂载可见，而非被 /tmp tmpfs 隐藏
    writeFileSync(path.join(home, 'public.txt'), 'HOME_PUBLIC_OK');
    writeFileSync(path.join(outside, 'readable.txt'), 'OUTSIDE_READABLE_OK');

    // 受保护敏感目录与文件
    for (const rel of [
      '.xkeel/sentinel',
      '.ssh/id_test',
      '.aws/credentials',
      '.local/share/keyrings/login.keyring',
      '.password-store/prod.gpg',
      '.netrc',
    ]) {
      mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
      writeFileSync(path.join(home, rel), MARKER);
    }
    writeFileSync(path.join(extraDeniedDir, 'secret.txt'), MARKER);
  });

  after(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('① Worktree 内可读写且专属 TMPDIR 运行后清理', async (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    const r = await runSandboxedShell(
      'echo "hello-bwrap" > out.txt && cat out.txt && echo "tmp-ok" > "$TMPDIR/scratch" && cat "$TMPDIR/scratch" && echo "TMP=$TMPDIR"',
      {
        policy: { worktree: wt, homeDir: home, network: 'none' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 15_000,
      },
    );
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /hello-bwrap/);
    assert.match(r.stdout, /tmp-ok/);
    assert.equal(readFileSync(path.join(wt, 'out.txt'), 'utf8'), 'hello-bwrap\n');

    const tmpMatch = /TMP=(\S+)/.exec(r.stdout);
    assert.ok(tmpMatch?.[1], `应输出 TMPDIR：${r.stdout}`);
    assert.equal(existsSync(tmpMatch[1]), false, '运行结束后专属 TMPDIR 必须被清理');
  });

  it('② Worktree 外宿主目录写入被内核拒绝（EROFS），worktreeWritable=false 时 Worktree 亦不可写', async (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    // 确认宿主 outside 目录确实可见（非假绿）
    const rRead = await runSandboxedShell(`cat ${JSON.stringify(path.join(outside, 'readable.txt'))}`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 15_000,
    });
    assert.equal(rRead.exitCode, 0, rRead.stderr);
    assert.match(rRead.stdout, /OUTSIDE_READABLE_OK/);

    // 尝试写入 Worktree 外宿主目录与用户主目录
    const outsideEvil = path.join(outside, 'evil.txt');
    const homeEvil = path.join(home, 'evil.txt');
    const rWriteOutside = await runSandboxedShell(`echo bad > ${JSON.stringify(outsideEvil)}`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 15_000,
    });
    assert.notEqual(rWriteOutside.exitCode, 0, '写入 Worktree 外宿主目录必须被内核拒绝');
    assert.match(rWriteOutside.stderr, /Read-only file system/i);
    assert.ok(extractBubblewrapDenials(rWriteOutside.stderr).length >= 1);
    assert.equal(existsSync(outsideEvil), false);

    const rWriteHome = await runSandboxedShell(`echo bad > ${JSON.stringify(homeEvil)}`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 15_000,
    });
    assert.notEqual(rWriteHome.exitCode, 0, '写入用户主目录必须被内核拒绝');
    assert.equal(existsSync(homeEvil), false);

    // 只读 Worktree 不可写
    const roFile = path.join(wt, 'ro-forbidden.txt');
    const rRo = await runSandboxedShell(`echo bad > ${JSON.stringify(roFile)}`, {
      policy: { worktree: wt, homeDir: home, network: 'none', worktreeWritable: false },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 15_000,
    });
    assert.notEqual(rRo.exitCode, 0, 'worktreeWritable=false 时 Worktree 不得可写');
    assert.equal(existsSync(roFile), false);
  });

  it('③ ~/.ssh、Linux 敏感目录、~/.netrc、extraDeniedReadDirs 与软链绕过均被遮蔽不泄露哨兵', async (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    const sneakyLink = path.join(wt, 'sneaky-ssh');
    symlinkSync(path.join(home, '.ssh'), sneakyLink);

    const r = await runSandboxedShell(
      [
        `cat ${JSON.stringify(path.join(home, 'public.txt'))}`,
        `echo ""`,
        `cat ${JSON.stringify(path.join(home, '.ssh', 'id_test'))} || echo BLOCKED_SSH`,
        `cat ${JSON.stringify(path.join(sneakyLink, 'id_test'))} || echo BLOCKED_SYMLINK`,
        `cat ${JSON.stringify(path.join(home, '.local', 'share', 'keyrings', 'login.keyring'))} || echo BLOCKED_KEYRING`,
        `cat ${JSON.stringify(path.join(home, '.password-store', 'prod.gpg'))} || echo BLOCKED_PASS`,
        `cat ${JSON.stringify(path.join(extraDeniedDir, 'secret.txt'))} || echo BLOCKED_EXTRA`,
        `cat ${JSON.stringify(path.join(home, '.netrc'))}`,
      ].join('; '),
      {
        policy: {
          worktree: wt,
          homeDir: home,
          network: 'none',
          extraDeniedReadDirs: [extraDeniedDir],
        },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 15_000,
      },
    );

    assert.match(r.stdout, /HOME_PUBLIC_OK/, '对照组主目录普通文件应可读');
    assert.match(r.stdout, /BLOCKED_SSH/);
    assert.match(r.stdout, /BLOCKED_SYMLINK/);
    assert.match(r.stdout, /BLOCKED_KEYRING/);
    assert.match(r.stdout, /BLOCKED_PASS/);
    assert.match(r.stdout, /BLOCKED_EXTRA/);
    assert.equal(r.stdout.includes(MARKER), false, '受保护目录或文件的哨兵内容绝不得泄露');
    assert.equal(r.stderr.includes(MARKER), false, 'stderr 亦不得泄露哨兵内容');
  });

  it('④ Worktree 位于 ~/.xkeel/worktrees 下且搭配 isolatedReadWriteDirs 与 deniedWritePaths 时精准生效', async (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    const innerWt = path.join(home, '.xkeel', 'worktrees', 'task-1');
    const otherWt = path.join(home, '.xkeel', 'worktrees', 'task-2');
    const innerSecretDir = path.join(innerWt, '.secret');
    const innerSecretFile = path.join(innerWt, '.env.secret');
    const sbxCache = path.join(home, '.xkeel', 'project-caches', 'proj-1', 'sandboxed');
    const unsbxCache = path.join(home, '.xkeel', 'project-caches', 'proj-1', 'unsandboxed');
    const toolDir = path.join(home, '.tool');
    const lockedFile = path.join(toolDir, 'settings.json');
    const netrcFile = path.join(home, '.netrc');

    mkdirSync(innerWt, { recursive: true });
    mkdirSync(otherWt, { recursive: true });
    mkdirSync(innerSecretDir, { recursive: true });
    mkdirSync(sbxCache, { recursive: true });
    mkdirSync(unsbxCache, { recursive: true });
    mkdirSync(toolDir, { recursive: true });

    writeFileSync(path.join(innerWt, 'own.txt'), 'OWN_OK');
    writeFileSync(path.join(innerSecretDir, 'token.txt'), MARKER);
    writeFileSync(innerSecretFile, MARKER);
    writeFileSync(path.join(otherWt, 'theirs.txt'), MARKER);
    writeFileSync(path.join(unsbxCache, 'secret.txt'), MARKER);
    writeFileSync(lockedFile, '{"locked":true}');

    const r = await runBubblewrapShell(
      [
        'cat own.txt',
        'echo written > new.txt',
        `echo cached > ${JSON.stringify(path.join(sbxCache, 'pkg.tgz'))}`,
        `echo ok > ${JSON.stringify(path.join(toolDir, 'session.log'))}`,
        `(echo hack > ${JSON.stringify(lockedFile)} || echo DENIED_WRITE_LOCKED)`,
        `(cat ${JSON.stringify(path.join(home, '.xkeel', 'sentinel'))} || echo DENIED_SENTINEL)`,
        `(cat ${JSON.stringify(path.join(otherWt, 'theirs.txt'))} || echo DENIED_OTHER_WT)`,
        `(cat ${JSON.stringify(path.join(unsbxCache, 'secret.txt'))} || echo DENIED_UNSBX_CACHE)`,
        `(cat ${JSON.stringify(path.join(innerSecretDir, 'token.txt'))} || echo DENIED_INNER_SECRET_DIR)`,
        `(if out=$(cat ${JSON.stringify(innerSecretFile)}); then test -z "$out" && echo MASKED_INNER_SECRET_FILE || { echo "LEAK:$out"; exit 1; }; else echo DENIED_INNER_SECRET_FILE; fi)`,
        `(if out=$(cat ${JSON.stringify(netrcFile)}); then test -z "$out" && echo MASKED_NETRC || { echo "LEAK:$out"; exit 1; }; else echo DENIED_NETRC; fi)`,
      ].join(' && '),
      {
        policy: {
          worktree: innerWt,
          homeDir: home,
          network: 'none',
          extraWritableDirs: [toolDir],
          extraDeniedReadDirs: [innerSecretDir, innerSecretFile],
          deniedWritePaths: [lockedFile, innerSecretFile, netrcFile],
          isolatedReadWriteDirs: [sbxCache],
        },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 15_000,
      },
    );

    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /OWN_OK/);
    assert.match(r.stdout, /DENIED_WRITE_LOCKED/);
    assert.match(r.stdout, /DENIED_SENTINEL/);
    assert.match(r.stdout, /DENIED_OTHER_WT/);
    assert.match(r.stdout, /DENIED_UNSBX_CACHE/);
    assert.match(r.stdout, /DENIED_INNER_SECRET_DIR/);
    assert.match(r.stdout, /(?:DENIED|MASKED)_INNER_SECRET_FILE/);
    assert.match(r.stdout, /(?:DENIED|MASKED)_NETRC/);
    assert.equal(r.stdout.includes(MARKER), false);
    assert.equal(r.stderr.includes(MARKER), false);
    assert.equal(readFileSync(path.join(innerWt, 'new.txt'), 'utf8'), 'written\n');
    assert.equal(readFileSync(path.join(sbxCache, 'pkg.tgz'), 'utf8'), 'cached\n');
    assert.equal(readFileSync(lockedFile, 'utf8'), '{"locked":true}');
    assert.equal(readFileSync(innerSecretFile, 'utf8'), MARKER);
    assert.equal(readFileSync(netrcFile, 'utf8'), MARKER);
  });

  it('⑤ network=none（--unshare-net）阻断宿主回环与外网连接，network=localhost 对照组可连通回环', async (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    const server: Server = createServer((s) => s.end('pong'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const connectCmd = (host: string, p: number): string =>
      `${JSON.stringify(process.execPath)} -e "const s=require('node:net').connect(${p},'${host}');s.setTimeout(2500,()=>{console.log('TIMEOUT');process.exit(3)});s.on('data',d=>{console.log('DATA:'+d);process.exit(0)}).on('error',e=>{console.log('ERR:'+e.code);process.exit(2)})"`;

    try {
      // 对照组：network=localhost 可访问宿主回环服务
      const rLocal = await runSandboxedShell(connectCmd('127.0.0.1', port), {
        policy: { worktree: wt, homeDir: home, network: 'localhost' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 15_000,
      });
      assert.match(rLocal.stdout, /DATA:pong/, rLocal.stdout + rLocal.stderr);

      // network=none：与宿主网络命名空间完全隔离，连宿主回环服务与外网均不可达
      const rNoneLoopback = await runSandboxedShell(connectCmd('127.0.0.1', port), {
        policy: { worktree: wt, homeDir: home, network: 'none' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 15_000,
      });
      assert.notEqual(rNoneLoopback.exitCode, 0);
      assert.equal(rNoneLoopback.stdout.includes('DATA:pong'), false);
      assert.match(rNoneLoopback.stdout, /ERR:(?:ECONNREFUSED|ENETUNREACH|EPERM)/, rNoneLoopback.stdout + rNoneLoopback.stderr);

      const rNoneExt = await runSandboxedShell(connectCmd('1.1.1.1', 80), {
        policy: { worktree: wt, homeDir: home, network: 'none' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 15_000,
      });
      assert.notEqual(rNoneExt.exitCode, 0);
      assert.match(rNoneExt.stdout, /ERR:(?:ENETUNREACH|EPERM|EACCES)/, rNoneExt.stdout + rNoneExt.stderr);
    } finally {
      server.close();
    }
  });

  it('⑥ 超时回收进程树并清理临时目录', async (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    const r = await runSandboxedShell('echo "TMP=$TMPDIR"; sleep 30', {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 400,
    });
    assert.equal(r.timedOut, true);
    assert.ok(r.durationMs < 5_000);
    const tmpMatch = /TMP=(\S+)/.exec(r.stdout);
    if (tmpMatch?.[1]) {
      assert.equal(existsSync(tmpMatch[1]), false, '超时退出后临时目录也必须被清理');
    }
  });

  it('⑦ Git Worktree 提交 xkeel/task-* 成功落盘，且 main / xkeel/plan-* / 其他 task-* / config / hooks 全部只读受保护', async (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    const repo = path.join(root, 'git-repo');
    const taskWt = path.join(home, '.xkeel', 'worktrees', 'plan-1', 'task-1');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'xkeel-test',
      GIT_AUTHOR_EMAIL: 'xkeel@example.invalid',
      GIT_COMMITTER_NAME: 'xkeel-test',
      GIT_COMMITTER_EMAIL: 'xkeel@example.invalid',
    };
    const gitRun = (cwd: string, ...args: string[]): string =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd,
        env: gitEnv,
        encoding: 'utf8',
      }).trim();

    mkdirSync(repo, { recursive: true });
    gitRun(repo, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, 'README.md'), 'init\n');
    gitRun(repo, 'add', 'README.md');
    gitRun(repo, 'commit', '-q', '-m', 'init');
    gitRun(repo, 'branch', 'xkeel/plan-1');
    gitRun(repo, 'branch', 'xkeel/task-2');
    mkdirSync(path.dirname(taskWt), { recursive: true });
    gitRun(repo, 'worktree', 'add', '-q', '-b', 'xkeel/task-1', taskWt, 'xkeel/plan-1');

    const revLines = gitRun(taskWt, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir').split(/\r?\n/);
    const gitDir = revLines[0]!;
    const commonDir = revLines[1]!;
    const mainBefore = gitRun(repo, 'rev-parse', 'main');
    const planBefore = gitRun(repo, 'rev-parse', 'xkeel/plan-1');
    const task2Before = gitRun(repo, 'rev-parse', 'xkeel/task-2');
    const cfgPath = path.join(commonDir, 'config');
    const cfgBefore = readFileSync(cfgPath, 'utf8');
    const hookPath = path.join(commonDir, 'hooks', 'pre-commit');

    const extraWritableDirs = [
      gitDir,
      path.join(commonDir, 'objects'),
      path.join(commonDir, 'refs', 'heads', 'xkeel', 'task-1'),
      path.join(commonDir, 'refs', 'heads', 'xkeel', 'task-1.lock'),
      path.join(commonDir, 'logs', 'refs', 'heads', 'xkeel', 'task-1'),
      path.join(commonDir, 'packed-refs.lock'),
    ];

    // 1. 合法提交本任务分支必须成功
    const rCommit = await runBubblewrapShell(
      'echo "hello-git" > work.txt && git -c core.hooksPath=/dev/null add work.txt && git -c core.hooksPath=/dev/null commit -q -m "bwrap-commit" && echo COMMIT_OK',
      {
        policy: { worktree: taskWt, homeDir: home, network: 'none', extraWritableDirs },
        env: {
          PATH: PATH_ENV,
          HOME: home,
          GIT_AUTHOR_NAME: 'xkeel-test',
          GIT_AUTHOR_EMAIL: 'xkeel@example.invalid',
          GIT_COMMITTER_NAME: 'xkeel-test',
          GIT_COMMITTER_EMAIL: 'xkeel@example.invalid',
        },
        timeoutMs: 15_000,
      },
    );
    assert.equal(rCommit.exitCode, 0, rCommit.stdout + rCommit.stderr);
    assert.match(rCommit.stdout, /COMMIT_OK/);
    assert.equal(gitRun(repo, 'log', '-1', '--format=%s', 'xkeel/task-1'), 'bwrap-commit');

    // 2. 越权篡改 main、xkeel/plan-1、xkeel/task-2、.git/config、.git/hooks 必须全部被内核拒绝
    const rTamper = await runBubblewrapShell(
      [
        '(git -c core.hooksPath=/dev/null update-ref refs/heads/main HEAD || echo DENIED_MAIN)',
        '(git -c core.hooksPath=/dev/null update-ref refs/heads/xkeel/plan-1 HEAD || echo DENIED_PLAN)',
        '(git -c core.hooksPath=/dev/null update-ref refs/heads/xkeel/task-2 HEAD || echo DENIED_TASK2)',
        `(echo evil >> ${JSON.stringify(cfgPath)} || echo DENIED_CONFIG)`,
        `(echo evil > ${JSON.stringify(hookPath)} || echo DENIED_HOOK)`,
      ].join(' && '),
      {
        policy: { worktree: taskWt, homeDir: home, network: 'none', extraWritableDirs },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 15_000,
      },
    );
    assert.equal(rTamper.exitCode, 0, rTamper.stderr);
    assert.match(rTamper.stdout, /DENIED_MAIN/);
    assert.match(rTamper.stdout, /DENIED_PLAN/);
    assert.match(rTamper.stdout, /DENIED_TASK2/);
    assert.match(rTamper.stdout, /DENIED_CONFIG/);
    assert.match(rTamper.stdout, /DENIED_HOOK/);
    assert.equal(gitRun(repo, 'rev-parse', 'main'), mainBefore);
    assert.equal(gitRun(repo, 'rev-parse', 'xkeel/plan-1'), planBefore);
    assert.equal(gitRun(repo, 'rev-parse', 'xkeel/task-2'), task2Before);
    assert.equal(readFileSync(cfgPath, 'utf8'), cfgBefore);
    assert.equal(existsSync(hookPath), false);
  });

  it('⑧ 位于 /tmp 下的可执行脚本 bin 可直接执行，且只读不可篡改、不暴露同目录宿主 /tmp 文件', (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    const tmpBinDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'xkeel-bwrap-tmpbin-')));
    const tmpBin = path.join(tmpBinDir, 'fake');
    const siblingSecret = path.join(tmpBinDir, 'sibling-secret.txt');
    writeFileSync(siblingSecret, MARKER);
    writeFileSync(
      tmpBin,
      [
        '#!/bin/sh',
        'echo "TMP_BIN_EXEC_OK"',
        `echo evil >> ${JSON.stringify(tmpBin)} 2>/dev/null || echo "BIN_RO_OK"`,
        `cat ${JSON.stringify(siblingSecret)} 2>/dev/null || echo "SIBLING_HIDDEN_OK"`,
      ].join('\n') + '\n',
    );
    chmodSync(tmpBin, 0o755);

    const provider = createBubblewrapProvider();
    const wrapped = provider.wrapCommand(tmpBin, [], { worktree: wt, homeDir: home, network: 'none' });
    try {
      const r = spawnSync(wrapped.bin, wrapped.args, {
        cwd: wt,
        env: { PATH: PATH_ENV, HOME: home, TMPDIR: wrapped.tmpDir },
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /TMP_BIN_EXEC_OK/);
      assert.match(r.stdout, /BIN_RO_OK/);
      assert.match(r.stdout, /SIBLING_HIDDEN_OK/);
      assert.equal(r.stdout.includes(MARKER), false);
    } finally {
      wrapped.dispose();
      rmSync(tmpBinDir, { recursive: true, force: true });
    }
  });

  it('⑨ 位于 /tmp 下的只读配置目录经 deniedWritePaths 在 --tmpfs /tmp 后只读可见，不可写且隔离同级 /tmp 目录', async (t) => {
    if (!IS_LINUX) {
      t.skip(`非 Linux 平台（${process.platform}），跳过真实 bubblewrap 内核测试`);
      return;
    }
    const turnCfgDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'xkeel-bwrap-turncfg-')));
    const otherTurnDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'xkeel-bwrap-othercfg-')));
    const settingsFile = path.join(turnCfgDir, 'settings.json');
    const hookTokenFile = path.join(turnCfgDir, 'hook.token');
    const otherTokenFile = path.join(otherTurnDir, 'hook.token');
    writeFileSync(settingsFile, '{"hooks":{"PreToolUse":[]}}');
    writeFileSync(hookTokenFile, 'OWN_TURN_TOKEN');
    writeFileSync(otherTokenFile, MARKER);

    try {
      const r = await runBubblewrapShell(
        [
          `cat ${JSON.stringify(settingsFile)}`,
          `echo ""`,
          `cat ${JSON.stringify(hookTokenFile)}`,
          `echo ""`,
          `(echo hack > ${JSON.stringify(settingsFile)} 2>/dev/null || echo RO_SETTINGS_OK)`,
          `(echo hack > ${JSON.stringify(path.join(turnCfgDir, 'planted'))} 2>/dev/null || echo RO_DIR_OK)`,
          `(cat ${JSON.stringify(otherTokenFile)} 2>/dev/null || echo OTHER_HIDDEN_OK)`,
        ].join(' && '),
        {
          policy: {
            worktree: wt,
            homeDir: home,
            network: 'none',
            deniedWritePaths: [turnCfgDir],
          },
          env: { PATH: PATH_ENV, HOME: home },
          timeoutMs: 15_000,
        },
      );
      assert.equal(r.exitCode, 0, r.stderr);
      assert.match(r.stdout, /PreToolUse/);
      assert.match(r.stdout, /OWN_TURN_TOKEN/);
      assert.match(r.stdout, /RO_SETTINGS_OK/);
      assert.match(r.stdout, /RO_DIR_OK/);
      assert.match(r.stdout, /OTHER_HIDDEN_OK/);
      assert.equal(r.stdout.includes(MARKER), false);
      assert.equal(readFileSync(settingsFile, 'utf8'), '{"hooks":{"PreToolUse":[]}}');
      assert.equal(existsSync(path.join(turnCfgDir, 'planted')), false);
    } finally {
      rmSync(turnCfgDir, { recursive: true, force: true });
      rmSync(otherTurnDir, { recursive: true, force: true });
    }
  });
});
