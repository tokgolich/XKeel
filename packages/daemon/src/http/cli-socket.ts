/**
 * 本地 CLI 跨平台 IPC 通道（Unix 0600 UDS + Windows Named Pipe；AC-5 / design.md §3.3 & §4）：
 * - Unix（macOS / Linux）：
 *   - 默认路径 `<dataDir>/cli.sock`（权限 0600）；
 *   - 路径 UTF-8 字节长超过 96 时（防 macOS 104 字节 sun_path 上限），自动回落至
 *     `/tmp/xkeel-<uid>/xkeel-<uid>-<sha8(dataDir)>.sock`（所在目录严格 0700 且校验属主防预占劫持）；
 *   - 启动前探测陈旧 socket：仅清理无法连接（ECONNREFUSED）的死 socket，拒绝覆盖普通文件/符号链接或活跃 Daemon；
 * - Windows：
 *   - 使用本机 Named Pipe：`\\.\pipe\xkeel-<sha8(user)>-<sha8(absDataDir)>`（`isNamedPipe: true`、`fallbackDir: null`）；
 *   - Node.js / libuv 在 Windows `listen('\\\\.\\pipe\\...')` 时以 `PIPE_ACCESS_DUPLEX` 与 `PIPE_REJECT_REMOTE_CLIENTS`
 *     创建管线（仅本机当前安全上下文进程可接入，拒绝远程 SMB 访问），且不调用会导致异常的 POSIX `chmodSync`/`unlinkSync`；
 *   - 启动前仍执行 `probeUnixSocketAlive`（底层 `net.createConnection` 原生支持 Named Pipe）防止重复监听活 Daemon；
 * - 路由白名单硬隔离：Unix 与 Windows Named Pipe 共享完全一致的 `CLI_GET_ALLOWLIST` / `CLI_POST_ALLOWLIST` 与
 *   `FORBIDDEN_RAW_PATH_RE`，仅放行只读查询与普通沙箱派活，严禁放行高危审批、Plan Gate 批准、无沙箱授权、
 *   最终合并、计划解冻与任何登录链接/nonce，所有未列入白名单的请求一律返回 403；
 * - 使用进程内不可伪造的 WeakSet<Request> 标记来自本地 CLI IPC 的请求，HTTP TCP 无法通过任何请求头冒充。
 */
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';

import { stripWindowsVerbatimPrefix } from '@xkeel/core';

import type { FetchHandler } from './node-server.ts';

/** macOS sockaddr_un.sun_path 上限 104 字节（含 NUL），保留安全裕量 96 字节 */
export const CLI_SOCKET_MAX_PATH_BYTES = 96;

const UUID_SEG = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const PROJECT_ID_SEG = '[a-z0-9][a-z0-9-]{0,62}';

/** 严禁路径穿越、编码斜杠、双斜杠、反斜杠与控制字符 */
const FORBIDDEN_RAW_PATH_RE = /(?:[\x00-\x1f\x7f]|\\|\/\/|\.\.|%2e|%2f|%5c|%00)/i;

const CLI_GET_ALLOWLIST: readonly RegExp[] = [
  /^\/api\/health$/,
  /^\/api\/setup$/,
  /^\/api\/overview$/,
  /^\/api\/company$/,
  /^\/api\/inbox$/,
  /^\/api\/plans$/,
  new RegExp(`^/api/plans/${UUID_SEG}$`),
  new RegExp(`^/api/tasks/${UUID_SEG}$`),
  new RegExp(`^/api/tasks/${UUID_SEG}/diff$`),
  new RegExp(`^/api/projects/${PROJECT_ID_SEG}/trust$`),
];

const CLI_POST_ALLOWLIST: readonly RegExp[] = [
  /^\/api\/cli\/bootstrap-project$/,
  /^\/api\/plans$/,
  /^\/api\/direct-dispatch$/,
  new RegExp(`^/api/plans/${UUID_SEG}/readiness$`),
  new RegExp(`^/api/plans/${UUID_SEG}/overnight$`),
];

/** 进程内不可伪造标记：仅 serveUnix 创建的 Request 会进入此 WeakSet */
const cliSocketRequests = new WeakSet<Request>();

/** 仅由 Unix Socket 适配层调用，将刚构造的 Request 标记为来自 cli.sock */
export function markCliSocketRequest(req: Request): Request {
  cliSocketRequests.add(req);
  return req;
}

/** 判定 Request 是否真实来自本机 Unix Socket 通道（不信任任何 HTTP Header） */
export function isCliSocketRequest(req: Request): boolean {
  return cliSocketRequests.has(req);
}

export interface ResolvedCliSocketPath {
  readonly socketPath: string;
  /** 若触发 /tmp 回落，返回需设为 0700 的专属目录；否则为 null */
  readonly fallbackDir: string | null;
  readonly isFallback: boolean;
  /** Windows Named Pipe 通道标记（`\\.\pipe\...`） */
  readonly isNamedPipe: boolean;
}

export interface ResolveCliSocketOptions {
  readonly uid?: number;
  readonly tmpRoot?: string;
  readonly platform?: NodeJS.Platform;
  /** Windows Named Pipe 命名隔离用的用户名（默认读 USERNAME / os.userInfo().username） */
  readonly username?: string;
}

const WINDOWS_NAMED_PIPE_RE = /^\\\\\.\\pipe\\[^\\/\u0000-\u001f\u007f]+$/i;

/** 判定路径是否为 Windows Named Pipe（`\\.\pipe\<name>`） */
export function isWindowsNamedPipePath(socketPath: string): boolean {
  return WINDOWS_NAMED_PIPE_RE.test(socketPath);
}

function currentWindowsUsername(explicit?: string): string {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg;
  const fromEnv = process.env.USERNAME?.trim() || process.env.USER?.trim();
  if (fromEnv) return fromEnv;
  try {
    const info = userInfo().username.trim();
    if (info) return info;
  } catch {
    // 忽略容器或无 passwd 场景
  }
  return 'user';
}

function normalizeWindowsDataDirForHash(dataDir: string): string {
  const clean = stripWindowsVerbatimPrefix(dataDir);
  const abs = path.win32.resolve(clean);
  if (/^[A-Za-z]:\\+$/.test(abs)) {
    return `${abs[0]!.toLowerCase()}:\\`;
  }
  return abs.replace(/\\+$/, '').toLowerCase();
}

/**
 * 计算 Daemon 与 CLI 双方一致的本地 IPC 端点：
 * - Unix：首选 `<dataDir>/cli.sock`；UTF-8 字节长度 > 96 时回落至 `<tmpRoot>/xkeel-<uid>/xkeel-<uid>-<sha8(dataDir)>.sock`；
 * - Windows：返回 `\\.\pipe\xkeel-<sha8(user)>-<sha8(absDataDir)>`（`isNamedPipe: true`，`fallbackDir: null`）。
 */
export function resolveCliSocketPath(dataDir: string, opts?: ResolveCliSocketOptions): ResolvedCliSocketPath {
  const targetPlatform = opts?.platform ?? process.platform;
  if (targetPlatform === 'win32') {
    const user = currentWindowsUsername(opts?.username).toLowerCase();
    const normDir = normalizeWindowsDataDirForHash(dataDir);
    const userSha8 = createHash('sha256').update(user).digest('hex').slice(0, 8);
    const dirSha8 = createHash('sha256').update(normDir).digest('hex').slice(0, 8);
    return {
      socketPath: `\\\\.\\pipe\\xkeel-${userSha8}-${dirSha8}`,
      fallbackDir: null,
      isFallback: false,
      isNamedPipe: true,
    };
  }

  const absDataDir = path.resolve(dataDir);
  const primary = path.join(absDataDir, 'cli.sock');
  if (Buffer.byteLength(primary, 'utf8') <= CLI_SOCKET_MAX_PATH_BYTES) {
    return { socketPath: primary, fallbackDir: null, isFallback: false, isNamedPipe: false };
  }
  const uid = opts?.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const sha8 = createHash('sha256').update(absDataDir).digest('hex').slice(0, 8);
  const tmpRoot = opts?.tmpRoot ?? '/tmp';
  const fallbackDir = path.join(tmpRoot, `xkeel-${uid}`);
  const socketPath = path.join(fallbackDir, `xkeel-${uid}-${sha8}.sock`);
  return { socketPath, fallbackDir, isFallback: true, isNamedPipe: false };
}

/** 探测已有 Unix Socket 或 Windows Named Pipe 是否仍有活跃监听进程 */
export function probeUnixSocketAlive(socketPath: string, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(alive);
    };
    const socket = createConnection(socketPath);
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export type CliSocketPathInput = Omit<ResolvedCliSocketPath, 'isNamedPipe'> & { readonly isNamedPipe?: boolean };

export interface PrepareCliSocketDeps {
  readonly probeAlive?: (socketPath: string) => Promise<boolean>;
  readonly mkdir?: typeof mkdirSync;
  readonly lstat?: typeof lstatSync;
  readonly unlink?: typeof unlinkSync;
  readonly chmod?: typeof chmodSync;
}

/**
 * 监听前准备本地 CLI IPC 路径：
 * - Windows Named Pipe：跳过 `mkdirSync`/`lstatSync`/`unlinkSync`/`chmodSync`，但仍探测活跃监听进程防止覆盖活 Daemon；
 * - Unix Domain Socket：
 *   1. 确保所在目录存在（回落目录强制 0700 且校验非符号链接与当前用户属主，防 /tmp 预占攻击）；
 *   2. 若目标已存在：拒绝非 socket 文件；若 socket 活跃报 EADDRINUSE；若为陈旧死 socket 则清理。
 */
export async function prepareCliSocketPath(resolved: CliSocketPathInput, deps?: PrepareCliSocketDeps): Promise<void> {
  const probeAlive = deps?.probeAlive ?? probeUnixSocketAlive;
  const isNamedPipe = resolved.isNamedPipe ?? isWindowsNamedPipePath(resolved.socketPath);

  if (isNamedPipe) {
    const alive = await probeAlive(resolved.socketPath);
    if (alive) {
      const err = new Error(`CLI Named Pipe 已被另一个活跃 Daemon 占用：${resolved.socketPath}`) as NodeJS.ErrnoException;
      err.code = 'EADDRINUSE';
      throw err;
    }
    return;
  }

  const doMkdir = deps?.mkdir ?? mkdirSync;
  const doLstat = deps?.lstat ?? lstatSync;
  const doUnlink = deps?.unlink ?? unlinkSync;
  const doChmod = deps?.chmod ?? chmodSync;

  if (resolved.fallbackDir) {
    doMkdir(resolved.fallbackDir, { recursive: true, mode: 0o700 });
    const dirStat = doLstat(resolved.fallbackDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`CLI Socket 回落目录异常（必须为当前用户拥有的普通目录）：${resolved.fallbackDir}`);
    }
    if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
      throw new Error(`CLI Socket 回落目录属主不匹配（期望 uid=${process.getuid()}，实际 uid=${dirStat.uid}）：${resolved.fallbackDir}`);
    }
    doChmod(resolved.fallbackDir, 0o700);
  } else {
    doMkdir(path.dirname(resolved.socketPath), { recursive: true, mode: 0o700 });
  }

  let st;
  try {
    st = doLstat(resolved.socketPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }

  if (st.isSymbolicLink() || !st.isSocket()) {
    throw new Error(`拒绝覆盖非 Unix Socket 路径：${resolved.socketPath}`);
  }

  const alive = await probeAlive(resolved.socketPath);
  if (alive) {
    const err = new Error(`CLI Socket 已被另一个活跃 Daemon 占用：${resolved.socketPath}`) as NodeJS.ErrnoException;
    err.code = 'EADDRINUSE';
    throw err;
  }

  try {
    doUnlink(resolved.socketPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/** 关闭时安全清理 socket 文件（Windows Named Pipe 由内核自动回收，跳过文件操作；Unix 绝不删除非 socket 文件） */
export function cleanupCliSocketFile(socketPath: string, deps?: { readonly lstat?: typeof lstatSync; readonly unlink?: typeof unlinkSync }): void {
  if (isWindowsNamedPipePath(socketPath)) return;
  const doLstat = deps?.lstat ?? lstatSync;
  const doUnlink = deps?.unlink ?? unlinkSync;
  try {
    const st = doLstat(socketPath);
    if (!st.isSymbolicLink() && st.isSocket()) {
      doUnlink(socketPath);
    }
  } catch {
    // 已不存在或已清理
  }
}

/** 严格白名单校验：仅允许只读查询与普通沙箱派活路由通过 cli.sock */
export function isCliSocketRouteAllowed(method: string, rawPathWithQuery: string): { readonly allowed: boolean; readonly reason?: string } {
  if (!rawPathWithQuery.startsWith('/')) {
    return { allowed: false, reason: '非法请求路径' };
  }
  const qIndex = rawPathWithQuery.indexOf('?');
  const rawPath = qIndex === -1 ? rawPathWithQuery : rawPathWithQuery.slice(0, qIndex);
  if (FORBIDDEN_RAW_PATH_RE.test(rawPath)) {
    return { allowed: false, reason: '请求路径包含禁止字符或路径穿越序列' };
  }
  const upper = method.toUpperCase();
  if (upper === 'GET') {
    const ok = CLI_GET_ALLOWLIST.some((re) => re.test(rawPath));
    return ok ? { allowed: true } : { allowed: false, reason: `cli.sock 禁止 GET ${rawPath}` };
  }
  if (upper === 'POST') {
    const ok = CLI_POST_ALLOWLIST.some((re) => re.test(rawPath));
    return ok ? { allowed: true } : { allowed: false, reason: `cli.sock 禁止 POST ${rawPath}` };
  }
  return { allowed: false, reason: `cli.sock 禁止 ${upper} ${rawPath}` };
}

/**
 * 为 Unix Socket 服务器包装 FetchHandler：
 * 1. 拒绝带浏览器 Origin 头的请求；
 * 2. 路由白名单硬隔离（未列入白名单一律 403）；
 * 3. 禁止任何响应通过 cli.sock 设置 Set-Cookie（永不经 cli.sock 签发会话）。
 */
export function createCliSocketFetchHandler(appFetch: FetchHandler): FetchHandler {
  return async (req: Request): Promise<Response> => {
    if (req.headers.has('origin')) {
      return Response.json({ error: 'cli_socket_forbidden', message: 'cli.sock 不接受携带浏览器 Origin 的请求' }, { status: 403 });
    }
    const url = new URL(req.url);
    const rawPathWithQuery = `${url.pathname}${url.search}`;
    const check = isCliSocketRouteAllowed(req.method, rawPathWithQuery);
    if (!check.allowed) {
      return Response.json(
        {
          error: 'cli_socket_forbidden',
          message: `${check.reason ?? '该操作不允许通过本地 cli.sock 执行'}；高危审批、Plan Gate 批准、无沙箱授权与计划解冻仅可在 Web 控制台完成`,
        },
        { status: 403 },
      );
    }
    markCliSocketRequest(req);
    const res = await appFetch(req);
    if (res.headers.getSetCookie().length > 0 || res.headers.has('set-cookie')) {
      return Response.json({ error: 'cli_socket_forbidden', message: 'cli.sock 禁止签发浏览器会话 Cookie' }, { status: 403 });
    }
    return res;
  };
}
