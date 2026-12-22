/**
 * Daemon 自身执行 Git 的唯一入口 —— 对应 RFC v1.0 §6.2-2 与 §6.2-5（含跨平台 Windows / CRLF 加固）。
 *
 * - 一律带 `-c core.hooksPath=<disabled>`（POSIX 为 `/dev/null`，非 POSIX 为进程专属只读空目录）：
 *   防止 Daemon 以自身权限执行员工分支里的 `.husky/*` 等钩子；
 * - 使用大小写不敏感白名单构造的 env：兼容 Windows `Path` / `SystemRoot` 等系统变量，同时绝不继承宿主 Token / 云密钥；
 * - 子进程强制 `windowsHide: true`，消除 Windows 控制台闪烁；
 * - 禁推只写入**员工 Worktree 级配置**（`extensions.worktreeConfig` + `git config --worktree`），
 *   不影响用户主工作区的 `git push`（直接写 `remote.*.pushurl` 会污染所有 Worktree 共享的仓库配置，已实测）。
 */
import { execFile } from 'node:child_process';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const PUSH_DISABLED_URL = 'DISABLED_BY_XKEEL';

/** Git 子进程允许继承的环境变量（其余一律丢弃，按大小写不敏感匹配以兼容 Windows `Path` 等键名） */
export const GIT_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SHELL',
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

export function sanitizedEnv(source: NodeJS.ProcessEnv = process.env, allowlist: readonly string[] = GIT_ENV_ALLOWLIST): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const sourceEntries = Object.entries(source);
  for (const key of allowlist) {
    const exact = source[key];
    if (exact !== undefined) {
      env[key] = exact;
      continue;
    }
    const lower = key.toLowerCase();
    for (const [srcKey, srcVal] of sourceEntries) {
      if (srcVal !== undefined && srcKey.toLowerCase() === lower) {
        env[key] = srcVal;
        break;
      }
    }
  }
  return env;
}

/** 跨平台按行切分 Git 输出（统一清除 `\r\n` / `\r`，过滤空行且保留有意义的前导空格，如 `status --porcelain`） */
export function splitGitLines(output: string): string[] {
  if (!output) return [];
  return output
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim().length > 0);
}

let cachedEmptyHooksDir: string | null = null;
let exitHookRegistered = false;

function isValidEmptyHooksDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

function createReadOnlyEmptyHooksDir(baseDir: string): string {
  const dir = mkdtempSync(path.join(baseDir, 'xkeel-empty-hooks-'));
  try {
    chmodSync(dir, 0o555);
  } catch {
    // 部分文件系统可能不支持 POSIX 只读模式，空目录本身已可安全禁用 hooks
  }
  return dir;
}

/**
 * 解析用于禁用仓库 Git Hooks 的 `core.hooksPath` 目标路径：
 * - POSIX（macOS / Linux）返回 `/dev/null`；
 * - 非 POSIX（Windows）懒创建并复用进程专属只读空目录（免疫 `/dev/null` 兼容差异与共享目录预占攻击）。
 */
export function resolveDisabledHooksPath(platform: NodeJS.Platform = process.platform, baseDir?: string): string {
  if (platform !== 'win32') return '/dev/null';
  const useCache = baseDir === undefined;
  if (useCache && cachedEmptyHooksDir && isValidEmptyHooksDir(cachedEmptyHooksDir)) {
    return cachedEmptyHooksDir;
  }
  const dir = createReadOnlyEmptyHooksDir(baseDir ?? tmpdir());
  if (useCache) {
    cachedEmptyHooksDir = dir;
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once('exit', () => {
        if (!cachedEmptyHooksDir) return;
        try {
          chmodSync(cachedEmptyHooksDir, 0o700);
        } catch {}
        try {
          rmSync(cachedEmptyHooksDir, { recursive: true, force: true });
        } catch {}
        cachedEmptyHooksDir = null;
      });
    }
  }
  return dir;
}

export interface GitResult {
  readonly stdout: string;
  readonly stderr: string;
}

export class GitError extends Error {
  readonly args: readonly string[];
  readonly stderr: string;
  readonly exitCode: number | null;

  constructor(args: readonly string[], stderr: string, exitCode: number | null) {
    super(`git ${args.join(' ')} 失败（exit ${exitCode ?? 'null'}）：${stderr.trim()}`);
    this.name = 'GitError';
    this.args = args;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

export interface RunGitOptions {
  readonly cwd: string;
  /** 默认 60 秒 */
  readonly timeoutMs?: number;
  /** 额外注入的环境变量（如提交身份），仍不继承宿主全量 env */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export async function runGit(args: readonly string[], options: RunGitOptions): Promise<GitResult> {
  const hooksPath = resolveDisabledHooksPath();
  const fullArgs = ['-c', `core.hooksPath=${hooksPath}`, ...args];
  try {
    const { stdout, stderr } = await execFileAsync('git', fullArgs, {
      cwd: options.cwd,
      env: {
        ...sanitizedEnv(),
        ...options.extraEnv,
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout, stderr };
  } catch (err) {
    const e = err as { stderr?: string; code?: number | string };
    throw new GitError(args, e.stderr ?? String(err), typeof e.code === 'number' ? e.code : null);
  }
}

/**
 * 对指定员工 Worktree 机制性禁推：每个 remote 的 pushurl 只在该 Worktree 级配置中置为失效地址。
 * 副作用：一次性在仓库共享配置中开启 `extensions.worktreeConfig=true`（不改变用户主工作区的推送行为）。
 * 局限：`git push <url>` 直接指定地址可绕过 pushurl，需叠加 RiskPolicyEngine 的 `deny.git_push` 与 §6.4 沙箱联网策略。
 */
export async function disablePushForWorktree(worktreePath: string): Promise<void> {
  await runGit(['config', 'extensions.worktreeConfig', 'true'], { cwd: worktreePath });
  const { stdout } = await runGit(['remote'], { cwd: worktreePath });
  for (const remote of splitGitLines(stdout).map((s) => s.trim()).filter(Boolean)) {
    await runGit(['config', '--worktree', `remote.${remote}.pushurl`, PUSH_DISABLED_URL], { cwd: worktreePath });
  }
}

/** 清理前的脏检查（RFC §6.1：永不静默删除含未提交变更的工作区） */
export async function isWorktreeClean(worktreePath: string): Promise<boolean> {
  const { stdout } = await runGit(['status', '--porcelain'], { cwd: worktreePath });
  return splitGitLines(stdout).length === 0;
}
