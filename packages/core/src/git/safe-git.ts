/**
 * Daemon 自身执行 Git 的唯一入口 —— 对应 RFC v1.0 §6.2-2 与 §6.2-5。
 *
 * - 一律带 `-c core.hooksPath=/dev/null`：防止 Daemon 以自身权限执行员工分支里的 `.husky/*` 等钩子；
 * - 使用白名单构造的 env：不继承宿主的 Token / 云厂商密钥；
 * - 禁推只写入**员工 Worktree 级配置**（`extensions.worktreeConfig` + `git config --worktree`），
 *   不影响用户主工作区的 `git push`（直接写 `remote.*.pushurl` 会污染所有 Worktree 共享的仓库配置，已实测）。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const PUSH_DISABLED_URL = 'DISABLED_BY_MINKGO';

/** Git 子进程允许继承的环境变量（其余一律丢弃） */
const GIT_ENV_ALLOWLIST: readonly string[] = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL'];

export function sanitizedEnv(source: NodeJS.ProcessEnv = process.env, allowlist: readonly string[] = GIT_ENV_ALLOWLIST): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowlist) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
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
  const fullArgs = ['-c', 'core.hooksPath=/dev/null', ...args];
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
  for (const remote of stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
    await runGit(['config', '--worktree', `remote.${remote}.pushurl`, PUSH_DISABLED_URL], { cwd: worktreePath });
  }
}

/** 清理前的脏检查（RFC §6.1：永不静默删除含未提交变更的工作区） */
export async function isWorktreeClean(worktreePath: string): Promise<boolean> {
  const { stdout } = await runGit(['status', '--porcelain'], { cwd: worktreePath });
  return stdout.trim() === '';
}
