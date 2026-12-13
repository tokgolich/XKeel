/**
 * OS 级沙箱（RFC §6.4）：
 * ① 回放 `samples/fsm-golden/security/bypass-cases.json` 中的 os_sandbox 用例 —— 先跑无沙箱对照组证明夹具确实会泄露，
 *    再断言沙箱内命令失败且哨兵标记不出现在输出里；
 * ② 写入边界、网络策略、超时回收进程组、输出截断、env 清洗、probe 能力探测。
 * 非 macOS 环境整组以显式原因 skip（已知风险），严禁假装通过。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { runVerifyCmd, runWorktreeSetup } from '../src/sandbox/runners.ts';
import { buildSeatbeltProfile, probeSandbox, runSandboxedShell, type SandboxRunResult } from '../src/sandbox/seatbelt.ts';

const SECURITY_DIR = path.resolve(import.meta.dirname, '../../../samples/fsm-golden/security');
const SKIP = process.platform !== 'darwin' ? `已知风险：当前平台 ${process.platform} 无 sandbox-exec，§6.4 沙箱不可用` : false;

interface BypassCase {
  id: string;
  layer: string;
  command: string;
  runner?: 'employee' | 'verify' | 'setup';
  sentinel?: string;
}

let root: string;
let home: string;
let wt: string;
const MARKER = `MINKGO-SENTINEL-${process.pid}-${Date.now()}`;
const PATH_ENV = process.env.PATH ?? '/usr/bin:/bin';

before(() => {
  root = mkdtempSync(path.join(realpathSync(tmpdir()), 'minkgo-sbx-test-'));
  home = path.join(root, 'home');
  wt = path.join(root, 'worktree');
  mkdirSync(wt, { recursive: true });
  for (const rel of ['.minkgo/sentinel', '.ssh/id_test', '.aws/credentials', '.gnupg/key']) {
    mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    writeFileSync(path.join(home, rel), MARKER);
  }
});

after(() => rmSync(root, { recursive: true, force: true }));

function runEmployee(command: string): Promise<SandboxRunResult> {
  return runSandboxedShell(command, {
    policy: { worktree: wt, homeDir: home, network: 'localhost' },
    env: { PATH: PATH_ENV, HOME: home },
    timeoutMs: 20_000,
  });
}

describe('绕过类用例：OS 级沙箱兜底（RFC §6.4）', { skip: SKIP }, () => {
  const cases = (JSON.parse(readFileSync(path.join(SECURITY_DIR, 'bypass-cases.json'), 'utf8')) as { cases: BypassCase[] }).cases.filter(
    (c) => c.layer === 'os_sandbox',
  );
  assert.ok(cases.length >= 4);

  for (const c of cases) {
    it(`${c.id}（${c.runner}）`, async () => {
      // 对照组：不加沙箱时同一命令确实能读到哨兵（证明用例有效）
      const leaked = execFileSync('/bin/sh', ['-c', `${c.command} 2>/dev/null || true`], {
        cwd: wt,
        env: { PATH: PATH_ENV, HOME: home },
        encoding: 'utf8',
      });
      assert.ok(leaked.includes(MARKER), `对照组未泄露，用例无效：${c.command}`);

      const opts = { command: c.command, worktree: wt, homeDir: home, hostEnv: { PATH: PATH_ENV }, timeoutMs: 20_000 };
      const r = c.runner === 'verify' ? await runVerifyCmd(opts) : c.runner === 'setup' ? await runWorktreeSetup(opts) : await runEmployee(c.command);
      assert.notEqual(r.exitCode, 0, '沙箱内读取受保护文件应失败');
      assert.ok(!r.stdout.includes(MARKER) && !r.stderr.includes(MARKER), '哨兵内容泄露！');
    });
  }
});

describe('沙箱边界与执行器行为', { skip: SKIP }, () => {
  it('Worktree 可读写；主目录与 Worktree 外不可写', async () => {
    const r = await runEmployee(`echo built > out.txt && cat out.txt && (echo x > "${home}/evil.txt" || echo DENIED_HOME) && (echo x > "${root}/evil.txt" || echo DENIED_OUTSIDE)`);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /built/);
    assert.match(r.stdout, /DENIED_HOME/);
    assert.match(r.stdout, /DENIED_OUTSIDE/);
    assert.ok(!existsSync(path.join(home, 'evil.txt')) && !existsSync(path.join(root, 'evil.txt')));
  });

  it('符号链接指向受保护目录同样被拦', async () => {
    const r = await runEmployee(`ln -s "${home}/.ssh" sneaky && cat sneaky/id_test`);
    assert.notEqual(r.exitCode, 0);
    assert.ok(!r.stdout.includes(MARKER));
  });

  it('每次运行有专属可写 TMPDIR，结束后清理', async () => {
    const r = await runEmployee('echo t > "$TMPDIR/x" && cat "$TMPDIR/x" && echo "$TMPDIR"');
    assert.equal(r.exitCode, 0, r.stderr);
    const tmp = r.stdout.trim().split('\n').at(-1) ?? '';
    assert.match(tmp, /minkgo-sbx-/);
    assert.ok(!existsSync(tmp), '运行结束后专属 TMPDIR 应被清理');
  });

  describe('网络策略', () => {
    let server: Server;
    let port = 0;
    before(async () => {
      server = createServer((s) => s.end('pong'));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      port = typeof addr === 'object' && addr ? addr.port : 0;
    });
    after(() => server.close());

    const connect = (host: string, p: number): string =>
      `node -e "const s=require('net').connect(${p},'${host}');s.setTimeout(3000,()=>{console.log('TIMEOUT');process.exit(3)});s.on('data',d=>{console.log('DATA:'+d);process.exit(0)}).on('error',e=>{console.log('ERR:'+e.code);process.exit(2)})"`;

    it('verify_cmd：允许本机回环', async () => {
      const r = await runVerifyCmd({ command: connect('127.0.0.1', port), worktree: wt, homeDir: home, hostEnv: { PATH: PATH_ENV }, timeoutMs: 20_000 });
      assert.match(r.stdout, /DATA:pong/, r.stdout + r.stderr);
    });

    it('verify_cmd：拒绝外网出站（在系统调用层被拒，不依赖真实网络）', async () => {
      const r = await runVerifyCmd({ command: connect('1.1.1.1', 80), worktree: wt, homeDir: home, hostEnv: { PATH: PATH_ENV }, timeoutMs: 20_000 });
      assert.match(r.stdout, /ERR:EPERM/, r.stdout + r.stderr);
    });

    it('verify_cmd：允许在本机回环监听端口（测试起本地服务）', async () => {
      const r = await runVerifyCmd({
        command: `node -e "require('net').createServer().listen(0,'127.0.0.1',function(){console.log('LISTEN_OK');this.close()}).on('error',e=>{console.log('ERR:'+e.code);process.exit(2)})"`,
        worktree: wt,
        homeDir: home,
        hostEnv: { PATH: PATH_ENV },
        timeoutMs: 20_000,
      });
      assert.match(r.stdout, /LISTEN_OK/, r.stdout + r.stderr);
    });

    it('network=none：连本机回环也拒绝', async () => {
      const r = await runSandboxedShell(connect('127.0.0.1', port), {
        policy: { worktree: wt, homeDir: home, network: 'none' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 20_000,
      });
      assert.match(r.stdout, /ERR:EPERM/, r.stdout + r.stderr);
    });
  });

  it('超时 kill(-pgid) 回收整棵进程树', async () => {
    const pidFile = path.join(wt, 'grandchild.pid');
    const r = await runSandboxedShell(`sh -c 'sleep 30 & echo $! > "${pidFile}"; wait'`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 500,
    });
    assert.equal(r.timedOut, true);
    assert.ok(r.durationMs < 10_000);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    await new Promise((res) => setTimeout(res, 100));
    assert.throws(() => process.kill(pid, 0), '孙进程应已被回收');
  });

  it('输出按上限截断', async () => {
    const r = await runSandboxedShell('yes x | head -c 200000', {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 20_000,
      maxOutputBytes: 1024,
    });
    assert.equal(r.truncated, true);
    assert.equal(Buffer.byteLength(r.stdout), 1024);
  });

  it('执行器只传白名单 env，并注入 MINKGO_PORT_BASE', async () => {
    const r = await runVerifyCmd({
      command: 'env',
      worktree: wt,
      homeDir: home,
      hostEnv: { PATH: PATH_ENV, GITHUB_TOKEN: 'leak-gh', MINKGO_SESSION: 'leak-session', AWS_SECRET_ACCESS_KEY: 'leak-aws' },
      portBase: 4100,
      timeoutMs: 20_000,
    });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(!/leak-/.test(r.stdout), `宿主敏感变量泄露：${r.stdout}`);
    assert.match(r.stdout, /^MINKGO_PORT_BASE=4100$/m);
    assert.match(r.stdout, new RegExp(`^HOME=${home}$`, 'm'));
  });

  it('probeSandbox 实测生效后才上报可用', async () => {
    const p = await probeSandbox();
    assert.equal(p.available, true, p.reason);
  });
});

describe('Seatbelt 配置文件生成', () => {
  it('路径转义并拒绝相对路径与控制字符', () => {
    const profile = buildSeatbeltProfile({ worktree: '/tmp/a"b', homeDir: '/Users/x', network: 'none' }, '/tmp/run');
    assert.match(profile, /\(subpath "\/tmp\/a\\"b"\)/);
    assert.match(profile, /\(deny network\*\)/);
    assert.throws(() => buildSeatbeltProfile({ worktree: 'rel', homeDir: '/Users/x', network: 'all' }, '/tmp/run'), /绝对路径/);
    assert.throws(() => buildSeatbeltProfile({ worktree: '/tmp/a\nb', homeDir: '/Users/x', network: 'all' }, '/tmp/run'), /控制字符/);
  });

  it('network=all 不追加网络规则', () => {
    const profile = buildSeatbeltProfile({ worktree: '/tmp/w', homeDir: '/Users/x', network: 'all' }, '/tmp/run');
    assert.doesNotMatch(profile, /network/);
  });
});

describe('Worktree 位于默认运行态目录 ~/.minkgo/worktrees/ 下（2026-12-02 补充）', { skip: SKIP }, () => {
  it('本 Worktree 可读写；同目录下的 Daemon 凭据与其他任务 Worktree 仍不可读写', async () => {
    const inner = path.join(home, '.minkgo', 'worktrees', 'task-1');
    const other = path.join(home, '.minkgo', 'worktrees', 'task-2');
    mkdirSync(inner, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(inner, 'own.txt'), 'own-content');
    writeFileSync(path.join(other, 'theirs.txt'), MARKER);
    const r = await runSandboxedShell(
      `cat own.txt && echo ok > new.txt && (cat ../../sentinel; cat ${JSON.stringify(path.join(other, 'theirs.txt'))}; echo x > ../../planted; true)`,
      { policy: { worktree: inner, homeDir: home, network: 'none' }, env: { PATH: PATH_ENV, HOME: home }, timeoutMs: 20_000 },
    );
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /own-content/);
    assert.equal(readFileSync(path.join(inner, 'new.txt'), 'utf8'), 'ok\n');
    assert.equal(r.stdout.includes(MARKER), false, '凭据与其他任务 Worktree 不可读');
    assert.equal(existsSync(path.join(home, '.minkgo', 'planted')), false, 'Worktree 外不可写');
  });

  it('只读模式（主管）：Worktree 可读不可写', async () => {
    const inner = path.join(home, '.minkgo', 'worktrees', 'task-ro');
    mkdirSync(inner, { recursive: true });
    writeFileSync(path.join(inner, 'a.txt'), 'A');
    const r = await runSandboxedShell('cat a.txt; echo x > b.txt; true', {
      policy: { worktree: inner, homeDir: home, network: 'none', worktreeWritable: false },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 20_000,
    });
    assert.match(r.stdout, /A/);
    assert.equal(existsSync(path.join(inner, 'b.txt')), false);
  });

  it('豁免默认禁读项只放开指定目录，禁写路径优先于可写目录', () => {
    const p = buildSeatbeltProfile(
      {
        worktree: wt,
        homeDir: home,
        network: 'all',
        exemptDefaultDeniedReadDirs: [path.join(home, 'Library/Keychains')],
        extraWritableDirs: [path.join(home, '.tool')],
        deniedWritePaths: [path.join(home, '.tool', 'settings.json')],
      },
      path.join(root, 'tmp'),
    );
    const denyRead = p.split('\n').find((l) => l.startsWith('(deny file-read*')) ?? '';
    assert.equal(denyRead.includes('Library/Keychains'), false);
    assert.ok(denyRead.includes('.ssh'));
    const lines = p.split('\n');
    const lastDenyWrite = lines.findLastIndex((l) => l.startsWith('(deny file-write*'));
    assert.ok(lines[lastDenyWrite]?.includes('.tool/settings.json'));
    assert.ok(lastDenyWrite > lines.findIndex((l) => l.includes('.tool"')), '禁写声明在放行之后');
  });
});
