/**
 * M1.5 本地审计埋点、三档隐私开关、版本锚点与轻量工具聚合器（P0）。
 *
 * 原则：
 * - 100% 纯本地，零远程上报，零额外 LLM Token 消耗；
 * - 默认 `off`（不写 P0 扩展列，不写 raw-log 原始帧）；
 * - `metrics` 档仅写紧凑计数与哈希锚点（`tool_summary_json` 绝不落盘文件路径、命令或代码原文）；
 * - `full` 档额外开启强脱敏 raw-log 原始帧日志。
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { riskPolicyFingerprint, type TaskState } from '@xkeel/core';

import { XKEEL_VERSION } from '../version.ts';

export const AUDIT_LEVELS = ['off', 'metrics', 'full'] as const;
export type AuditLevel = (typeof AUDIT_LEVELS)[number];

export const TURN_PURPOSES = [
  'employee_initial',
  'verify_repair',
  'review_rework',
  'merge_conflict',
  'rate_limit_resume',
  'crash_resume',
  'needs_input_resume',
  'manager_plan',
  'manager_review',
  'manager_escalation',
  'manager_other',
  'independent_review',
  'chief_chat',
  'employee_chat',
] as const;
export type TurnPurpose = (typeof TURN_PURPOSES)[number];

export const REASON_CODES = [
  'scope_too_coarse',
  'misunderstood',
  'out_of_scope',
  'verify_insufficient',
  'code_quality',
  'env_or_sandbox',
  'rate_limit_or_timeout',
  'requirement_changed',
  'other',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export const FREEZE_VERDICTS = ['true_positive', 'false_positive', 'unknown'] as const;
export type FreezeVerdict = (typeof FREEZE_VERDICTS)[number];

export const TASK_KINDS = ['bugfix', 'feature', 'refactor', 'test', 'docs', 'chore', 'research'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const TASK_PHASES = ['queued', 'setup', 'running', 'verifying', 'waiting'] as const;
export type TaskPhase = (typeof TASK_PHASES)[number];

export interface AuditEnvConfig {
  /** 显式设置的环境变量 XKEEL_AUDIT_LEVEL；未设置时为 null */
  readonly level: AuditLevel | null;
  /** 显式设置的环境变量 XKEEL_RAW_LOG；未设置时为 null */
  readonly rawLog: 'on' | 'off' | null;
  /** 显式设置的 XKEEL_RAW_LOG_DAYS；未设置时为 null */
  readonly rawLogRetentionDays: number | null;
  /** 显式设置的 XKEEL_EVENTS_RETENTION_DAYS；未设置时为 null */
  readonly eventsRetentionDays: number | null;
}

export interface CompanyAuditConfig {
  readonly level: AuditLevel;
  readonly rawLogRetentionDays: number;
  readonly eventsRetentionDays?: number | undefined;
}

export const DEFAULT_COMPANY_AUDIT: CompanyAuditConfig = {
  level: 'off',
  rawLogRetentionDays: 14,
};

export interface EffectiveAudit {
  readonly level: AuditLevel;
  readonly recordRawLog: boolean;
}

export interface AuditStatusSnapshot {
  readonly level: AuditLevel;
  readonly rawLogEnabled: boolean;
  readonly rawLogRetentionDays: number;
  readonly eventsRetentionDays: number | null;
  /** 是否被显式环境变量 XKEEL_AUDIT_LEVEL=off 全局急停锁定 */
  readonly envLocked: boolean;
  readonly rawLogOverride: 'on' | 'off' | null;
}

export interface BuildAnchor {
  readonly xkeelVersion: string;
  readonly xkeelGitSha: string | null;
  readonly policyHash: string;
}

export interface ToolCallSummary {
  readonly byTool: Readonly<Record<string, number>>;
  readonly duplicateReads: number;
  readonly repeatedEdits: number;
  readonly toolErrors: number;
  readonly firstEditCallIndex: number | null;
  readonly firstEditMs: number | null;
}

function parsePositiveIntEnv(name: string, raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`环境变量 ${name} 必须是正整数，当前值：${JSON.stringify(raw)}`);
  }
  return n;
}

/** 严格解析本地审计相关环境变量；非法值直接抛错拒绝启动 */
export function auditEnvFromEnv(env: NodeJS.ProcessEnv = process.env): AuditEnvConfig {
  const rawLevel = env.XKEEL_AUDIT_LEVEL?.trim();
  let level: AuditLevel | null = null;
  if (rawLevel !== undefined && rawLevel !== '') {
    if (!(AUDIT_LEVELS as readonly string[]).includes(rawLevel)) {
      throw new Error(`环境变量 XKEEL_AUDIT_LEVEL 仅支持 ${AUDIT_LEVELS.join(' | ')}，当前值：${JSON.stringify(env.XKEEL_AUDIT_LEVEL)}`);
    }
    level = rawLevel as AuditLevel;
  }

  const rawLogFlag = env.XKEEL_RAW_LOG?.trim();
  let rawLog: 'on' | 'off' | null = null;
  if (rawLogFlag !== undefined && rawLogFlag !== '') {
    if (rawLogFlag !== 'on' && rawLogFlag !== 'off') {
      throw new Error(`环境变量 XKEEL_RAW_LOG 仅支持 on | off，当前值：${JSON.stringify(env.XKEEL_RAW_LOG)}`);
    }
    rawLog = rawLogFlag;
  }

  return {
    level,
    rawLog,
    rawLogRetentionDays: parsePositiveIntEnv('XKEEL_RAW_LOG_DAYS', env.XKEEL_RAW_LOG_DAYS),
    eventsRetentionDays: parsePositiveIntEnv('XKEEL_EVENTS_RETENTION_DAYS', env.XKEEL_EVENTS_RETENTION_DAYS),
  };
}

/**
 * 解析单次运行（可带单项目覆盖）的实际审计档位与是否写 raw-log。
 * - 全局显式 `XKEEL_AUDIT_LEVEL=off` 或单项目显式 `auditLevel: off` 均严格返回 `{ level: 'off', recordRawLog: false }`（即使设置了 `XKEEL_RAW_LOG=on`）；
 * - 否则 `projectLevel > env.level > company.level > 'off'`；
 * - 若显式 `XKEEL_RAW_LOG=off` → 强制不写 raw-log；若显式 `XKEEL_RAW_LOG=on` → 开启 raw-log（若档位仍为默认 `'off'` 则提升为 `'full'`，保证 `level === 'off'` 恒不写 `.jsonl`）；否则仅 `full` 档写 raw-log。
 */
export function resolveEffectiveAudit(
  envCfg: AuditEnvConfig,
  companyCfg: CompanyAuditConfig = DEFAULT_COMPANY_AUDIT,
  projectLevel?: AuditLevel | null,
): EffectiveAudit {
  if (envCfg.level === 'off' || projectLevel === 'off') {
    return { level: 'off', recordRawLog: false };
  }
  let level: AuditLevel = projectLevel ?? envCfg.level ?? companyCfg.level ?? 'off';
  if (envCfg.rawLog === 'off') {
    return { level, recordRawLog: false };
  }
  if (envCfg.rawLog === 'on') {
    if (level === 'off') level = 'full';
    return { level, recordRawLog: true };
  }
  return { level, recordRawLog: level === 'full' };
}

/** 计算全局审计状态快照（供启动日志与 GET /api/audit/status 使用） */
export function resolveAuditStatus(
  envCfg: AuditEnvConfig,
  companyCfg: CompanyAuditConfig = DEFAULT_COMPANY_AUDIT,
): AuditStatusSnapshot {
  const effective = resolveEffectiveAudit(envCfg, companyCfg, undefined);
  return {
    level: effective.level,
    rawLogEnabled: effective.recordRawLog,
    rawLogRetentionDays: envCfg.rawLogRetentionDays ?? companyCfg.rawLogRetentionDays ?? 14,
    eventsRetentionDays: envCfg.eventsRetentionDays ?? companyCfg.eventsRetentionDays ?? null,
    envLocked: envCfg.level === 'off',
    rawLogOverride: envCfg.rawLog,
  };
}

/**
 * 启动期是否应构造底层 RawLog 实例（供单项目 `auditLevel: full` 动态按轮开启）。
 * 注意：构造实例本身不会创建目录或文件；适配器仅在 `spec.recordRawLog !== false` 时调用 `open()`。
 */
export function shouldAttachRawLog(envCfg: AuditEnvConfig): boolean {
  if (envCfg.level === 'off' || envCfg.rawLog === 'off') return false;
  return true;
}

const DEFAULT_REPO_HINT = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
let cachedDefaultGitSha: string | null | undefined;
let warmupStarted = false;

function isXkeelRepoRoot(dir: string): boolean {
  try {
    const pkgPath = path.join(dir, 'package.json');
    if (!existsSync(pkgPath)) return false;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown };
    return pkg.name === 'xkeel';
  } catch {
    return false;
  }
}

/** 读取指定 Git 仓库当前 short HEAD；严格校验 `.git` 存在且禁止向上越出父目录误读无关仓库 */
export function readRepoGitSha(dir: string = DEFAULT_REPO_HINT, opts?: { readonly requireXkeelPkg?: boolean }): string | null {
  try {
    if (!existsSync(path.join(dir, '.git'))) return null;
    if (opts?.requireXkeelPkg && !isXkeelRepoRoot(dir)) return null;
    const out = execFileSync('git', ['--no-optional-locks', 'rev-parse', '--short', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(dir)) },
    }).trim();
    return /^[0-9a-f]{4,40}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** 在 Daemon 启动期异步预热默认仓库 Git SHA，避免首次审计落库在控制锁内同步阻塞 */
export function warmupBuildAnchor(): void {
  if (warmupStarted || cachedDefaultGitSha !== undefined) return;
  warmupStarted = true;
  if (!existsSync(path.join(DEFAULT_REPO_HINT, '.git')) || !isXkeelRepoRoot(DEFAULT_REPO_HINT)) {
    cachedDefaultGitSha = null;
    return;
  }
  execFile(
    'git',
    ['--no-optional-locks', 'rev-parse', '--short', 'HEAD'],
    {
      cwd: DEFAULT_REPO_HINT,
      encoding: 'utf8',
      timeout: 1500,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(DEFAULT_REPO_HINT)) },
    },
    (err, stdout) => {
      if (cachedDefaultGitSha !== undefined) return;
      const out = typeof stdout === 'string' ? stdout.trim() : '';
      cachedDefaultGitSha = !err && /^[0-9a-f]{4,40}$/i.test(out) ? out : null;
    },
  );
}

/** 获取进程级缓存的版本与风控指纹锚点（仅在首次调用时计算一次） */
export function resolveBuildAnchor(opts?: { readonly repoDir?: string; readonly bypassCache?: boolean }): BuildAnchor {
  let sha: string | null;
  if (opts?.repoDir !== undefined || opts?.bypassCache) {
    sha = readRepoGitSha(opts.repoDir ?? DEFAULT_REPO_HINT, { requireXkeelPkg: opts.repoDir === undefined });
  } else {
    if (cachedDefaultGitSha === undefined) cachedDefaultGitSha = readRepoGitSha(DEFAULT_REPO_HINT, { requireXkeelPkg: true });
    sha = cachedDefaultGitSha;
  }
  return {
    xkeelVersion: XKEEL_VERSION,
    xkeelGitSha: sha,
    policyHash: riskPolicyFingerprint(),
  };
}

/** 对静态文本（如 Prompt 模板骨架）计算稳定短指纹（SHA-256 前 16 位） */
export function shortSha256(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** 根据任务标题前缀或常见关键词做轻量确定性分类（零 LLM 调用；无匹配返回 null；优先识别 test 防“回归测试”误归 bugfix） */
export function inferTaskKind(title: string): TaskKind | null {
  const s = title.trim().toLowerCase();
  if (!s) return null;
  if (/^(test|tests)(\(|:|\s|$)/.test(s) || /(单测|测试|e2e|冒烟)/.test(s)) return 'test';
  if (/^(fix|bugfix|hotfix)(\(|:|\s|$)/.test(s) || /(修复|修\s*bug|排错|回归)/.test(s)) return 'bugfix';
  if (/^(feat|feature)(\(|:|\s|$)/.test(s) || /(新增|实现|支持|开发)/.test(s)) return 'feature';
  if (/^(refactor)(\(|:|\s|$)/.test(s) || /(重构|整理|拆分)/.test(s)) return 'refactor';
  if (/^(docs|doc)(\(|:|\s|$)/.test(s) || /(文档|readme|注释|说明)/.test(s)) return 'docs';
  if (/^(chore|build|ci|style|perf)(\(|:|\s|$)/.test(s) || /(依赖|配置|格式化|清理|升级)/.test(s)) return 'chore';
  if (/(调研|研究|评估|摸底|分析|拆解|对比)/.test(s)) return 'research';
  return null;
}

/** 将 Task FSM 状态映射到 5 段耗时统计桶（setup 由编排器在建 worktree / setup 期间显式计时） */
export function taskPhaseForState(state: TaskState): Exclude<TaskPhase, 'setup'> | null {
  switch (state) {
    case 'QUEUED':
      return 'queued';
    case 'RUNNING':
      return 'running';
    case 'VERIFYING':
      return 'verifying';
    case 'APPROVAL_PENDING':
    case 'NEEDS_INPUT':
    case 'RATE_LIMITED':
    case 'INTERRUPTED':
      return 'waiting';
    default:
      return null;
  }
}

const READ_LIKE_TOOLS = new Set(['Read', 'read_file', 'view_file', 'read']);
const EDIT_LIKE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit_file', 'write_file', 'replace_file_content']);

function extractPathKey(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const o = input as Record<string, unknown>;
  const raw = o.file_path ?? o.path ?? o.target_file ?? o.TargetFile ?? o.AbsolutePath;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // 仅在内存去重用，绝不落盘；取 SHA-256 防止意外进入调试对象
  return createHash('sha256').update(trimmed).digest('hex').slice(0, 16);
}

const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_TOOL_KEYS = 64;

/**
 * 单轮轻量工具行为聚合器：全程 O(1) 内存计数，输出绝不包含任何文件路径、命令或代码原文。
 * - `byTool` 键严格限制为 `^[A-Za-z0-9_.:-]{1,64}$`（且不含 `..`），其余统一归入 `other`，最多保留 64 个键；
 * - `toolErrors` 当前记录策略拒绝（HARD_DENY）与只读/MCP 拒绝次数（适配层不单独暴露工具执行期退出码错误）。
 * 仅在 `effectiveAudit.level !== 'off'` 时实例化。
 */
export class ToolCallTracker {
  private readonly startedAtMs: number;
  private readonly now: () => number;
  private readonly byTool = new Map<string, number>();
  private readonly seenReads = new Set<string>();
  private readonly seenEdits = new Set<string>();
  private total = 0;
  private duplicateReads = 0;
  private repeatedEdits = 0;
  private toolErrors = 0;
  private firstEditCallIndex: number | null = null;
  private firstEditMs: number | null = null;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
    this.startedAtMs = now();
  }

  observeToolCall(toolName: string, input: unknown): void {
    const trimmed = typeof toolName === 'string' ? toolName.trim() : '';
    const isSafe = SAFE_TOOL_NAME_RE.test(trimmed) && !trimmed.includes('..');
    let clean = isSafe ? trimmed : 'other';
    if (clean !== 'other' && !this.byTool.has(clean) && this.byTool.size >= (this.byTool.has('other') ? MAX_TOOL_KEYS : MAX_TOOL_KEYS - 1)) {
      clean = 'other';
    }
    this.total += 1;
    this.byTool.set(clean, (this.byTool.get(clean) ?? 0) + 1);

    const key = extractPathKey(input);
    if (READ_LIKE_TOOLS.has(clean) && key) {
      if (this.seenReads.has(key)) this.duplicateReads += 1;
      else this.seenReads.add(key);
    } else if (EDIT_LIKE_TOOLS.has(clean)) {
      if (this.firstEditCallIndex === null) {
        this.firstEditCallIndex = this.total;
        this.firstEditMs = Math.max(0, Math.round(this.now() - this.startedAtMs));
      }
      if (key) {
        if (this.seenEdits.has(key)) this.repeatedEdits += 1;
        else this.seenEdits.add(key);
      }
    }
  }

  observeToolError(): void {
    this.toolErrors += 1;
  }

  summarize(): { readonly count: number; readonly summary: ToolCallSummary } {
    const byTool: Record<string, number> = {};
    for (const [k, v] of [...this.byTool.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      byTool[k] = v;
    }
    return {
      count: this.total,
      summary: {
        byTool,
        duplicateReads: this.duplicateReads,
        repeatedEdits: this.repeatedEdits,
        toolErrors: this.toolErrors,
        firstEditCallIndex: this.firstEditCallIndex,
        firstEditMs: this.firstEditMs,
      },
    };
  }
}
