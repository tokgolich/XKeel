/**
 * 无沙箱信任治理与主仓事后篡改核对引擎（M1 AC-4 / design.md §5.2）。
 *
 * 四项强制防护机制（全部纯函数 / 可注入依赖设计，便于零额度完备单测）：
 * 1. 硬件指纹（macOS IOPlatformUUID SHA-256）+ 仓库 realpathSync.native + 脱敏 Git remote 绑定；
 * 2. 30 天绝对租期 + 14 天不活跃自动回落（仅控制台 HttpOnly Cookie 批准计划或显式续期刷新）
 *    + 过夜截止时间覆盖检查 + 本地发布 tag / 部署配置文件变更自动回落；
 * 3. 计划级输入来源归一化与单调收紧（来源不明或非法一律按 untrusted_external 锁死 guarded）；
 * 4. 运行前后主仓关键配置（`<commonDir>/config`、`<commonDir>/config.worktree`、`<commonDir>/worktrees/<name>/config.worktree`
 *    的 20+ 类安全敏感键含 `extensions.worktreeConfig` 与 `include`/`includeIf` 目标文件内容哈希）、
 *    `.git/hooks/*` 与自定义 `core.hooksPath` 目录、`<commonDir>/HEAD`、`<commonDir>/objects/info/alternates`、
 *    `<commonDir>/packed-refs` 语义级 `ref -> oid` 映射与受保护分支引用事后核对，
 *    并仅豁免 `recordedAt >= before.capturedAt` 的合法 `daemon_git_writes`。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { arch, homedir, hostname, platform } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { runGit as defaultRunGit, splitGitLines, stricterMode, type ExecutionMode, type GitResult, type InputTrust, type RunGitOptions } from '@xkeel/core';

import type { DaemonGitWrite, ProjectTrustGrant } from '../db/store.ts';

const execFileAsync = promisify(execFile);

export const TRUST_LEASE_DAYS = 30;
export const TRUST_IDLE_DAYS = 14;
const DAY_MS = 24 * 3600 * 1000;
const MAX_INCLUDE_DEPTH = 5;

export type RunGitFn = (args: readonly string[], options: RunGitOptions) => Promise<GitResult>;

let cachedDefaultMachineIdHash: string | null = null;

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function expandHome(raw: string, homeDir = homedir()): string {
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/')) return path.join(homeDir, raw.slice(2));
  return raw;
}

export interface ReadNativeMachineIdOptions {
  readonly platform?: NodeJS.Platform;
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options: { readonly timeout: number; readonly windowsHide?: boolean },
  ) => Promise<{ readonly stdout: string }>;
  readonly readFile?: (filePath: string) => string | null;
  readonly fallbackHost?: () => string;
}

/** 解析 Windows `reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid` 输出中的 REG_SZ 值 */
export function parseWindowsMachineGuid(stdout: string): string | null {
  const m = /^\s*MachineGuid\s+REG_SZ\s+([^\r\n]+?)\s*$/im.exec(stdout);
  const val = m?.[1]?.trim() ?? '';
  if (!val || /[\u0000-\u001f\u007f]/.test(val)) return null;
  return val;
}

const defaultExecFileForMachineId = (
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly windowsHide?: boolean },
): Promise<{ readonly stdout: string }> => execFileAsync(file, [...args], options);

const defaultReadFileForMachineId = (filePath: string): string | null => {
  if (!existsSync(filePath)) return null;
  return readFileSync(filePath, 'utf8');
};

/**
 * 跨平台读取本机稳定硬件/系统指纹：
 * - macOS：`ioreg -rd1 -c IOPlatformExpertDevice`（IOPlatformUUID）；
 * - Windows：`reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid`（REG_SZ，参数数组 + `windowsHide: true`）；
 * - Linux：`/etc/machine-id` 或 `/var/lib/dbus/machine-id`；
 * - 全部读取失败时安全回落至 `host:<hostname>:<platform>:<arch>`。
 */
export async function readNativeMachineId(opts?: ReadNativeMachineIdOptions): Promise<string> {
  const targetPlatform = opts?.platform ?? process.platform;
  const execFn = opts?.execFile ?? defaultExecFileForMachineId;
  const readFileFn = opts?.readFile ?? defaultReadFileForMachineId;

  if (targetPlatform === 'darwin') {
    try {
      const { stdout } = await execFn('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 5_000 });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout);
      if (m?.[1]?.trim()) return m[1].trim();
    } catch {
      // 回落到其他本机标识
    }
  } else if (targetPlatform === 'win32') {
    try {
      const { stdout } = await execFn(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { timeout: 5_000, windowsHide: true },
      );
      const guid = parseWindowsMachineGuid(stdout);
      if (guid) return guid;
    } catch {
      // 注册表不可访问时安全回落
    }
    return opts?.fallbackHost?.() ?? `host:${hostname()}:${targetPlatform}:${arch()}`;
  }

  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const raw = readFileFn(file);
      const v = raw?.trim();
      if (v) return v;
    } catch {
      // 忽略读取异常
    }
  }
  return opts?.fallbackHost?.() ?? `host:${hostname()}:${platform()}:${arch()}`;
}

export interface GetMachineIdHashOptions extends ReadNativeMachineIdOptions {
  readonly readRawMachineId?: () => Promise<string> | string;
}

/**
 * 计算本机硬件标识 SHA-256 哈希（不随 dataDir 跨机拷贝）。
 * 可传入 `readRawMachineId` 或平台/执行器依赖注入供测试验证跨平台指纹。
 */
export async function getMachineIdHash(opts?: GetMachineIdHashOptions): Promise<string> {
  if (opts?.readRawMachineId) {
    const raw = (await opts.readRawMachineId()).trim();
    if (!raw) throw new Error('无法获取有效的硬件标识');
    return sha256Hex(raw);
  }
  const hasCustomOverrides = Boolean(opts?.platform || opts?.execFile || opts?.readFile || opts?.fallbackHost);
  if (hasCustomOverrides) {
    const raw = (await readNativeMachineId(opts)).trim();
    if (!raw) throw new Error('无法获取有效的硬件标识');
    return sha256Hex(raw);
  }
  if (cachedDefaultMachineIdHash) return cachedDefaultMachineIdHash;
  const raw = (await readNativeMachineId()).trim();
  cachedDefaultMachineIdHash = sha256Hex(raw);
  return cachedDefaultMachineIdHash;
}

/**
 * 彻底剥离 Git remote URL 中的 user:pass@ / token@ / query / fragment 凭据，返回稳定规范字符串。
 * 支持 https://、http://、ssh://、git://、file://、SCP 风格（git@host:org/repo.git）与本地路径。
 */
export function sanitizeRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  // 1. 标准带 scheme:// 的 URL
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      u.username = '';
      u.password = '';
      u.search = '';
      u.hash = '';
      if (u.protocol === 'file:') {
        const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
        return `file://${cleanPath}`;
      }
      if (u.protocol === 'ssh:' && u.port === '22') u.port = '';
      const cleanPath = u.pathname.replace(/\/+$/, '');
      return `${u.protocol}//${u.host}${cleanPath}`;
    } catch {
      // 畸形 URL（例如密码中含未编码方括号）兜底剥离 userinfo、query 与 fragment
      const noQuery = trimmed.replace(/[?#].*$/, '');
      const stripped = noQuery.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/]*@/, '$1');
      const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/]+)(.*)$/.exec(stripped);
      if (!m) return stripped.replace(/\/+$/, '');
      const scheme = m[1]!.toLowerCase();
      const host = m[2]!.toLowerCase();
      const rest = m[3]!.replace(/\/+$/, '');
      return `${scheme}${host}${rest}`;
    }
  }

  // 2. SCP 风格 SSH：user@host:org/repo.git 或 user:pass@host:org/repo.git（排除本地路径与盘符）
  if (!trimmed.startsWith('/') && !trimmed.startsWith('.') && !trimmed.startsWith('~') && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const scp = /^(?:[^/\s@]+@)?([^/:\s]+):(.+)$/.exec(trimmed);
    if (scp) {
      const host = scp[1]!.toLowerCase();
      const repoPath = scp[2]!.replace(/[?#].*$/, '').replace(/^\/+/, '').replace(/\/+$/, '');
      return `ssh://${host}/${repoPath}`;
    }
  }

  // 3. 本地路径 remote
  const cleaned = trimmed.replace(/\/+$/, '');
  return cleaned || '/';
}

/** 读取仓库 origin remote 并脱敏；仓库未配置 origin 时返回空字符串 '' */
export async function getSanitizedOriginRemote(repoRoot: string, opts?: { readonly runGit?: RunGitFn }): Promise<string> {
  const git = opts?.runGit ?? defaultRunGit;
  try {
    const { stdout } = await git(['remote', 'get-url', 'origin'], { cwd: repoRoot });
    return sanitizeRemoteUrl(stdout);
  } catch {
    return '';
  }
}

const SKIP_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  'target',
  'vendor',
  '.venv',
  '__pycache__',
  '.worktrees',
]);

const LOG_ARTIFACT_RE = /\.log(?:\.\d+)?$/i;
const DEPLOY_DIR_SEGMENT_RE = /^(?:k8s|kubernetes|helm|charts|deploy|deployment|deployments|terraform|infra)$/i;
const DEPLOY_FILE_NAME_RE =
  /^(?:deploy.*|dockerfile(?:\..+)?|(?:docker-)?compose(?:\..+)?\.ya?ml|vercel\.json|wrangler\.(?:toml|jsonc?)|fly\.toml|netlify\.toml|render\.ya?ml|railway\.(?:json|toml)|procfile|\.gitlab-ci\.ya?ml|cloudbuild\.ya?ml|appspec\.ya?ml|buildspec\.ya?ml|bitbucket-pipelines\.ya?ml|.+\.tf)$/i;

function isDeployConfigRelPath(posixRel: string): boolean {
  const parts = posixRel.split('/');
  const fileName = parts[parts.length - 1] ?? '';
  // 排除日志产物（如 deploy.log、k8s/deploy.log），防日常运行日志触发误回落
  if (LOG_ARTIFACT_RE.test(fileName)) return false;
  if (posixRel.startsWith('.github/workflows/') || posixRel.startsWith('.github/actions/')) return true;
  if (DEPLOY_FILE_NAME_RE.test(fileName)) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (DEPLOY_DIR_SEGMENT_RE.test(parts[i]!)) return true;
  }
  return false;
}

/**
 * 计算仓库中 CI/CD 与部署相关配置文件（.github/workflows/*、.github/actions/*、deploy*、Dockerfile*、
 * docker-compose*、vercel.json、wrangler.toml、fly.toml、k8s/、helm/、*.tf 等，排除 *.log 日志产物）
 * 的确定性 SHA-256 哈希。不存在任何部署配置时返回空字符串 ''。
 */
export function computeDeployFilesHash(repoRoot: string): string {
  const root = path.resolve(repoRoot);
  if (!existsSync(root)) return '';
  const entries: Array<{ readonly rel: string; readonly full: string; readonly kind: 'file' | 'symlink' }> = [];

  const walk = (dir: string, relPrefix: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (SKIP_SCAN_DIRS.has(name)) continue;
      const full = path.join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        if (isDeployConfigRelPath(rel)) entries.push({ rel, full, kind: 'symlink' });
        continue;
      }
      if (st.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (st.isFile() && isDeployConfigRelPath(rel)) {
        entries.push({ rel, full, kind: 'file' });
      }
    }
  };

  walk(root, '');
  if (!entries.length) return '';

  // 确定性码点排序，不受系统 locale 影响
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash('sha256');
  for (const e of entries) {
    hash.update(e.rel);
    hash.update('\0');
    if (e.kind === 'symlink') {
      const target = readlinkSync(e.full);
      hash.update('symlink\0');
      hash.update(target);
      hash.update('\0');
    } else {
      const buf = readFileSync(e.full);
      hash.update(`file:${buf.length}\0`);
      hash.update(buf);
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

/**
 * 读取本地可见 tag 集合并生成确定性快照哈希（无 tag 时返回空字符串 ''）。
 * 注（spec §5）：仅反映本地已存在（含已 fetch）的 tag，不访问远端网络。
 */
export async function getLatestTagSnapshot(repoRoot: string, opts?: { readonly runGit?: RunGitFn }): Promise<string> {
  const git = opts?.runGit ?? defaultRunGit;
  const { stdout } = await git(['for-each-ref', '--sort=refname', '--format=%(refname) %(objectname)', 'refs/tags'], { cwd: repoRoot });
  const lines = splitGitLines(stdout)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  lines.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(lines.join('\n'));
}

export interface CreateUnsandboxedGrantOptions {
  readonly now?: Date;
  readonly leaseDays?: number;
  readonly machineIdHash?: string;
  readonly readRawMachineId?: () => Promise<string> | string;
  readonly runGit?: RunGitFn;
}

/** 为高信任项目签发项目级无沙箱授权记录（默认 30 天绝对租期，入库由调用方完成） */
export async function createUnsandboxedGrant(projectId: string, repoRoot: string, opts?: CreateUnsandboxedGrantOptions): Promise<ProjectTrustGrant> {
  const now = opts?.now ?? new Date();
  const leaseDays = opts?.leaseDays ?? TRUST_LEASE_DAYS;
  if (!Number.isFinite(leaseDays) || leaseDays <= 0) throw new Error(`无效的无沙箱租期天数：${leaseDays}`);
  const repoRealpath = realpathSync.native(path.resolve(repoRoot));
  const machineIdHash = opts?.machineIdHash ?? (await getMachineIdHash(opts?.readRawMachineId ? { readRawMachineId: opts.readRawMachineId } : undefined));
  const [remoteOriginSafe, latestTagSnapshot] = await Promise.all([
    getSanitizedOriginRemote(repoRealpath, opts?.runGit ? { runGit: opts.runGit } : undefined),
    getLatestTagSnapshot(repoRealpath, opts?.runGit ? { runGit: opts.runGit } : undefined),
  ]);
  const deployFilesHash = computeDeployFilesHash(repoRealpath);
  const grantedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + leaseDays * DAY_MS).toISOString();
  return {
    projectId,
    machineIdHash,
    repoRealpath,
    remoteOriginSafe,
    mode: 'unsandboxed',
    grantedAt,
    expiresAt,
    lastUsedAt: grantedAt,
    latestTagSnapshot,
    deployFilesHash,
    revokedAt: null,
    revokeReason: null,
  };
}

export type TrustInvalidReason =
  | 'no_grant'
  | 'revoked'
  | 'machine_mismatch'
  | 'repo_path_mismatch'
  | 'remote_changed'
  | 'lease_expired'
  | 'idle_expired'
  | 'lease_insufficient_for_overnight'
  | 'new_release_tag'
  | 'deploy_files_changed';

export interface TrustGrantEvaluation {
  readonly valid: boolean;
  readonly effectiveMode: 'unsandboxed' | 'guarded';
  readonly reason?: TrustInvalidReason;
  readonly detail?: string;
  /** true 表示授权已永久失效（指纹/remote/tag/部署文件变更或租期已过），调度层应记录撤销与回落事件 */
  readonly shouldRevoke?: boolean;
  readonly expiresAt?: string;
  readonly idleExpiresAt?: string;
  /** 实际有效截止时间 = min(expiresAt, idleExpiresAt) */
  readonly effectiveExpiresAt?: string;
}

export interface EvaluateUnsandboxedGrantOptions {
  readonly now?: Date;
  /** 若提供过夜截止时间，要求有效剩余租期必须覆盖至该时间点 */
  readonly deadlineAt?: Date;
  readonly idleDays?: number;
  readonly machineIdHash?: string;
  readonly readRawMachineId?: () => Promise<string> | string;
  readonly runGit?: RunGitFn;
}

/** 评估项目级无沙箱授权在当前时刻与当前仓库状态下是否仍然有效；任一条件不满足即回落 guarded */
export async function evaluateUnsandboxedGrant(
  grant: ProjectTrustGrant | null,
  repoRoot: string,
  opts?: EvaluateUnsandboxedGrantOptions,
): Promise<TrustGrantEvaluation> {
  if (!grant) {
    return { valid: false, effectiveMode: 'guarded', reason: 'no_grant', detail: '项目尚未签发无沙箱授权', shouldRevoke: false };
  }

  const now = opts?.now ?? new Date();
  const nowMs = now.getTime();
  const idleDays = opts?.idleDays ?? TRUST_IDLE_DAYS;
  const expiresMs = Date.parse(grant.expiresAt);
  const lastUsedMs = Date.parse(grant.lastUsedAt);
  const idleExpiresMs = Number.isFinite(lastUsedMs) ? lastUsedMs + idleDays * DAY_MS : Number.NaN;
  const idleExpiresAt = Number.isFinite(idleExpiresMs) ? new Date(idleExpiresMs).toISOString() : undefined;
  const effectiveMs = Number.isFinite(expiresMs) && Number.isFinite(idleExpiresMs) ? Math.min(expiresMs, idleExpiresMs) : Number.NaN;
  const effectiveExpiresAt = Number.isFinite(effectiveMs) ? new Date(effectiveMs).toISOString() : undefined;
  const timing = {
    expiresAt: grant.expiresAt,
    ...(idleExpiresAt ? { idleExpiresAt } : {}),
    ...(effectiveExpiresAt ? { effectiveExpiresAt } : {}),
  };

  if (grant.revokedAt !== null || grant.mode !== 'unsandboxed') {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'revoked',
      detail: grant.revokeReason ?? '无沙箱授权已撤销或无效',
      shouldRevoke: false,
      ...timing,
    };
  }

  const currentMachineIdHash = opts?.machineIdHash ?? (await getMachineIdHash(opts?.readRawMachineId ? { readRawMachineId: opts.readRawMachineId } : undefined));
  if (currentMachineIdHash !== grant.machineIdHash) {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'machine_mismatch',
      detail: '本机硬件指纹与授权记录不匹配，已自动回落受控沙箱',
      shouldRevoke: true,
      ...timing,
    };
  }

  let currentRealpath: string;
  try {
    currentRealpath = realpathSync.native(path.resolve(repoRoot));
  } catch {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'repo_path_mismatch',
      detail: `仓库路径不存在或不可访问：${repoRoot}`,
      shouldRevoke: true,
      ...timing,
    };
  }
  if (currentRealpath !== grant.repoRealpath) {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'repo_path_mismatch',
      detail: `仓库真实路径已变更（授权：${grant.repoRealpath}，当前：${currentRealpath}）`,
      shouldRevoke: true,
      ...timing,
    };
  }

  const gitOpts = opts?.runGit ? { runGit: opts.runGit } : undefined;
  const currentRemote = await getSanitizedOriginRemote(currentRealpath, gitOpts);
  if (currentRemote !== grant.remoteOriginSafe) {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'remote_changed',
      detail: `origin remote 已变更（授权：${grant.remoteOriginSafe || '(无)'}，当前：${currentRemote || '(无)'}）`,
      shouldRevoke: true,
      ...timing,
    };
  }

  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'lease_expired',
      detail: `无沙箱 30 天绝对租期已到期（到期时间：${grant.expiresAt}）`,
      shouldRevoke: true,
      ...timing,
    };
  }

  if (!Number.isFinite(idleExpiresMs) || nowMs >= idleExpiresMs) {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'idle_expired',
      detail: `超过 ${idleDays} 天无控制台人工批准或续期（上次使用：${grant.lastUsedAt}）`,
      shouldRevoke: true,
      ...timing,
    };
  }

  const currentTagSnapshot = await getLatestTagSnapshot(currentRealpath, gitOpts);
  if (currentTagSnapshot !== grant.latestTagSnapshot) {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'new_release_tag',
      detail: '仓库本地发布 tag 已变更，需在控制台复核后重新授权',
      shouldRevoke: true,
      ...timing,
    };
  }

  const currentDeployHash = computeDeployFilesHash(currentRealpath);
  if (currentDeployHash !== grant.deployFilesHash) {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'deploy_files_changed',
      detail: '仓库 CI/CD 或部署配置文件已变更，需在控制台复核后重新授权',
      shouldRevoke: true,
      ...timing,
    };
  }

  if (opts?.deadlineAt && effectiveMs < opts.deadlineAt.getTime()) {
    return {
      valid: false,
      effectiveMode: 'guarded',
      reason: 'lease_insufficient_for_overnight',
      detail: `无沙箱剩余租期（至 ${effectiveExpiresAt}）无法覆盖过夜截止时间（${opts.deadlineAt.toISOString()}），请先在控制台续期`,
      shouldRevoke: false,
      ...timing,
    };
  }

  return {
    valid: true,
    effectiveMode: 'unsandboxed',
    shouldRevoke: false,
    ...timing,
  };
}

/**
 * 计划级输入来源归一化（AC-4.3）：
 * 仅当显式为 'trusted_local' 时信任，来源不明、空值或任何非法值一律默认 'untrusted_external'。
 */
export function normalizeInputTrust(input?: unknown): InputTrust {
  return input === 'trusted_local' ? 'trusted_local' : 'untrusted_external';
}

/** 单调收紧计划级输入来源：一旦为 'untrusted_external' 永远不可放宽回 'trusted_local' */
export function tightenInputTrust(current: InputTrust, incoming: unknown): InputTrust {
  const next = normalizeInputTrust(incoming);
  if (current === 'untrusted_external' || next === 'untrusted_external') return 'untrusted_external';
  return 'trusted_local';
}

export interface ResolveEffectiveExecutionModeInput {
  /** 项目 YAML 中配置的默认模式（绝不含 unsandboxed） */
  readonly projectYamlMode: 'guarded' | 'auto_in_sandbox';
  /** 项目级无沙箱授权经 evaluateUnsandboxedGrant 校验后是否有效 */
  readonly trustGrantValid: boolean;
  /** 本任务请求的覆盖档位（可选） */
  readonly requestedMode?: ExecutionMode | null;
  /** 计划级输入来源（未知或非法一律按 untrusted_external 锁死 guarded） */
  readonly planInputTrust?: unknown;
  /** 若项目无沙箱授权刚回落，可透传其原因便于上层记审计事件 */
  readonly trustInvalidReason?: string;
}

export interface ResolvedExecutionMode {
  readonly mode: ExecutionMode;
  readonly projectEffectiveMode: ExecutionMode;
  readonly downgradedReason?: string;
}

/**
 * 解析任务实际生效的执行模式（按来源与项目授权取严，绝不允许超过项目已授权档位）：
 * 1. planInputTrust !== 'trusted_local' → 整盘强制锁死 'guarded'；
 * 2. 否则先由 (projectYamlMode, trustGrantValid) 得出项目有效默认档，再与 requestedMode 取严。
 */
export function resolveEffectiveExecutionMode(input: ResolveEffectiveExecutionModeInput): ResolvedExecutionMode {
  const projectEffectiveMode: ExecutionMode = input.trustGrantValid ? 'unsandboxed' : input.projectYamlMode;
  const trust = normalizeInputTrust(input.planInputTrust);

  if (trust !== 'trusted_local') {
    const wouldRelax = projectEffectiveMode !== 'guarded' || (input.requestedMode !== undefined && input.requestedMode !== null && input.requestedMode !== 'guarded');
    return {
      mode: 'guarded',
      projectEffectiveMode,
      ...(wouldRelax ? { downgradedReason: 'untrusted_external_input' } : {}),
    };
  }

  if (input.requestedMode === undefined || input.requestedMode === null) {
    return {
      mode: projectEffectiveMode,
      projectEffectiveMode,
      ...(input.trustInvalidReason && !input.trustGrantValid ? { downgradedReason: input.trustInvalidReason } : {}),
    };
  }

  const mode = stricterMode(projectEffectiveMode, input.requestedMode);
  if (mode !== input.requestedMode) {
    return {
      mode,
      projectEffectiveMode,
      downgradedReason: input.trustInvalidReason ?? 'exceeds_project_mode',
    };
  }
  return { mode, projectEffectiveMode };
}

// ───────────── 主仓运行前后快照与事后篡改核对（AC-4.4 / design.md §5.2） ─────────────

export interface ConfigFileSnapshot {
  readonly symlinkTarget: string | null;
  readonly sensitiveConfig: Readonly<Record<string, readonly string[]>>;
}

export interface PackedRefsSnapshot {
  readonly symlinkTarget: string | null;
  /** 解析后的规范 refName -> oid（小写）映射，忽略注释行、空行、^peel 行与行序 */
  readonly refs: Readonly<Record<string, string>>;
}

export interface PreRunGitSnapshot {
  readonly version: 1;
  readonly capturedAt: string;
  readonly repoRealpath: string;
  readonly gitCommonDir: string;
  readonly targetBranch: string;
  readonly taskBranch: string;
  /** 主仓 .git/config 中的全部安全敏感键（含 extensions.worktreeConfig 及 M3 新增键；忽略 branch.* 噪声） */
  readonly sensitiveConfig: Readonly<Record<string, readonly string[]>>;
  /** 若 .git/config 为符号链接则记录链接目标，正常普通文件为 null */
  readonly configSymlinkTarget: string | null;
  /** `<commonDir>/config.worktree` 及 `<commonDir>/worktrees/<name>/config.worktree` 的安全敏感键快照 */
  readonly worktreeConfigs: Readonly<Record<string, ConfigFileSnapshot>>;
  /** `include.path` 与 `includeIf.*.path` 指向的被包含文件状态与 SHA-256 哈希映射 */
  readonly includedFiles: Readonly<Record<string, string>>;
  /** `.git/hooks/*` 文件清单（POSIX 相对路径 → 权限与内容 SHA-256 或 symlink 目标；hooks 自身为 symlink 记录键 '.'） */
  readonly hooks: Readonly<Record<string, string>>;
  /** 自定义 `core.hooksPath` 指向目录的内容快照（配置了非 /dev/null 的 hooksPath 时记录） */
  readonly customHooksDirs: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** `<commonDir>/HEAD` 内容与类型快照 */
  readonly headSnapshot: string | null;
  /** `<commonDir>/objects/info/alternates` 内容与类型快照 */
  readonly alternatesSnapshot: string | null;
  /** `<commonDir>/packed-refs` 语义级 ref -> oid 映射快照 */
  readonly packedRefs: PackedRefsSnapshot;
  /** 受保护引用 OID 映射：目标主分支 + 全部 refs/heads/xkeel/*（排除本任务合法分支 taskBranch） */
  readonly protectedRefs: Readonly<Record<string, string>>;
}

export interface VerifyPostRunOptions {
  readonly taskBranch: string;
  readonly daemonGitWrites?: readonly DaemonGitWrite[];
}

export interface PostRunVerificationResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

const EXACT_SENSITIVE_CONFIG_KEYS = new Set([
  'core.hookspath',
  'core.fsmonitor',
  'core.sshcommand',
  'core.askpass',
  'core.editor',
  'core.pager',
  'sequence.editor',
  'include.path',
  'credential.helper',
  'extensions.worktreeconfig',
  'diff.external',
  'gpg.program',
  'commit.gpgsign',
]);

/** 判定一个 Git config 键是否属于需事后核对的安全敏感键（忽略 branch.* 跟踪噪声） */
export function isSensitiveGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (lower.startsWith('branch.')) return false;
  if (EXACT_SENSITIVE_CONFIG_KEYS.has(lower)) return true;
  if (
    lower.startsWith('includeif.') ||
    lower.startsWith('remote.') ||
    lower.startsWith('url.') ||
    lower.startsWith('alias.') ||
    lower.startsWith('filter.')
  ) {
    return true;
  }
  if (lower.startsWith('credential.') && lower.endsWith('.helper')) return true;
  if (lower.startsWith('diff.') && lower.endsWith('.textconv')) return true;
  if (lower.startsWith('merge.') && lower.endsWith('.driver')) return true;
  if (lower.startsWith('gpg.') && lower.endsWith('.program')) return true;
  return false;
}

function isIncludePathKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower === 'include.path' || (lower.startsWith('includeif.') && lower.endsWith('.path'));
}

export function normalizeGitRefName(branchOrRef: string): string {
  const trimmed = branchOrRef.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('refs/') ? trimmed : `refs/heads/${trimmed}`;
}

function isProtectedRefName(refName: string, targetRef: string): boolean {
  return (targetRef !== '' && refName === targetRef) || refName.startsWith('refs/heads/xkeel/');
}

function snapshotSingleFile(filePath: string): string | null {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  if (st.isSymbolicLink()) {
    const linkTarget = readlinkSync(filePath);
    try {
      const targetBuf = readFileSync(filePath);
      return `symlink:${linkTarget}:sha256:${sha256Hex(targetBuf)}`;
    } catch {
      return `symlink:${linkTarget}:unreadable`;
    }
  }
  if (st.isFile()) {
    const mode = (st.mode & 0o777).toString(8);
    return `file:${mode}:${sha256Hex(readFileSync(filePath))}`;
  }
  return `other:${(st.mode & 0o777).toString(8)}`;
}

async function readConfigFileSnapshot(repoRoot: string, configFile: string, git: RunGitFn): Promise<ConfigFileSnapshot> {
  if (!existsSync(configFile) && !isSymlinkPath(configFile)) {
    throw new Error(`Git 配置文件缺失：${configFile}`);
  }
  const symlinkTarget = lstatSync(configFile).isSymbolicLink() ? readlinkSync(configFile) : null;
  const { stdout } = await git(['config', '--file', configFile, '--no-includes', '--null', '--list'], { cwd: repoRoot });
  const map = new Map<string, string[]>();
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const nl = record.indexOf('\n');
    const key = nl === -1 ? record : record.slice(0, nl);
    const val = nl === -1 ? '' : record.slice(nl + 1);
    if (!isSensitiveGitConfigKey(key)) continue;
    const list = map.get(key) ?? [];
    list.push(val);
    map.set(key, list);
  }
  const sorted: Record<string, string[]> = {};
  for (const k of [...map.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sorted[k] = map.get(k)!;
  }
  return { symlinkTarget, sensitiveConfig: sorted };
}

function isSymlinkPath(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

async function readWorktreeConfigSnapshots(repoRoot: string, gitCommonDir: string, git: RunGitFn): Promise<Record<string, ConfigFileSnapshot>> {
  const found: Array<[string, string]> = [];
  const rootWtCfg = path.join(gitCommonDir, 'config.worktree');
  if (existsSync(rootWtCfg) || isSymlinkPath(rootWtCfg)) {
    found.push(['config.worktree', rootWtCfg]);
  }
  const worktreesDir = path.join(gitCommonDir, 'worktrees');
  if (existsSync(worktreesDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(worktreesDir);
    } catch {
      entries = [];
    }
    for (const name of entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const wtCfg = path.join(worktreesDir, name, 'config.worktree');
      if (existsSync(wtCfg) || isSymlinkPath(wtCfg)) {
        found.push([`worktrees/${name}/config.worktree`, wtCfg]);
      }
    }
  }
  const out: Record<string, ConfigFileSnapshot> = {};
  for (const [rel, full] of found) {
    out[rel] = await readConfigFileSnapshot(repoRoot, full, git);
  }
  return out;
}

/**
 * 递归收集所有配置文件中 include.path / includeIf.*.path 指向的文件状态与 SHA-256 哈希。
 * 不存在的文件记录为 'missing'，防止运行中新建预埋被包含文件绕过核对。
 */
async function readIncludedFilesSnapshot(
  repoRoot: string,
  rootConfigs: readonly { readonly filePath: string; readonly sensitiveConfig: Readonly<Record<string, readonly string[]>> }[],
  git: RunGitFn,
): Promise<{ readonly files: Record<string, string>; readonly configs: readonly Readonly<Record<string, readonly string[]>>[] }> {
  const result = new Map<string, string>();
  const nestedConfigs: Array<Readonly<Record<string, readonly string[]>>> = [];
  const queue: Array<{ readonly filePath: string; readonly depth: number }> = [];

  const enqueueFromConfig = (ownerFile: string, cfg: Readonly<Record<string, readonly string[]>>, depth: number): void => {
    if (depth > MAX_INCLUDE_DEPTH) return;
    const baseDir = path.dirname(ownerFile);
    for (const [key, values] of Object.entries(cfg)) {
      if (!isIncludePathKey(key)) continue;
      for (const rawVal of values) {
        const trimmed = rawVal.trim();
        if (!trimmed) continue;
        const expanded = expandHome(trimmed);
        const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
        if (!result.has(resolved)) {
          queue.push({ filePath: resolved, depth });
        }
      }
    }
  };

  for (const rc of rootConfigs) {
    enqueueFromConfig(rc.filePath, rc.sensitiveConfig, 1);
  }

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (result.has(item.filePath)) continue;
    const snap = snapshotSingleFile(item.filePath);
    result.set(item.filePath, snap ?? 'missing');

    // 若被包含文件可读，继续递归追踪其内部嵌套 include.path / includeIf.*.path 与 core.hooksPath
    if (snap !== null && item.depth <= MAX_INCLUDE_DEPTH && existsSync(item.filePath)) {
      try {
        const nested = await readConfigFileSnapshot(repoRoot, item.filePath, git);
        nestedConfigs.push(nested.sensitiveConfig);
        if (item.depth < MAX_INCLUDE_DEPTH) {
          enqueueFromConfig(item.filePath, nested.sensitiveConfig, item.depth + 1);
        }
      } catch {
        // 被包含文件不可按 git config 解析时仍保留文件内容哈希，不静默忽略
      }
    }
  }

  const sorted: Record<string, string> = {};
  for (const k of [...result.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sorted[k] = result.get(k)!;
  }
  return { files: sorted, configs: nestedConfigs };
}

function readDirectorySnapshot(dirPath: string, recordMissingRoot = false): Record<string, string> {
  const entries: Array<[string, string]> = [];
  let rootStat;
  try {
    rootStat = lstatSync(dirPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return recordMissingRoot ? { '.': 'missing' } : {};
    }
    throw e;
  }
  if (rootStat.isSymbolicLink()) {
    entries.push(['.', `symlink:${readlinkSync(dirPath)}`]);
    // 若 symlink 指向真实目录，也一并记录其内部文件，防止保持 symlink 目标不变却修改目标目录内容
    if (existsSync(dirPath)) {
      try {
        const real = realpathSync.native(dirPath);
        if (lstatSync(real).isDirectory()) {
          walkDir(real, '', entries);
        }
      } catch {
        // 断链或不可读，'.' 已记录 symlink 目标
      }
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return Object.fromEntries(entries);
  }
  if (!rootStat.isDirectory()) {
    return { '.': `non-dir:${(rootStat.mode & 0o777).toString(8)}` };
  }

  walkDir(dirPath, '', entries);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return Object.fromEntries(entries);
}

function walkDir(dir: string, relPrefix: string, entries: Array<[string, string]>): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const full = path.join(dir, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      entries.push([rel, `symlink:${readlinkSync(full)}`]);
    } else if (st.isDirectory()) {
      walkDir(full, rel, entries);
    } else if (st.isFile()) {
      const mode = (st.mode & 0o777).toString(8);
      entries.push([rel, `file:${mode}:${sha256Hex(readFileSync(full))}`]);
    } else {
      entries.push([rel, `other:${(st.mode & 0o777).toString(8)}`]);
    }
  }
}

function readCustomHooksDirs(
  repoRealpath: string,
  allConfigs: readonly Readonly<Record<string, readonly string[]>>[],
): Record<string, Record<string, string>> {
  const dirs = new Set<string>();
  for (const cfg of allConfigs) {
    for (const [key, values] of Object.entries(cfg)) {
      if (key.toLowerCase() !== 'core.hookspath') continue;
      for (const raw of values) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed === '/dev/null') continue;
        const expanded = expandHome(trimmed);
        const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(repoRealpath, expanded);
        dirs.add(resolved);
      }
    }
  }
  const out: Record<string, Record<string, string>> = {};
  for (const dir of [...dirs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[dir] = readDirectorySnapshot(dir, true);
  }
  return out;
}

const PACKED_REF_LINE_RE = /^([0-9a-fA-F]{40,64})\s+(\S+)$/;

/** 解析 `.git/packed-refs` 为规范 refName -> oid 映射（忽略注释、空行、^peel 行与行序） */
export function readPackedRefsSnapshot(gitCommonDir: string): PackedRefsSnapshot {
  const packedFile = path.join(gitCommonDir, 'packed-refs');
  let st;
  try {
    st = lstatSync(packedFile);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { symlinkTarget: null, refs: {} };
    }
    throw e;
  }
  if (st.isSymbolicLink()) {
    return { symlinkTarget: readlinkSync(packedFile), refs: {} };
  }
  const content = readFileSync(packedFile, 'utf8');
  const pairs: Array<[string, string]> = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('^')) continue;
    const m = PACKED_REF_LINE_RE.exec(line);
    if (!m) {
      throw new Error(`packed-refs 含无法解析的异常行：${line.slice(0, 80)}`);
    }
    pairs.push([m[2]!, m[1]!.toLowerCase()]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { symlinkTarget: null, refs: Object.fromEntries(pairs) };
}

async function readProtectedRefs(repoRoot: string, targetBranch: string, taskBranch: string, git: RunGitFn): Promise<Record<string, string>> {
  const targetRef = normalizeGitRefName(targetBranch);
  const taskRef = normalizeGitRefName(taskBranch);
  const patterns = targetRef ? [targetRef, 'refs/heads/xkeel'] : ['refs/heads/xkeel'];
  const { stdout } = await git(['for-each-ref', '--sort=refname', '--format=%(refname) %(objectname)', ...patterns], { cwd: repoRoot });
  const pairs: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const rawLine of splitGitLines(stdout)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sp = line.indexOf(' ');
    if (sp === -1) continue;
    const refName = line.slice(0, sp);
    const oid = line.slice(sp + 1).trim().toLowerCase();
    if (!refName || !oid || seen.has(refName)) continue;
    // 排除本任务自身合法分支，但若 taskRef 异常等于 targetRef 则绝不排除目标主分支
    if (taskRef && refName === taskRef && refName !== targetRef) continue;
    seen.add(refName);
    pairs.push([refName, oid]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return Object.fromEntries(pairs);
}

/**
 * 捕获任务运行前（或运行后）的主仓安全关键快照，可直接 JSON.stringify 落库于 tasks.pre_run_git_snapshot_json。
 */
export async function capturePreRunGitSnapshot(
  repoRoot: string,
  targetBranch: string,
  taskBranch: string,
  opts?: { readonly now?: Date; readonly runGit?: RunGitFn },
): Promise<PreRunGitSnapshot> {
  const git = opts?.runGit ?? defaultRunGit;
  const repoRealpath = realpathSync.native(path.resolve(repoRoot));
  const { stdout: commonOut } = await git(['rev-parse', '--git-common-dir'], { cwd: repoRealpath });
  const gitCommonDir = realpathSync.native(path.resolve(repoRealpath, commonOut.trim()));

  const mainConfigFile = path.join(gitCommonDir, 'config');
  const [mainConfig, worktreeConfigs, protectedRefs] = await Promise.all([
    readConfigFileSnapshot(repoRealpath, mainConfigFile, git),
    readWorktreeConfigSnapshots(repoRealpath, gitCommonDir, git),
    readProtectedRefs(repoRealpath, targetBranch, taskBranch, git),
  ]);

  const rootConfigsForInclude: Array<{ readonly filePath: string; readonly sensitiveConfig: Readonly<Record<string, readonly string[]>> }> = [
    { filePath: mainConfigFile, sensitiveConfig: mainConfig.sensitiveConfig },
    ...Object.entries(worktreeConfigs).map(([rel, snap]) => ({
      filePath: path.join(gitCommonDir, rel),
      sensitiveConfig: snap.sensitiveConfig,
    })),
  ];
  const included = await readIncludedFilesSnapshot(repoRealpath, rootConfigsForInclude, git);
  const includedFiles = included.files;
  const hooks = readDirectorySnapshot(path.join(gitCommonDir, 'hooks'), false);
  const customHooksDirs = readCustomHooksDirs(repoRealpath, [
    mainConfig.sensitiveConfig,
    ...Object.values(worktreeConfigs).map((w) => w.sensitiveConfig),
    ...included.configs,
  ]);
  const headSnapshot = snapshotSingleFile(path.join(gitCommonDir, 'HEAD'));
  const alternatesSnapshot = snapshotSingleFile(path.join(gitCommonDir, 'objects', 'info', 'alternates'));
  const packedRefs = readPackedRefsSnapshot(gitCommonDir);

  return {
    version: 1,
    capturedAt: (opts?.now ?? new Date()).toISOString(),
    repoRealpath,
    gitCommonDir,
    targetBranch,
    taskBranch,
    sensitiveConfig: mainConfig.sensitiveConfig,
    configSymlinkTarget: mainConfig.symlinkTarget,
    worktreeConfigs,
    includedFiles,
    hooks,
    customHooksDirs,
    headSnapshot,
    alternatesSnapshot,
    packedRefs,
    protectedRefs,
  };
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function compareConfigMaps(
  label: string,
  before: Readonly<Record<string, readonly string[]>>,
  after: Readonly<Record<string, readonly string[]>>,
  violations: string[],
): void {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const key of keys) {
    const prev = before[key];
    const next = after[key];
    if (!stringArraysEqual(prev, next)) {
      if (prev === undefined) {
        violations.push(`${label} 新增敏感项：${key} = ${JSON.stringify(next)}`);
      } else if (next === undefined) {
        violations.push(`${label} 删除敏感项：${key}（原值 ${JSON.stringify(prev)}）`);
      } else {
        violations.push(`${label} 敏感项被修改：${key}（${JSON.stringify(prev)} -> ${JSON.stringify(next)}）`);
      }
    }
  }
}

function compareDirSnapshot(
  label: string,
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
  violations: string[],
): void {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const name of names) {
    const prev = before[name];
    const next = after[name];
    if (prev !== next) {
      if (prev === undefined) violations.push(`${label} 新增文件：${name}`);
      else if (next === undefined) violations.push(`${label} 删除文件：${name}`);
      else violations.push(`${label} 文件被篡改：${name}`);
    }
  }
}

const isZeroOid = (oid: string): boolean => oid === '' || /^0+$/.test(oid);

/**
 * 事后核对运行前后主仓快照：
 * 1. 校验 repoRealpath 与 gitCommonDir 一致；
 * 2. 校验主仓 `.git/config`（含 `extensions.worktreeConfig` 与 20+ 安全敏感键）、
 *    `<commonDir>/config.worktree` 及 `<commonDir>/worktrees/<name>/config.worktree`；
 * 3. 校验 `include.path` / `includeIf.*` 指向的被包含文件内容与存在性；
 * 4. 校验 `.git/hooks/*`、自定义 `core.hooksPath` 目录、`<commonDir>/HEAD`、`<commonDir>/objects/info/alternates`；
 * 5. 仅采信 `recordedAt >= before.capturedAt` 的 `daemon_git_writes`（防历史旧 OID 回滚骗豁免）；
 * 6. 校验受保护分支引用（目标主分支 + `refs/heads/xkeel/*`，排除本任务分支）；
 * 7. 对 `.git/packed-refs` 按 `ref -> oid` 语义比对，避免 `git gc --auto` / `git pack-refs` 误冻结，
 *    同时 100% 检出篡改受保护引用或既有 packed-refs 条目。
 */
export function verifyPostRunGitSnapshot(before: PreRunGitSnapshot, after: PreRunGitSnapshot, opts: VerifyPostRunOptions): PostRunVerificationResult {
  const violations: string[] = [];

  // 1. 仓库路径与 Git 公共目录一致性
  if (before.repoRealpath !== after.repoRealpath) {
    violations.push(`主仓真实路径发生变化（${before.repoRealpath} -> ${after.repoRealpath}）`);
  }
  if (before.gitCommonDir !== after.gitCommonDir) {
    violations.push(`主仓 Git 公共目录发生变化（${before.gitCommonDir} -> ${after.gitCommonDir}）`);
  }

  // 2. 主仓 .git/config 符号链接状态与安全敏感键
  if ((before.configSymlinkTarget ?? null) !== (after.configSymlinkTarget ?? null)) {
    violations.push(`主仓 .git/config 文件类型或符号链接目标被篡改（${before.configSymlinkTarget ?? '普通文件'} -> ${after.configSymlinkTarget ?? '普通文件'}）`);
  }
  compareConfigMaps('主仓 .git/config', before.sensitiveConfig, after.sensitiveConfig, violations);

  // 3. <commonDir>/config.worktree 及 <commonDir>/worktrees/*/config.worktree
  const beforeWt = before.worktreeConfigs ?? {};
  const afterWt = after.worktreeConfigs ?? {};
  const wtNames = [...new Set([...Object.keys(beforeWt), ...Object.keys(afterWt)])].sort();
  for (const rel of wtNames) {
    const prev = beforeWt[rel];
    const next = afterWt[rel];
    if (!prev && next) {
      violations.push(`主仓新增 worktree 配置：${rel}`);
      if (next.symlinkTarget !== null) {
        violations.push(`主仓 ${rel} 为符号链接（${next.symlinkTarget}）`);
      }
      compareConfigMaps(`主仓 ${rel}`, {}, next.sensitiveConfig, violations);
    } else if (prev && !next) {
      violations.push(`主仓删除 worktree 配置：${rel}`);
    } else if (prev && next) {
      if (prev.symlinkTarget !== next.symlinkTarget) {
        violations.push(`主仓 ${rel} 符号链接状态被篡改（${prev.symlinkTarget ?? '普通文件'} -> ${next.symlinkTarget ?? '普通文件'}）`);
      }
      compareConfigMaps(`主仓 ${rel}`, prev.sensitiveConfig, next.sensitiveConfig, violations);
    }
  }

  // 4. include.path / includeIf.*.path 目标文件内容与存在性
  const beforeInc = before.includedFiles ?? {};
  const afterInc = after.includedFiles ?? {};
  const incFiles = [...new Set([...Object.keys(beforeInc), ...Object.keys(afterInc)])].sort();
  for (const file of incFiles) {
    const prev = beforeInc[file];
    const next = afterInc[file];
    if (prev !== next) {
      violations.push(`Git include 目标文件发生变更：${file}（${prev ?? '未跟踪'} -> ${next ?? '未跟踪'}）`);
    }
  }

  // 5. .git/hooks/* 与自定义 core.hooksPath 目录
  compareDirSnapshot('主仓 .git/hooks', before.hooks, after.hooks, violations);
  const beforeCustomHooks = before.customHooksDirs ?? {};
  const afterCustomHooks = after.customHooksDirs ?? {};
  const customHookDirs = [...new Set([...Object.keys(beforeCustomHooks), ...Object.keys(afterCustomHooks)])].sort();
  for (const dir of customHookDirs) {
    compareDirSnapshot(`自定义 core.hooksPath（${dir}）`, beforeCustomHooks[dir] ?? {}, afterCustomHooks[dir] ?? {}, violations);
  }

  // 6. <commonDir>/HEAD 与 <commonDir>/objects/info/alternates
  if ((before.headSnapshot ?? null) !== (after.headSnapshot ?? null)) {
    violations.push('主仓 .git/HEAD 被修改');
  }
  if ((before.alternatesSnapshot ?? null) !== (after.alternatesSnapshot ?? null)) {
    violations.push('主仓 .git/objects/info/alternates 发生变更');
  }

  // 7. 仅采信 recordedAt >= before.capturedAt 的合法 daemon_git_writes（M1）
  const beforeMs = Date.parse(before.capturedAt);
  const writesByRef = new Map<string, Set<string>>();
  for (const w of opts.daemonGitWrites ?? []) {
    const recMs = Date.parse(w.recordedAt);
    if (!Number.isFinite(beforeMs) || !Number.isFinite(recMs) || recMs < beforeMs) continue;
    const ref = normalizeGitRefName(w.refName);
    if (!ref) continue;
    let set = writesByRef.get(ref);
    if (!set) {
      set = new Set<string>();
      writesByRef.set(ref, set);
    }
    set.add(w.newOid.trim().toLowerCase());
  }

  const isAllowedOid = (ref: string, oid: string): boolean => writesByRef.get(ref)?.has(oid.toLowerCase()) ?? false;
  const isAllowedDeletion = (ref: string): boolean => {
    const set = writesByRef.get(ref);
    return set !== undefined && [...set].some(isZeroOid);
  };

  // 8. 受保护分支引用（目标分支 + refs/heads/xkeel/*，排除本次 taskBranch）
  const targetRef = normalizeGitRefName(before.targetBranch);
  const taskRef = normalizeGitRefName(opts.taskBranch);
  const refNames = [...new Set([...Object.keys(before.protectedRefs), ...Object.keys(after.protectedRefs)])].sort();
  for (const ref of refNames) {
    if (taskRef && ref === taskRef && ref !== targetRef) continue;
    const prevOid = before.protectedRefs[ref];
    const nextOid = after.protectedRefs[ref];
    if (prevOid === nextOid) continue;

    if (nextOid !== undefined && isAllowedOid(ref, nextOid)) continue;
    if (nextOid === undefined && isAllowedDeletion(ref)) continue;

    if (prevOid === undefined) {
      violations.push(`主仓受保护引用出现未登记分支：${ref}（${nextOid}）`);
    } else if (nextOid === undefined) {
      violations.push(`主仓受保护引用被删除：${ref}（原 ${prevOid}）`);
    } else {
      violations.push(`主仓受保护引用被篡改：${ref}（${prevOid} -> ${nextOid}）`);
    }
  }

  // 9. .git/packed-refs 语义级 ref -> oid 比对（M2）
  const beforePacked = before.packedRefs ?? { symlinkTarget: null, refs: {} };
  const afterPacked = after.packedRefs ?? { symlinkTarget: null, refs: {} };
  if (beforePacked.symlinkTarget !== afterPacked.symlinkTarget) {
    violations.push(`主仓 .git/packed-refs 符号链接状态被篡改（${beforePacked.symlinkTarget ?? '普通文件'} -> ${afterPacked.symlinkTarget ?? '普通文件'}）`);
  }
  const packedRefNames = [...new Set([...Object.keys(beforePacked.refs), ...Object.keys(afterPacked.refs)])].sort();
  for (const ref of packedRefNames) {
    if (taskRef && ref === taskRef && ref !== targetRef) continue;
    const prevOid = beforePacked.refs[ref];
    const nextOid = afterPacked.refs[ref];
    if (prevOid === nextOid) continue;

    if (isProtectedRefName(ref, targetRef)) {
      const expectedBefore = before.protectedRefs[ref];
      if (nextOid !== undefined) {
        // git pack-refs 打包已有受保护松散引用（OID 与运行前一致）或匹配合格 daemon_git_writes → 豁免
        if (nextOid === expectedBefore || isAllowedOid(ref, nextOid)) continue;
        violations.push(`主仓 .git/packed-refs 中受保护引用被篡改：${ref}（${prevOid ?? expectedBefore ?? '无'} -> ${nextOid}）`);
      } else {
        // 从 packed-refs 移除受保护引用：仅当松散引用仍保持原 OID 或匹配合格 daemon_git_writes 时豁免
        const currentLoose = after.protectedRefs[ref];
        if ((currentLoose !== undefined && (currentLoose === prevOid || isAllowedOid(ref, currentLoose))) || isAllowedDeletion(ref)) continue;
        violations.push(`主仓 .git/packed-refs 中受保护引用被删除：${ref}（原 ${prevOid}）`);
      }
      continue;
    }

    // 非受保护引用：允许 git pack-refs 首次打包已有松散引用，但绝不允许篡改或删除既有 packed-refs 条目
    if (prevOid !== undefined && nextOid !== undefined) {
      if (isAllowedOid(ref, nextOid)) continue;
      violations.push(`主仓 .git/packed-refs 既有引用被篡改：${ref}（${prevOid} -> ${nextOid}）`);
    } else if (prevOid !== undefined && nextOid === undefined) {
      if (isAllowedDeletion(ref)) continue;
      violations.push(`主仓 .git/packed-refs 既有引用被删除：${ref}（原 ${prevOid}）`);
    }
  }

  return { ok: violations.length === 0, violations };
}

/**
 * 便捷封装：对指定仓库重新捕获运行后快照并执行事后核对；
 * 若运行后主仓 .git/config 或 packed-refs 被破坏导致无法读取，直接返回 ok=false 触发冻结，绝不因异常放过。
 */
export async function verifyRepoAfterRun(
  before: PreRunGitSnapshot,
  repoRoot: string,
  opts: VerifyPostRunOptions & { readonly now?: Date; readonly runGit?: RunGitFn },
): Promise<PostRunVerificationResult> {
  try {
    const after = await capturePreRunGitSnapshot(repoRoot, before.targetBranch, opts.taskBranch, {
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.runGit ? { runGit: opts.runGit } : {}),
    });
    return verifyPostRunGitSnapshot(before, after, opts);
  } catch (e) {
    return {
      ok: false,
      violations: [`主仓 Git 状态或 .git/config 损坏无法核对：${e instanceof Error ? e.message : String(e)}`],
    };
  }
}
