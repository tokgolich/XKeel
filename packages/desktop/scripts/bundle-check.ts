#!/usr/bin/env node
/**
 * 安装包资源验收（跨平台全 5 目标）：`npm run desktop:bundle-check`。
 * 不启动 GUI，只检查 prepare-bundle.ts 的产物，零 Token（XKEEL_ADAPTERS=none，临时目录）：
 *   1. 白名单：只有 node(.exe) / [Windows 必含 xkeel-win-sandbox.exe] / daemon/{main,claude-hook}.mjs / web/ / THIRD_PARTY_LICENSES.txt，没有 sourcemap、凭据、node_modules
 *   2. 包内 Node：版本与 NODE_DIST_BY_TARGET 一致；macOS 校验 Node.js Foundation 原签名；Windows 另实跑 xkeel-win-sandbox.exe --version 与 --power-status 校验合法 JSON
 *   3. 包内 Hook：凭据不可用时 fail closed（输出 deny）
 *   4. 宿主协议：用包内 Node + main.mjs 跑 packages/daemon/test/host-mode.test.ts 全套子进程测试
 *   5. 控制台：宿主模式 + XKEEL_WEB_DIR 指向包内 web，登录后首页与静态资源可用
 * 设 XKEEL_BUNDLE_DIR 可检查别处的资源目录（如 .app 里的 Contents/Resources/runtime）；
 * 传 --target <target> 或设 XKEEL_BUNDLE_TARGET 可指定目标架构。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  NODE_DIST_BY_TARGET,
  OUT,
  parseTargetArg,
  resolveTarget,
  type BundleTarget,
  type NodeDistEntry,
} from './prepare-bundle.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const ok = (m: string) => console.log(`[bundle-check] ✅ ${m}`);

export const BLACKLIST_RE = /(\.map$|(^|\/)\.env|\.token$|(^|\/)node_modules\/|\.db$|\.pem$|\.key$)/;

export function normalizeRelPath(relPath: string): string {
  return relPath.replaceAll('\\', '/');
}

export function findDisallowedBundleEntries(entries: readonly string[]): string[] {
  return entries.map(normalizeRelPath).filter((f) => BLACKLIST_RE.test(f));
}

export function expectedTopLevelEntries(isWindowsBundle: boolean): string[] {
  const base = ['THIRD_PARTY_LICENSES.txt', 'daemon', isWindowsBundle ? 'node.exe' : 'node', 'web'];
  if (isWindowsBundle) base.push('xkeel-win-sandbox.exe');
  return base.sort();
}

export function verifyWinSandboxVersion(raw: string, expectedVersion?: string): string {
  const trimmed = raw.trim();
  const match = /^xkeel-win-sandbox (\d+\.\d+\.\d+)$/.exec(trimmed);
  assert.ok(match, `xkeel-win-sandbox.exe --version 输出格式非法：${JSON.stringify(raw)}`);
  if (expectedVersion) {
    assert.equal(match[1], expectedVersion, `xkeel-win-sandbox.exe 版本（${match[1]}）与期望（${expectedVersion}）不一致`);
  }
  return trimmed;
}

export function parseWinSandboxPowerStatus(raw: string): { readonly acOnline: boolean | null } {
  const trimmed = raw.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    assert.fail(`xkeel-win-sandbox.exe --power-status 输出不是合法 JSON：${trimmed}（${err instanceof Error ? err.message : String(err)}）`);
  }
  assert.ok(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), `电源状态必须为 JSON 对象：${trimmed}`);
  const obj = parsed as Record<string, unknown>;
  assert.deepEqual(Object.keys(obj), ['acOnline'], `电源状态 JSON 仅允许 acOnline 字段：${trimmed}`);
  assert.ok(
    typeof obj.acOnline === 'boolean' || obj.acOnline === null,
    `acOnline 必须为 boolean 或 null：${trimmed}`,
  );
  return { acOnline: obj.acOnline };
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

export function buildConsoleEnv(
  root: string,
  webDir: string,
  platform: NodeJS.Platform = process.platform,
  hostEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    HOME: root,
    XKEEL_HOST: 'desktop',
    XKEEL_PORT: '0',
    XKEEL_DATA_DIR: path.join(root, 'data'),
    XKEEL_COMPANY_DIR: path.join(root, 'company'),
    XKEEL_ADAPTERS: 'none',
    XKEEL_RAW_LOG: 'off',
    XKEEL_WEB_DIR: webDir,
  };

  if (platform === 'win32') {
    const systemRoot = getEnvCaseInsensitive(hostEnv, 'SystemRoot')?.trim() || 'C:\\Windows';
    const comSpec = getEnvCaseInsensitive(hostEnv, 'ComSpec')?.trim() || `${systemRoot}\\System32\\cmd.exe`;
    const hostPath = getEnvCaseInsensitive(hostEnv, 'PATH')?.trim();
    const env: NodeJS.ProcessEnv = {
      ...base,
      SystemRoot: systemRoot,
      WINDIR: getEnvCaseInsensitive(hostEnv, 'WINDIR')?.trim() || systemRoot,
      ComSpec: comSpec,
      PATH: hostPath || `${systemRoot}\\System32;${systemRoot}`,
      USERPROFILE: root,
      APPDATA: path.join(root, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
      TEMP: root,
      TMP: root,
    };
    for (const key of ['PATHEXT', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'SystemDrive']) {
      const val = getEnvCaseInsensitive(hostEnv, key);
      if (val !== undefined) env[key] = val;
    }
    return env;
  }

  const hostPath = hostEnv.PATH?.trim();
  return {
    ...base,
    PATH: hostPath || '/usr/local/bin:/usr/bin:/bin',
  };
}

function walk(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    const rel = normalizeRelPath(path.relative(base, p));
    return e.isDirectory() ? [`${rel}/`, ...walk(p, base)] : [rel];
  });
}

export function checkWhitelist(dir: string, webDir: string, dist: NodeDistEntry): void {
  assert.ok(existsSync(dir), `没有资源目录 ${dir}：先运行 npm run desktop:build（或 node packages/desktop/scripts/prepare-bundle.ts）`);
  const entries = readdirSync(dir).sort();
  const isWindowsBundle = dist.target === 'win-x64';
  if (isWindowsBundle) {
    assert.ok(
      entries.includes('xkeel-win-sandbox.exe'),
      'Windows 安装包必须包含 xkeel-win-sandbox.exe（缺少原生沙箱辅助程序，fail-closed）',
    );
  }
  assert.deepEqual(entries, expectedTopLevelEntries(isWindowsBundle));
  assert.deepEqual(readdirSync(path.join(dir, 'daemon')).sort(), ['claude-hook.mjs', 'main.mjs']);
  assert.ok(existsSync(path.join(webDir, 'index.html')));
  const licensePath = path.join(dir, 'THIRD_PARTY_LICENSES.txt');
  assert.ok(statSync(licensePath).size > 0, 'THIRD_PARTY_LICENSES.txt 不能为空');
  const allEntries = walk(dir);
  const bad = findDisallowedBundleEntries(allEntries);
  assert.deepEqual(bad, [], `安装包里不该有这些文件：${bad.join(', ')}`);
  const extraNote = isWindowsBundle ? '，含 node.exe 与 xkeel-win-sandbox.exe' : '';
  ok(`白名单（${allEntries.filter((f) => !f.endsWith('/')).length} 个文件${extraNote}，无 sourcemap / 凭据 / node_modules）`);
}

export function checkWinSandbox(helperBin: string, expectedVersion?: string): void {
  assert.ok(existsSync(helperBin), `缺少 Windows 沙箱辅助程序：${helperBin}`);
  const st = statSync(helperBin);
  assert.ok(st.isFile() && st.size > 0, `Windows 沙箱辅助程序无效或为空：${helperBin}`);
  const versionRaw = execFileSync(helperBin, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 });
  const versionLine = verifyWinSandboxVersion(versionRaw, expectedVersion);
  const powerRaw = execFileSync(helperBin, ['--power-status'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 });
  const power = parseWinSandboxPowerStatus(powerRaw);
  ok(`Windows 沙箱辅助程序 ${versionLine}，--power-status 合法 JSON（acOnline=${String(power.acOnline)}）`);
}

function checkNode(nodeBin: string, dist: NodeDistEntry): void {
  if (process.platform !== 'win32' && dist.target !== 'win-x64') {
    assert.ok((statSync(nodeBin).mode & 0o111) !== 0, 'node 没有可执行权限');
  }
  assert.equal(execFileSync(nodeBin, ['--version'], { encoding: 'utf8', windowsHide: true }).trim(), `v${dist.version}`);
  if (process.platform === 'darwin' && dist.target.startsWith('darwin-')) {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', nodeBin]);
    // codesign -dv 把签名信息写到 stderr
    const info = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', nodeBin], { encoding: 'utf8' }).stderr;
    assert.match(info, /TeamIdentifier=HX7739G8FX/, '包内 Node 应保留 Node.js Foundation 的原签名');
    ok(`Node v${dist.version}，原签名完好（Node.js Foundation）`);
    return;
  }
  ok(`Node v${dist.version}（目标 ${dist.target}，版本匹配）`);
}

async function run(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: opts.env ?? process.env,
      cwd: opts.cwd ?? ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
    child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(opts.input ?? '');
  });
}

async function checkHook(nodeBin: string, hookScript: string): Promise<void> {
  const r = await run(nodeBin, [hookScript, 'http://127.0.0.1:9/hook', path.join(tmpdir(), 'xkeel-no-such-token')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }),
  });
  const out = JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  ok('包内审批 Hook 可执行，凭据不可用时拒绝（fail closed）');
}

async function checkHostProtocol(nodeBin: string, mainScript: string): Promise<void> {
  const r = await run(process.execPath, ['--test', 'packages/daemon/test/host-mode.test.ts'], {
    env: { ...process.env, XKEEL_TEST_NODE: nodeBin, XKEEL_TEST_DAEMON_ENTRY: mainScript },
  });
  const pass = /^ℹ pass (\d+)/m.exec(r.stdout)?.[1];
  const fail = /^ℹ fail (\d+)/m.exec(r.stdout)?.[1];
  assert.equal(r.code, 0, `宿主协议测试失败：\n${r.stdout.slice(-3000)}`);
  assert.equal(fail, '0');
  ok(`宿主协议：host-mode.test.ts ${pass} 条通过（包内 Node + main.mjs）`);
}

async function checkConsole(nodeBin: string, mainScript: string, webDir: string, winSandboxBin?: string): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-bundle-'));
  const consoleEnv = buildConsoleEnv(root, webDir);
  if (winSandboxBin) consoleEnv.XKEEL_WIN_SANDBOX_BIN = winSandboxBin;
  const child = spawn(nodeBin, [mainScript], {
    cwd: root,
    env: consoleEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString()));
  child.stderr.on('data', (b: Buffer) => (err += b.toString()));
  const exited = new Promise<number | null>((r) => child.on('exit', r));
  try {
    const deadline = Date.now() + 30_000;
    let line: string | undefined;
    while (!(line = out.split(/\r?\n/).find((l) => l.startsWith('XKEEL_READY '))) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(line, `包内 Daemon 30 秒内没有就绪：\nstdout:\n${out.replace(/nonce=[A-Za-z0-9_-]+/g, 'nonce=<略>')}\nstderr:\n${err}`);
    const ready = JSON.parse(line.slice('XKEEL_READY '.length)) as { port: number; loginUrl: string; version: string };
    assert.ok(!out.includes('Web 控制台尚未构建') && !out.includes('XKEEL_WEB_DIR 指向的目录里没有'), '应找到包内 Web 控制台');
    assert.ok(!err.includes('[xkeel-supervisor]'), `包内 main.mjs 不得误触发 supervisor：\n${err}`);
    assert.equal(existsSync(path.join(root, 'data', 'supervisor.pid')), false, '包内 main.mjs 不得写出 supervisor.pid');
    assert.equal(existsSync(path.join(root, 'data', 'supervisor-fatal.log')), false, '包内 main.mjs 不得写出 supervisor-fatal.log');
    const login = await fetch(ready.loginUrl, { redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    assert.match(cookie, /^xkeel_sid=/);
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
    assert.ok(!err.includes('[xkeel-supervisor]'), `包内 main.mjs 退出前也不得触发 supervisor：\n${err}`);
    assert.equal(existsSync(path.join(root, 'data', 'supervisor.pid')), false, '退出后不得残留 supervisor.pid');
    assert.equal(existsSync(path.join(root, 'data', 'supervisor-fatal.log')), false, '退出后不得残留 supervisor-fatal.log');
  } finally {
    if (child.exitCode === null) {
      child.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3_000))]);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function runBundleCheck(opts: { readonly dir?: string; readonly target?: string } = {}): Promise<void> {
  const target: BundleTarget = resolveTarget(opts.target ?? process.env.XKEEL_BUNDLE_TARGET);
  const dist = NODE_DIST_BY_TARGET[target];
  const dir = opts.dir ? path.resolve(opts.dir) : process.env.XKEEL_BUNDLE_DIR ? path.resolve(process.env.XKEEL_BUNDLE_DIR) : OUT;
  const nodeBin = path.join(dir, dist.nodeBin);
  const mainScript = path.join(dir, 'daemon', 'main.mjs');
  const hookScript = path.join(dir, 'daemon', 'claude-hook.mjs');
  const webDir = path.join(dir, 'web');
  const winSandboxBin = dist.target === 'win-x64' ? path.join(dir, 'xkeel-win-sandbox.exe') : undefined;

  checkWhitelist(dir, webDir, dist);
  checkNode(nodeBin, dist);
  if (winSandboxBin) {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version?: string };
    checkWinSandbox(winSandboxBin, pkg.version);
  }
  await checkHook(nodeBin, hookScript);
  await checkHostProtocol(nodeBin, mainScript);
  await checkConsole(nodeBin, mainScript, webDir, winSandboxBin);
  console.log(`[bundle-check] 全部通过：${dir}`);
}

const isDirectRun = Boolean(process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);

if (isDirectRun) {
  Promise.resolve()
    .then(() => {
      const cliTarget = parseTargetArg(process.argv.slice(2));
      return runBundleCheck(cliTarget ? { target: cliTarget } : {});
    })
    .catch((e: unknown) => {
      console.error(`[bundle-check] ❌ ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    });
}
