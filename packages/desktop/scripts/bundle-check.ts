#!/usr/bin/env node
/**
 * 安装包资源验收（Phase 3c 独立安装包设计 §11、§12）：`npm run desktop:bundle-check`。
 * 不启动 GUI，只检查 prepare-bundle.ts 的产物，零 Token（MINKGO_ADAPTERS=none，临时目录）：
 *   1. 白名单：只有 node / daemon/{main,claude-hook}.mjs / web/ / THIRD_PARTY_LICENSES.txt，没有 sourcemap、凭据、node_modules
 *   2. 包内 Node：版本与 NODE_DIST 一致，Node.js Foundation 原签名完好
 *   3. 包内 Hook：凭据不可用时 fail closed（输出 deny）
 *   4. 宿主协议：用包内 Node + main.mjs 跑 packages/daemon/test/host-mode.test.ts 全套子进程测试
 *   5. 控制台：宿主模式 + MINKGO_WEB_DIR 指向包内 web，登录后首页与静态资源可用
 * 设 MINKGO_BUNDLE_DIR 可检查别处的资源目录（如 .app 里的 Contents/Resources/runtime）。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NODE_DIST, OUT } from './prepare-bundle.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DIR = process.env.MINKGO_BUNDLE_DIR ? path.resolve(process.env.MINKGO_BUNDLE_DIR) : OUT;
const NODE = path.join(DIR, 'node');
const MAIN = path.join(DIR, 'daemon/main.mjs');
const HOOK = path.join(DIR, 'daemon/claude-hook.mjs');
const WEB = path.join(DIR, 'web');
const ok = (m: string) => console.log(`[bundle-check] ✅ ${m}`);

function walk(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? [`${path.relative(base, p)}/`, ...walk(p, base)] : [path.relative(base, p)];
  });
}

function checkWhitelist(): void {
  assert.ok(existsSync(DIR), `没有资源目录 ${DIR}：先运行 npm run desktop:build（或 node packages/desktop/scripts/prepare-bundle.ts）`);
  assert.deepEqual(readdirSync(DIR).sort(), ['THIRD_PARTY_LICENSES.txt', 'daemon', 'node', 'web']);
  assert.deepEqual(readdirSync(path.join(DIR, 'daemon')).sort(), ['claude-hook.mjs', 'main.mjs']);
  assert.ok(existsSync(path.join(WEB, 'index.html')));
  const bad = walk(DIR).filter((f) => /(\.map$|(^|\/)\.env|\.token$|(^|\/)node_modules\/|\.db$|\.pem$|\.key$)/.test(f));
  assert.deepEqual(bad, [], `安装包里不该有这些文件：${bad.join(', ')}`);
  ok(`白名单（${walk(DIR).filter((f) => !f.endsWith('/')).length} 个文件，无 sourcemap / 凭据 / node_modules）`);
}

function checkNode(): void {
  assert.ok((statSync(NODE).mode & 0o111) !== 0, 'node 没有可执行权限');
  assert.equal(execFileSync(NODE, ['--version'], { encoding: 'utf8' }).trim(), `v${NODE_DIST.version}`);
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', NODE]);
  // codesign -dv 把签名信息写到 stderr
  const info = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', NODE], { encoding: 'utf8' }).stderr;
  assert.match(info, /TeamIdentifier=HX7739G8FX/, '包内 Node 应保留 Node.js Foundation 的原签名');
  ok(`Node v${NODE_DIST.version}，原签名完好（Node.js Foundation）`);
}

async function run(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: opts.env ?? process.env, cwd: opts.cwd ?? ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
    child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(opts.input ?? '');
  });
}

async function checkHook(): Promise<void> {
  const r = await run(NODE, [HOOK, 'http://127.0.0.1:9/hook', path.join(tmpdir(), 'minkgo-no-such-token')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }),
  });
  const out = JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  ok('包内审批 Hook 可执行，凭据不可用时拒绝（fail closed）');
}

async function checkHostProtocol(): Promise<void> {
  const r = await run(process.execPath, ['--test', 'packages/daemon/test/host-mode.test.ts'], {
    env: { ...process.env, MINKGO_TEST_NODE: NODE, MINKGO_TEST_DAEMON_ENTRY: MAIN },
  });
  const pass = /^ℹ pass (\d+)/m.exec(r.stdout)?.[1];
  const fail = /^ℹ fail (\d+)/m.exec(r.stdout)?.[1];
  assert.equal(r.code, 0, `宿主协议测试失败：\n${r.stdout.slice(-3000)}`);
  assert.equal(fail, '0');
  ok(`宿主协议：host-mode.test.ts ${pass} 条通过（包内 Node + main.mjs）`);
}

async function checkConsole(): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), 'minkgo-bundle-'));
  const child = spawn(NODE, [MAIN], {
    cwd: root,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: root,
      MINKGO_HOST: 'desktop',
      MINKGO_PORT: '0',
      MINKGO_DATA_DIR: path.join(root, 'data'),
      MINKGO_COMPANY_DIR: path.join(root, 'company'),
      MINKGO_ADAPTERS: 'none',
      MINKGO_RAW_LOG: 'off',
      MINKGO_WEB_DIR: WEB,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString()));
  const exited = new Promise<number | null>((r) => child.on('exit', r));
  try {
    const deadline = Date.now() + 30_000;
    let line: string | undefined;
    while (!(line = out.split('\n').find((l) => l.startsWith('MINKGO_READY '))) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(line, `包内 Daemon 30 秒内没有就绪：\n${out.replace(/nonce=[A-Za-z0-9_-]+/g, 'nonce=<略>')}`);
    const ready = JSON.parse(line.slice('MINKGO_READY '.length)) as { port: number; loginUrl: string; version: string };
    assert.ok(!out.includes('Web 控制台尚未构建') && !out.includes('MINKGO_WEB_DIR 指向的目录里没有'), '应找到包内 Web 控制台');
    const login = await fetch(ready.loginUrl, { redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    assert.match(cookie, /^minkgo_sid=/);
    const base = `http://127.0.0.1:${ready.port}`;
    const html = await (await fetch(`${base}/`, { headers: { cookie } })).text();
    const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    assert.ok(asset, '首页应引用打包后的脚本');
    const js = await fetch(`${base}${asset}`, { headers: { cookie } });
    assert.equal(js.status, 200);
    const health = (await (await fetch(`${base}/api/health`)).json()) as { version: string };
    assert.equal(health.version, ready.version);
    ok(`控制台：包内 web 首页与 ${asset} 可用，版本 ${ready.version}`);
    child.stdin.end('shutdown\n');
    assert.equal(await exited, 0, '收到 shutdown 应优雅退出');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  checkWhitelist();
  checkNode();
  await checkHook();
  await checkHostProtocol();
  await checkConsole();
  console.log(`[bundle-check] 全部通过：${DIR}`);
} catch (e) {
  console.error(`[bundle-check] ❌ ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
