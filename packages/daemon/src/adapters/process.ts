/**
 * 真实适配器的公共进程工具：独立进程组启动、整树回收、按行读取、环境变量白名单、事件队列。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { RawLogWriter } from '../runtime/raw-log.ts';

/**
 * 传给 Agent 进程的环境变量白名单：只保留工具运行与读取自身登录态必需的变量。
 * 刻意不透传 MINKGO_* 与各类 API Key（工具使用本机已登录的账号；需要 Key 的场景以后单独设计）。
 */
const BASE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR'];

export function agentEnv(extra: Readonly<Record<string, string>>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of BASE_ENV_KEYS) {
    const v = source[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, ...extra };
}

/** 每个轮次一个 0700 临时目录，放 MCP 配置、Hook 配置等含凭据的文件；轮次结束即删除 */
export function makeTurnDir(prefix: string): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), `minkgo-${prefix}-`));
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface AgentProcess {
  readonly child: ChildProcessWithoutNullStreams;
  /** 进程退出（含被杀）时兑现 */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** stderr 末尾（排错用，最多 4 KiB） */
  stderrTail(): string;
  /** 本轮原始事件日志（未开启时为 null）；stdout / stderr 由这里自动记录，发给 CLI 的帧由适配器记录 */
  readonly raw: RawLogWriter | null;
  /** SIGTERM 整个进程组，grace 毫秒后仍未退出则 SIGKILL */
  kill(graceMs?: number): Promise<void>;
}

export function spawnAgent(bin: string, args: readonly string[], opts: { cwd: string; env: Record<string, string>; raw?: RawLogWriter | null }): AgentProcess {
  const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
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
    try {
      if (child.pid !== undefined) process.kill(-child.pid, sig);
    } catch {
      // 进程组已退出
    }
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
