/**
 * 真实适配器的公共进程工具：跨平台命令解析（Windows .cmd/.bat 安全解包）、独立进程组启动、
 * 整树回收（Unix kill -pgid / Windows taskkill /T /F）、按行读取、环境变量大小写不敏感白名单、事件队列。
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { stripWindowsVerbatimPrefix } from '@xkeel/core';

import type { RawLogWriter } from '../runtime/raw-log.ts';

/**
 * 传给 Agent 进程的环境变量白名单：只保留工具运行与读取自身登录态必需的变量（支持大小写不敏感匹配）。
 * 刻意不透传 XKEEL_* 与各类 API Key（工具使用本机已登录的账号；需要 Key 的场景以后单独设计）。
 */
export const BASE_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'CLAUDE_CONFIG_DIR',
  // Linux XDG 与桌面会话变量
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  // Windows 必需系统变量
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
];

function getEnvCaseInsensitive(source: NodeJS.ProcessEnv, key: string): string | undefined {
  const exact = source[key];
  if (exact !== undefined) return exact;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export function agentEnv(extra: Readonly<Record<string, string>>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  const sourceEntries = Object.entries(source);
  for (const k of BASE_ENV_KEYS) {
    const exact = source[k];
    if (exact !== undefined) {
      env[k] = exact;
      continue;
    }
    const lower = k.toLowerCase();
    for (const [srcKey, srcVal] of sourceEntries) {
      if (srcVal !== undefined && srcKey.toLowerCase() === lower) {
        env[k] = srcVal;
        break;
      }
    }
  }
  const baseKeys = new Set(Object.keys(env));
  for (const [ek, ev] of Object.entries(extra)) {
    const lower = ek.toLowerCase();
    for (const existingKey of baseKeys) {
      if (existingKey !== ek && existingKey.toLowerCase() === lower) {
        delete env[existingKey];
        baseKeys.delete(existingKey);
      }
    }
    env[ek] = ev;
  }
  return env;
}

/** 宿主自己的标记：XKeel 的凭据与配置，以及「正运行在 Claude Code 里」的嵌套标记 */
const HOST_ENV_RE = /^(?:XKEEL_|CLAUDECODE$|CLAUDE_CODE_(?:ENTRYPOINT|SESSION_ID|SSE_PORT)$)/i;

/** 原生对话（chat）的环境：与用户自己在终端里启动工具一致，只去掉宿主标记 */
export function chatEnv(extra: Readonly<Record<string, string>>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const own = Object.entries(source).filter((e): e is [string, string] => e[1] !== undefined && !HOST_ENV_RE.test(e[0]));
  return { ...Object.fromEntries(own), ...extra };
}

const CMD_OR_BAT_RE = /\.(?:cmd|bat)$/i;
const WINDOWS_EXEC_EXT_RE = /\.(?:exe|cmd|bat|com)$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
/** ComSpec 受控回退时目标路径拒绝的危险字符（允许路径中的括号如 `Program Files (x86)`，通过外层强制加双引号隔离） */
const CMD_UNSAFE_TARGET_RE = /[\u0000-\u001f\u007f"&|<>^%!]/;
/** ComSpec 受控回退时参数拒绝的危险控制符与 cmd.exe 元字符（含代码块分组符 `(` `)`，防止命令注入与引号逃逸） */
const CMD_UNSAFE_ARG_RE = /[\u0000-\u001f\u007f"&|<>^%!()]/;
const SAFE_NODE_FLAG_RE = /^--[A-Za-z0-9][A-Za-z0-9._=-]*$/;

export interface ResolveSpawnCommandOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** 解析出的 Node shim 使用的 node 可执行文件（默认优先 wrapper 同目录 node.exe，其次 process.execPath / 'node.exe'） */
  readonly nodeBin?: string;
  readonly existsFn?: (filePath: string) => boolean;
  readonly readFileFn?: (filePath: string, encoding: 'utf8') => string;
}

export interface ResolvedSpawnCommand {
  readonly bin: string;
  readonly args: string[];
  readonly via: 'direct' | 'cmd-node-shim' | 'comspec-fallback';
  readonly windowsVerbatimArguments?: boolean;
}

function resolveWindowsCandidatePath(
  bin: string,
  env: NodeJS.ProcessEnv,
  existsFn: (p: string) => boolean,
): string | null {
  const pathExtRaw = getEnvCaseInsensitive(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
  const pathExts = pathExtRaw
    .split(';')
    .map((e) => e.trim())
    .filter(Boolean);

  const hasSepOrDrive = bin.includes('\\') || bin.includes('/') || /^[A-Za-z]:/.test(bin);
  if (hasSepOrDrive) {
    if (CMD_OR_BAT_RE.test(bin)) return bin;
    if (!WINDOWS_EXEC_EXT_RE.test(bin)) {
      for (const ext of pathExts) {
        const candidate = `${bin}${ext.toLowerCase()}`;
        if (existsFn(candidate)) return candidate;
        const candidateOrig = `${bin}${ext}`;
        if (candidateOrig !== candidate && existsFn(candidateOrig)) return candidateOrig;
      }
    }
    if (existsFn(bin)) return bin;
    return null;
  }

  const pathVar = getEnvCaseInsensitive(env, 'PATH') ?? '';
  for (const rawDir of pathVar.split(';')) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    if (WINDOWS_EXEC_EXT_RE.test(bin)) {
      const candidate = path.win32.join(dir, bin);
      if (existsFn(candidate)) return candidate;
      continue;
    }
    for (const ext of pathExts) {
      const candidateLower = path.win32.join(dir, `${bin}${ext.toLowerCase()}`);
      if (existsFn(candidateLower)) return candidateLower;
      const candidateOrig = path.win32.join(dir, `${bin}${ext}`);
      if (candidateOrig !== candidateLower && existsFn(candidateOrig)) return candidateOrig;
    }
  }
  return null;
}

/**
 * 解析 npm / pnpm / yarn / corepack 生成的 `.cmd`/`.bat` Node wrapper，抽取真实 `.js`/`.mjs`/`.cjs` 入口与安全 Node 参数。
 */
function parseNodeCmdWrapper(
  cmdPath: string,
  content: string,
  opts: {
    readonly nodeBin?: string;
    readonly existsFn: (p: string) => boolean;
  },
): { readonly nodeBin: string; readonly nodeFlags: string[]; readonly scriptPath: string } | null {
  const cmdDir = path.win32.dirname(cmdPath);
  const usesNodeProg =
    /SET\s+"?_prog=(?:[^"\r\n]*[\\/])?node(?:\.exe)?"?/i.test(content) ||
    /IF\s+EXIST\s+"%(?:~dp0|dp0%)[\\/]+node\.exe"/i.test(content);

  // 匹配 node 调用行（支持 `"%_prog%"`、`"%~dp0\node.exe"`、`"%dp0%\node.exe"`、直接 `node` / `node.exe`；兼容 .js/.mjs/.cjs 及 Node 原生直跑的 .ts/.mts/.cts）
  const invokeRe =
    /(?:^|[&\s|@])(?<prog>"%_prog%"|"%~dp0[\\/]+node(?:\.exe)?"|"%dp0%[\\/]+node(?:\.exe)?"|"?(?:[^"\r\n&|]*[\\/])?node(?:\.exe)?"?)(?<flags>(?:\s+--[A-Za-z0-9][A-Za-z0-9._=-]*)*)\s+(?:"(?<quotedScript>(?:%dp0%[\\/]*|%~dp0[\\/]*|[A-Za-z]:[\\/])[^"\r\n<>|&]+?\.(?:[cm]?[jt]s))"|(?<bareScript>(?:%dp0%[\\/]*|%~dp0[\\/]*|[A-Za-z]:[\\/])[^\s"\r\n<>|&]+?\.(?:[cm]?[jt]s)))\s+(?:%\*|"%~?\*")/gim;

  let matched: { flags: string[]; rawScript: string } | null = null;
  for (const m of content.matchAll(invokeRe)) {
    const prog = m.groups?.prog ?? '';
    if (prog.toLowerCase() === '"%_prog%"' && !usesNodeProg) continue;
    const rawScript = (m.groups?.quotedScript ?? m.groups?.bareScript ?? '').trim();
    if (!rawScript) continue;
    const rawFlags = (m.groups?.flags ?? '').trim();
    const flags = rawFlags ? rawFlags.split(/\s+/).filter(Boolean) : [];
    if (flags.some((f) => !SAFE_NODE_FLAG_RE.test(f))) continue;
    matched = { flags, rawScript };
    break;
  }
  if (!matched) return null;

  let resolvedScript: string;
  if (/^(?:%dp0%|%~dp0)/i.test(matched.rawScript)) {
    const rel = matched.rawScript.replace(/^(?:%dp0%|%~dp0)[\\/]*/i, '');
    resolvedScript = path.win32.resolve(cmdDir, rel);
  } else {
    resolvedScript = path.win32.resolve(matched.rawScript);
  }

  // 未展开的批处理变量或危险字符直接拒绝解析
  if (!resolvedScript || resolvedScript.includes('%') || CONTROL_CHAR_RE.test(resolvedScript) || /[<>|&^]/.test(resolvedScript)) {
    return null;
  }
  if (!opts.existsFn(resolvedScript)) {
    return null;
  }

  let nodeBin = opts.nodeBin;
  if (!nodeBin) {
    const siblingNode = path.win32.join(cmdDir, 'node.exe');
    if (opts.existsFn(siblingNode)) {
      nodeBin = siblingNode;
    } else if (process.platform === 'win32') {
      nodeBin = process.execPath;
    } else {
      nodeBin = 'node.exe';
    }
  }
  return { nodeBin, nodeFlags: matched.flags, scriptPath: resolvedScript };
}

function quoteCmdToken(token: string, forceQuote = false): string {
  return forceQuote || /\s/.test(token) || /[()]/.test(token) || token === '' ? `"${token}"` : token;
}

/**
 * 跨平台子进程命令解析（AC-5 / design.md §3.3）：
 * - 非 Windows 平台原样直通；
 * - Windows 下若目标为 `.cmd`/`.bat` wrapper（如 npm 全局安装的 `claude.cmd` / `codex.cmd`），
 *   优先安全解析真实 `node.exe` + `.js` 入口脚本直接无 Shell 启动（绕过 Node 24/26 `EINVAL` 且零 cmd 元字符注入）；
 * - 若确实无法解析为 Node wrapper，则严格校验 `cmdPath` 与全部 `args` 不含危险控制字符与 cmd 元字符后，
 *   受控经 `ComSpec /d /s /c` 启动。
 */
export function resolveSpawnCommand(
  bin: string,
  args: readonly string[],
  opts: ResolveSpawnCommandOptions = {},
): ResolvedSpawnCommand {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { bin, args: [...args], via: 'direct' };
  }
  if (!bin || CONTROL_CHAR_RE.test(bin)) {
    throw new Error(`启动命令路径含非法控制字符：${JSON.stringify(bin)}`);
  }
  for (const arg of args) {
    if (arg.includes('\u0000')) {
      throw new Error('启动命令参数不得包含 NUL 控制字符');
    }
  }

  const env = opts.env ?? process.env;
  const existsFn = opts.existsFn ?? existsSync;
  const readFileFn = opts.readFileFn ?? ((p: string, enc: 'utf8') => readFileSync(p, enc));

  const target = resolveWindowsCandidatePath(bin, env, existsFn);
  if (!target || !CMD_OR_BAT_RE.test(target)) {
    return { bin, args: [...args], via: 'direct' };
  }

  try {
    const content = readFileFn(target, 'utf8');
    const parsed = parseNodeCmdWrapper(target, content, {
      ...(opts.nodeBin ? { nodeBin: opts.nodeBin } : {}),
      existsFn,
    });
    if (parsed) {
      return {
        bin: parsed.nodeBin,
        args: [...parsed.nodeFlags, parsed.scriptPath, ...args],
        via: 'cmd-node-shim',
      };
    }
  } catch {
    // 读取或解析 wrapper 失败时进入受控 ComSpec 校验回退
  }

  if (CMD_UNSAFE_TARGET_RE.test(target) || target.endsWith('\\')) {
    throw new Error(`拒绝经 ComSpec 启动含危险字符的批处理路径：${JSON.stringify(target)}`);
  }
  for (const arg of args) {
    if (CMD_UNSAFE_ARG_RE.test(arg)) {
      throw new Error(`拒绝经 ComSpec 启动含危险控制字符或 cmd 元字符的参数：${JSON.stringify(arg)}`);
    }
    if (arg.endsWith('\\')) {
      throw new Error(`拒绝经 ComSpec 启动含尾部反斜杠引号逃逸风险的参数：${JSON.stringify(arg)}`);
    }
  }

  const rawComSpec = getEnvCaseInsensitive(env, 'ComSpec')?.trim();
  const comSpec = rawComSpec || 'C:\\Windows\\System32\\cmd.exe';
  if (CONTROL_CHAR_RE.test(comSpec) || CMD_UNSAFE_TARGET_RE.test(comSpec)) {
    throw new Error(`ComSpec 环境变量含非法控制字符或危险字符：${JSON.stringify(comSpec)}`);
  }
  const innerLine = [quoteCmdToken(target), ...args.map((a) => quoteCmdToken(a))].join(' ');
  return {
    bin: comSpec,
    args: ['/d', '/s', '/c', `"${innerLine}"`],
    via: 'comspec-fallback',
    windowsVerbatimArguments: true,
  };
}

export type KillProcessTreeFn = (pid: number, signal: NodeJS.Signals) => void;

export interface KillProcessTreeOptions {
  readonly platform?: NodeJS.Platform;
  readonly signal?: NodeJS.Signals;
  readonly killFn?: (pid: number, signal: NodeJS.Signals) => void;
  readonly taskkillFn?: (
    bin: string,
    args: readonly string[],
    opts: { readonly windowsHide: true; readonly stdio: 'ignore'; readonly timeout: number },
  ) => { readonly status: number | null; readonly error?: Error };
  readonly fallbackKill?: () => void;
}

/**
 * 跨平台终止整棵子进程树：
 * - Unix：保持 `process.kill(-pid, signal)` 回收独立进程组；
 * - Windows：调用 `taskkill /PID <pid> /T /F`（配 `windowsHide: true`），失败时回退 `fallbackKill`（如 `child.kill()`）。
 */
export function killProcessTree(pid: number, opts: KillProcessTreeOptions = {}): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const platform = opts.platform ?? process.platform;
  const signal = opts.signal ?? 'SIGTERM';

  if (platform !== 'win32') {
    try {
      (opts.killFn ?? process.kill)(-pid, signal);
    } catch {
      // 进程组已退出
    }
    return;
  }

  const runTaskkill =
    opts.taskkillFn ??
    ((bin, args, execOpts) => {
      const res = spawnSync(bin, [...args], execOpts);
      return { status: res.status, ...(res.error ? { error: res.error } : {}) };
    });

  try {
    const res = runTaskkill('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5_000,
    });
    if (!res.error && res.status === 0) return;
  } catch {
    // taskkill 缺失或异常时回退到单进程终止
  }

  try {
    opts.fallbackKill?.();
  } catch {
    // 进程可能已退出
  }
}

/** 每个轮次一个 0700 临时目录，放 MCP 配置、Hook 配置等含凭据的文件；轮次结束即删除 */
export function makeTurnDir(prefix: string): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(path.join(stripWindowsVerbatimPrefix(realpathSync.native(tmpdir())), `xkeel-${prefix}-`));
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

export interface AgentProcess {
  readonly child: ChildProcessWithoutNullStreams;
  /** 进程退出（含被杀）时兑现 */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** stderr 末尾（排错用，最多 4 KiB） */
  stderrTail(): string;
  /** 本轮原始事件日志（未开启时为 null）；stdout / stderr 由这里自动记录，发给 CLI 的帧由适配器记录 */
  readonly raw: RawLogWriter | null;
  /** SIGTERM 整个进程组（Windows 为 taskkill /T /F），grace 毫秒后仍未退出则 SIGKILL */
  kill(graceMs?: number): Promise<void>;
}

export interface SpawnAgentOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly raw?: RawLogWriter | null;
  readonly platform?: NodeJS.Platform;
  /** 可注入自定义进程树终止函数（便于测试或外层 Job Object 接入） */
  readonly killProcessTree?: KillProcessTreeFn;
}

export function spawnAgent(bin: string, args: readonly string[], opts: SpawnAgentOptions): AgentProcess {
  const platform = opts.platform ?? process.platform;
  const resolved = resolveSpawnCommand(bin, args, { platform, env: opts.env });
  const child = spawn(resolved.bin, resolved.args, {
    cwd: opts.cwd,
    env: opts.env,
    detached: platform !== 'win32',
    windowsHide: true,
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const raw = opts.raw ?? null;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => {
    stderr = (stderr + c).slice(-4096);
  });
  if (raw) {
    // 与适配器自己的 onLines 并行读取（同一 tick 内挂上，不会漏数据）
    onLines(child.stdout, (line) => raw.write('in', line));
    onLines(child.stderr, (line) => raw.write('stderr', line));
  }
  let done = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('error', (e) => {
      stderr = (stderr + `\n${String(e)}`).slice(-4096);
      done = true;
      resolve({ code: null, signal: null });
    });
    child.on('close', (code, signal) => {
      done = true;
      raw?.close();
      resolve({ code, signal });
    });
  });
  const signalGroup = (sig: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    if (opts.killProcessTree) {
      try {
        opts.killProcessTree(child.pid, sig);
      } catch {
        // 进程树已退出
      }
      return;
    }
    killProcessTree(child.pid, {
      platform,
      signal: sig,
      fallbackKill: () => {
        child.kill();
      },
    });
  };
  return {
    child,
    exited,
    stderrTail: () => stderr,
    raw,
    async kill(graceMs = 3000) {
      if (done) return;
      signalGroup('SIGTERM');
      const timer = setTimeout(() => signalGroup('SIGKILL'), graceMs);
      await exited;
      clearTimeout(timer);
    },
  };
}

/** 把可读流按行切分（NDJSON） */
export function onLines(stream: NodeJS.ReadableStream, cb: (line: string) => void): void {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) cb(line);
    }
  });
  stream.on('end', () => {
    const line = buf.trim();
    buf = '';
    if (line) cb(line);
  });
}

/** 单消费者异步队列：适配器内部回调 → 对外的 AsyncIterable 事件流 */
export class EventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiter: ((r: IteratorResult<T>) => void) | null = null;
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: undefined, done: true });
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiter = resolve));
      },
      return: () => {
        this.closed = true;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** 跑一条短命令（probe 用），超时即杀 */
export async function runQuick(bin: string, args: readonly string[], timeoutMs = 15_000): Promise<{ ok: boolean; stdout: string }> {
  const p = spawnAgent(bin, args, { cwd: tmpdir(), env: agentEnv({}) });
  p.child.stdin.end();
  let stdout = '';
  p.child.stdout.setEncoding('utf8');
  p.child.stdout.on('data', (c: string) => {
    if (stdout.length < 64 * 1024) stdout += c;
  });
  const timer = setTimeout(() => void p.kill(500), timeoutMs);
  const { code } = await p.exited;
  clearTimeout(timer);
  return { ok: code === 0, stdout };
}
