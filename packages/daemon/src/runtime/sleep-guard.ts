/**
 * macOS 防休眠守护（AC-7 / design.md §1）：
 * - 当存在活跃过夜 Plan（含限流等待中）时，启动 `caffeinate -i -m -s -w <process.pid>`（绑定当前进程防孤儿）；
 * - 活跃计数归 0 或调用 `releaseAll()` 时立即终止 `caffeinate`；
 * - 非 macOS 平台优雅降级返回 `supported: false` 与告警，不报错中断调度；
 * - 支持全量依赖注入（`platform`、`spawnFn`、`caffeinateBin`、`watchPid`、`existsFn`），便于零副作用单测。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

export const DEFAULT_CAFFEINATE_BIN = '/usr/bin/caffeinate';

export interface SleepGuardStatus {
  readonly active: boolean;
  readonly supported: boolean;
  readonly pid: number | null;
  readonly activeCount: number;
  readonly warning?: string;
}

export interface SleepGuardChild {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit' | 'error', listener: (...args: unknown[]) => void): unknown;
  unref?(): void;
}

export type SleepGuardSpawnFn = (bin: string, args: readonly string[], opts: { readonly stdio: 'ignore' }) => SleepGuardChild;

export interface SleepGuardOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawnFn?: SleepGuardSpawnFn;
  readonly caffeinateBin?: string;
  readonly watchPid?: number;
  readonly existsFn?: (filePath: string) => boolean;
}

const defaultSpawn: SleepGuardSpawnFn = (bin, args, opts) =>
  spawn(bin, [...args], { stdio: opts.stdio });

export class SleepGuard {
  private readonly platform: NodeJS.Platform;
  private readonly spawnFn: SleepGuardSpawnFn;
  private readonly caffeinateBin: string;
  private readonly watchPid: number;
  private readonly supported: boolean;
  private readonly unsupportedWarning: string | undefined;

  private child: SleepGuardChild | null = null;
  private activeCount = 0;
  private runtimeWarning: string | undefined;

  constructor(opts: SleepGuardOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.spawnFn = opts.spawnFn ?? defaultSpawn;
    this.caffeinateBin = opts.caffeinateBin ?? DEFAULT_CAFFEINATE_BIN;
    this.watchPid = opts.watchPid ?? process.pid;

    if (this.platform !== 'darwin') {
      this.supported = false;
      this.unsupportedWarning = `当前平台 ${this.platform} 不支持 macOS caffeinate 防休眠守护，请手动关闭系统自动休眠以防过夜任务中断`;
    } else if (!opts.spawnFn && !(opts.existsFn ?? existsSync)(this.caffeinateBin)) {
      this.supported = false;
      this.unsupportedWarning = `未找到 ${this.caffeinateBin}，macOS 防休眠守护不可用`;
    } else if (opts.existsFn && !opts.existsFn(this.caffeinateBin)) {
      this.supported = false;
      this.unsupportedWarning = `未找到 ${this.caffeinateBin}，macOS 防休眠守护不可用`;
    } else {
      this.supported = true;
    }
  }

  /** 按当前活跃过夜 Plan 数量同步防休眠进程生命周期（幂等） */
  sync(activeOvernightCount: number): SleepGuardStatus {
    const count = Number.isFinite(activeOvernightCount) ? Math.max(0, Math.floor(activeOvernightCount)) : 0;
    this.activeCount = count;

    if (count === 0) {
      this.terminateChild();
      return this.status();
    }

    if (!this.supported) {
      return this.status();
    }

    if (this.child !== null) {
      return this.status();
    }

    const args = ['-i', '-m', '-s', '-w', String(this.watchPid)];
    try {
      const child = this.spawnFn(this.caffeinateBin, args, { stdio: 'ignore' });
      this.child = child;
      this.runtimeWarning = undefined;
      child.unref?.();
      child.on('error', (err: unknown) => {
        if (this.child === child) {
          this.child = null;
          this.runtimeWarning = `caffeinate 启动失败：${err instanceof Error ? err.message : String(err)}`;
        }
      });
      child.on('exit', () => {
        if (this.child === child) {
          this.child = null;
        }
      });
    } catch (err) {
      this.child = null;
      this.runtimeWarning = `caffeinate 启动异常：${err instanceof Error ? err.message : String(err)}`;
    }
    return this.status();
  }

  /** 立即释放防休眠守护并清零计数（服务关闭或外部强制释放时调用） */
  releaseAll(): void {
    this.activeCount = 0;
    this.terminateChild();
  }

  status(): SleepGuardStatus {
    const warning = this.unsupportedWarning ?? this.runtimeWarning;
    return {
      active: this.child !== null,
      supported: this.supported,
      pid: this.child?.pid ?? null,
      activeCount: this.activeCount,
      ...(warning ? { warning } : {}),
    };
  }

  private terminateChild(): void {
    const current = this.child;
    this.child = null;
    if (!current) return;
    try {
      current.kill('SIGTERM');
    } catch {
      // 进程可能已自行退出
    }
  }
}
