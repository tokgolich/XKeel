/**
 * 无沙箱信任治理与主仓事后篡改核对引擎（M1 AC-4 / design.md §5.2）。
 *
 * 四项强制防护机制（全部纯函数 / 可注入依赖设计，便于零额度完备单测）：
 * 1. 硬件指纹（macOS IOPlatformUUID SHA-256）+ 仓库 realpath + 脱敏 Git remote 绑定；
 * 2. 30 天绝对租期 + 14 天不活跃自动回落（仅控制台 HttpOnly Cookie 批准计划或显式续期刷新）
 *    + 过夜截止时间覆盖检查 + 本地发布 tag / 部署配置文件变更自动回落；
 * 3. 计划级输入来源归一化与单调收紧（来源不明或非法一律按 untrusted_external 锁死 guarded）；
 * 4. 运行前后主仓关键 .git/config（11 类安全敏感键）、.git/hooks/*、.git/packed-refs
 *    与受保护分支引用（目标分支 + refs/heads/xkeel/*）落库快照与事后核对，并支持 daemon_git_writes 豁免合法写入。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { arch, hostname, platform } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { runGit as defaultRunGit, stricterMode, type ExecutionMode, type GitResult, type InputTrust, type RunGitOptions } from '@xkeel/core';

import type { DaemonGitWrite, ProjectTrustGrant } from '../db/store.ts';

const execFileAsync = promisify(execFile);

export const TRUST_LEASE_DAYS = 30;
export const TRUST_IDLE_DAYS = 14;
const DAY_MS = 24 * 3600 * 1000;

export type RunGitFn = (args: readonly string[], options: RunGitOptions) => Promise<GitResult>;

let cachedDefaultMachineIdHash: string | null = null;

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

async function readNativeMachineId(): Promise<string> {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 5_000 });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout);
      if (m?.[1]?.trim()) return m[1].trim();
    } catch {
      // 回落到其他本机标识
    }
  }
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      if (existsSync(file)) {
        const v = readFileSync(file, 'utf8').trim();
        if (v) return v;
      }
    } catch {
      // 忽略读取异常
    }
  }
  return `host:${hostname()}:${platform()}:${arch()}`;
}

/**
 * 计算本机硬件标识 SHA-256 哈希（不随 dataDir 跨机拷贝）。
 * 可传入 `readRawMachineId` 供测试注入确定性指纹。
 */
export async function getMachineIdHash(opts?: { readonly readRawMachineId?: () => Promise<string> | string }): Promise<string> {
  if (opts?.readRawMachineId) {
    const raw = (await opts.readRawMachineId()).trim();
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

const DEPLOY_DIR_SEGMENT_RE = /^(?:k8s|kubernetes|helm|charts|deploy|deployment|deployments|terraform|infra)$/i;
const DEPLOY_FILE_NAME_RE =
  /^(?:deploy.*|dockerfile(?:\..+)?|(?:docker-)?compose(?:\..+)?\.ya?ml|vercel\.json|wrangler\.(?:toml|jsonc?)|fly\.toml|netlify\.toml|render\.ya?ml|railway\.(?:json|toml)|procfile|\.gitlab-ci\.ya?ml|cloudbuild\.ya?ml|appspec\.ya?ml|buildspec\.ya?ml|bitbucket-pipelines\.ya?ml|.+\.tf)$/i;

function isDeployConfigRelPath(posixRel: string): boolean {
  if (posixRel.startsWith('.github/workflows/')) return true;
  const parts = posixRel.split('/');
  const fileName = parts[parts.length - 1] ?? '';
  if (DEPLOY_FILE_NAME_RE.test(fileName)) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (DEPLOY_DIR_SEGMENT_RE.test(parts[i]!)) return true;
  }
  return false;
}

/**
 * 计算仓库中 CI/CD 与部署相关配置文件（.github/workflows/*、deploy*、Dockerfile*、docker-compose*、
 * vercel.json、wrangler.toml、fly.toml、k8s/、helm/、*.tf 等）的确定性 SHA-256 哈希。
 * 不存在任何部署配置时返回空字符串 ''。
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
  const lines = stdout
    .split('\n')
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
  const repoRealpath = realpathSync(path.resolve(repoRoot));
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
    currentRealpath = realpathSync(path.resolve(repoRoot));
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

export interface PreRunGitSnapshot {
  readonly version: 1;
  readonly capturedAt: string;
  readonly repoRealpath: string;
  readonly gitCommonDir: string;
  readonly targetBranch: string;
  readonly taskBranch: string;
  /** 主仓 .git/config 中的 11 类安全敏感键（键 → 有序值列表，忽略 branch.* 跟踪噪声） */
  readonly sensitiveConfig: Readonly<Record<string, readonly string[]>>;
  /** 若 .git/config 为符号链接则记录链接目标，正常普通文件为 null */
  readonly configSymlinkTarget?: string | null;
  /** .git/hooks/* 文件清单（POSIX 相对路径 → 权限与内容 SHA-256 或 symlink 目标；若 hooks 目录本身为 symlink 则记录键 '.'） */
  readonly hooks: Readonly<Record<string, string>>;
  /** .git/packed-refs 的 SHA-256（不存在时为 null） */
  readonly packedRefsHash: string | null;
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

/** 判定一个 .git/config 键是否属于需事后核对的 11 类安全敏感键（忽略 branch.* 噪声） */
export function isSensitiveGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (lower.startsWith('branch.')) return false;
  if (
    lower === 'core.hookspath' ||
    lower === 'core.fsmonitor' ||
    lower === 'core.sshcommand' ||
    lower === 'include.path' ||
    lower === 'credential.helper'
  ) {
    return true;
  }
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
  return false;
}

export function normalizeGitRefName(branchOrRef: string): string {
  const trimmed = branchOrRef.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('refs/') ? trimmed : `refs/heads/${trimmed}`;
}

async function readSensitiveGitConfig(repoRoot: string, gitCommonDir: string, git: RunGitFn): Promise<Record<string, string[]>> {
  const configFile = path.join(gitCommonDir, 'config');
  if (!existsSync(configFile)) throw new Error(`主仓 Git 配置文件缺失：${configFile}`);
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
  return sorted;
}

function readGitHooksSnapshot(gitCommonDir: string): Record<string, string> {
  const hooksDir = path.join(gitCommonDir, 'hooks');
  const entries: Array<[string, string]> = [];
  let rootStat;
  try {
    rootStat = lstatSync(hooksDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  if (rootStat.isSymbolicLink()) {
    return { '.': `symlink:${readlinkSync(hooksDir)}` };
  }
  if (!rootStat.isDirectory()) {
    return { '.': `non-dir:${(rootStat.mode & 0o777).toString(8)}` };
  }

  const walk = (dir: string, relPrefix: string): void => {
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
        walk(full, rel);
      } else if (st.isFile()) {
        const mode = (st.mode & 0o777).toString(8);
        entries.push([rel, `file:${mode}:${sha256Hex(readFileSync(full))}`]);
      } else {
        entries.push([rel, `other:${(st.mode & 0o777).toString(8)}`]);
      }
    }
  };

  walk(hooksDir, '');
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return Object.fromEntries(entries);
}

function readPackedRefsHash(gitCommonDir: string): string | null {
  const packedFile = path.join(gitCommonDir, 'packed-refs');
  try {
    const st = lstatSync(packedFile);
    if (st.isSymbolicLink()) return `symlink:${readlinkSync(packedFile)}`;
    return sha256Hex(readFileSync(packedFile));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

async function readProtectedRefs(repoRoot: string, targetBranch: string, taskBranch: string, git: RunGitFn): Promise<Record<string, string>> {
  const targetRef = normalizeGitRefName(targetBranch);
  const taskRef = normalizeGitRefName(taskBranch);
  const patterns = targetRef ? [targetRef, 'refs/heads/xkeel'] : ['refs/heads/xkeel'];
  const { stdout } = await git(['for-each-ref', '--sort=refname', '--format=%(refname) %(objectname)', ...patterns], { cwd: repoRoot });
  const pairs: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const sp = line.indexOf(' ');
    if (sp === -1) continue;
    const refName = line.slice(0, sp);
    const oid = line.slice(sp + 1).trim();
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
  const repoRealpath = realpathSync(path.resolve(repoRoot));
  const { stdout: commonOut } = await git(['rev-parse', '--git-common-dir'], { cwd: repoRealpath });
  const gitCommonDir = realpathSync(path.resolve(repoRealpath, commonOut.trim()));

  const configFile = path.join(gitCommonDir, 'config');
  const configSymlinkTarget = lstatSync(configFile).isSymbolicLink() ? readlinkSync(configFile) : null;
  const [sensitiveConfig, protectedRefs] = await Promise.all([
    readSensitiveGitConfig(repoRealpath, gitCommonDir, git),
    readProtectedRefs(repoRealpath, targetBranch, taskBranch, git),
  ]);
  const hooks = readGitHooksSnapshot(gitCommonDir);
  const packedRefsHash = readPackedRefsHash(gitCommonDir);

  return {
    version: 1,
    capturedAt: (opts?.now ?? new Date()).toISOString(),
    repoRealpath,
    gitCommonDir,
    targetBranch,
    taskBranch,
    sensitiveConfig,
    configSymlinkTarget,
    hooks,
    packedRefsHash,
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

const isZeroOid = (oid: string): boolean => oid === '' || /^0+$/.test(oid);

/**
 * 事后核对运行前后主仓快照：
 * - 检查 11 类安全敏感 .git/config 键增删改；
 * - 检查 .git/hooks/* 文件增删改及权限变更；
 * - 检查目标主分支与全部 refs/heads/xkeel/*（排除本次 taskBranch；匹配 daemon_git_writes 的合法写入予以豁免）；
 * - 检查 .git/packed-refs 哈希：若发生变化，仅当本次存在实际匹配的合法 daemon_git_writes 且受保护引用无任何违例时豁免，
 *   防止合法 Daemon 写入在崩溃后误报，同时绝不漏报直接篡改 packed-refs。
 */
export function verifyPostRunGitSnapshot(before: PreRunGitSnapshot, after: PreRunGitSnapshot, opts: VerifyPostRunOptions): PostRunVerificationResult {
  const violations: string[] = [];

  // 1. .git/config 符号链接篡改与安全敏感键
  if ((before.configSymlinkTarget ?? null) !== (after.configSymlinkTarget ?? null)) {
    violations.push(`主仓 .git/config 文件类型或符号链接目标被篡改（${before.configSymlinkTarget ?? '普通文件'} -> ${after.configSymlinkTarget ?? '普通文件'}）`);
  }
  const configKeys = [...new Set([...Object.keys(before.sensitiveConfig), ...Object.keys(after.sensitiveConfig)])].sort();
  for (const key of configKeys) {
    const prev = before.sensitiveConfig[key];
    const next = after.sensitiveConfig[key];
    if (!stringArraysEqual(prev, next)) {
      if (prev === undefined) {
        violations.push(`主仓 .git/config 新增敏感项：${key} = ${JSON.stringify(next)}`);
      } else if (next === undefined) {
        violations.push(`主仓 .git/config 删除敏感项：${key}（原值 ${JSON.stringify(prev)}）`);
      } else {
        violations.push(`主仓 .git/config 敏感项被修改：${key}（${JSON.stringify(prev)} -> ${JSON.stringify(next)}）`);
      }
    }
  }

  // 2. .git/hooks/*
  const hookNames = [...new Set([...Object.keys(before.hooks), ...Object.keys(after.hooks)])].sort();
  for (const name of hookNames) {
    const prev = before.hooks[name];
    const next = after.hooks[name];
    if (prev !== next) {
      if (prev === undefined) violations.push(`主仓 .git/hooks 新增文件：${name}`);
      else if (next === undefined) violations.push(`主仓 .git/hooks 删除文件：${name}`);
      else violations.push(`主仓 .git/hooks 文件被篡改：${name}`);
    }
  }

  // 3. 受保护分支引用（目标分支 + refs/heads/xkeel/*，排除本次 taskBranch）
  const targetRef = normalizeGitRefName(before.targetBranch);
  const taskRef = normalizeGitRefName(opts.taskBranch);
  const writesByRef = new Map<string, Set<string>>();
  for (const w of opts.daemonGitWrites ?? []) {
    const ref = normalizeGitRefName(w.refName);
    if (!ref) continue;
    let set = writesByRef.get(ref);
    if (!set) {
      set = new Set<string>();
      writesByRef.set(ref, set);
    }
    set.add(w.newOid.trim());
  }

  let matchedDaemonWriteCount = 0;
  let protectedRefViolationCount = 0;

  const refNames = [...new Set([...Object.keys(before.protectedRefs), ...Object.keys(after.protectedRefs)])].sort();
  for (const ref of refNames) {
    if (taskRef && ref === taskRef && ref !== targetRef) continue;
    const prevOid = before.protectedRefs[ref];
    const nextOid = after.protectedRefs[ref];
    if (prevOid === nextOid) continue;

    const allowedOids = writesByRef.get(ref);
    if (nextOid !== undefined && allowedOids?.has(nextOid)) {
      matchedDaemonWriteCount++;
      continue;
    }
    if (nextOid === undefined && allowedOids && [...allowedOids].some(isZeroOid)) {
      matchedDaemonWriteCount++;
      continue;
    }

    protectedRefViolationCount++;
    if (prevOid === undefined) {
      violations.push(`主仓受保护引用出现未登记分支：${ref}（${nextOid}）`);
    } else if (nextOid === undefined) {
      violations.push(`主仓受保护引用被删除：${ref}（原 ${prevOid}）`);
    } else {
      violations.push(`主仓受保护引用被篡改：${ref}（${prevOid} -> ${nextOid}）`);
    }
  }

  // 4. .git/packed-refs 哈希核对
  if (before.packedRefsHash !== after.packedRefsHash) {
    const justifiedByDaemonWrite = matchedDaemonWriteCount > 0 && protectedRefViolationCount === 0;
    if (!justifiedByDaemonWrite) {
      violations.push(
        `主仓 .git/packed-refs 发生未登记变更（${before.packedRefsHash ?? '无'} -> ${after.packedRefsHash ?? '无'}）`,
      );
    }
  }

  return { ok: violations.length === 0, violations };
}

/**
 * 便捷封装：对指定仓库重新捕获运行后快照并执行事后核对；
 * 若运行后主仓 .git/config 被破坏导致无法读取，直接返回 ok=false 触发冻结，绝不因异常放过。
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
