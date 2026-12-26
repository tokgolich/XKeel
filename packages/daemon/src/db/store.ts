/**
 * 运行态存储（RFC §5：~/.xkeel/xkeel.db，node:sqlite WAL）。
 * - 状态写入带 version 乐观锁，防止并发覆盖；
 * - 状态变更与事件追加放在同一事务里，保证“状态 ↔ 事件流”一致；
 * - 配置（公司 / 员工 YAML）不进 SQLite（RFC §5 双轨规则）。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { PLAN_TERMINAL_STATES, TASK_TERMINAL_STATES, type ExecutionMode, type InputTrust, type PlanCtx, type PlanState, type TaskCtx, type TaskState } from '@xkeel/core';

import type { EventBus, StoredEvent } from '../events/bus.ts';
import type { FreezeVerdict, ReasonCode, TaskKind, TaskPhase, ToolCallSummary, TurnPurpose } from '../runtime/audit.ts';
import { migrate } from './migrations.ts';

export interface PlanRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly goal: string;
  readonly state: PlanState;
  readonly ctx: PlanCtx;
  readonly version: number;
  readonly managerSessionId: string | null;
  readonly managerWakes: number;
  readonly integrationPath: string | null;
  /** 主管 ask_boss 登记、待老板答复的问题 */
  readonly bossQuestion: { question: string; options: string[]; recommended?: number | null } | null;
  /** 计划级输入来源信任度（迁移 v9）：单调收紧，不可放宽 */
  readonly inputTrust: InputTrust;
  /** 是否启用过夜续航模式（迁移 v9） */
  readonly overnightEnabled: boolean;
  /** 过夜续航截止时间 ISO（迁移 v9） */
  readonly overnightDeadlineAt: string | null;
  /** 崩溃 / 网络失败 / 会话冷启动自动续跑上限（迁移 v9，与限流等待分离） */
  readonly maxCrashResumes: number;
  /** 安全事后核对异常冻结原因（非 null 时阻断派发、合并与外部认领；迁移 v9） */
  readonly frozenReason: string | null;
  /** 可选：老板取消计划时的结构化原因码（M1.5 P0，迁移 v10） */
  readonly cancelReasonCode?: ReasonCode | null;
  /** 可选：安全冻结解冻时的误报裁决（M1.5 P0，迁移 v10） */
  readonly freezeVerdict?: FreezeVerdict | null;
  /** 创建时 XKeel 仓库 Git short SHA（仅审计开启时写入，迁移 v10） */
  readonly xkeelGitSha?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskRow {
  readonly id: string;
  readonly planId: string;
  readonly title: string;
  readonly brief: string;
  readonly employeeId: string | null;
  readonly dependsOn: readonly string[];
  /** 事前声明的文件写入边界（迁移 v8），用于并行冲突预警与员工范围约束 */
  readonly ownedPaths: readonly string[];
  readonly state: TaskState;
  readonly ctx: TaskCtx;
  readonly version: number;
  readonly employeeSnapshot: unknown;
  readonly worktreePath: string | null;
  readonly sessionId: string | null;
  /** sessionId 所属的适配器标识（防员工换工具后误续接；迁移 v9） */
  readonly sessionAdapter: string | null;
  /** 请求的执行档位（可空，缺省按项目有效默认档解析；迁移 v9） */
  readonly requestedMode: ExecutionMode | null;
  /** 本任务实际生效的执行档位（迁移 v9） */
  readonly effectiveMode: ExecutionMode;
  /** 活动子进程组 PID（迁移 v9） */
  readonly activePgid: number | null;
  /** 活动子进程启动时间（ps lstart，防 PID 复用误杀；迁移 v9） */
  readonly activeProcStartedAt: string | null;
  /** 活动子进程命令特征前缀（清理前双校验；迁移 v9） */
  readonly activeProcCmdSig: string | null;
  /** 主仓运行前关键配置 / hooks / packed-refs / refs 快照 JSON（迁移 v9） */
  readonly preRunGitSnapshotJson: string | null;
  /** 自动续跑唤醒时间 ISO（迁移 v9） */
  readonly resumeAfterAt: string | null;
  /** 限流等待自动续跑次数（与崩溃计数分离；迁移 v9） */
  readonly rateLimitResumeCount: number;
  /** 崩溃 / 网络失败 / 冷启动自动续跑次数（与限流计数分离；迁移 v9） */
  readonly crashResumeCount: number;
  /** 沙箱 EPERM / 路径拒绝记录（去重数组；迁移 v9） */
  readonly sandboxDenials: readonly string[];
  readonly result: unknown;
  readonly verify: unknown;
  readonly diffStat: string | null;
  /** 逐文件改动行数（Daemon 实测，迁移 v6）；旧任务为 null */
  readonly diffFiles: readonly DiffFile[] | null;
  /** 单轮墙钟覆盖（毫秒，迁移 v7；定时自动化的 timeoutMinutes）；null 用全局默认 */
  readonly wallClockMs: number | null;
  /** 下一轮 resume 时要注入的说明（Verify 报错、主管反馈、老板答复等） */
  readonly pendingNote: string | null;
  /** NEEDS_INPUT 的问题已升级给老板的时间（主管答不了 / 主管不可用）；主管统筹的任务只有升级后才进老板收件箱 */
  readonly escalatedAt: string | null;
  /** 5 段耗时拆解（毫秒；仅审计开启时写入，迁移 v10） */
  readonly queuedMs?: number | null;
  readonly setupMs?: number | null;
  readonly runningMs?: number | null;
  readonly verifyingMs?: number | null;
  readonly waitingMs?: number | null;
  readonly taskKind?: TaskKind | null;
  readonly rejectReasonCode?: ReasonCode | null;
  readonly cancelReasonCode?: ReasonCode | null;
  readonly xkeelGitSha?: string | null;
  readonly policyHash?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 项目级无沙箱授权（仅存 Daemon 本地 SQLite，绝不写入业务仓库；迁移 v9） */
export interface ProjectTrustGrant {
  readonly projectId: string;
  readonly machineIdHash: string;
  readonly repoRealpath: string;
  readonly remoteOriginSafe: string;
  readonly mode: 'unsandboxed';
  readonly grantedAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt: string;
  readonly latestTagSnapshot: string;
  readonly deployFilesHash: string;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
}

/** Daemon 合法 Git 引用写入登记（落库防崩溃后事后核对误冻结；迁移 v9） */
export interface DaemonGitWrite {
  readonly id: string;
  readonly projectId: string;
  readonly refName: string;
  readonly newOid: string;
  readonly recordedAt: string;
}

/** 活动子进程组身份（重启清理前用于防 PID 复用双校验） */
export interface ActiveProcessInfo {
  readonly pgid: number;
  readonly startedAt: string;
  readonly cmdSig: string;
}

export interface ApprovalRow {
  readonly id: string;
  readonly taskId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly riskRule: string;
  readonly reason: string;
  readonly status: 'pending' | 'allowed' | 'denied' | 'expired' | 'cancelled';
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export interface BossOverride {
  readonly id: number;
  readonly planId: string;
  readonly taskId: string | null;
  readonly note: string;
  readonly createdAt: string;
}

/** 允许直接改写的运行时列（不参与状态机，不 bump version） */
export interface PlanRuntimePatch {
  managerSessionId?: string | null;
  managerWakes?: number;
  integrationPath?: string | null;
  bossQuestion?: { question: string; options: string[]; recommended?: number | null } | null;
}
/** 一个文件相对集成分支的改动行数；二进制文件为 null */
export interface DiffFile {
  readonly path: string;
  /** 改名前的路径 */
  readonly oldPath?: string;
  readonly added: number | null;
  readonly deleted: number | null;
}

export interface TaskRuntimePatch {
  employeeSnapshot?: unknown;
  worktreePath?: string | null;
  sessionId?: string | null;
  sessionAdapter?: string | null;
  requestedMode?: ExecutionMode | null;
  effectiveMode?: ExecutionMode;
  preRunGitSnapshotJson?: string | null;
  resumeAfterAt?: string | null;
  result?: unknown;
  verify?: unknown;
  diffStat?: string | null;
  diffFiles?: readonly DiffFile[] | null;
  wallClockMs?: number | null;
  ownedPaths?: readonly string[];
  pendingNote?: string | null;
  escalatedAt?: string | null;
}

export interface AutomationRunRow {
  readonly id: string;
  readonly automationId: string;
  /** 触发点（UTC ISO）；试跑为点击时刻 */
  readonly scheduledFor: string;
  readonly firedAt: string | null;
  readonly trigger: 'schedule' | 'catch_up' | 'manual';
  readonly status: 'started' | 'skipped' | 'succeeded' | 'failed';
  readonly skipReason: string | null;
  readonly planId: string | null;
  readonly taskId: string | null;
  readonly finishedAt: string | null;
}

export interface AutomationStateRow {
  readonly automationId: string;
  readonly checkedThrough: string;
  readonly consecutiveFailures: number;
  readonly trippedAt: string | null;
}

interface RawAutomationRun {
  id: string;
  automation_id: string;
  scheduled_for: string;
  fired_at: string | null;
  trigger: AutomationRunRow['trigger'];
  status: AutomationRunRow['status'];
  skip_reason: string | null;
  plan_id: string | null;
  task_id: string | null;
  finished_at: string | null;
}

const toAutomationRun = (r: RawAutomationRun): AutomationRunRow => ({
  id: r.id,
  automationId: r.automation_id,
  scheduledFor: r.scheduled_for,
  firedAt: r.fired_at,
  trigger: r.trigger,
  status: r.status,
  skipReason: r.skip_reason,
  planId: r.plan_id,
  taskId: r.task_id,
  finishedAt: r.finished_at,
});

export class ConcurrentUpdateError extends Error {
  constructor(entity: string, id: string) {
    super(`${entity} ${id} 已被并发修改，请重新读取后重试`);
    this.name = 'ConcurrentUpdateError';
  }
}

interface RawPlan {
  id: string;
  project_id: string;
  manager_session_id: string | null;
  manager_wakes: number;
  integration_path: string | null;
  boss_question_json: string | null;
  input_trust?: string;
  overnight_enabled?: number;
  overnight_deadline_at?: string | null;
  max_crash_resumes?: number;
  frozen_reason?: string | null;
  cancel_reason_code?: string | null;
  freeze_verdict?: string | null;
  xkeel_git_sha?: string | null;
  title: string;
  goal: string;
  state: string;
  ctx_json: string;
  version: number;
  created_at: string;
  updated_at: string;
}

interface RawTask {
  id: string;
  employee_snapshot_json: string | null;
  worktree_path: string | null;
  session_id: string | null;
  session_adapter?: string | null;
  requested_mode?: string | null;
  effective_mode?: string;
  active_pgid?: number | null;
  active_proc_started_at?: string | null;
  active_proc_cmd_sig?: string | null;
  pre_run_git_snapshot_json?: string | null;
  resume_after_at?: string | null;
  rate_limit_resume_count?: number;
  crash_resume_count?: number;
  sandbox_denials_json?: string;
  result_json: string | null;
  verify_json: string | null;
  diff_stat: string | null;
  diff_files_json?: string | null;
  wall_clock_ms?: number | null;
  pending_note: string | null;
  escalated_at: string | null;
  queued_ms?: number | null;
  setup_ms?: number | null;
  running_ms?: number | null;
  verifying_ms?: number | null;
  waiting_ms?: number | null;
  task_kind?: string | null;
  reject_reason_code?: string | null;
  cancel_reason_code?: string | null;
  xkeel_git_sha?: string | null;
  policy_hash?: string | null;
  plan_id: string;
  title: string;
  brief: string;
  employee_id: string | null;
  depends_on_json: string;
  owned_paths_json?: string;
  state: string;
  ctx_json: string;
  version: number;
  created_at: string;
  updated_at: string;
}

interface RawTrustGrant {
  project_id: string;
  machine_id_hash: string;
  repo_realpath: string;
  remote_origin_safe: string;
  mode: string;
  granted_at: string;
  expires_at: string;
  last_used_at: string;
  latest_tag_snapshot: string;
  deploy_files_hash: string;
  revoked_at: string | null;
  revoke_reason: string | null;
}

interface RawDaemonGitWrite {
  id: string;
  project_id: string;
  ref_name: string;
  new_oid: string;
  recorded_at: string;
}

interface RawEvent {
  seq: number;
  ts: string;
  entity_type: string;
  entity_id: string;
  type: string;
  payload_json: string;
}

const parseOrNull = (s: string | null): unknown => (s === null ? null : JSON.parse(s));

const toPlan = (r: RawPlan): PlanRow => ({
  id: r.id,
  projectId: r.project_id,
  managerSessionId: r.manager_session_id,
  managerWakes: r.manager_wakes,
  integrationPath: r.integration_path,
  bossQuestion: parseOrNull(r.boss_question_json) as PlanRow['bossQuestion'],
  inputTrust: r.input_trust === 'trusted_local' ? 'trusted_local' : 'untrusted_external',
  overnightEnabled: Number(r.overnight_enabled ?? 0) === 1,
  overnightDeadlineAt: r.overnight_deadline_at ?? null,
  maxCrashResumes: r.max_crash_resumes ?? 3,
  frozenReason: r.frozen_reason ?? null,
  ...(r.cancel_reason_code !== undefined ? { cancelReasonCode: r.cancel_reason_code as ReasonCode | null } : {}),
  ...(r.freeze_verdict !== undefined ? { freezeVerdict: r.freeze_verdict as FreezeVerdict | null } : {}),
  ...(r.xkeel_git_sha !== undefined ? { xkeelGitSha: r.xkeel_git_sha } : {}),
  title: r.title,
  goal: r.goal,
  state: r.state as PlanState,
  ctx: JSON.parse(r.ctx_json) as PlanCtx,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toExecutionMode = (v: string | null | undefined): ExecutionMode =>
  v === 'auto_in_sandbox' || v === 'unsandboxed' ? v : 'guarded';

const toOptionalExecutionMode = (v: string | null | undefined): ExecutionMode | null =>
  v === 'guarded' || v === 'auto_in_sandbox' || v === 'unsandboxed' ? v : null;

export const MAX_SANDBOX_DENIALS = 200;
export const MAX_SANDBOX_DENIAL_LENGTH = 1024;

function parseSandboxDenials(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    return [];
  }
}

const toTask = (r: RawTask): TaskRow => ({
  id: r.id,
  planId: r.plan_id,
  title: r.title,
  brief: r.brief,
  employeeId: r.employee_id,
  dependsOn: JSON.parse(r.depends_on_json) as string[],
  ownedPaths: r.owned_paths_json ? (JSON.parse(r.owned_paths_json) as string[]) : [],
  state: r.state as TaskState,
  ctx: JSON.parse(r.ctx_json) as TaskCtx,
  version: r.version,
  employeeSnapshot: parseOrNull(r.employee_snapshot_json),
  worktreePath: r.worktree_path,
  sessionId: r.session_id,
  sessionAdapter: r.session_adapter ?? null,
  requestedMode: toOptionalExecutionMode(r.requested_mode),
  effectiveMode: toExecutionMode(r.effective_mode),
  activePgid: r.active_pgid ?? null,
  activeProcStartedAt: r.active_proc_started_at ?? null,
  activeProcCmdSig: r.active_proc_cmd_sig ?? null,
  preRunGitSnapshotJson: r.pre_run_git_snapshot_json ?? null,
  resumeAfterAt: r.resume_after_at ?? null,
  rateLimitResumeCount: r.rate_limit_resume_count ?? 0,
  crashResumeCount: r.crash_resume_count ?? 0,
  sandboxDenials: parseSandboxDenials(r.sandbox_denials_json),
  result: parseOrNull(r.result_json),
  verify: parseOrNull(r.verify_json),
  diffStat: r.diff_stat,
  diffFiles: parseOrNull(r.diff_files_json ?? null) as readonly DiffFile[] | null,
  wallClockMs: r.wall_clock_ms ?? null,
  pendingNote: r.pending_note,
  escalatedAt: r.escalated_at ?? null,
  ...(r.queued_ms !== undefined ? { queuedMs: r.queued_ms } : {}),
  ...(r.setup_ms !== undefined ? { setupMs: r.setup_ms } : {}),
  ...(r.running_ms !== undefined ? { runningMs: r.running_ms } : {}),
  ...(r.verifying_ms !== undefined ? { verifyingMs: r.verifying_ms } : {}),
  ...(r.waiting_ms !== undefined ? { waitingMs: r.waiting_ms } : {}),
  ...(r.task_kind !== undefined ? { taskKind: r.task_kind as TaskKind | null } : {}),
  ...(r.reject_reason_code !== undefined ? { rejectReasonCode: r.reject_reason_code as ReasonCode | null } : {}),
  ...(r.cancel_reason_code !== undefined ? { cancelReasonCode: r.cancel_reason_code as ReasonCode | null } : {}),
  ...(r.xkeel_git_sha !== undefined ? { xkeelGitSha: r.xkeel_git_sha } : {}),
  ...(r.policy_hash !== undefined ? { policyHash: r.policy_hash } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toTrustGrant = (r: RawTrustGrant): ProjectTrustGrant => ({
  projectId: r.project_id,
  machineIdHash: r.machine_id_hash,
  repoRealpath: r.repo_realpath,
  remoteOriginSafe: r.remote_origin_safe,
  mode: r.mode as 'unsandboxed',
  grantedAt: r.granted_at,
  expiresAt: r.expires_at,
  lastUsedAt: r.last_used_at,
  latestTagSnapshot: r.latest_tag_snapshot,
  deployFilesHash: r.deploy_files_hash,
  revokedAt: r.revoked_at,
  revokeReason: r.revoke_reason,
});

const toDaemonGitWrite = (r: RawDaemonGitWrite): DaemonGitWrite => ({
  id: r.id,
  projectId: r.project_id,
  refName: r.ref_name,
  newOid: r.new_oid,
  recordedAt: r.recorded_at,
});

const toEvent = (r: RawEvent): StoredEvent => ({
  seq: r.seq,
  ts: r.ts,
  entityType: r.entity_type as StoredEvent['entityType'],
  entityId: r.entity_id,
  type: r.type,
  payload: JSON.parse(r.payload_json),
});

export type ChatRole = 'boss' | 'chief' | 'employee' | 'system';

/** 一步工具调用的脱敏简述（支撑「工作了 Xs · N 步」折叠条） */
export interface ChatStepSummary {
  readonly tool: string;
  /** 脱敏且截断至 ≤ 120 字符：读取的文件、检索关键词等；不含命令输出与凭据 */
  readonly summary: string;
}

export interface ChatImageAttachment {
  readonly id: string;
  readonly url: string;
  readonly name: string;
  readonly mime: string;
  readonly absPath?: string;
}

export interface ChatMessageMeta {
  readonly turnId?: string;
  readonly durationMs?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number | null;
  readonly steps?: readonly ChatStepSummary[];
  readonly files?: readonly string[];
  /** 这一轮改动过的文件 */
  readonly changed?: readonly string[];
  /** 这一轮生成或改动、现在还在的文件（绝对路径），供点开预览 */
  readonly outputs?: readonly string[];
  /** 老板已存入知识库的相对路径 */
  readonly savedToKb?: string | null;
  /** 老板在消息中附带的图片 */
  readonly images?: readonly ChatImageAttachment[];
}

export interface ChatMessage {
  readonly id: number;
  /** 所属会话线程；v5 之前的历史消息在归并前为 null */
  readonly threadId: string | null;
  readonly role: ChatRole;
  readonly content: string;
  /** 系统卡片（计划进展、提议、任务等），可选 */
  readonly card: unknown;
  readonly meta: ChatMessageMeta | null;
  readonly createdAt: string;
}

export type ChatPermission = 'ask' | 'full';
/** 上次选择的档位，新对话沿用 */
const CHAT_PERMISSION_KV = 'chat_permission_last';

/** 对话中等用户处理的授权或提问；payload 与 answer 已脱敏 */
export interface ChatRequestRow {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly kind: 'permission' | 'question';
  readonly payload: unknown;
  readonly status: 'pending' | 'answered' | 'denied' | 'expired';
  readonly answer: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 员工会话线程（设计 §5.1）：每个员工至多一个主聊天（isPrimary），其余为专题会话 */
export interface BotThreadRow {
  readonly id: string;
  readonly employeeId: string;
  readonly title: string;
  readonly isPrimary: boolean;
  readonly projectId: string | null;
  readonly adapterSessionId: string | null;
  /** adapterSessionId 属于哪个工具；与员工当前工具不同时不续接 */
  readonly sessionAdapter: string | null;
  /** 对话的权限档位：需要时问我 / 全部允许 */
  readonly permission: ChatPermission;
  /** 当前会话以哪种方式开始；只读时代的旧会话不能直接续接 */
  readonly runtime: 'readonly' | 'native';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TaskDraftStatus = 'pending' | 'ready' | 'started' | 'dismissed';

/** Bot 在对话里起草的任务卡 */
export interface TaskDraftRow {
  readonly id: string;
  readonly threadId: string;
  /** 展示这张卡的回复消息；轮次成功后才有 */
  readonly messageId: number | null;
  /** 起草的 Bot（执行的 Bot 以任务为准） */
  readonly employeeId: string;
  readonly turnId: string;
  /** null 表示个人工作区 */
  readonly projectId: string | null;
  readonly title: string;
  readonly brief: string;
  readonly status: TaskDraftStatus;
  readonly revision: number;
  readonly planId: string | null;
  readonly taskId: string | null;
  /** 已投递到对话的最后一条状态事件序号 */
  readonly lastCardSeq: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThreadStats {
  readonly messageCount: number;
  readonly lastPreview: string | null;
}

export type ProposalKind = 'project' | 'hire';
export type ProposalStatus = 'pending' | 'approved' | 'rejected';

export interface ProposalRow {
  readonly id: string;
  readonly kind: ProposalKind;
  readonly status: ProposalStatus;
  readonly payload: unknown;
  readonly reason: string;
  readonly proposedBy: string;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly decisionNote: string | null;
  readonly result: unknown;
}

export type UsageKind = 'chief' | 'manager' | 'reviewer' | 'employee' | 'employee_chat';
/** running：轮次进行中；interrupted：Daemon 重启时发现仍是 running（进程已不在） */
export type UsageOutcome = 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'interrupted' | 'backfilled';
export const USAGE_GROUPS = ['adapter', 'employee', 'project', 'plan', 'kind', 'day'] as const;
export type UsageGroupBy = (typeof USAGE_GROUPS)[number];

export interface UsageStart {
  readonly turnId: string;
  readonly kind: UsageKind;
  readonly adapter: string;
  readonly model: string | null;
  readonly employeeId: string | null;
  readonly projectId: string | null;
  readonly planId: string | null;
  readonly taskId: string | null;
  /** 以下为 M1.5 P0 本地审计扩展字段；off 档不传（落库保持 NULL） */
  readonly audit?: {
    readonly turnPurpose?: TurnPurpose | null;
    readonly resumed?: boolean | null;
    readonly effort?: string | null;
    readonly executionMode?: ExecutionMode | null;
    readonly promptChars?: number | null;
    readonly xkeelVersion?: string | null;
    readonly xkeelGitSha?: string | null;
    readonly promptHash?: string | null;
    readonly policyHash?: string | null;
  };
}

export interface UsageBreakdown {
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly thoughtTokens?: number | undefined;
}

export interface UsageTotals {
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** 带金额的轮次合计；没有任何带金额的轮次时为 null（不估价） */
  readonly costUsd: number | null;
  /** 带金额的轮次数：小于 turns 时说明金额不完整 */
  readonly costedTurns: number;
  readonly durationMs: number;
  /** M1.5 已采集的缓存读取 Token 合计；全部为 NULL 时返回 null（绝不伪造 0） */
  readonly cacheReadTokens: number | null;
  /** M1.5 已采集的缓存写入 Token 合计；全部为 NULL 时返回 null */
  readonly cacheWriteTokens: number | null;
  /** M1.5 已采集的思考链 Token 合计；全部为 NULL 时返回 null */
  readonly thoughtTokens: number | null;
}

export interface UsageGroup extends UsageTotals {
  readonly key: string | null;
}

export type DeliverableStatusFilter = 'all' | 'reviewing' | 'rework' | 'completed' | 'conflict';

export const MAX_RECENT_EVENTS_LIMIT = 200;
export const MAX_PLAN_TIMELINE_EVENTS = 2000;
export const MAX_DELIVERABLES_LIMIT = 100;

export interface RecentEventsPage {
  readonly events: StoredEvent[];
  readonly hasMore: boolean;
  readonly nextBeforeSeq: number | null;
}

export interface PlanTimelineEvents {
  readonly events: StoredEvent[];
  readonly truncated: boolean;
}

export interface DeliverableTaskRecord {
  readonly task: TaskRow;
  readonly plan: PlanRow;
}

const GROUP_EXPR: Record<UsageGroupBy, string> = {
  adapter: 'adapter',
  employee: 'employee_id',
  project: 'project_id',
  plan: 'plan_id',
  kind: 'kind',
  // 按 Daemon 所在机器的本地日期（SQLite 的 localtime 修饰符用进程时区）
  day: "date(started_at, 'localtime')",
};

const TOTALS_SQL = `COUNT(*) AS turns, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens,
  SUM(cost_usd) AS costUsd, COUNT(cost_usd) AS costedTurns, COALESCE(SUM(duration_ms), 0) AS durationMs,
  SUM(cache_read_tokens) AS cacheReadTokens, SUM(cache_write_tokens) AS cacheWriteTokens, SUM(thought_tokens) AS thoughtTokens`;

const toNullableNumber = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const toTotals = (r: Record<string, unknown>): UsageTotals => ({
  turns: Number(r.turns),
  inputTokens: Number(r.inputTokens),
  outputTokens: Number(r.outputTokens),
  costUsd: toNullableNumber(r.costUsd),
  costedTurns: Number(r.costedTurns),
  durationMs: Number(r.durationMs),
  cacheReadTokens: toNullableNumber(r.cacheReadTokens),
  cacheWriteTokens: toNullableNumber(r.cacheWriteTokens),
  thoughtTokens: toNullableNumber(r.thoughtTokens),
});

export interface NewEvent {
  readonly entityType: StoredEvent['entityType'];
  readonly entityId: string;
  readonly type: string;
  readonly payload: unknown;
}

export class Store {
  readonly db: DatabaseSync;
  private readonly bus: EventBus;
  /** 事务内产生、提交后再广播的事件 */
  private pending: StoredEvent[] | null = null;

  constructor(dbPath: string, bus: EventBus) {
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 5000');
      migrate(this.db, undefined, dbPath === ':memory:' ? undefined : { dir: path.join(path.dirname(dbPath), 'backups') });
    } catch (e) {
      try {
        this.db.close();
      } catch {
        // 忽略关闭异常，保留原始初始化/迁移错误
      }
      throw e;
    }
    this.bus = bus;
  }

  close(): void {
    this.db.close();
  }

  /** 同步事务：fn 内的写入与事件要么全部提交，要么全部回滚；提交成功后才广播事件 */
  transaction<T>(fn: () => T): T {
    if (this.pending) return fn(); // 嵌套调用并入外层事务
    this.pending = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      const events = this.pending;
      this.pending = null;
      for (const e of events) this.bus.publish(e);
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      this.pending = null;
      throw e;
    }
  }

  appendEvent(e: NewEvent): StoredEvent {
    const ts = new Date().toISOString();
    const r = this.db
      .prepare('INSERT INTO events (ts, entity_type, entity_id, type, payload_json) VALUES (?, ?, ?, ?, ?)')
      .run(ts, e.entityType, e.entityId, e.type, JSON.stringify(e.payload));
    const stored: StoredEvent = { seq: Number(r.lastInsertRowid), ts, ...e };
    if (this.pending) this.pending.push(stored);
    else this.bus.publish(stored);
    return stored;
  }

  listEvents(afterSeq: number, limit = 500): StoredEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(afterSeq, limit) as unknown as RawEvent[]).map(toEvent);
  }

  /** 倒序分页查询最近活动事件（limit 钳制在 1..200） */
  listRecentEvents(limit = 50, beforeSeq?: number): RecentEventsPage {
    const clamped = Math.min(MAX_RECENT_EVENTS_LIMIT, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const rows = (
      beforeSeq !== undefined
        ? this.db.prepare('SELECT * FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(beforeSeq, clamped + 1)
        : this.db.prepare('SELECT * FROM events ORDER BY seq DESC LIMIT ?').all(clamped + 1)
    ) as unknown as RawEvent[];
    const hasMore = rows.length > clamped;
    const events = rows.slice(0, clamped).map(toEvent);
    const nextBeforeSeq = hasMore && events.length > 0 ? events[events.length - 1]!.seq : null;
    return { events, hasMore, nextBeforeSeq };
  }

  /** 查询指定计划及其全部下属任务的升序事件（单计划上限 2000 条并标注 truncated） */
  listPlanTimelineEvents(planId: string, limit = MAX_PLAN_TIMELINE_EVENTS): PlanTimelineEvents {
    const clamped = Math.min(MAX_PLAN_TIMELINE_EVENTS, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : MAX_PLAN_TIMELINE_EVENTS)));
    const taskIds = (this.db.prepare('SELECT id FROM tasks WHERE plan_id = ?').all(planId) as Array<{ id: string }>).map((r) => r.id);
    let rows: RawEvent[];
    if (taskIds.length === 0) {
      rows = this.db
        .prepare("SELECT * FROM events WHERE entity_type = 'plan' AND entity_id = ? ORDER BY seq ASC LIMIT ?")
        .all(planId, clamped + 1) as unknown as RawEvent[];
    } else {
      const placeholders = taskIds.map(() => '?').join(', ');
      rows = this.db
        .prepare(
          `SELECT * FROM events
           WHERE (entity_type = 'plan' AND entity_id = ?)
              OR (entity_type = 'task' AND entity_id IN (${placeholders}))
           ORDER BY seq ASC
           LIMIT ?`,
        )
        .all(planId, ...taskIds, clamped + 1) as unknown as RawEvent[];
    }
    const truncated = rows.length > clamped;
    return { events: rows.slice(0, clamped).map(toEvent), truncated };
  }

  /** 交付中心聚合查询：近期有产出或处于验收/返工/完成/冲突态的任务（最多 100 条） */
  listDeliverableTasks(opts: { readonly status?: DeliverableStatusFilter; readonly projectId?: string; readonly limit?: number } = {}): DeliverableTaskRecord[] {
    const status: DeliverableStatusFilter = opts.status ?? 'all';
    const limit = Math.min(MAX_DELIVERABLES_LIMIT, Math.max(1, Math.floor(Number.isFinite(opts.limit ?? MAX_DELIVERABLES_LIMIT) ? (opts.limit ?? MAX_DELIVERABLES_LIMIT) : MAX_DELIVERABLES_LIMIT)));
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (opts.projectId) {
      where.push('p.project_id = ?');
      args.push(opts.projectId);
    }
    switch (status) {
      case 'reviewing':
        where.push("t.state = 'REVIEWING'");
        break;
      case 'rework':
        where.push(
          "t.state NOT IN ('COMPLETED', 'CANCELLED', 'REVIEWING', 'MERGE_CONFLICT') AND (t.state = 'STALE' OR COALESCE(CAST(json_extract(t.ctx_json, '$.reworkCount') AS INTEGER), 0) > 0)",
        );
        break;
      case 'completed':
        where.push("t.state = 'COMPLETED'");
        break;
      case 'conflict':
        where.push("t.state = 'MERGE_CONFLICT'");
        break;
      case 'all':
        where.push(
          "(t.state IN ('REVIEWING', 'COMPLETED', 'MERGE_CONFLICT', 'STALE') OR (t.state NOT IN ('COMPLETED', 'CANCELLED') AND COALESCE(CAST(json_extract(t.ctx_json, '$.reworkCount') AS INTEGER), 0) > 0) OR (t.diff_files_json IS NOT NULL AND t.diff_files_json != '[]') OR (t.diff_stat IS NOT NULL AND TRIM(t.diff_stat) != ''))",
        );
        break;
    }
    const sql = `SELECT t.id AS taskId, p.id AS planId
      FROM tasks t
      JOIN plans p ON p.id = t.plan_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY t.updated_at DESC, t.rowid DESC
      LIMIT ?`;
    const refs = this.db.prepare(sql).all(...args, limit) as Array<{ taskId: string; planId: string }>;
    const plans = new Map<string, PlanRow>();
    const out: DeliverableTaskRecord[] = [];
    for (const ref of refs) {
      const task = this.getTask(ref.taskId);
      if (!task) continue;
      let plan = plans.get(ref.planId);
      if (!plan) {
        const fetched = this.getPlan(ref.planId);
        if (!fetched) continue;
        plan = fetched;
        plans.set(ref.planId, plan);
      }
      out.push({ task, plan });
    }
    return out;
  }

  /** 当前最大事件序号（控制台从这里开始订阅 SSE，避免重放全部历史） */
  lastEventSeq(): number {
    return Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events').get() as { s: number }).s);
  }

  /** 某个实体某一类型的全部事件，按时间正序（如任务的历次审阅批注） */
  // —— 定时自动化（迁移 v7） ——

  /** 插入一条运行记录；同一触发点已有记录时返回 null（幂等） */
  insertAutomationRun(r: Omit<AutomationRunRow, 'finishedAt'>): AutomationRunRow | null {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO automation_runs (id, automation_id, scheduled_for, fired_at, trigger, status, skip_reason, plan_id, task_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.id, r.automationId, r.scheduledFor, r.firedAt, r.trigger, r.status, r.skipReason, r.planId, r.taskId);
    return res.changes ? this.getAutomationRun(r.id) : null;
  }

  getAutomationRun(id: string): AutomationRunRow | null {
    const row = this.db.prepare('SELECT * FROM automation_runs WHERE id = ?').get(id) as RawAutomationRun | undefined;
    return row ? toAutomationRun(row) : null;
  }

  automationRunOfTask(taskId: string): AutomationRunRow | null {
    const row = this.db.prepare('SELECT * FROM automation_runs WHERE task_id = ?').get(taskId) as RawAutomationRun | undefined;
    return row ? toAutomationRun(row) : null;
  }

  patchAutomationRun(id: string, patch: { status?: AutomationRunRow['status']; planId?: string | null; taskId?: string | null; firedAt?: string | null; finishedAt?: string | null }): void {
    const cols: Record<string, string> = { status: 'status', planId: 'plan_id', taskId: 'task_id', firedAt: 'fired_at', finishedAt: 'finished_at' };
    const keys = Object.keys(patch).filter((k) => (patch as Record<string, unknown>)[k] !== undefined);
    if (!keys.length) return;
    this.db
      .prepare(`UPDATE automation_runs SET ${keys.map((k) => `${cols[k]} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => (patch as Record<string, string | null>)[k] ?? null), id);
  }

  /** 最近的运行记录（新的在前） */
  listAutomationRuns(automationId: string, limit = 50): AutomationRunRow[] {
    return (this.db.prepare('SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY scheduled_for DESC LIMIT ?').all(automationId, limit) as unknown as RawAutomationRun[]).map(toAutomationRun);
  }

  /** 实际开跑过的（有任务的）运行，新的在前 */
  listAutomationRunsWithTask(automationId: string, limit = 50): AutomationRunRow[] {
    return (
      this.db.prepare('SELECT * FROM automation_runs WHERE automation_id = ? AND task_id IS NOT NULL ORDER BY fired_at DESC LIMIT ?').all(automationId, limit) as unknown as RawAutomationRun[]
    ).map(toAutomationRun);
  }

  /** 本自动化在 since 之后开跑的运行合计 Token（输入 + 输出） */
  automationTokensSince(automationId: string, since: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) AS n FROM usage_stats u
         JOIN automation_runs r ON r.plan_id = u.plan_id
         WHERE r.automation_id = ? AND r.fired_at >= ?`,
      )
      .get(automationId, since) as { n: number };
    return Number(row.n);
  }

  getAutomationState(automationId: string): AutomationStateRow | null {
    const row = this.db.prepare('SELECT * FROM automation_state WHERE automation_id = ?').get(automationId) as
      | { automation_id: string; checked_through: string; consecutive_failures: number; tripped_at: string | null }
      | undefined;
    return row ? { automationId: row.automation_id, checkedThrough: row.checked_through, consecutiveFailures: row.consecutive_failures, trippedAt: row.tripped_at } : null;
  }

  putAutomationState(s: AutomationStateRow): void {
    this.db
      .prepare(
        `INSERT INTO automation_state (automation_id, checked_through, consecutive_failures, tripped_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (automation_id) DO UPDATE SET checked_through = excluded.checked_through, consecutive_failures = excluded.consecutive_failures, tripped_at = excluded.tripped_at`,
      )
      .run(s.automationId, s.checkedThrough, s.consecutiveFailures, s.trippedAt);
  }

  /** 任务 id → 自动化 id（overview 给任务打「⏱」标记用） */
  automationOfTasks(taskIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (!taskIds.length) return out;
    const rows = this.db.prepare(`SELECT task_id, automation_id FROM automation_runs WHERE task_id IN (${taskIds.map(() => '?').join(',')})`).all(...taskIds) as Array<{
      task_id: string;
      automation_id: string;
    }>;
    for (const r of rows) out.set(r.task_id, r.automation_id);
    return out;
  }

  listEntityEventsOfType(entityType: StoredEvent['entityType'], entityId: string, type: string): StoredEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE entity_type = ? AND entity_id = ? AND type = ? ORDER BY seq').all(entityType, entityId, type) as unknown as RawEvent[]).map(toEvent);
  }

  listReviewEvents(taskId: string): StoredEvent[] {
    return (
      this.db
        .prepare("SELECT * FROM events WHERE entity_type = 'task' AND entity_id = ? AND type IN ('task.review_started', 'task.review_finished', 'task.review_dismissed') ORDER BY seq")
        .all(taskId) as unknown as RawEvent[]
    ).map(toEvent);
  }

  /** 交付越出声明范围、正等用户允许或退回（以最近一次核对或允许的记录为准） */
  scopeWaiting(task: TaskRow): boolean {
    return task.state === 'REVIEWING' && ['outside', 'unknown'].includes(this.lastScope(task) ?? '');
  }

  /** 最近一次范围核对的结论；用户允许之后为 allowed，没有记录时为 null */
  lastScope(task: Pick<TaskRow, 'id' | 'ownedPaths'>): string | null {
    if (!task.ownedPaths?.length) return null;
    const row = this.db
      .prepare("SELECT * FROM events WHERE entity_type = 'task' AND entity_id = ? AND type IN ('task.scope_checked', 'task.scope_exception') ORDER BY seq DESC LIMIT 1")
      .get(task.id) as unknown as RawEvent | undefined;
    if (!row) return null;
    const e = toEvent(row);
    return e.type === 'task.scope_exception' ? 'allowed' : ((e.payload as { status?: string }).status ?? null);
  }

  /** 某个实体最近的事件（任务详情抽屉用），按时间正序 */
  listEntityEvents(entityType: StoredEvent['entityType'], entityId: string, limit = 200): StoredEvent[] {
    return (
      this.db.prepare('SELECT * FROM events WHERE entity_type = ? AND entity_id = ? ORDER BY seq DESC LIMIT ?').all(entityType, entityId, limit) as unknown as RawEvent[]
    )
      .map(toEvent)
      .reverse();
  }

  insertPlan(p: {
    id: string;
    projectId: string;
    title: string;
    goal: string;
    state: PlanState;
    ctx: PlanCtx;
    /** 计划输入来源；未显式提供或非法值一律按 AC-4.3 默认 'untrusted_external'（来源不明取严） */
    inputTrust?: InputTrust;
    overnightEnabled?: boolean;
    overnightDeadlineAt?: string | null;
    maxCrashResumes?: number;
  }): PlanRow {
    const now = new Date().toISOString();
    const inputTrust: InputTrust = p.inputTrust === 'trusted_local' ? 'trusted_local' : 'untrusted_external';
    this.db
      .prepare(
        `INSERT INTO plans (id, project_id, title, goal, state, ctx_json, input_trust, overnight_enabled, overnight_deadline_at, max_crash_resumes, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        p.id,
        p.projectId,
        p.title,
        p.goal,
        p.state,
        JSON.stringify(p.ctx),
        inputTrust,
        p.overnightEnabled ? 1 : 0,
        p.overnightDeadlineAt ?? null,
        p.maxCrashResumes ?? 3,
        now,
        now,
      );
    return this.getPlan(p.id) as PlanRow;
  }

  getPlan(id: string): PlanRow | null {
    const r = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(id) as RawPlan | undefined;
    return r ? toPlan(r) : null;
  }

  listPlans(): PlanRow[] {
    return (this.db.prepare('SELECT * FROM plans ORDER BY created_at DESC, rowid DESC').all() as unknown as RawPlan[]).map(toPlan);
  }

  updatePlanState(id: string, expectedVersion: number, state: PlanState, ctx: PlanCtx): PlanRow {
    const r = this.db
      .prepare('UPDATE plans SET state = ?, ctx_json = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?')
      .run(state, JSON.stringify(ctx), new Date().toISOString(), id, expectedVersion);
    if (r.changes !== 1) throw new ConcurrentUpdateError('Plan', id);
    return this.getPlan(id) as PlanRow;
  }

  insertTask(t: {
    id: string;
    planId: string;
    title: string;
    brief: string;
    employeeId: string | null;
    dependsOn: readonly string[];
    ownedPaths?: readonly string[];
    requestedMode?: ExecutionMode | null;
    effectiveMode?: ExecutionMode;
    state: TaskState;
    ctx: TaskCtx;
  }): TaskRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (id, plan_id, title, brief, employee_id, depends_on_json, owned_paths_json, requested_mode, effective_mode, state, ctx_json, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        t.id,
        t.planId,
        t.title,
        t.brief,
        t.employeeId,
        JSON.stringify(t.dependsOn),
        JSON.stringify(t.ownedPaths ?? []),
        t.requestedMode ?? null,
        t.effectiveMode ?? 'guarded',
        t.state,
        JSON.stringify(t.ctx),
        now,
        now,
      );
    return this.getTask(t.id) as TaskRow;
  }

  getTask(id: string): TaskRow | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as RawTask | undefined;
    return r ? toTask(r) : null;
  }

  listTasks(planId?: string): TaskRow[] {
    const rows = planId
      ? this.db.prepare('SELECT * FROM tasks WHERE plan_id = ? ORDER BY created_at, rowid').all(planId)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at, rowid').all();
    return (rows as unknown as RawTask[]).map(toTask);
  }

  updateTaskState(id: string, expectedVersion: number, state: TaskState, ctx: TaskCtx): TaskRow {
    const r = this.db
      .prepare('UPDATE tasks SET state = ?, ctx_json = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?')
      .run(state, JSON.stringify(ctx), new Date().toISOString(), id, expectedVersion);
    if (r.changes !== 1) throw new ConcurrentUpdateError('Task', id);
    return this.getTask(id) as TaskRow;
  }

  patchPlan(id: string, patch: PlanRuntimePatch): PlanRow {
    const cols: Record<keyof PlanRuntimePatch, string> = {
      managerSessionId: 'manager_session_id',
      managerWakes: 'manager_wakes',
      integrationPath: 'integration_path',
      bossQuestion: 'boss_question_json',
    };
    this.patch('plans', id, cols, patch as Record<string, unknown>, ['bossQuestion']);
    return this.getPlan(id) as PlanRow;
  }

  patchTask(id: string, patch: TaskRuntimePatch): TaskRow {
    const cols: Record<keyof TaskRuntimePatch, string> = {
      employeeSnapshot: 'employee_snapshot_json',
      worktreePath: 'worktree_path',
      sessionId: 'session_id',
      sessionAdapter: 'session_adapter',
      requestedMode: 'requested_mode',
      effectiveMode: 'effective_mode',
      preRunGitSnapshotJson: 'pre_run_git_snapshot_json',
      resumeAfterAt: 'resume_after_at',
      result: 'result_json',
      verify: 'verify_json',
      diffStat: 'diff_stat',
      diffFiles: 'diff_files_json',
      wallClockMs: 'wall_clock_ms',
      ownedPaths: 'owned_paths_json',
      pendingNote: 'pending_note',
      escalatedAt: 'escalated_at',
    };
    this.patch('tasks', id, cols, patch as Record<string, unknown>, ['employeeSnapshot', 'result', 'verify', 'diffFiles', 'ownedPaths']);
    return this.getTask(id) as TaskRow;
  }

  // ───────────── M1：过夜配置、计划冻结、信任授权与合法 Git 写入登记（迁移 v9） ─────────────

  /** 设置计划的过夜续航配置 */
  setPlanOvernight(planId: string, opts: { enabled: boolean; deadlineAt?: string | null; maxCrashResumes?: number }): PlanRow {
    if (opts.maxCrashResumes !== undefined && (!Number.isInteger(opts.maxCrashResumes) || opts.maxCrashResumes < 0)) {
      throw new Error(`maxCrashResumes 必须为非负整数，收到：${opts.maxCrashResumes}`);
    }
    const sets = ['overnight_enabled = ?', 'updated_at = ?'];
    const args: Array<string | number | null> = [opts.enabled ? 1 : 0, new Date().toISOString()];
    if (opts.deadlineAt !== undefined) {
      sets.push('overnight_deadline_at = ?');
      args.push(opts.deadlineAt);
    }
    if (opts.maxCrashResumes !== undefined) {
      sets.push('max_crash_resumes = ?');
      args.push(opts.maxCrashResumes);
    }
    const r = this.db.prepare(`UPDATE plans SET ${sets.join(', ')} WHERE id = ?`).run(...args, planId);
    if (r.changes !== 1) throw new Error(`plans ${planId} 不存在`);
    return this.getPlan(planId) as PlanRow;
  }

  /**
   * 计划级输入来源单调收紧：一旦变为 untrusted_external，永远不可放宽回 trusted_local。
   * 使用单条 SQL CASE 原子执行，避免并发读改写放宽。
   */
  tightenPlanInputTrust(planId: string, trust: InputTrust): PlanRow {
    const incoming: InputTrust = trust === 'trusted_local' ? 'trusted_local' : 'untrusted_external';
    const r = this.db
      .prepare(
        `UPDATE plans
         SET input_trust = CASE
           WHEN input_trust = 'untrusted_external' OR ? = 'untrusted_external' THEN 'untrusted_external'
           ELSE 'trusted_local'
         END,
         updated_at = ?
         WHERE id = ?`,
      )
      .run(incoming, new Date().toISOString(), planId);
    if (r.changes !== 1) throw new Error(`plans ${planId} 不存在`);
    return this.getPlan(planId) as PlanRow;
  }

  /** 冻结计划：写入冻结原因，阻断后续派发、审批合并与外部认领；已有冻结原因时保留首次原因并追加新原因（去重） */
  freezePlan(planId: string, reason: string): PlanRow {
    const trimmed = reason.trim();
    if (!trimmed) throw new Error('冻结原因不能为空');
    return this.transaction(() => {
      const existing = this.getPlan(planId);
      if (!existing) throw new Error(`plans ${planId} 不存在`);
      let nextReason = trimmed;
      if (existing.frozenReason) {
        const parts = existing.frozenReason.split('\n');
        nextReason = parts.includes(trimmed) ? existing.frozenReason : `${existing.frozenReason}\n${trimmed}`;
      }
      this.db.prepare('UPDATE plans SET frozen_reason = ?, updated_at = ? WHERE id = ?').run(nextReason, new Date().toISOString(), planId);
      return this.getPlan(planId) as PlanRow;
    });
  }

  /** 老板经控制台核查后显式解冻计划 */
  unfreezePlan(planId: string): PlanRow {
    const r = this.db.prepare('UPDATE plans SET frozen_reason = NULL, updated_at = ? WHERE id = ?').run(new Date().toISOString(), planId);
    if (r.changes !== 1) throw new Error(`plans ${planId} 不存在`);
    return this.getPlan(planId) as PlanRow;
  }

  /** 设置任务生效执行档位（可选同时记录 requestedMode） */
  setTaskEffectiveMode(taskId: string, effectiveMode: ExecutionMode, requestedMode?: ExecutionMode | null): TaskRow {
    const now = new Date().toISOString();
    const r =
      requestedMode !== undefined
        ? this.db.prepare('UPDATE tasks SET effective_mode = ?, requested_mode = ?, updated_at = ? WHERE id = ?').run(effectiveMode, requestedMode, now, taskId)
        : this.db.prepare('UPDATE tasks SET effective_mode = ?, updated_at = ? WHERE id = ?').run(effectiveMode, now, taskId);
    if (r.changes !== 1) throw new Error(`tasks ${taskId} 不存在`);
    return this.getTask(taskId) as TaskRow;
  }

  /** 原子写入任务会话 ID 与所属适配器（清空 sessionId 时同步清空 sessionAdapter） */
  setTaskSession(taskId: string, sessionId: string | null, adapter: string | null): TaskRow {
    const r = this.db
      .prepare('UPDATE tasks SET session_id = ?, session_adapter = ?, updated_at = ? WHERE id = ?')
      .run(sessionId, sessionId === null ? null : adapter, new Date().toISOString(), taskId);
    if (r.changes !== 1) throw new Error(`tasks ${taskId} 不存在`);
    return this.getTask(taskId) as TaskRow;
  }

  /** 落库或清空活动子进程组身份（重启清理前防 PID 复用双校验） */
  setTaskActiveProcess(taskId: string, proc: ActiveProcessInfo | null): TaskRow {
    if (proc !== null && (!Number.isInteger(proc.pgid) || proc.pgid <= 0)) {
      throw new Error(`activePgid 必须为正整数，收到：${proc.pgid}`);
    }
    const r = this.db
      .prepare('UPDATE tasks SET active_pgid = ?, active_proc_started_at = ?, active_proc_cmd_sig = ?, updated_at = ? WHERE id = ?')
      .run(proc?.pgid ?? null, proc?.startedAt ?? null, proc?.cmdSig ?? null, new Date().toISOString(), taskId);
    if (r.changes !== 1) throw new Error(`tasks ${taskId} 不存在`);
    return this.getTask(taskId) as TaskRow;
  }

  /** 落库或清空任务运行前主仓快照 JSON */
  setTaskPreRunGitSnapshot(taskId: string, snapshotJson: string | null): TaskRow {
    const r = this.db
      .prepare('UPDATE tasks SET pre_run_git_snapshot_json = ?, updated_at = ? WHERE id = ?')
      .run(snapshotJson, new Date().toISOString(), taskId);
    if (r.changes !== 1) throw new Error(`tasks ${taskId} 不存在`);
    return this.getTask(taskId) as TaskRow;
  }

  /**
   * 登记任务自动续跑唤醒时间，并按类别原子递增分离计数器：
   * - 'rate_limit'：递增 rate_limit_resume_count（不受崩溃上限挤占）
   * - 'crash'：递增 crash_resume_count（崩溃 / 网络失败 / 会话冷启动）
   */
  scheduleTaskAutoResume(taskId: string, opts: { resumeAfterAt: string | null; kind: 'rate_limit' | 'crash' }): TaskRow {
    const col = opts.kind === 'rate_limit' ? 'rate_limit_resume_count' : 'crash_resume_count';
    const r = this.db
      .prepare(`UPDATE tasks SET resume_after_at = ?, ${col} = ${col} + 1, updated_at = ? WHERE id = ?`)
      .run(opts.resumeAfterAt, new Date().toISOString(), taskId);
    if (r.changes !== 1) throw new Error(`tasks ${taskId} 不存在`);
    return this.getTask(taskId) as TaskRow;
  }

  /** 去重追加任务的沙箱 EPERM / 路径拒绝记录（上限 200 条、每条最长 1024 字符） */
  appendTaskSandboxDenials(taskId: string, denials: readonly string[]): TaskRow {
    return this.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) throw new Error(`tasks ${taskId} 不存在`);
      const merged = task.sandboxDenials.slice(0, MAX_SANDBOX_DENIALS);
      const seen = new Set(merged);
      for (const raw of denials) {
        if (merged.length >= MAX_SANDBOX_DENIALS) break;
        const entry = raw.trim().slice(0, MAX_SANDBOX_DENIAL_LENGTH);
        if (!entry || seen.has(entry)) continue;
        seen.add(entry);
        merged.push(entry);
      }
      this.db.prepare('UPDATE tasks SET sandbox_denials_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(merged), new Date().toISOString(), taskId);
      return this.getTask(taskId) as TaskRow;
    });
  }

  getProjectTrustGrant(projectId: string): ProjectTrustGrant | null {
    const r = this.db.prepare('SELECT * FROM project_trust_grants WHERE project_id = ?').get(projectId) as RawTrustGrant | undefined;
    return r ? toTrustGrant(r) : null;
  }

  upsertProjectTrustGrant(grant: ProjectTrustGrant): ProjectTrustGrant {
    this.db
      .prepare(
        `INSERT INTO project_trust_grants (
           project_id, machine_id_hash, repo_realpath, remote_origin_safe, mode,
           granted_at, expires_at, last_used_at, latest_tag_snapshot, deploy_files_hash,
           revoked_at, revoke_reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           machine_id_hash = excluded.machine_id_hash,
           repo_realpath = excluded.repo_realpath,
           remote_origin_safe = excluded.remote_origin_safe,
           mode = excluded.mode,
           granted_at = excluded.granted_at,
           expires_at = excluded.expires_at,
           last_used_at = excluded.last_used_at,
           latest_tag_snapshot = excluded.latest_tag_snapshot,
           deploy_files_hash = excluded.deploy_files_hash,
           revoked_at = excluded.revoked_at,
           revoke_reason = excluded.revoke_reason`,
      )
      .run(
        grant.projectId,
        grant.machineIdHash,
        grant.repoRealpath,
        grant.remoteOriginSafe,
        grant.mode,
        grant.grantedAt,
        grant.expiresAt,
        grant.lastUsedAt,
        grant.latestTagSnapshot,
        grant.deployFilesHash,
        grant.revokedAt,
        grant.revokeReason,
      );
    return this.getProjectTrustGrant(grant.projectId) as ProjectTrustGrant;
  }

  /**
   * 刷新项目级无沙箱授权的最近使用时间（14 天不活跃窗口）。
   * 安全红线（AC-4.2）：仅允许由控制台浏览器 HttpOnly Cookie 批准计划或显式续期调用；
   * CLI（xkeel run）与定时自动化严禁调用此方法。
   */
  touchProjectTrustGrantUsed(projectId: string, nowIso = new Date().toISOString()): ProjectTrustGrant | null {
    const r = this.db.prepare('UPDATE project_trust_grants SET last_used_at = ? WHERE project_id = ? AND revoked_at IS NULL').run(nowIso, projectId);
    if (r.changes !== 1) return null;
    return this.getProjectTrustGrant(projectId);
  }

  revokeProjectTrustGrant(projectId: string, reason: string, nowIso = new Date().toISOString()): ProjectTrustGrant | null {
    const r = this.db.prepare('UPDATE project_trust_grants SET revoked_at = ?, revoke_reason = ? WHERE project_id = ?').run(nowIso, reason, projectId);
    if (r.changes !== 1) return null;
    return this.getProjectTrustGrant(projectId);
  }

  listProjectTrustGrants(): ProjectTrustGrant[] {
    return (this.db.prepare('SELECT * FROM project_trust_grants ORDER BY granted_at DESC, project_id ASC').all() as unknown as RawTrustGrant[]).map(toTrustGrant);
  }

  /** 登记一条 Daemon 合法的 Git 引用写入（供无沙箱事后核对豁免合法写入） */
  recordDaemonGitWrite(entry: { id?: string; projectId: string; refName: string; newOid: string; recordedAt?: string }): DaemonGitWrite {
    const id = entry.id ?? randomUUID();
    const recordedAt = entry.recordedAt ?? new Date().toISOString();
    this.db
      .prepare('INSERT INTO daemon_git_writes (id, project_id, ref_name, new_oid, recorded_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, entry.projectId, entry.refName, entry.newOid, recordedAt);
    return { id, projectId: entry.projectId, refName: entry.refName, newOid: entry.newOid, recordedAt };
  }

  listDaemonGitWrites(projectId: string, sinceIso?: string): DaemonGitWrite[] {
    const rows = sinceIso
      ? this.db.prepare('SELECT * FROM daemon_git_writes WHERE project_id = ? AND recorded_at >= ? ORDER BY recorded_at ASC, id ASC').all(projectId, sinceIso)
      : this.db.prepare('SELECT * FROM daemon_git_writes WHERE project_id = ? ORDER BY recorded_at ASC, id ASC').all(projectId);
    return (rows as unknown as RawDaemonGitWrite[]).map(toDaemonGitWrite);
  }

  pruneDaemonGitWrites(beforeIso: string): number {
    return Number(this.db.prepare('DELETE FROM daemon_git_writes WHERE recorded_at < ?').run(beforeIso).changes);
  }

  private patch(table: 'plans' | 'tasks', id: string, cols: Record<string, string>, patch: Record<string, unknown>, jsonKeys: string[]): void {
    const keys = Object.keys(patch).filter((k) => k in cols);
    if (!keys.length) return;
    const sets = keys.map((k) => `${cols[k]} = ?`).join(', ');
    const values = keys.map((k) => {
      const v = patch[k];
      if (jsonKeys.includes(k)) return v === null || v === undefined ? null : JSON.stringify(v);
      return (v ?? null) as string | number | null;
    });
    const r = this.db.prepare(`UPDATE ${table} SET ${sets}, updated_at = ? WHERE id = ?`).run(...values, new Date().toISOString(), id);
    if (r.changes !== 1) throw new Error(`${table} ${id} 不存在`);
  }

  insertApproval(a: { id: string; taskId: string; toolName: string; input: unknown; riskRule: string; reason: string }): ApprovalRow {
    this.db
      .prepare("INSERT INTO approvals (id, task_id, tool_name, input_json, risk_rule, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)")
      .run(a.id, a.taskId, a.toolName, JSON.stringify(a.input), a.riskRule, a.reason, new Date().toISOString());
    return this.getApproval(a.id) as ApprovalRow;
  }

  getApproval(id: string): ApprovalRow | null {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, string> | undefined;
    if (!r) return null;
    return {
      id: r.id as string,
      taskId: r.task_id as string,
      toolName: r.tool_name as string,
      input: JSON.parse(r.input_json as string),
      riskRule: r.risk_rule as string,
      reason: r.reason as string,
      status: r.status as ApprovalRow['status'],
      createdAt: r.created_at as string,
      decidedAt: (r.decided_at ?? null) as string | null,
    };
  }

  pendingApprovalForTask(taskId: string): ApprovalRow | null {
    const r = this.db.prepare("SELECT id FROM approvals WHERE task_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1").get(taskId) as
      | { id: string }
      | undefined;
    return r ? this.getApproval(r.id) : null;
  }

  decideApproval(id: string, status: Exclude<ApprovalRow['status'], 'pending'>): void {
    const r = this.db.prepare("UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(status, new Date().toISOString(), id);
    if (r.changes !== 1) throw new ConcurrentUpdateError('Approval', id);
  }

  // ───────────── 总控对话与提议（公司模型修订 §4、§8） ─────────────

  getKv(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setKv(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ───────────── 员工会话线程（多 Bot 聊天工作台 §5.1、§5.2） ─────────────

  /** 员工的主聊天线程，没有就建（部分唯一索引保证每人至多一个） */
  ensurePrimaryThread(employeeId: string): BotThreadRow {
    const found = this.db.prepare('SELECT * FROM bot_threads WHERE employee_id = ? AND is_primary = 1').get(employeeId) as Record<string, unknown> | undefined;
    if (found) return toThread(found);
    const now = new Date().toISOString();
    this.db
      .prepare('INSERT INTO bot_threads (id, employee_id, title, is_primary, permission, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(randomUUID(), employeeId, '主聊天', this.lastChatPermission(), now, now);
    return toThread(this.db.prepare('SELECT * FROM bot_threads WHERE employee_id = ? AND is_primary = 1').get(employeeId) as Record<string, unknown>);
  }

  /** v5 之前的总控消息（thread_id 为空）一次性归入指定线程；返回归并条数 */
  adoptLegacyMessages(threadId: string): number {
    return Number(this.db.prepare('UPDATE chat_messages SET thread_id = ? WHERE thread_id IS NULL').run(threadId).changes);
  }

  createThread(t: { id: string; employeeId: string; title: string; projectId?: string | null }): BotThreadRow {
    const now = new Date().toISOString();
    this.db
      .prepare('INSERT INTO bot_threads (id, employee_id, title, is_primary, project_id, permission, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?)')
      .run(t.id, t.employeeId, t.title, t.projectId ?? null, this.lastChatPermission(), now, now);
    return this.getThread(t.id) as BotThreadRow;
  }

  getThread(id: string): BotThreadRow | null {
    const r = this.db.prepare('SELECT * FROM bot_threads WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? toThread(r) : null;
  }

  /** 主聊天在前，其余按最近活动倒序 */
  listThreads(employeeId: string): BotThreadRow[] {
    return (this.db.prepare('SELECT * FROM bot_threads WHERE employee_id = ? ORDER BY is_primary DESC, updated_at DESC, id').all(employeeId) as Array<Record<string, unknown>>).map(toThread);
  }

  threadStats(threadId: string): ThreadStats {
    const n = this.db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id = ?').get(threadId) as { n: number };
    const last = this.db.prepare('SELECT content FROM chat_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1').get(threadId) as { content: string } | undefined;
    return { messageCount: Number(n.n), lastPreview: last ? preview(last.content) : null };
  }

  /** 会话续接 id 与它所属的工具一起写入（换工具后不续接） */
  patchThread(
    id: string,
    patch: { title?: string; projectId?: string | null; session?: { id: string; adapter: string } | null; permission?: ChatPermission; runtime?: BotThreadRow['runtime'] },
  ): BotThreadRow {
    const sets: string[] = [];
    const args: Array<string | null> = [];
    if (patch.title !== undefined) {
      sets.push('title = ?');
      args.push(patch.title);
    }
    if (patch.projectId !== undefined) {
      sets.push('project_id = ?');
      args.push(patch.projectId);
    }
    if (patch.session !== undefined) {
      sets.push('adapter_session_id = ?', 'session_adapter = ?');
      args.push(patch.session?.id ?? null, patch.session?.adapter ?? null);
    }
    if (patch.permission !== undefined) {
      sets.push('permission = ?');
      args.push(patch.permission);
      this.setKv(CHAT_PERMISSION_KV, patch.permission);
    }
    if (patch.runtime !== undefined) {
      sets.push('runtime = ?');
      args.push(patch.runtime);
    }
    if (sets.length) {
      sets.push('updated_at = ?');
      args.push(new Date().toISOString());
      this.db.prepare(`UPDATE bot_threads SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    }
    const t = this.getThread(id);
    if (!t) throw new Error(`线程不存在：${id}`);
    return t;
  }

  private lastChatPermission(): ChatPermission {
    return this.getKv(CHAT_PERMISSION_KV) === 'full' ? 'full' : 'ask';
  }

  addChatRequest(r: Pick<ChatRequestRow, 'id' | 'threadId' | 'turnId' | 'kind' | 'payload'>): void {
    const now = new Date().toISOString();
    this.db
      .prepare("INSERT INTO chat_requests (id, thread_id, turn_id, kind, payload_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)")
      .run(r.id, r.threadId, r.turnId, r.kind, JSON.stringify(r.payload), now, now);
  }

  getChatRequest(id: string): ChatRequestRow | null {
    const r = this.db.prepare('SELECT * FROM chat_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? toChatRequest(r) : null;
  }

  listChatRequests(threadId: string): ChatRequestRow[] {
    return (this.db.prepare('SELECT * FROM chat_requests WHERE thread_id = ? ORDER BY created_at, rowid').all(threadId) as Array<Record<string, unknown>>).map(toChatRequest);
  }

  /** 每个 Bot 还有几个请求在等用户 */
  pendingChatRequestCounts(): Map<string, number> {
    const rows = this.db.prepare("SELECT t.employee_id AS id, COUNT(*) AS n FROM chat_requests r JOIN bot_threads t ON t.id = r.thread_id WHERE r.status = 'pending' GROUP BY t.employee_id").all() as Array<{ id: string; n: number }>;
    return new Map(rows.map((r) => [r.id, Number(r.n)]));
  }

  /** 只有还在等待的请求能处理；返回 false 表示已处理过或已失效 */
  settleChatRequest(id: string, status: 'answered' | 'denied', answer: unknown): boolean {
    return Number(this.db.prepare("UPDATE chat_requests SET status = ?, answer_json = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(status, JSON.stringify(answer), new Date().toISOString(), id).changes) === 1;
  }

  /** 轮次结束（或启动时不传 turnId）：没处理的请求一律失效 */
  expireChatRequests(turnId?: string): number {
    const now = new Date().toISOString();
    const sql = "UPDATE chat_requests SET status = 'expired', updated_at = ? WHERE status = 'pending'";
    return Number((turnId === undefined ? this.db.prepare(sql).run(now) : this.db.prepare(`${sql} AND turn_id = ?`).run(now, turnId)).changes);
  }

  /** 删除专题会话及其消息；主聊天不可删 */
  deleteThread(id: string): void {
    this.transaction(() => {
      const t = this.getThread(id);
      if (!t) return;
      if (t.isPrimary) throw new PrimaryThreadError();
      this.db.prepare('DELETE FROM chat_messages WHERE thread_id = ?').run(id);
      this.db.prepare('DELETE FROM chat_requests WHERE thread_id = ?').run(id);
      // 已开始的草稿保留：任务状态还要据此找到起草的 Bot
      this.db.prepare("DELETE FROM task_drafts WHERE thread_id = ? AND status <> 'started'").run(id);
      this.db.prepare('DELETE FROM bot_threads WHERE id = ?').run(id);
    });
  }

  // ───────────── 任务卡草稿 ─────────────

  /** 同一轮重复起草以最后一次为准；草稿已生效后不再改动 */
  putPendingTaskDraft(d: { id: string; threadId: string; employeeId: string; turnId: string; projectId: string | null; title: string; brief: string }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO task_drafts (id, thread_id, employee_id, turn_id, project_id, title, brief, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(turn_id) DO UPDATE SET title = excluded.title, brief = excluded.brief, revision = revision + 1, updated_at = excluded.updated_at
         WHERE status = 'pending'`,
      )
      .run(d.id, d.threadId, d.employeeId, d.turnId, d.projectId, d.title, d.brief, now, now);
  }

  pendingTaskDraftOfTurn(turnId: string): TaskDraftRow | null {
    return this.taskDraftWhere("turn_id = ? AND status = 'pending'", turnId);
  }

  readyTaskDraft(id: string, messageId: number): void {
    this.db.prepare("UPDATE task_drafts SET status = 'ready', message_id = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(messageId, new Date().toISOString(), id);
  }

  /** 丢弃没有生效的草稿：指定轮次，或（启动时）全部遗留 */
  discardPendingTaskDrafts(turnId?: string): number {
    const r = turnId === undefined ? this.db.prepare("DELETE FROM task_drafts WHERE status = 'pending'").run() : this.db.prepare("DELETE FROM task_drafts WHERE status = 'pending' AND turn_id = ?").run(turnId);
    return Number(r.changes);
  }

  getTaskDraft(id: string): TaskDraftRow | null {
    return this.taskDraftWhere('id = ?', id);
  }

  taskDraftOfTask(taskId: string): TaskDraftRow | null {
    return this.taskDraftWhere('task_id = ?', taskId);
  }

  taskDraftOfPlan(planId: string): TaskDraftRow | null {
    return this.taskDraftWhere('plan_id = ?', planId);
  }

  private taskDraftWhere(where: string, arg: string): TaskDraftRow | null {
    const r = this.db.prepare(`SELECT * FROM task_drafts WHERE ${where}`).get(arg) as Record<string, unknown> | undefined;
    return r ? toTaskDraft(r) : null;
  }

  listThreadTaskDrafts(threadId: string): TaskDraftRow[] {
    return (this.db.prepare("SELECT * FROM task_drafts WHERE thread_id = ? AND status <> 'pending' ORDER BY message_id").all(threadId) as Array<Record<string, unknown>>).map(toTaskDraft);
  }

  /** 把草稿标为已开始；状态或版本已变时返回 false，由调用方回滚整个事务 */
  startTaskDraft(id: string, revision: number, o: { title: string; brief: string; projectId: string; planId: string; taskId: string }): boolean {
    const r = this.db
      .prepare("UPDATE task_drafts SET status = 'started', title = ?, brief = ?, project_id = ?, plan_id = ?, task_id = ?, updated_at = ? WHERE id = ? AND status = 'ready' AND revision = ?")
      .run(o.title, o.brief, o.projectId, o.planId, o.taskId, new Date().toISOString(), id, revision);
    return Number(r.changes) === 1;
  }

  dismissTaskDraft(id: string): boolean {
    return Number(this.db.prepare("UPDATE task_drafts SET status = 'dismissed', updated_at = ? WHERE id = ? AND status = 'ready'").run(new Date().toISOString(), id).changes) === 1;
  }

  /** 记下已投递的状态事件；同一事件重复到达时返回 false */
  advanceTaskDraftCard(id: string, seq: number): boolean {
    return Number(this.db.prepare('UPDATE task_drafts SET last_card_seq = ? WHERE id = ? AND last_card_seq < ?').run(seq, id, seq).changes) === 1;
  }

  /** 已开始的草稿还没投递到对话的状态事件（上次退出前没来得及投递的） */
  undeliveredTaskDraftEvents(): StoredEvent[] {
    return (
      this.db
        .prepare(
          `SELECT e.* FROM task_drafts d JOIN events e
             ON (e.entity_type = 'task' AND e.entity_id = d.task_id AND e.type IN ('task.created', 'task.transition'))
             OR (e.entity_type = 'plan' AND e.entity_id = d.plan_id AND e.type = 'plan.transition')
           WHERE d.status = 'started' AND e.seq > d.last_card_seq ORDER BY e.seq`,
        )
        .all() as unknown as RawEvent[]
    ).map(toEvent);
  }

  addThreadMessage(m: { threadId: string; role: ChatRole; content: string; card?: unknown; meta?: ChatMessageMeta | null }): ChatMessage {
    const createdAt = new Date().toISOString();
    const r = this.db
      .prepare('INSERT INTO chat_messages (thread_id, role, content, card_json, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(m.threadId, m.role, m.content, m.card === undefined ? null : JSON.stringify(m.card), m.meta ? JSON.stringify(m.meta) : null, createdAt);
    this.db.prepare('UPDATE bot_threads SET updated_at = ? WHERE id = ?').run(createdAt, m.threadId);
    return { id: Number(r.lastInsertRowid), threadId: m.threadId, role: m.role, content: m.content, card: m.card ?? null, meta: m.meta ?? null, createdAt };
  }

  getChatMessage(id: number): ChatMessage | null {
    const r = this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? toChatMessage(r) : null;
  }

  /** 合并更新消息的 meta（例如老板存入知识库后记下路径） */
  patchMessageMeta(id: number, patch: Partial<ChatMessageMeta>): void {
    const cur = this.getChatMessage(id);
    if (!cur) return;
    this.db.prepare('UPDATE chat_messages SET meta_json = ? WHERE id = ?').run(JSON.stringify({ ...(cur.meta ?? {}), ...patch }), id);
  }

  listThreadMessages(threadId: string, afterId = 0, limit = 200): ChatMessage[] {
    return (this.db.prepare('SELECT * FROM chat_messages WHERE thread_id = ? AND id > ? ORDER BY id LIMIT ?').all(threadId, afterId, limit) as Array<Record<string, unknown>>).map(toChatMessage);
  }

  /** 线程最近 N 条（给轮次冷启做上下文），按时间正序 */
  recentThreadMessages(threadId: string, limit: number): ChatMessage[] {
    return (this.db.prepare('SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY id DESC LIMIT ?').all(threadId, limit) as Array<Record<string, unknown>>).map(toChatMessage).reverse();
  }

  /** 每个任务进入当前状态的时间（最后一次 task.created / task.transition 事件，单条 SQL，供左栏「按项目」视图显示已持续时长） */
  taskStateSince(taskIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (!taskIds.length) return out;
    const rows = this.db
      .prepare(
        `SELECT entity_id AS id, MAX(ts) AS since FROM events
         WHERE entity_type = 'task' AND type IN ('task.created', 'task.transition') AND entity_id IN (${taskIds.map(() => '?').join(', ')})
         GROUP BY entity_id`,
      )
      .all(...taskIds) as Array<{ id: string; since: string }>;
    for (const r of rows) out.set(r.id, r.since);
    return out;
  }

  /** 每个员工所有线程里的最后一条消息（单条 SQL，供控制台首屏左栏） */
  lastMessageByEmployee(): Map<string, { preview: string; createdAt: string; role: ChatRole }> {
    const rows = this.db
      .prepare(
        `SELECT t.employee_id AS employeeId, m.content, m.created_at AS createdAt, m.role
         FROM chat_messages m JOIN bot_threads t ON t.id = m.thread_id
         WHERE m.id IN (SELECT MAX(m2.id) FROM chat_messages m2 JOIN bot_threads t2 ON t2.id = m2.thread_id GROUP BY t2.employee_id)`,
      )
      .all() as Array<{ employeeId: string; content: string; createdAt: string; role: ChatRole }>;
    return new Map(rows.map((r) => [r.employeeId, { preview: preview(r.content), createdAt: r.createdAt, role: r.role }]));
  }

  insertProposal(p: { id: string; kind: ProposalKind; payload: unknown; reason: string; proposedBy: string }): ProposalRow {
    this.db
      .prepare("INSERT INTO proposals (id, kind, status, payload_json, reason, proposed_by, created_at) VALUES (?, ?, 'pending', ?, ?, ?, ?)")
      .run(p.id, p.kind, JSON.stringify(p.payload), p.reason, p.proposedBy, new Date().toISOString());
    return this.getProposal(p.id) as ProposalRow;
  }

  getProposal(id: string): ProposalRow | null {
    const r = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: r.id as string,
      kind: r.kind as ProposalKind,
      status: r.status as ProposalStatus,
      payload: JSON.parse(r.payload_json as string),
      reason: r.reason as string,
      proposedBy: r.proposed_by as string,
      createdAt: r.created_at as string,
      decidedAt: (r.decided_at ?? null) as string | null,
      decisionNote: (r.decision_note ?? null) as string | null,
      result: r.result_json ? JSON.parse(r.result_json as string) : null,
    };
  }

  listProposals(status?: ProposalStatus): ProposalRow[] {
    const rows = (status
      ? this.db.prepare('SELECT id FROM proposals WHERE status = ? ORDER BY created_at, rowid').all(status)
      : this.db.prepare('SELECT id FROM proposals ORDER BY created_at, rowid').all()) as Array<{ id: string }>;
    return rows.map((r) => this.getProposal(r.id) as ProposalRow);
  }

  /** 乐观锁：只能从 pending 决定一次 */
  decideProposal(id: string, status: Exclude<ProposalStatus, 'pending'>, note: string | null, result: unknown): ProposalRow {
    const r = this.db
      .prepare("UPDATE proposals SET status = ?, decided_at = ?, decision_note = ?, result_json = ? WHERE id = ? AND status = 'pending'")
      .run(status, new Date().toISOString(), note, result === undefined ? null : JSON.stringify(result), id);
    if (r.changes !== 1) throw new ConcurrentUpdateError('Proposal', id);
    return this.getProposal(id) as ProposalRow;
  }

  // ───────── 用量台账（第 7 批） ─────────

  /** 轮次开始时登记一行（outcome=running）；Daemon 中途崩溃也不会漏记已花的额度 */
  startUsage(u: UsageStart): void {
    const a = u.audit;
    if (!a) {
      this.db
        .prepare(
          `INSERT INTO usage_stats (turn_id, kind, adapter, model, employee_id, project_id, plan_id, task_id, started_at, outcome)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`,
        )
        .run(u.turnId, u.kind, u.adapter, u.model, u.employeeId, u.projectId, u.planId, u.taskId, new Date().toISOString());
      return;
    }
    this.db
      .prepare(
        `INSERT INTO usage_stats (
           turn_id, kind, adapter, model, employee_id, project_id, plan_id, task_id, started_at, outcome,
           turn_purpose, resumed, effort, execution_mode, prompt_chars, xkeel_version, xkeel_git_sha, prompt_hash, policy_hash
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        u.turnId,
        u.kind,
        u.adapter,
        u.model,
        u.employeeId,
        u.projectId,
        u.planId,
        u.taskId,
        new Date().toISOString(),
        a.turnPurpose ?? null,
        a.resumed === null || a.resumed === undefined ? null : a.resumed ? 1 : 0,
        a.effort ?? null,
        a.executionMode ?? null,
        a.promptChars === null || a.promptChars === undefined ? null : Math.max(0, Math.round(a.promptChars)),
        a.xkeelVersion ?? null,
        a.xkeelGitSha ?? null,
        a.promptHash ?? null,
        a.policyHash ?? null,
      );
  }

  /** 补写运行中轮次的审计元数据（例如员工轮次在异步 prepare 后确定 resumed/effectiveMode/promptChars） */
  patchUsageAudit(
    turnId: string,
    patch: {
      readonly turnPurpose?: TurnPurpose;
      readonly resumed?: boolean;
      readonly executionMode?: ExecutionMode;
      readonly promptChars?: number;
    },
  ): void {
    const sets: string[] = [];
    const args: Array<string | number> = [];
    if (patch.turnPurpose !== undefined) {
      sets.push('turn_purpose = ?');
      args.push(patch.turnPurpose);
    }
    if (patch.resumed !== undefined) {
      sets.push('resumed = ?');
      args.push(patch.resumed ? 1 : 0);
    }
    if (patch.executionMode !== undefined) {
      sets.push('execution_mode = ?');
      args.push(patch.executionMode);
    }
    if (patch.promptChars !== undefined) {
      sets.push('prompt_chars = ?');
      args.push(Math.max(0, Math.round(patch.promptChars)));
    }
    if (!sets.length) return;
    args.push(turnId);
    this.db.prepare(`UPDATE usage_stats SET ${sets.join(', ')} WHERE turn_id = ?`).run(...args);
  }

  /** 累加一次 usage 事件（各适配器的 usage 都是增量）；breakdown 仅在审计开启时传入，未提供子字段保持 NULL */
  addUsage(turnId: string, inputTokens: number, outputTokens: number, costUsd: number | undefined, breakdown?: UsageBreakdown): void {
    const cleanOpt = (v: number | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null);
    const cr = cleanOpt(breakdown?.cacheReadTokens);
    const cw = cleanOpt(breakdown?.cacheWriteTokens);
    const th = cleanOpt(breakdown?.thoughtTokens);
    if (cr === null && cw === null && th === null) {
      this.db
        .prepare(
          `UPDATE usage_stats SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
             cost_usd = CASE WHEN ? IS NULL THEN cost_usd ELSE COALESCE(cost_usd, 0) + ? END
           WHERE turn_id = ?`,
        )
        .run(Math.max(0, Math.round(inputTokens)), Math.max(0, Math.round(outputTokens)), costUsd ?? null, costUsd ?? null, turnId);
      return;
    }
    this.db
      .prepare(
        `UPDATE usage_stats SET
           input_tokens = input_tokens + ?,
           output_tokens = output_tokens + ?,
           cost_usd = CASE WHEN ? IS NULL THEN cost_usd ELSE COALESCE(cost_usd, 0) + ? END,
           cache_read_tokens = CASE WHEN ? IS NULL THEN cache_read_tokens ELSE COALESCE(cache_read_tokens, 0) + ? END,
           cache_write_tokens = CASE WHEN ? IS NULL THEN cache_write_tokens ELSE COALESCE(cache_write_tokens, 0) + ? END,
           thought_tokens = CASE WHEN ? IS NULL THEN thought_tokens ELSE COALESCE(thought_tokens, 0) + ? END
         WHERE turn_id = ?`,
      )
      .run(
        Math.max(0, Math.round(inputTokens)),
        Math.max(0, Math.round(outputTokens)),
        costUsd ?? null,
        costUsd ?? null,
        cr,
        cr,
        cw,
        cw,
        th,
        th,
        turnId,
      );
  }

  /** 轮次收尾；只更新仍是 running 的行（重复调用无副作用）；toolStats 仅在审计开启时传入 */
  endUsage(
    turnId: string,
    outcome: Exclude<UsageOutcome, 'running' | 'backfilled' | 'interrupted'>,
    toolStats?: { readonly count: number; readonly summary: ToolCallSummary },
  ): void {
    const now = new Date();
    if (!toolStats) {
      this.db
        .prepare(
          `UPDATE usage_stats SET ended_at = ?, outcome = ?,
             duration_ms = MAX(0, CAST(ROUND((julianday(?) - julianday(started_at)) * 86400000) AS INTEGER))
           WHERE turn_id = ? AND outcome = 'running'`,
        )
        .run(now.toISOString(), outcome, now.toISOString(), turnId);
      return;
    }
    this.db
      .prepare(
        `UPDATE usage_stats SET ended_at = ?, outcome = ?,
           duration_ms = MAX(0, CAST(ROUND((julianday(?) - julianday(started_at)) * 86400000) AS INTEGER)),
           tool_calls_count = ?, tool_summary_json = ?
         WHERE turn_id = ? AND outcome = 'running'`,
      )
      .run(now.toISOString(), outcome, now.toISOString(), Math.max(0, Math.round(toolStats.count)), JSON.stringify(toolStats.summary), turnId);
  }

  // ───────── M1.5 P0 本地审计辅助写入与清理 ─────────

  /**
   * 删除早于 retentionDays 天的过期 events 行（仅在显式配置正整数保留期后调用）。
   * 仅清理 system 事件及已进入终态（或已不存在）的 plan / task 事件，避免误删仍在运行实体的历史事件；按批次删除避免长时间占用 WAL。
   */
  pruneEventsOlderThan(retentionDays: number, now: Date = new Date(), batchSize = 1000): number {
    if (!Number.isInteger(retentionDays) || retentionDays <= 0) return 0;
    const limit = Math.max(1, Math.min(10_000, Math.round(batchSize)));
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 3600_000).toISOString();
    const planTerminalSql = PLAN_TERMINAL_STATES.map((s) => `'${s}'`).join(', ');
    const taskTerminalSql = TASK_TERMINAL_STATES.map((s) => `'${s}'`).join(', ');
    const stmt = this.db.prepare(
      `DELETE FROM events
       WHERE seq IN (
         SELECT e.seq FROM events e
         WHERE e.ts < ?
           AND (
             e.entity_type = 'system'
             OR (e.entity_type = 'plan' AND NOT EXISTS (
               SELECT 1 FROM plans p WHERE p.id = e.entity_id AND p.state NOT IN (${planTerminalSql})
             ))
             OR (e.entity_type = 'task' AND NOT EXISTS (
               SELECT 1 FROM tasks t WHERE t.id = e.entity_id AND t.state NOT IN (${taskTerminalSql})
             ))
           )
         ORDER BY e.seq
         LIMIT ?
       )`,
    );
    let total = 0;
    while (true) {
      const deleted = Number(stmt.run(cutoff, limit).changes);
      total += deleted;
      if (deleted < limit) break;
    }
    return total;
  }

  /** 累加任务 5 段耗时（毫秒）；deltaMs 非正则忽略 */
  addTaskPhaseMs(taskId: string, phase: TaskPhase, deltaMs: number): void {
    const ms = Math.round(deltaMs);
    if (!Number.isFinite(ms) || ms < 0) return;
    const col: Record<TaskPhase, string> = {
      queued: 'queued_ms',
      setup: 'setup_ms',
      running: 'running_ms',
      verifying: 'verifying_ms',
      waiting: 'waiting_ms',
    };
    const column = col[phase];
    this.db.prepare(`UPDATE tasks SET ${column} = COALESCE(${column}, 0) + ? WHERE id = ?`).run(ms, taskId);
  }

  setTaskAuditMeta(taskId: string, meta: { readonly taskKind?: TaskKind | null; readonly xkeelGitSha?: string | null; readonly policyHash?: string | null }): void {
    this.db
      .prepare('UPDATE tasks SET task_kind = COALESCE(task_kind, ?), xkeel_git_sha = COALESCE(xkeel_git_sha, ?), policy_hash = COALESCE(policy_hash, ?) WHERE id = ?')
      .run(meta.taskKind ?? null, meta.xkeelGitSha ?? null, meta.policyHash ?? null, taskId);
  }

  setTaskReasonCode(taskId: string, kind: 'reject' | 'cancel', reasonCode: ReasonCode): void {
    const col = kind === 'reject' ? 'reject_reason_code' : 'cancel_reason_code';
    this.db.prepare(`UPDATE tasks SET ${col} = ? WHERE id = ?`).run(reasonCode, taskId);
  }

  setPlanAuditMeta(planId: string, meta: { readonly xkeelGitSha?: string | null }): void {
    this.db.prepare('UPDATE plans SET xkeel_git_sha = COALESCE(xkeel_git_sha, ?) WHERE id = ?').run(meta.xkeelGitSha ?? null, planId);
  }

  setPlanReasonCode(planId: string, reasonCode: ReasonCode): void {
    this.db.prepare('UPDATE plans SET cancel_reason_code = ? WHERE id = ?').run(reasonCode, planId);
  }

  setPlanFreezeVerdict(planId: string, verdict: FreezeVerdict): void {
    this.db.prepare('UPDATE plans SET freeze_verdict = ? WHERE id = ?').run(verdict, planId);
  }

  /** Daemon 启动时调用：上次异常退出遗留的 running 行标为 interrupted（耗时未知，留空） */
  markInterruptedUsage(): number {
    return Number(this.db.prepare(`UPDATE usage_stats SET outcome = 'interrupted' WHERE outcome = 'running'`).run().changes);
  }

  getUsage(turnId: string): Record<string, unknown> | null {
    return (this.db.prepare('SELECT * FROM usage_stats WHERE turn_id = ?').get(turnId) as Record<string, unknown> | undefined) ?? null;
  }

  /** [from, to) 时间范围（ISO 字符串）内的合计 */
  usageTotals(filter: { from?: string; to?: string; planId?: string; employeeId?: string }): UsageTotals {
    const { where, args } = usageWhere(filter);
    return toTotals(this.db.prepare(`SELECT ${TOTALS_SQL} FROM usage_stats ${where}`).get(...args) as Record<string, unknown>);
  }

  usageGroups(filter: { from?: string; to?: string }, groupBy: UsageGroupBy): UsageGroup[] {
    const { where, args } = usageWhere(filter);
    const expr = GROUP_EXPR[groupBy];
    const rows = this.db.prepare(`SELECT ${expr} AS key, ${TOTALS_SQL} FROM usage_stats ${where} GROUP BY ${expr} ORDER BY ${groupBy === 'day' ? 'key DESC' : 'inputTokens + outputTokens DESC'}`).all(...args) as Record<string, unknown>[];
    return rows.map((r) => ({ key: r.key === null || r.key === undefined ? null : String(r.key), ...toTotals(r) }));
  }

  addBossOverride(o: { planId: string; taskId: string | null; note: string }): BossOverride {
    const createdAt = new Date().toISOString();
    const r = this.db.prepare('INSERT INTO boss_overrides (plan_id, task_id, note, created_at) VALUES (?, ?, ?, ?)').run(o.planId, o.taskId, o.note, createdAt);
    return { id: Number(r.lastInsertRowid), ...o, createdAt };
  }

  listBossOverrides(planId: string, taskId?: string): BossOverride[] {
    const rows = (
      taskId
        ? this.db.prepare('SELECT * FROM boss_overrides WHERE plan_id = ? AND (task_id = ? OR task_id IS NULL) ORDER BY id').all(planId, taskId)
        : this.db.prepare('SELECT * FROM boss_overrides WHERE plan_id = ? ORDER BY id').all(planId)
    ) as Array<{ id: number; plan_id: string; task_id: string | null; note: string; created_at: string }>;
    return rows.map((r) => ({ id: r.id, planId: r.plan_id, taskId: r.task_id, note: r.note, createdAt: r.created_at }));
  }
}

function usageWhere(filter: { from?: string; to?: string; planId?: string; employeeId?: string }): { where: string; args: string[] } {
  const cond: string[] = [];
  const args: string[] = [];
  if (filter.from) {
    cond.push('started_at >= ?');
    args.push(filter.from);
  }
  if (filter.to) {
    cond.push('started_at < ?');
    args.push(filter.to);
  }
  if (filter.planId) {
    cond.push('plan_id = ?');
    args.push(filter.planId);
  }
  if (filter.employeeId) {
    cond.push('employee_id = ?');
    args.push(filter.employeeId);
  }
  return { where: cond.length ? `WHERE ${cond.join(' AND ')}` : '', args };
}

/** 试图删除主聊天（HTTP 层映射为 409） */
export class PrimaryThreadError extends Error {
  constructor() {
    super('主聊天不能删除，只能重置上下文');
    this.name = 'PrimaryThreadError';
  }
}

const preview = (content: string): string => content.replace(/\s+/g, ' ').trim().slice(0, 120);

function toThread(r: Record<string, unknown>): BotThreadRow {
  return {
    id: r.id as string,
    employeeId: r.employee_id as string,
    title: r.title as string,
    isPrimary: Number(r.is_primary) === 1,
    projectId: (r.project_id as string | null) ?? null,
    adapterSessionId: (r.adapter_session_id as string | null) ?? null,
    sessionAdapter: (r.session_adapter as string | null) ?? null,
    permission: r.permission as ChatPermission,
    runtime: r.runtime as BotThreadRow['runtime'],
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toChatRequest(r: Record<string, unknown>): ChatRequestRow {
  return {
    id: r.id as string,
    threadId: r.thread_id as string,
    turnId: r.turn_id as string,
    kind: r.kind as ChatRequestRow['kind'],
    payload: JSON.parse(r.payload_json as string),
    status: r.status as ChatRequestRow['status'],
    answer: r.answer_json === null ? null : JSON.parse(r.answer_json as string),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toTaskDraft(r: Record<string, unknown>): TaskDraftRow {
  return {
    id: r.id as string,
    threadId: r.thread_id as string,
    messageId: r.message_id === null ? null : Number(r.message_id),
    employeeId: r.employee_id as string,
    turnId: r.turn_id as string,
    projectId: (r.project_id as string | null) ?? null,
    title: r.title as string,
    brief: r.brief as string,
    status: r.status as TaskDraftStatus,
    revision: Number(r.revision),
    planId: (r.plan_id as string | null) ?? null,
    taskId: (r.task_id as string | null) ?? null,
    lastCardSeq: Number(r.last_card_seq),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toChatMessage(r: Record<string, unknown>): ChatMessage {
  return {
    id: Number(r.id),
    threadId: (r.thread_id as string | null) ?? null,
    role: r.role as ChatRole,
    content: r.content as string,
    card: r.card_json ? JSON.parse(r.card_json as string) : null,
    meta: r.meta_json ? (JSON.parse(r.meta_json as string) as ChatMessageMeta) : null,
    createdAt: r.created_at as string,
  };
}
