/**
 * verify_cmd 与 worktree.setup 的跨平台沙箱化执行器 —— 对应 RFC v1.0 §6.2-3 与 §6.4。
 * 两者都会执行员工改过的代码或脚本（测试、lifecycle scripts），必须与员工处于同等 OS 沙箱隔离下运行。
 */
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { runSandboxedShell, sandboxAvailability, type SandboxRunResult } from './provider.ts';

/** 沙箱内命令可继承的宿主环境变量白名单（按大小写不敏感匹配；其余一律丢弃，XKEEL_* 凭据类变量绝不传入） */
export const RUNNER_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TERM',
  'USER',
  'LOGNAME',
  'SHELL',
  // Linux XDG
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  // Windows 系统与运行时必需变量
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
];

export interface RunnerOptions {
  readonly command: string;
  readonly worktree: string;
  readonly homeDir: string;
  /** 宿主环境（默认 process.env），只取白名单字段（大小写不敏感匹配） */
  readonly hostEnv?: NodeJS.ProcessEnv;
  /** 并行端口隔离（RFC §6.1），同时注入员工与 verify_cmd */
  readonly portBase?: number;
  readonly timeoutMs?: number;
  /** 额外禁读目录，例如 `<company-dir>/.xkeel` */
  readonly extraDeniedReadDirs?: readonly string[];
  /** 可选目标平台覆盖（用于跨平台测试） */
  readonly platform?: NodeJS.Platform;
}

/** 按大小写不敏感匹配白名单过滤宿主环境变量，规范化键名为白名单标准大小写（精确大小写优先） */
export function sanitizeRunnerEnv(
  source: NodeJS.ProcessEnv = process.env,
  allowlist: readonly string[] = RUNNER_ENV_ALLOWLIST,
): Record<string, string> {
  const canonicalByLower = new Map<string, string>();
  for (const key of allowlist) {
    canonicalByLower.set(key.toLowerCase(), key);
  }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    const canonical = canonicalByLower.get(k.toLowerCase());
    if (canonical !== undefined && !(canonical in env)) {
      env[canonical] = v;
    }
  }
  for (const key of allowlist) {
    const exact = source[key];
    if (exact !== undefined) {
      env[key] = exact;
    }
  }
  return env;
}

/** 构造传给沙箱内命令的清洗后环境变量 */
export function buildRunnerEnv(o: RunnerOptions): Record<string, string> {
  const env = sanitizeRunnerEnv(o.hostEnv ?? process.env, RUNNER_ENV_ALLOWLIST);
  env.HOME = o.homeDir;
  env.CI = '1';
  if (o.portBase !== undefined) env.XKEEL_PORT_BASE = String(o.portBase);
  return env;
}

/** verify_cmd：仅允许本机回环网络（测试可起本地服务），默认 10 分钟超时（RFC §4.4） */
export function runVerifyCmd(o: RunnerOptions): Promise<SandboxRunResult> {
  return runSandboxedShell(o.command, {
    policy: {
      worktree: o.worktree,
      homeDir: o.homeDir,
      network: 'localhost',
      ...(o.extraDeniedReadDirs ? { extraDeniedReadDirs: o.extraDeniedReadDirs } : {}),
    },
    env: buildRunnerEnv(o),
    timeoutMs: o.timeoutMs ?? 10 * 60_000,
    ...(o.platform ? { platform: o.platform } : {}),
  });
}

/** 包管理器缓存目录（按平台返回）：setup 下载依赖需要写入 */
export function packageCacheDirs(homeDir: string, platform: NodeJS.Platform = process.platform): string[] {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'darwin') {
    return [
      pathMod.join(homeDir, '.npm'),
      pathMod.join(homeDir, '.cache'),
      pathMod.join(homeDir, 'Library', 'pnpm'),
      pathMod.join(homeDir, 'Library', 'Caches'),
      pathMod.join(homeDir, '.yarn'),
    ];
  }
  if (platform === 'win32') {
    return [
      pathMod.join(homeDir, '.npm'),
      pathMod.join(homeDir, '.yarn'),
      pathMod.join(homeDir, 'AppData', 'Local', 'npm-cache'),
      pathMod.join(homeDir, 'AppData', 'Local', 'pnpm'),
      pathMod.join(homeDir, 'AppData', 'Roaming', 'npm-cache'),
    ];
  }
  return [
    pathMod.join(homeDir, '.npm'),
    pathMod.join(homeDir, '.cache'),
    pathMod.join(homeDir, '.local', 'share', 'pnpm'),
    pathMod.join(homeDir, '.yarn'),
  ];
}

/** 在 Linux 实际执行 worktree.setup 前尽力确保包缓存目录存在，以便 bwrap --bind 安全挂载 */
function ensureLinuxCacheDirs(homeDir: string, dirs: readonly string[]): void {
  if (!existsSync(homeDir)) return;
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // 宿主目录不可写时忽略，交由 bwrap 跳过不存在目录
    }
  }
}

/** worktree.setup：允许出站网络下载依赖，可写包管理器缓存，默认 10 分钟超时 */
export function runWorktreeSetup(o: RunnerOptions): Promise<SandboxRunResult> {
  const targetPlatform = o.platform ?? process.platform;
  const cacheDirs = packageCacheDirs(o.homeDir, targetPlatform);
  if (targetPlatform === 'linux' && process.platform === 'linux' && sandboxAvailability('linux').available) {
    ensureLinuxCacheDirs(o.homeDir, cacheDirs);
  }
  return runSandboxedShell(o.command, {
    policy: {
      worktree: o.worktree,
      homeDir: o.homeDir,
      network: 'all',
      extraWritableDirs: cacheDirs,
      ...(o.extraDeniedReadDirs ? { extraDeniedReadDirs: o.extraDeniedReadDirs } : {}),
    },
    env: buildRunnerEnv(o),
    timeoutMs: o.timeoutMs ?? 10 * 60_000,
    ...(o.platform ? { platform: o.platform } : {}),
  });
}
