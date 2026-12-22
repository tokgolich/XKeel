/**
 * 三端跨平台防休眠守护（AC-5 / AC-7 / design.md §3.3）：
 * - `darwin`：启动 `/usr/bin/caffeinate -i -m -s -w <watchPid>`（绑定当前进程防孤儿）；
 * - `linux`：探测 `systemd-inhibit`，拉起 `systemd-inhibit --what=idle:sleep --who=XKeel --why=XKeel-overnight --mode=block -- /bin/sh -c "while kill -0 <watchPid> 2>/dev/null; do sleep 5; done"`（绑定 `watchPid` 防孤儿）；
 * - `win32`：查找 `xkeel-win-sandbox.exe`（`XKEEL_WIN_SANDBOX_BIN` 或可注入 `winHelperBin`），拉起 `<helper> --sleep-guard --watch-pid <watchPid>`（配 `windowsHide: true`）；
 * - 活跃计数归 0 或调用 `releaseAll()` 时立即终止守护进程；
 * - 工具缺失或不支持平台优雅降级返回 `supported: false` 与明确告警，绝不中断普通调度；
 * - 支持全量依赖注入，便于在 macOS 上零副作用测试三端逻辑。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_CAFFEINATE_BIN = '/usr/bin/caffeinate';
export const DEFAULT_SYSTEMD_INHIBIT_BIN = '/usr/bin/systemd-inhibit';
export const WIN_SANDBOX_HELPER_NAME = 'xkeel-win-sandbox.exe';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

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

export type SleepGuardSpawnFn = (
  bin: string,
  args: readonly string[],
  opts: { readonly stdio: 'ignore'; readonly windowsHide?: boolean; readonly detached?: boolean },
) => SleepGuardChild;

export interface SleepGuardOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawnFn?: SleepGuardSpawnFn;
  readonly killGroupFn?: (pgid: number, signal: NodeJS.Signals) => void;
  readonly caffeinateBin?: string;
  readonly systemdInhibitBin?: string;
  readonly winHelperBin?: string;
  readonly watchPid?: number;
  readonly existsFn?: (filePath: string) => boolean;
  readonly env?: NodeJS.ProcessEnv;
}

const defaultSpawn: SleepGuardSpawnFn = (bin, args, opts) =>
  spawn(bin, [...args], {
    stdio: opts.stdio,
    windowsHide: opts.windowsHide ?? true,
    ...(opts.detached ? { detached: true } : {}),
  });

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const exact = env[key];
  if (exact !== undefined) return exact;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/** 查找 Linux `systemd-inhibit` 路径（优先显式注入路径 → `/usr/bin/systemd-inhibit` → `PATH` 中绝对目录） */
export function resolveSystemdInhibitBin(opts: {
  readonly systemdInhibitBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly existsFn?: (filePath: string) => boolean;
  readonly allowUncheckedExplicit?: boolean;
} = {}): string | null {
  const existsFn = opts.existsFn ?? existsSync;
  if (opts.systemdInhibitBin !== undefined) {
    const trimmed = opts.systemdInhibitBin.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
    if (opts.allowUncheckedExplicit && !opts.existsFn) return trimmed;
    return existsFn(trimmed) ? trimmed : null;
  }
  if (existsFn(DEFAULT_SYSTEMD_INHIBIT_BIN)) {
    return DEFAULT_SYSTEMD_INHIBIT_BIN;
  }
  const pathVar = (opts.env ?? process.env).PATH ?? '';
  for (const dir of pathVar.split(':')) {
    const trimmed = dir.trim();
    if (!trimmed || !path.posix.isAbsolute(trimmed)) continue;
    const candidate = path.posix.join(trimmed, 'systemd-inhibit');
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

/**
 * 查找 Windows 原生沙箱/防休眠辅助程序 `xkeel-win-sandbox.exe`：
 * 优先可注入 `winHelperBin` → 环境变量 `XKEEL_WIN_SANDBOX_BIN` → 同目录随包产物（仅真实 win32）。
 */
export function resolveWinSandboxHelperBin(opts: {
  readonly winHelperBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly existsFn?: (filePath: string) => boolean;
  readonly allowUncheckedExplicit?: boolean;
} = {}): string | null {
  const existsFn = opts.existsFn ?? existsSync;
  if (opts.winHelperBin !== undefined) {
    const trimmed = opts.winHelperBin.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
    if (opts.allowUncheckedExplicit && !opts.existsFn) return trimmed;
    return existsFn(trimmed) ? trimmed : null;
  }
  const envBin = getEnvCaseInsensitive(opts.env ?? process.env, 'XKEEL_WIN_SANDBOX_BIN')?.trim();
  if (envBin && !CONTROL_CHAR_RE.test(envBin)) {
    if (opts.allowUncheckedExplicit && !opts.existsFn) return envBin;
    if (existsFn(envBin)) return envBin;
  }
  if (process.platform === 'win32') {
    const bundled = path.win32.join(path.win32.dirname(process.execPath), WIN_SANDBOX_HELPER_NAME);
    if (existsFn(bundled)) return bundled;
  }
  return null;
}

interface GuardBackend {
  readonly label: string;
  readonly bin: string;
  readonly buildArgs: (watchPid: number) => string[];
  readonly windowsHide?: boolean;
  readonly detached?: boolean;
}

function resolveBackend(opts: SleepGuardOptions, platform: NodeJS.Platform): {
  readonly backend: GuardBackend | null;
  readonly warning?: string;
} {
  if (platform === 'darwin') {
    const caffeinateBin = opts.caffeinateBin ?? DEFAULT_CAFFEINATE_BIN;
    const missing =
      (!opts.spawnFn && !(opts.existsFn ?? existsSync)(caffeinateBin)) ||
      (opts.existsFn !== undefined && !opts.existsFn(caffeinateBin));
    if (missing) {
      return { backend: null, warning: `未找到 ${caffeinateBin}，macOS 防休眠守护不可用` };
    }
    return {
      backend: {
        label: 'caffeinate',
        bin: caffeinateBin,
        buildArgs: (pid) => ['-i', '-m', '-s', '-w', String(pid)],
      },
    };
  }

  if (platform === 'linux') {
    const inhibitBin = resolveSystemdInhibitBin({
      ...(opts.systemdInhibitBin !== undefined ? { systemdInhibitBin: opts.systemdInhibitBin } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.existsFn ? { existsFn: opts.existsFn } : {}),
      allowUncheckedExplicit: Boolean(opts.spawnFn),
    });
    if (!inhibitBin) {
      return {
        backend: null,
        warning: '未找到 systemd-inhibit，Linux 防休眠守护不可用，请手动关闭系统自动休眠以防过夜任务中断',
      };
    }
    return {
      backend: {
        label: 'systemd-inhibit',
        bin: inhibitBin,
        buildArgs: (pid) => [
          '--what=idle:sleep',
          '--who=XKeel',
          '--why=XKeel-overnight',
          '--mode=block',
          '--',
          '/bin/sh',
          '-c',
          `trap 'exit 0' TERM INT; while kill -0 ${pid} 2>/dev/null; do sleep 5; done`,
        ],
        detached: true,
      },
    };
  }

  if (platform === 'win32') {
    const helperBin = resolveWinSandboxHelperBin({
      ...(opts.winHelperBin !== undefined ? { winHelperBin: opts.winHelperBin } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.existsFn ? { existsFn: opts.existsFn } : {}),
      allowUncheckedExplicit: Boolean(opts.spawnFn),
    });
    if (!helperBin) {
      return {
        backend: null,
        warning: `未找到 ${WIN_SANDBOX_HELPER_NAME}，Windows 防休眠守护不可用，请设置 XKEEL_WIN_SANDBOX_BIN 或手动关闭系统自动休眠以防过夜任务中断`,
      };
    }
    return {
      backend: {
        label: WIN_SANDBOX_HELPER_NAME,
        bin: helperBin,
        buildArgs: (pid) => ['--sleep-guard', '--watch-pid', String(pid)],
        windowsHide: true,
      },
    };
  }

  return {
    backend: null,
    warning: `当前平台 ${platform} 不支持防休眠守护，请手动关闭系统自动休眠以防过夜任务中断`,
  };
}

export class SleepGuard {
  private readonly platform: NodeJS.Platform;
  private readonly spawnFn: SleepGuardSpawnFn;
  private readonly usesCustomSpawn: boolean;
  private readonly killGroupFn: ((pgid: number, signal: NodeJS.Signals) => void) | undefined;
  private readonly watchPid: number;
  private readonly backend: GuardBackend | null;
  private readonly supported: boolean;
  private readonly unsupportedWarning: string | undefined;

  private child: SleepGuardChild | null = null;
  private activeCount = 0;
  private runtimeWarning: string | undefined;

  constructor(opts: SleepGuardOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.usesCustomSpawn = opts.spawnFn !== undefined;
    this.spawnFn = opts.spawnFn ?? defaultSpawn;
    this.killGroupFn = opts.killGroupFn;
    const rawPid = opts.watchPid ?? process.pid;
    if (!Number.isSafeInteger(rawPid) || rawPid <= 0) {
      throw new Error(`watchPid 必须为正整数：${String(rawPid)}`);
    }
    this.watchPid = rawPid;

    const resolved = resolveBackend(opts, this.platform);
    this.backend = resolved.backend;
    this.supported = resolved.backend !== null;
    this.unsupportedWarning = resolved.warning;
  }

  /** 按当前活跃过夜 Plan 数量同步防休眠进程生命周期（幂等） */
  sync(activeOvernightCount: number): SleepGuardStatus {
    const count = Number.isFinite(activeOvernightCount) ? Math.max(0, Math.floor(activeOvernightCount)) : 0;
    this.activeCount = count;

    if (count === 0) {
      this.terminateChild();
      return this.status();
    }

    if (!this.supported || !this.backend) {
      return this.status();
    }

    if (this.child !== null) {
      return this.status();
    }

    const { backend } = this;
    const args = backend.buildArgs(this.watchPid);
    const spawnOpts: { readonly stdio: 'ignore'; readonly windowsHide?: boolean; readonly detached?: boolean } = {
      stdio: 'ignore',
      ...(backend.windowsHide !== undefined ? { windowsHide: backend.windowsHide } : {}),
      ...(backend.detached ? { detached: true } : {}),
    };
    try {
      const child = this.spawnFn(backend.bin, args, spawnOpts);
      this.child = child;
      this.runtimeWarning = undefined;
      child.unref?.();
      child.on('error', (err: unknown) => {
        if (this.child === child) {
          this.child = null;
          this.runtimeWarning = `${backend.label} 启动失败：${err instanceof Error ? err.message : String(err)}`;
        }
      });
      child.on('exit', () => {
        if (this.child === child) {
          this.child = null;
        }
      });
    } catch (err) {
      this.child = null;
      this.runtimeWarning = `${backend.label} 启动异常：${err instanceof Error ? err.message : String(err)}`;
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
    if (this.backend?.detached && current.pid && current.pid > 0 && (!this.usesCustomSpawn || this.killGroupFn)) {
      try {
        (this.killGroupFn ?? process.kill)(-current.pid, 'SIGTERM');
        return;
      } catch {
        // 进程组已退出或不可用，回退到单进程终止
      }
    }
    try {
      current.kill('SIGTERM');
    } catch {
      // 进程可能已自行退出
    }
  }
}
