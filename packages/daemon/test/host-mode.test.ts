/**
 * 宿主模式（Phase 3 桌面壳设计 §5）：控制通道单测 + 把 Daemon 作为子进程真实拉起的协议测试。
 * 子进程不检测任何 Agent 工具（XKEEL_ADAPTERS=none），零 Token。
 * 安装包验收（Phase 3c §12）：设 XKEEL_TEST_NODE / XKEEL_TEST_DAEMON_ENTRY 即改用包内 Node 与打包后的 main.mjs 跑同一套子进程测试。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { attachHostControl, hostLine, hostModeOf, LOGIN_PER_MINUTE } from '../src/host.ts';
import { XKEEL_VERSION } from '../src/version.ts';

const MAIN = process.env.XKEEL_TEST_DAEMON_ENTRY || fileURLToPath(new URL('../src/main.ts', import.meta.url));
const NODE = process.env.XKEEL_TEST_NODE || process.execPath;
const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
after(async () => {
  await Promise.all(
    children.map(
      (c) =>
        new Promise<void>((resolve) => {
          if (c.exitCode !== null || c.signalCode !== null) return resolve();
          const timer = setTimeout(resolve, 3_000);
          c.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            c.kill('SIGKILL');
          } catch {
            clearTimeout(timer);
            resolve();
          }
        }),
    ),
  );
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const tick = () => new Promise((r) => setImmediate(r));

describe('宿主控制通道（单测）', () => {
  it('hostModeOf 只认 desktop', () => {
    assert.equal(hostModeOf({}), null);
    assert.equal(hostModeOf({ XKEEL_HOST: '' }), null);
    assert.equal(hostModeOf({ XKEEL_HOST: 'desktop' }), 'desktop');
    assert.equal(hostModeOf({ XKEEL_HOST: 'Desktop' }), 'invalid');
  });

  it('READY 行带协议版本，其他行不带', () => {
    assert.equal(hostLine('READY', { port: 1 }), 'XKEEL_READY {"v":1,"port":1}');
    assert.equal(hostLine('LOGIN', { loginUrl: 'u' }), 'XKEEL_LOGIN {"loginUrl":"u"}');
  });

  it('login / 未知指令 / shutdown，shutdown 后不再响应也不重复关闭', async () => {
    const input = new PassThrough();
    const out: string[] = [];
    const warns: string[] = [];
    const downs: string[] = [];
    let n = 0;
    attachHostControl({ input, write: (l) => out.push(l), login: () => `url-${++n}`, shutdown: (r) => downs.push(r), warn: (m) => warns.push(m) });
    input.write('login\n  login  \r\n\nrm -rf / secret-token\n');
    await tick();
    assert.deepEqual(out, ['XKEEL_LOGIN {"loginUrl":"url-1"}', 'XKEEL_LOGIN {"loginUrl":"url-2"}']);
    assert.equal(warns.length, 1);
    assert.ok(!warns[0]?.includes('secret-token'), '警告不回显指令内容');
    input.write('shutdown\nlogin\n');
    input.end();
    await tick();
    assert.deepEqual(downs, ['host'], 'shutdown 之后 EOF 不再触发第二次关闭');
    assert.equal(out.length, 2);
  });

  it('stdin 关闭 → stdin-eof 关闭', async () => {
    const input = new PassThrough();
    const downs: string[] = [];
    attachHostControl({ input, write: () => {}, login: () => '', shutdown: (r) => downs.push(r), warn: () => {} });
    input.end();
    await tick();
    assert.deepEqual(downs, ['stdin-eof']);
  });

  it('登录链接每分钟最多签发 LOGIN_PER_MINUTE 个，过一分钟恢复', async () => {
    const input = new PassThrough();
    const out: string[] = [];
    let t = 1_000_000;
    attachHostControl({ input, write: (l) => out.push(l), login: () => 'u', shutdown: () => {}, warn: () => {}, now: () => t });
    input.write('login\n'.repeat(LOGIN_PER_MINUTE + 1));
    await tick();
    assert.equal(out.filter((l) => l.includes('"loginUrl"')).length, LOGIN_PER_MINUTE);
    assert.match(out.at(-1) as string, /^XKEEL_LOGIN \{"error":"rate_limited","retryAfterMs":60000\}$/);
    t += 60_001;
    input.write('login\n');
    await tick();
    assert.equal(out.at(-1), 'XKEEL_LOGIN {"loginUrl":"u"}');
  });
});

// ───────────── 子进程协议测试 ─────────────

interface Proc {
  root: string;
  child: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  line: (prefix: string, ms?: number) => Promise<string>;
  exited: Promise<number | null>;
}

function launch(env: Record<string, string | undefined>, opts?: { readonly isolateHome?: boolean }): Proc {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-host-'));
  roots.push(root);
  const winSysEnv: Record<string, string> = {};
  for (const k of ['SystemRoot', 'ComSpec', 'USERPROFILE', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA']) {
    if (process.env[k]) winSysEnv[k] = process.env[k] as string;
  }
  const mergedEnv: NodeJS.ProcessEnv = {
    ...winSysEnv,
    PATH: process.env.PATH ?? '',
    HOME: opts?.isolateHome ? root : (process.env.HOME ?? root),
    ...(opts?.isolateHome
      ? {
          XDG_CONFIG_HOME: path.join(root, '.config'),
          ...(process.platform === 'win32'
            ? {
                USERPROFILE: root,
                APPDATA: path.join(root, 'AppData', 'Roaming'),
                LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
              }
            : {}),
        }
      : {}),
    XKEEL_DATA_DIR: path.join(root, 'data'),
    XKEEL_COMPANY_DIR: path.join(root, 'company'),
    XKEEL_ADAPTERS: 'none',
    XKEEL_RAW_LOG: 'off',
    XKEEL_PORT: '0',
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete mergedEnv[k];
    else mergedEnv[k] = v;
  }
  const child = spawn(NODE, [MAIN], {
    env: mergedEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString().replaceAll('\r', '')));
  child.stderr.on('data', (b: Buffer) => (err += b.toString().replaceAll('\r', '')));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  const line = async (prefix: string, ms = 30_000): Promise<string> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = out.split('\n').filter((l) => l.startsWith(prefix)).at(-1);
      if (hit) return hit;
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`没等到 ${prefix}\nstdout:\n${out}\nstderr:\n${err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { root, child, stdout: () => out, stderr: () => err, line, exited };
}

const json = (line: string): any => JSON.parse(line.slice(line.indexOf(' ') + 1));

describe('宿主模式（真实子进程）', () => {
  it('READY → 登录 → stdin 索取新链接 → 未知指令 → stdin 关闭后优雅退出并释放端口', { timeout: 60_000 }, async () => {
    const p = launch({ XKEEL_HOST: 'desktop' });
    const ready = json(await p.line('XKEEL_READY '));
    assert.equal(ready.v, 1);
    assert.equal(ready.mode, 'running', '首次启动自动准备好工作区，不再停在向导');
    assert.ok(ready.port > 0);
    assert.match(ready.loginUrl, new RegExp(`^http://127\\.0\\.0\\.1:${ready.port}/auth/login\\?nonce=[A-Za-z0-9_-]{43}$`));
    assert.ok(ready.readKeyFile.endsWith('daemon.token'));
    assert.equal(ready.version, XKEEL_VERSION, 'READY 带版本号，壳据此核对');
    assert.ok(!p.stdout().includes('老板登录链接'), '宿主模式不再打印人类可读的登录链接');
    assert.equal(p.stdout().split(ready.loginUrl).length - 1, 1, '登录链接只出现在 READY 行里一次');

    const login = await fetch(ready.loginUrl, { redirect: 'manual' });
    assert.equal(login.status, 303);
    assert.match(login.headers.get('set-cookie') ?? '', /xkeel_sid=.+HttpOnly/i);
    assert.equal((await fetch(ready.loginUrl, { redirect: 'manual' })).status, 401, 'nonce 一次性');

    p.child.stdin.write('login\n');
    const again = json(await p.line('XKEEL_LOGIN '));
    assert.notEqual(again.loginUrl, ready.loginUrl);
    assert.equal((await fetch(again.loginUrl, { redirect: 'manual' })).status, 303, 'stdin 索取的新链接可用');

    p.child.stdin.write('cat ~/.ssh/id_rsa\n');
    const deadline = Date.now() + 5000;
    while (!p.stderr().includes('未知的宿主指令') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(p.stderr().includes('未知的宿主指令'));
    assert.ok(!p.stderr().includes('id_rsa') && !p.stdout().includes('id_rsa'), '不回显未知指令');

    p.child.stdin.end();
    assert.equal(await p.exited, 0, 'stdin 关闭后优雅退出');
    assert.match(p.stdout(), /桌面壳断开（stdin 关闭）/);
    assert.ok(!p.stderr().includes('[xkeel-supervisor]'), `宿主模式不得误触发 supervisor，stderr=${p.stderr()}`);
    assert.equal(existsSync(path.join(p.root, 'data', 'supervisor.pid')), false, '宿主模式不得写入 supervisor.pid');
    assert.equal(existsSync(path.join(p.root, 'data', 'supervisor-fatal.log')), false, '宿主模式不得写入 supervisor-fatal.log');
    await assert.rejects(fetch(`http://127.0.0.1:${ready.port}/api/health`), '端口已释放');
  });

  it('桌面壳默认冷启动（未设 XKEEL_DATA_DIR / XKEEL_COMPANY_DIR）→ READY running 且绝不误触发 supervisor', { timeout: 60_000 }, async () => {
    const p = launch(
      {
        XKEEL_HOST: 'desktop',
        XKEEL_DATA_DIR: undefined,
        XKEEL_COMPANY_DIR: undefined,
      },
      { isolateHome: true },
    );
    const ready = json(await p.line('XKEEL_READY '));
    assert.equal(ready.v, 1);
    assert.equal(ready.mode, 'running', '首次启动自动准备好工作区，不再停在向导');
    assert.equal(ready.version, XKEEL_VERSION);
    assert.ok(!p.stderr().includes('[xkeel-supervisor]'), `默认冷启动不得误触发 supervisor，stderr=${p.stderr()}`);
    assert.equal(existsSync(path.join(p.root, '.xkeel', 'supervisor.pid')), false, '默认冷启动不得写入 supervisor.pid');
    assert.equal(existsSync(path.join(p.root, '.xkeel', 'supervisor-fatal.log')), false, '默认冷启动不得写入 supervisor-fatal.log');
    p.child.stdin.write('shutdown\n');
    assert.equal(await p.exited, 0);
  });

  it('stdin 写 shutdown → 优雅退出', { timeout: 60_000 }, async () => {
    const p = launch({ XKEEL_HOST: 'desktop' });
    await p.line('XKEEL_READY ');
    p.child.stdin.write('shutdown\n');
    assert.equal(await p.exited, 0);
    assert.match(p.stdout(), /桌面壳关闭指令/);
  });

  it('端口被占用 → XKEEL_FATAL port_in_use，退出码 2', { timeout: 60_000 }, async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const busy = (blocker.address() as { port: number }).port;
    try {
      const p = launch({ XKEEL_HOST: 'desktop', XKEEL_PORT: String(busy) });
      assert.deepEqual(json(await p.line('XKEEL_FATAL ')), { code: 'port_in_use', port: busy });
      assert.equal(await p.exited, 2);
    } finally {
      blocker.close();
    }
  });

  it('非宿主模式：照旧打印登录链接，没有任何 XKEEL_ 协议行；stdin 关闭不会让 Daemon 退出', { timeout: 60_000 }, async () => {
    const p = launch({});
    await p.line('  http://127.0.0.1:');
    assert.match(p.stdout(), /老板登录链接（一次性，10 分钟内有效，请勿分享）：\n {2}http:\/\/127\.0\.0\.1:\d+\/auth\/login\?nonce=/);
    assert.ok(!/^XKEEL_/m.test(p.stdout()));
    p.child.stdin.end();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(p.child.exitCode, null, '非宿主模式不看 stdin');
    if (process.platform === 'win32') {
      // Windows 上 TerminateProcess（child.kill）不可被 SIGTERM 捕获，返回 null；优雅退出通道由 stdin shutdown 测试覆盖
      p.child.kill();
      await p.exited;
    } else {
      p.child.kill('SIGTERM');
      assert.equal(await p.exited, 0);
    }
  });

  it('XKEEL_HOST 非法值 → 退出码 1', { timeout: 30_000 }, async () => {
    const p = launch({ XKEEL_HOST: 'electron' });
    assert.equal(await p.exited, 1);
    assert.match(p.stderr(), /XKEEL_HOST 只支持 desktop/);
  });
});
