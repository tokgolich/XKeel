/**
 * 跨平台 OS 级沙箱提供方抽象与注册表 —— 对应多平台规格 AC-1 / AC-2 / AC-3 与 design.md §3.1。
 *
 * - 默认分派：`darwin` → `seatbeltProvider`，`linux` → `bubblewrapProvider`，
 *   `win32` 在 T027 注册 `windows-sandbox` 提供方前返回不可用并严格 fail-closed 抛 `SandboxUnavailableError`；
 * - 任何平台缺失沙箱前提或自检失败时一律 fail-closed，绝不静默降级为无沙箱运行。
 */
import { bubblewrapProvider } from './bubblewrap.ts';
import {
  SandboxUnavailableError,
  seatbeltProvider,
  type NetworkPolicy,
  type SandboxPolicy,
  type SandboxRunOptions,
  type SandboxRunResult,
} from './seatbelt.ts';

export {
  SandboxUnavailableError,
  type NetworkPolicy,
  type SandboxPolicy,
  type SandboxRunOptions,
  type SandboxRunResult,
};

export type SandboxKind = 'seatbelt' | 'bubblewrap' | 'windows-sandbox';

export interface SandboxAvailability {
  readonly available: boolean;
  readonly kind: SandboxKind | 'none';
  readonly reason?: string;
  readonly remediation?: string;
}

export interface WrappedSandboxCommand {
  readonly bin: string;
  readonly args: string[];
  readonly tmpDir: string;
  /** 调试/审计用只读摘要（macOS 为 SBPL profile，Linux 为 bwrap 参数摘要，Windows 为 helper 策略 JSON） */
  readonly profileSummary: string;
  readonly dispose: () => void;
}

export type SandboxedShellOptions = SandboxRunOptions;

export interface SandboxProvider {
  readonly kind: SandboxKind;
  probe(): SandboxAvailability;
  wrapCommand(
    bin: string,
    args: readonly string[],
    policy: SandboxPolicy,
    opts?: { readonly runTmpDir?: string },
  ): WrappedSandboxCommand;
  runShell(command: string, opts: SandboxedShellOptions): Promise<SandboxRunResult>;
  extractDenials(text: string): string[];
}

const registeredProviders = new Map<NodeJS.Platform, SandboxProvider>();

/**
 * 为指定平台注册（或传 `null` 注销以恢复默认）OS 沙箱提供方。
 * 供 T027（Windows 沙箱）及测试注入使用。
 */
export function registerSandboxProvider(platform: NodeJS.Platform, provider: SandboxProvider | null): void {
  if (provider === null) {
    registeredProviders.delete(platform);
  } else {
    registeredProviders.set(platform, provider);
  }
}

/** 获取指定平台当前生效的 OS 沙箱提供方；未注册的平台（如未接入 T027 时的 win32）返回 null */
export function getSandboxProvider(platform: NodeJS.Platform = process.platform): SandboxProvider | null {
  const custom = registeredProviders.get(platform);
  if (custom) return custom;
  if (platform === 'darwin') return seatbeltProvider;
  if (platform === 'linux') return bubblewrapProvider;
  return null;
}

/** 查询指定平台的 OS 沙箱可用性与修复指引（永不静默放行） */
export function sandboxAvailability(platform: NodeJS.Platform = process.platform): SandboxAvailability {
  const provider = getSandboxProvider(platform);
  if (!provider) {
    if (platform === 'win32') {
      return {
        available: false,
        kind: 'none',
        reason: '当前 Windows 平台尚未注册 OS 沙箱提供方（需要 xkeel-win-sandbox.exe）',
        remediation: '请安装包含 xkeel-win-sandbox.exe 的 XKeel Windows 版本，或设置环境变量 XKEEL_WIN_SANDBOX_BIN 指向辅助程序',
      };
    }
    return {
      available: false,
      kind: 'none',
      reason: `当前平台 ${platform} 无可用的 OS 沙箱提供方`,
      remediation: '请使用受支持的操作系统（macOS / Linux / Windows）',
    };
  }
  return provider.probe();
}

/**
 * 在当前（或指定）平台的 OS 级沙箱中运行一条 shell 命令。
 * 当平台无可用提供方或沙箱自检失败时严格 fail-closed 抛出 `SandboxUnavailableError`，绝不静默降级。
 */
export async function runSandboxedShell(
  command: string,
  opts: SandboxedShellOptions & { readonly platform?: NodeJS.Platform },
): Promise<SandboxRunResult> {
  const platform = opts.platform ?? process.platform;
  const provider = getSandboxProvider(platform);
  if (!provider) {
    const avail = sandboxAvailability(platform);
    throw new SandboxUnavailableError(avail.reason ?? `当前平台 ${platform} 无可用的 OS 沙箱提供方`, {
      kind: avail.kind,
      ...(avail.remediation ? { remediation: avail.remediation } : {}),
    });
  }
  const avail = provider.probe();
  if (!avail.available) {
    throw new SandboxUnavailableError(avail.reason ?? `OS 沙箱（${provider.kind}）不可用`, {
      kind: avail.kind,
      ...(avail.remediation ? { remediation: avail.remediation } : {}),
    });
  }
  return provider.runShell(command, opts);
}
