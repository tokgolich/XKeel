/**
 * verify_cmd 与 worktree.setup 的沙箱化执行器 —— 对应 RFC v1.0 §6.2-3 与 §6.4。
 * 两者都会执行员工改过的代码或脚本（测试、lifecycle scripts），必须与员工处于同等隔离下运行。
 */
import path from 'node:path';

import { sanitizedEnv } from '../git/safe-git.ts';
import { runSandboxedShell, type SandboxRunResult } from './seatbelt.ts';

/** 沙箱内命令可继承的宿主环境变量（其余一律丢弃，MINKGO_* 凭据类变量绝不传入） */
const RUNNER_ENV_ALLOWLIST: readonly string[] = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'USER', 'LOGNAME', 'SHELL'];

export interface RunnerOptions {
  readonly command: string;
  readonly worktree: string;
  readonly homeDir: string;
  /** 宿主环境（默认 process.env），只取白名单字段 */
  readonly hostEnv?: NodeJS.ProcessEnv;
  /** 并行端口隔离（RFC §6.1），同时注入员工与 verify_cmd */
  readonly portBase?: number;
  readonly timeoutMs?: number;
  /** 额外禁读目录，例如 `<company-dir>/.minkgo` */
  readonly extraDeniedReadDirs?: readonly string[];
}

function buildEnv(o: RunnerOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sanitizedEnv(o.hostEnv ?? process.env, RUNNER_ENV_ALLOWLIST))) {
    if (v !== undefined) env[k] = v;
  }
  env.HOME = o.homeDir;
  env.CI = '1';
  if (o.portBase !== undefined) env.MINKGO_PORT_BASE = String(o.portBase);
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
    env: buildEnv(o),
    timeoutMs: o.timeoutMs ?? 10 * 60_000,
  });
}

/** 包管理器缓存目录：setup 下载依赖需要写入 */
export function packageCacheDirs(homeDir: string): string[] {
  return [
    path.join(homeDir, '.npm'),
    path.join(homeDir, '.cache'),
    path.join(homeDir, 'Library', 'pnpm'),
    path.join(homeDir, 'Library', 'Caches'),
    path.join(homeDir, '.yarn'),
  ];
}

/** worktree.setup：允许出站网络下载依赖，可写包管理器缓存，默认 10 分钟超时 */
export function runWorktreeSetup(o: RunnerOptions): Promise<SandboxRunResult> {
  return runSandboxedShell(o.command, {
    policy: {
      worktree: o.worktree,
      homeDir: o.homeDir,
      network: 'all',
      extraWritableDirs: packageCacheDirs(o.homeDir),
      ...(o.extraDeniedReadDirs ? { extraDeniedReadDirs: o.extraDeniedReadDirs } : {}),
    },
    env: buildEnv(o),
    timeoutMs: o.timeoutMs ?? 10 * 60_000,
  });
}
