#!/usr/bin/env node
/**
 * 轻量监督守护进程 `xkeel-supervisor`（AC-2.1 / AC-5 / AC-7 / design.md §3.3 & §3.4）：
 * 1. Unix 上所有 Node 启动命令强制带 `--disable-sigusr1`（封堵 H4 沙箱内 kill -USR1 调试口逃逸），Windows 按平台跳过；
 * 2. 滑动窗口（默认 10 分钟）内最多自动重启 Daemon 2 次；
 * 3. 重启窗口期间若存在活跃过夜 Plan，监督进程持续持有 macOS `caffeinate -i -m -s -w <supervisorPid>`，
 *    不因 Daemon 短暂重启丢失防休眠；
 * 4. 优雅停机跨平台支持：优先经子进程 stdin 控制通道下发 `shutdown\n`，避免在 Windows 上盲发不可捕获的
 *    `SIGTERM` 导致 SQLite WAL 未 checkpoint 即被强杀；
 * 5. 2 次重启耗尽（窗口内第 3 次异常退出）后：
 *    - 写入 `<dataDir>/supervisor-fatal.log`；
 *    - 立即释放 `caffeinate` 防止空占电源；
 *    - 写入 `<dataDir>/supervisor-alert.json` 并写清晰 stderr 告警日志（零平台专属通知依赖）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { normalizePathForComparison, stripWindowsVerbatimPrefix } from '@xkeel/core';

export const SUPERVISOR_MAX_RESTARTS = 2;
export const SUPERVISOR_WINDOW_MS = 10 * 60_000;
export const SUPERVISOR_RESTART_BACKOFF_MS = 500;
export const SUPERVISOR_SHUTDOWN_GRACE_MS = 5_000;
export const SUPERVISOR_FATAL_LOG = 'supervisor-fatal.log';
export const SUPERVISOR_ALERT_FILE = 'supervisor-alert.json';
export const SUPERVISOR_PID_FILE = 'supervisor.pid';
export const DAEMON_LOG_FILE = 'daemon.log';

/** Unix 平台强制前置 `--disable-sigusr1`（AC-2.1）；Windows 无 SIGUSR1 信号，按平台跳过 */
export function buildSecureNodeArgs(
  entryScript: string,
  extraArgs: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'win32') {
    return [entryScript, ...extraArgs];
  }
  return ['--disable-sigusr1', entryScript, ...extraArgs];
}

export interface ManagedChild {
  readonly pid?: number | undefined;
  /** 经 stdin 控制通道发送 `shutdown\n` 触发跨平台优雅退出（确保 Windows 上 SQLite WAL 正常 checkpoint） */
  requestShutdown?(): boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export interface SleepGuardHandle {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface SupervisorOptions {
  readonly dataDir: string;
  readonly companyDir: string;
  readonly port?: number;
  readonly daemonEntry?: string;
  readonly nodeBin?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly maxRestarts?: number;
  readonly windowMs?: number;
  readonly backoffMs?: number;
  readonly shutdownGraceMs?: number;
  readonly pollSleepGuardMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** 可注入：检查当前是否有活跃过夜 Plan（默认只读查 `<dataDir>/xkeel.db`） */
  readonly hasActiveOvernightPlans?: () => boolean;
  /** 可注入：启动 Daemon 子进程（默认 `spawn(nodeBin, buildSecureNodeArgs(daemonEntry), ...)`） */
  readonly spawnDaemon?: (args: readonly string[], env: NodeJS.ProcessEnv) => ManagedChild;
  /** 可注入：启动 macOS caffeinate 防休眠守护 */
  readonly spawnCaffeinate?: (args: readonly string[]) => SleepGuardHandle;
  /** 可注入：重启耗尽时的系统通知/告警钩子 */
  readonly notifyFatal?: (alert: SupervisorFatalAlert) => void | Promise<void>;
}

export interface SupervisorFatalAlert {
  readonly timestamp: string;
  readonly reason: string;
  readonly dataDir: string;
  readonly companyDir: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly restartsInWindow: number;
  readonly maxRestarts: number;
  readonly windowMs: number;
  readonly fatalLogPath: string;
  readonly sleepGuardReleased: boolean;
}

export interface SupervisorRunResult {
  readonly outcome: 'stopped' | 'clean_exit' | 'fatal_exhausted';
  readonly restartCount: number;
  readonly fatalLogPath: string | null;
  readonly alertPath: string | null;
  readonly sleepGuardActiveAtEnd: boolean;
  readonly sleepGuardReleasedCount: number;
}

/** 只读检查 `<dataDir>/xkeel.db` 中是否存在未终结的过夜计划 */
export function hasActiveOvernightPlansInDb(dataDir: string): boolean {
  const dbPath = path.join(path.resolve(dataDir), 'xkeel.db');
  if (!existsSync(dbPath)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM plans WHERE overnight_enabled = 1 AND state NOT IN ('MERGED', 'CANCELLED', 'FAILED')")
      .get() as { n: number } | undefined;
    return Number(row?.n ?? 0) > 0;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

function wrapChildProcess(child: ChildProcess): ManagedChild {
  child.stdin?.on('error', () => {
    // 忽略子进程已退出时写入控制通道产生的 EPIPE
  });
  return {
    get pid() {
      return child.pid;
    },
    requestShutdown() {
      if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
      try {
        child.stdin.write('shutdown\n');
        child.stdin.end();
        return true;
      } catch {
        return false;
      }
    },
    kill(signal?: NodeJS.Signals | number) {
      return child.kill(signal);
    },
    onExit(cb) {
      let called = false;
      const once = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (called) return;
        called = true;
        child.stdin?.destroy();
        cb(code, signal);
      };
      child.once('exit', (code, signal) => once(code, signal));
      child.once('error', () => once(1, null));
    },
  };
}

/** 跨平台致命告警：统一输出清晰 stderr 日志（零平台专属通知命令，主告警已落盘 fatal log 与 alert json） */
export function defaultNotifyFatal(alert: SupervisorFatalAlert, writeErr: (line: string) => void = (line) => console.error(line)): void {
  if (process.env.XKEEL_NO_OS_NOTIFY === '1') return;
  try {
    writeErr(
      `[xkeel-supervisor] FATAL ${alert.reason} | alert=${path.join(alert.dataDir, SUPERVISOR_ALERT_FILE)} | log=${alert.fatalLogPath}`,
    );
  } catch {
    // 忽略 stderr 不可写异常，主告警已落盘 supervisor-fatal.log 与 supervisor-alert.json
  }
}

export class SupervisorController {
  private readonly dataDir: string;
  private readonly companyDir: string;
  private readonly port: number | undefined;
  private readonly daemonEntry: string;
  private readonly nodeBin: string;
  private readonly extraEnv: Readonly<Record<string, string>>;
  private readonly maxRestarts: number;
  private readonly windowMs: number;
  private readonly backoffMs: number;
  private readonly shutdownGraceMs: number;
  private readonly pollSleepGuardMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly hasActiveOvernightPlans: () => boolean;
  private readonly spawnDaemonFn: (args: readonly string[], env: NodeJS.ProcessEnv) => ManagedChild;
  private readonly spawnCaffeinateFn: (args: readonly string[]) => SleepGuardHandle;
  private readonly notifyFatalFn: (alert: SupervisorFatalAlert) => void | Promise<void>;

  private stopping = false;
  private currentDaemon: ManagedChild | null = null;
  private shutdownKillTimer: NodeJS.Timeout | null = null;
  private caffeinate: SleepGuardHandle | null = null;
  private sleepGuardReleasedCount = 0;
  private restartTimestamps: number[] = [];
  private sleepGuardTimer: NodeJS.Timeout | null = null;

  constructor(opts: SupervisorOptions) {
    this.dataDir = path.resolve(opts.dataDir);
    this.companyDir = path.resolve(opts.companyDir);
    this.port = opts.port;
    this.daemonEntry = opts.daemonEntry ?? fileURLToPath(new URL('../main.ts', import.meta.url));
    this.nodeBin = opts.nodeBin ?? process.execPath;
    this.extraEnv = opts.extraEnv ?? {};
    this.maxRestarts = opts.maxRestarts ?? SUPERVISOR_MAX_RESTARTS;
    this.windowMs = opts.windowMs ?? SUPERVISOR_WINDOW_MS;
    this.backoffMs = opts.backoffMs ?? SUPERVISOR_RESTART_BACKOFF_MS;
    this.shutdownGraceMs = opts.shutdownGraceMs ?? SUPERVISOR_SHUTDOWN_GRACE_MS;
    this.pollSleepGuardMs = opts.pollSleepGuardMs ?? 5_000;
    this.platform = opts.platform ?? process.platform;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.hasActiveOvernightPlans = opts.hasActiveOvernightPlans ?? (() => hasActiveOvernightPlansInDb(this.dataDir));
    this.spawnDaemonFn =
      opts.spawnDaemon ??
      ((args, env) => {
        mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
        const logFd = openSync(path.join(this.dataDir, DAEMON_LOG_FILE), 'a', 0o600);
        try {
          const child = spawn(this.nodeBin, [...args], {
            env,
            stdio: ['pipe', logFd, logFd],
            windowsHide: true,
          });
          return wrapChildProcess(child);
        } finally {
          closeSync(logFd);
        }
      });
    this.spawnCaffeinateFn =
      opts.spawnCaffeinate ??
      ((args) => {
        const child = spawn('/usr/bin/caffeinate', [...args], { stdio: 'ignore', windowsHide: true });
        return {
          get pid() {
            return child.pid;
          },
          kill(sig?: NodeJS.Signals | number) {
            return child.kill(sig);
          },
        };
      });
    this.notifyFatalFn = opts.notifyFatal ?? defaultNotifyFatal;
  }

  get sleepGuardActive(): boolean {
    return this.caffeinate !== null;
  }

  /** 根据当前活跃过夜计划状态同步防休眠进程（Daemon 重启窗口期不释放，确保防休眠连续） */
  syncSleepGuard(): boolean {
    if (this.platform !== 'darwin') return false;
    const active = this.hasActiveOvernightPlans();
    if (active && !this.caffeinate) {
      this.caffeinate = this.spawnCaffeinateFn(['-i', '-m', '-s', '-w', String(process.pid)]);
    } else if (!active && this.caffeinate) {
      this.releaseSleepGuard();
    }
    return this.caffeinate !== null;
  }

  releaseSleepGuard(): void {
    if (!this.caffeinate) return;
    const handle = this.caffeinate;
    this.caffeinate = null;
    this.sleepGuardReleasedCount += 1;
    try {
      handle.kill('SIGTERM');
    } catch {
      // 进程已退出
    }
  }

  private clearShutdownKillTimer(): void {
    if (this.shutdownKillTimer) {
      clearTimeout(this.shutdownKillTimer);
      this.shutdownKillTimer = null;
    }
  }

  stop(): void {
    this.stopping = true;
    if (this.sleepGuardTimer) {
      clearInterval(this.sleepGuardTimer);
      this.sleepGuardTimer = null;
    }
    const daemon = this.currentDaemon;
    if (daemon) {
      let sentGraceful = false;
      try {
        sentGraceful = daemon.requestShutdown?.() === true;
      } catch {
        sentGraceful = false;
      }
      if (this.platform === 'win32') {
        // Windows 上 SIGTERM 不可被子进程捕获，优先经 stdin 控制通道优雅退出以保 SQLite WAL checkpoint；超时再强杀兜底
        if (sentGraceful) {
          this.clearShutdownKillTimer();
          this.shutdownKillTimer = setTimeout(() => {
            this.shutdownKillTimer = null;
            if (this.currentDaemon === daemon) {
              try {
                daemon.kill();
              } catch {
                // 已退出
              }
            }
          }, Math.max(0, this.shutdownGraceMs));
          this.shutdownKillTimer.unref();
        } else {
          try {
            daemon.kill();
          } catch {
            // 已退出
          }
        }
      } else {
        try {
          daemon.kill('SIGTERM');
        } catch {
          // 已退出
        }
      }
    }
    this.releaseSleepGuard();
  }

  async run(): Promise<SupervisorRunResult> {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    let totalRestarts = 0;

    this.syncSleepGuard();
    if (this.pollSleepGuardMs > 0) {
      this.sleepGuardTimer = setInterval(() => {
        if (!this.stopping) this.syncSleepGuard();
      }, this.pollSleepGuardMs);
      this.sleepGuardTimer.unref();
    }

    try {
      for (;;) {
        if (this.stopping) {
          this.releaseSleepGuard();
          return {
            outcome: 'stopped',
            restartCount: totalRestarts,
            fatalLogPath: null,
            alertPath: null,
            sleepGuardActiveAtEnd: this.sleepGuardActive,
            sleepGuardReleasedCount: this.sleepGuardReleasedCount,
          };
        }

        const args = buildSecureNodeArgs(this.daemonEntry, [], this.platform);
        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          XKEEL_DATA_DIR: this.dataDir,
          XKEEL_COMPANY_DIR: this.companyDir,
          ...(this.port !== undefined ? { XKEEL_PORT: String(this.port) } : {}),
          XKEEL_SUPERVISED: '1',
          ...this.extraEnv,
        };

        const child = this.spawnDaemonFn(args, childEnv);
        this.currentDaemon = child;

        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          child.onExit((code, signal) => resolve({ code, signal }));
        });
        this.clearShutdownKillTimer();
        this.currentDaemon = null;

        if (this.stopping) {
          this.releaseSleepGuard();
          return {
            outcome: 'stopped',
            restartCount: totalRestarts,
            fatalLogPath: null,
            alertPath: null,
            sleepGuardActiveAtEnd: this.sleepGuardActive,
            sleepGuardReleasedCount: this.sleepGuardReleasedCount,
          };
        }

        // 正常退出（exitCode === 0 或收到主动关闭信号 SIGTERM/SIGINT/SIGBREAK）：不重启并释放防休眠
        if (exit.code === 0 || exit.signal === 'SIGTERM' || exit.signal === 'SIGINT' || exit.signal === 'SIGBREAK') {
          this.releaseSleepGuard();
          return {
            outcome: 'clean_exit',
            restartCount: totalRestarts,
            fatalLogPath: null,
            alertPath: null,
            sleepGuardActiveAtEnd: this.sleepGuardActive,
            sleepGuardReleasedCount: this.sleepGuardReleasedCount,
          };
        }

        // 异常退出：先同步防休眠（若存在过夜计划，重启窗口期内继续持有 caffeinate，绝不中断！）
        this.syncSleepGuard();

        const ts = this.now();
        this.restartTimestamps = this.restartTimestamps.filter((t) => ts - t < this.windowMs);

        if (this.restartTimestamps.length < this.maxRestarts) {
          this.restartTimestamps.push(ts);
          totalRestarts += 1;
          if (this.backoffMs > 0) await this.sleep(this.backoffMs);
          continue;
        }

        // 重启上限已耗尽：立刻释放防休眠、写 supervisor-fatal.log、落告警标记并触发通知
        const hadSleepGuard = this.sleepGuardActive;
        this.releaseSleepGuard();

        const fatalLogPath = path.join(this.dataDir, SUPERVISOR_FATAL_LOG);
        const alertPath = path.join(this.dataDir, SUPERVISOR_ALERT_FILE);
        const timestamp = new Date(ts).toISOString();
        const reason = `Daemon 在 ${Math.round(this.windowMs / 1000)}s 窗口内已重启 ${this.maxRestarts} 次后仍异常退出（code=${String(exit.code)}, signal=${String(exit.signal)}），监督进程已停止重试并释放防休眠`;
        const logLine = `[${timestamp}] FATAL ${reason} | companyDir=${this.companyDir} | sleepGuardReleased=${hadSleepGuard}\n`;
        appendFileSync(fatalLogPath, logLine, { mode: 0o600 });

        const alert: SupervisorFatalAlert = {
          timestamp,
          reason,
          dataDir: this.dataDir,
          companyDir: this.companyDir,
          exitCode: exit.code,
          signal: exit.signal,
          restartsInWindow: this.restartTimestamps.length,
          maxRestarts: this.maxRestarts,
          windowMs: this.windowMs,
          fatalLogPath,
          sleepGuardReleased: hadSleepGuard,
        };
        writeFileSync(alertPath, `${JSON.stringify(alert, null, 2)}\n`, { mode: 0o600 });
        try {
          await this.notifyFatalFn(alert);
        } catch {
          // 告警发送失败不影响故障日志落盘与退出
        }

        return {
          outcome: 'fatal_exhausted',
          restartCount: totalRestarts,
          fatalLogPath,
          alertPath,
          sleepGuardActiveAtEnd: this.sleepGuardActive,
          sleepGuardReleasedCount: this.sleepGuardReleasedCount,
        };
      }
    } finally {
      this.clearShutdownKillTimer();
      if (this.sleepGuardTimer) {
        clearInterval(this.sleepGuardTimer);
        this.sleepGuardTimer = null;
      }
    }
  }
}

/** 由 CLI 后台拉起独立监督进程（Unix 强制带 `--disable-sigusr1`，Windows 按平台处理并隐藏控制台窗口） */
export function spawnBackgroundSupervisor(opts: {
  readonly dataDir: string;
  readonly companyDir: string;
  readonly port?: number;
  readonly nodeBin?: string;
  readonly supervisorEntry?: string;
  readonly daemonEntry?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): { readonly pid: number | undefined; readonly args: readonly string[] } {
  const dataDir = path.resolve(opts.dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const supervisorEntry = opts.supervisorEntry ?? fileURLToPath(import.meta.url);
  const args = buildSecureNodeArgs(supervisorEntry, [], opts.platform ?? process.platform);
  const logFd = openSync(path.join(dataDir, DAEMON_LOG_FILE), 'a', 0o600);
  try {
    const child = spawn(opts.nodeBin ?? process.execPath, args, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...(opts.env ?? process.env),
        XKEEL_DATA_DIR: dataDir,
        XKEEL_COMPANY_DIR: path.resolve(opts.companyDir),
        ...(opts.port !== undefined ? { XKEEL_PORT: String(opts.port) } : {}),
        ...(opts.daemonEntry ? { XKEEL_DAEMON_ENTRY: opts.daemonEntry } : {}),
      },
    });
    child.unref();
    return { pid: child.pid, args };
  } finally {
    closeSync(logFd);
  }
}

async function runAsMain(): Promise<void> {
  const dataDir = process.env.XKEEL_DATA_DIR?.trim();
  const companyDir = process.env.XKEEL_COMPANY_DIR?.trim();
  if (!dataDir || !companyDir) {
    console.error('[xkeel-supervisor] 缺少 XKEEL_DATA_DIR 或 XKEEL_COMPANY_DIR 环境变量');
    process.exit(2);
  }
  const pidFile = path.join(path.resolve(dataDir), SUPERVISOR_PID_FILE);
  mkdirSync(path.resolve(dataDir), { recursive: true, mode: 0o700 });
  writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });

  const port = process.env.XKEEL_PORT ? Number(process.env.XKEEL_PORT) : undefined;
  const maxRestarts = process.env.XKEEL_SUPERVISOR_MAX_RESTARTS ? Number(process.env.XKEEL_SUPERVISOR_MAX_RESTARTS) : undefined;
  const windowMs = process.env.XKEEL_SUPERVISOR_WINDOW_MS ? Number(process.env.XKEEL_SUPERVISOR_WINDOW_MS) : undefined;
  const backoffMs = process.env.XKEEL_SUPERVISOR_BACKOFF_MS ? Number(process.env.XKEEL_SUPERVISOR_BACKOFF_MS) : undefined;
  const daemonEntry = process.env.XKEEL_DAEMON_ENTRY?.trim() || undefined;

  const controller = new SupervisorController({
    dataDir,
    companyDir,
    ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
    ...(maxRestarts !== undefined && Number.isFinite(maxRestarts) ? { maxRestarts } : {}),
    ...(windowMs !== undefined && Number.isFinite(windowMs) ? { windowMs } : {}),
    ...(backoffMs !== undefined && Number.isFinite(backoffMs) ? { backoffMs } : {}),
    ...(daemonEntry ? { daemonEntry } : {}),
  });

  const handleSignal = (): void => controller.stop();
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
  if (process.platform === 'win32') {
    process.on('SIGBREAK', handleSignal);
  }

  try {
    const result = await controller.run();
    if (result.outcome === 'fatal_exhausted') process.exitCode = 1;
  } finally {
    try {
      rmSync(pidFile, { force: true });
    } catch {
      // 忽略
    }
  }
}

const SUPERVISOR_ENTRY_BASENAME_RE = /^supervisor\.(?:[cm]?js|[cm]?ts)$/i;

/** 跨平台入口守卫：兼容 Windows 盘符大小写差异（`C:` vs `c:`）、`\\?\` 前缀与符号链接，并拒绝内联进 `main.mjs` 等非 supervisor 入口时的误触发 */
export function isDirectSupervisorEntry(
  moduleUrl: string,
  argvEntry: string | undefined,
  opts?: { readonly platform?: NodeJS.Platform; readonly realpath?: (p: string) => string },
): boolean {
  if (!argvEntry) return false;
  const targetPlatform = opts?.platform ?? process.platform;
  const realpathFn = opts?.realpath ?? ((p: string) => stripWindowsVerbatimPrefix(realpathSync.native(p)));
  const canonical = (p: string): string => {
    try {
      return normalizePathForComparison(realpathFn(p), { platform: targetPlatform });
    } catch {
      const resolved = targetPlatform === 'win32' ? path.win32.resolve(p) : path.resolve(p);
      return normalizePathForComparison(resolved, { platform: targetPlatform });
    }
  };
  const modulePath = moduleUrl.startsWith('file:')
    ? fileURLToPath(moduleUrl, { windows: targetPlatform === 'win32' })
    : moduleUrl;
  const normalizedModule = canonical(modulePath);
  const normalizedArgv = canonical(argvEntry);
  if (normalizedModule !== normalizedArgv) return false;
  return SUPERVISOR_ENTRY_BASENAME_RE.test(path.posix.basename(normalizedArgv));
}

if (isDirectSupervisorEntry(import.meta.url, process.argv[1])) {
  void runAsMain();
}
