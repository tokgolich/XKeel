/** 与 Daemon 共用的数据类型（仅类型导入，不进打包产物） */
export type { AdapterModelEffortOption, AdapterModelOption, ExecutionMode, InputTrust } from '@xkeel/core';
export type {
  ApprovalRow,
  AuditLevel,
  AuditStatusSnapshot,
  BossOverride,
  BotThreadRow,
  ChatImageAttachment,
  ChatMessage,
  ChatMessageMeta,
  ChatRequestRow,
  ChatStepSummary,
  EffectiveAudit,
  FreezeVerdict,
  KnowledgeHit,
  PlanRow,
  ProposalRow,
  ReasonCode,
  StoredEvent,
  TaskDraftView,
  TaskKind,
  TaskRow,
  UsageGroupBy,
} from '@xkeel/daemon';
import type { ExecutionMode } from '@xkeel/core';
import type {
  ApprovalRow,
  AuditLevel,
  AuditStatusSnapshot,
  BotThreadRow,
  ChatMessageMeta,
  ChatRequestRow,
  ChatMessage,
  EffectiveAudit,
  PlanRow,
  StoredEvent,
  TaskDraftView,
  TaskRow,
  UsageGroup as DaemonUsageGroup,
  UsageGroupBy,
  UsageTotals as DaemonUsageTotals,
} from '@xkeel/daemon';

export type Access = 'boss' | 'read' | 'none';

/** M1.5 可选缓存/思考 Token 实测字段（全 NULL 时由后端返回 null，不伪造 0） */
export interface UsageCacheTokens {
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly thoughtTokens?: number | null;
}

export type UsageTotals = DaemonUsageTotals & UsageCacheTokens;
export type UsageGroup = DaemonUsageGroup & UsageCacheTokens;

/** 单文件 Diff 行数统计（二进制文件为 null） */
export interface DiffFileStat {
  readonly path: string;
  readonly added: number | null;
  readonly deleted: number | null;
}

/** 按引擎并发槽占用与上限 */
export interface AdapterConcurrency {
  readonly used: number;
  readonly limit: number;
}

/** macOS 防休眠守卫状态（caffeinate） */
export interface SleepGuardStatus {
  readonly active: boolean;
  readonly supported: boolean;
  readonly reason: string | null;
}

/** 收件箱中的安全冻结计划条目（对齐 daemon/src/domain/workflow.ts FrozenPlanInboxItem） */
export interface FrozenPlanInboxItem {
  readonly kind: 'plan_frozen';
  readonly priority?: number;
  readonly planId: string;
  readonly projectId: string;
  readonly planTitle: string;
  readonly planState: PlanRow['state'];
  readonly frozenReason: string;
  readonly title: string;
  readonly hint: string;
  readonly updatedAt: string;
}

/** 项目级无沙箱授权记录（对齐 daemon/src/db/store.ts ProjectTrustGrant） */
export interface ProjectTrustGrant {
  readonly projectId: string;
  readonly machineIdHash?: string;
  readonly repoRealpath: string;
  readonly remoteOriginSafe: string;
  readonly mode: 'unsandboxed';
  readonly grantedAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt: string;
  readonly latestTagSnapshot?: string;
  readonly deployFilesHash?: string;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
}

export type TrustGrantStatus = 'none' | 'active' | 'revoked' | 'expired' | 'invalid';

export interface TrustGrantEvaluation {
  readonly valid: boolean;
  readonly effectiveMode: 'unsandboxed' | 'guarded';
  readonly reason?: string;
  readonly detail?: string;
  readonly shouldRevoke?: boolean;
  readonly expiresAt?: string;
  readonly idleExpiresAt?: string;
  readonly effectiveExpiresAt?: string;
}

/** GET /api/projects/:id/trust 契约（兼容 grantStatus 为枚举字符串或评价对象） */
export interface ProjectTrustResponse {
  readonly projectId: string;
  readonly yamlMode: 'guarded' | 'auto_in_sandbox';
  readonly effectiveMode: ExecutionMode;
  readonly unsandboxedGrant: ProjectTrustGrant | null;
  readonly grantStatus: TrustGrantStatus | TrustGrantEvaluation | null;
  readonly downgradedReason: string | null;
  readonly evaluation?: TrustGrantEvaluation | null;
  readonly effectiveExpiresAt?: string | null;
}

export interface OverviewProject {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  /** 没有主控 Bot 也没指定主管时为 null：只能直接派活 */
  readonly manager: string | null;
  readonly repo: string;
  readonly activePlans: number;
  readonly executionMode?: ExecutionMode;
  readonly targetBranch?: string;
  readonly verifyCmd?: string | null;
  readonly auditLevel?: AuditLevel | null;
}

export interface Overview {
  readonly seq: number;
  readonly access: Access;
  readonly company: {
    readonly name: string;
    readonly mission: string | null;
    readonly chief: string | null;
    readonly autonomy: { readonly approvePlans: boolean };
    readonly dir: string;
    readonly audit?: {
      readonly level: AuditLevel;
      readonly rawLogRetentionDays: number;
      readonly eventsRetentionDays?: number | null;
    };
  };
  readonly chief: { readonly id: string; readonly name: string } | null;
  readonly chatBusy: boolean;
  /** 定时自动化：总开关、条数、已熔断条数 */
  readonly automations: { readonly enabled: boolean; readonly count: number; readonly tripped: number };
  readonly projects: readonly OverviewProject[];
  readonly employees: readonly OverviewEmployee[];
  readonly adapters: ReadonlyArray<{ readonly type: string; readonly online: boolean; readonly consecutiveFailures: number }>;
  readonly concurrency: {
    readonly used: number;
    readonly limit: number;
    readonly perAdapter?: Readonly<Record<string, AdapterConcurrency>>;
  };
  /** 防休眠守卫（T014 新增，旧后端缺省） */
  readonly sleepGuard?: SleepGuardStatus;
  readonly plans: readonly PlanRow[];
  /** 左栏「按项目」视图：进行中计划的任务 */
  readonly projectTasks: readonly ProjectTask[];
  readonly inboxCount: { readonly approvals: number; readonly total: number };
  /** 已冻结计划数量（M1 后端提供；缺省时由 plans[].frozenReason 派生） */
  readonly frozenPlansCount?: number;
  /** 今天（Daemon 本机时区）的用量合计 */
  readonly usageToday: UsageTotals;
}

export type UsageRange = 'today' | '7d' | '30d' | 'all';

export interface UsageReport {
  readonly range: UsageRange;
  readonly groupBy: UsageGroupBy;
  readonly from: string | null;
  readonly totals: UsageTotals;
  readonly groups: readonly UsageGroup[];
}

export interface SetupInfo {
  readonly mode: 'setup' | 'running';
  /** setup 模式：默认目录不能使用的原因 */
  readonly reason?: 'dir_not_empty' | 'dir_unwritable';
  readonly message?: string;
  readonly defaultDir?: string;
  readonly companyDir?: string;
}

/** GET /api/tools：本机工具状态 */
export interface ToolStatus {
  readonly key: string;
  readonly installed: boolean;
  readonly loggedIn: boolean;
  readonly version: string | null;
  readonly available: boolean;
  readonly unusable?: string;
  readonly label?: string;
  readonly hint?: { readonly install: string; readonly login: string };
}

export interface ProjectTask {
  readonly id: string;
  readonly planId: string;
  readonly planTitle: string;
  readonly projectId: string;
  readonly title: string;
  readonly state: string;
  readonly employeeId: string | null;
  readonly employeeName: string | null;
  readonly adapter: string | null;
  readonly model: string | null;
  /** 与收件箱口径一致：待审批 / 已升级的问题 / 待老板验收 */
  readonly needsBoss: boolean;
  /** 进入当前状态的时间 */
  readonly stateSince: string;
  /** 由哪条定时自动化触发（老板手动派的为 null） */
  readonly automationId: string | null;
  /** 限流挂起后的自动续跑唤醒时间（T014 新增） */
  readonly resumeAfterAt?: string | null;
  /** 实测改动文件数（T014 新增） */
  readonly diffFilesCount?: number | null;
  /** Daemon 实测疑点数（T014 新增） */
  readonly suspicionsCount?: number;
}

export interface OverviewEmployee {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly roleName: string;
  readonly adapter: string;
  readonly model: string | null;
  readonly effort?: string | null;
  readonly status: 'idle' | 'busy' | 'offline';
  /** 有进行中或排队的对话轮次 */
  readonly chatBusy: boolean;
  readonly activeTasks: number;
  /** 待老板处理：待审批 + 已升级的问题 + 待老板验收 */
  readonly attentionCount: number;
  readonly lastPreview: string | null;
  readonly lastActivityAt: string | null;
  readonly primaryThreadId: string;
}

export type ThreadView = BotThreadRow & { readonly busy: boolean; readonly messageCount: number; readonly lastPreview: string | null };

export interface ThreadList {
  readonly employeeId: string;
  readonly threads: readonly ThreadView[];
}

export interface ThreadMessages {
  readonly thread: BotThreadRow;
  readonly employee: { readonly id: string; readonly name: string; readonly role: string; readonly roleName: string; readonly adapter: string; readonly model: string | null; readonly archived: boolean } | null;
  readonly busy: boolean;
  /** 进行中的轮次：到目前为止的步骤与文字 */
  readonly live: { readonly turnId: string; readonly startedAt: string; readonly permission: 'ask' | 'full' | null; readonly steps: NonNullable<ChatMessageMeta['steps']>; readonly text: string } | null;
  /** 正在等哪个对话用完同一个目录 */
  readonly waitingFor: { readonly threadId: string; readonly title: string; readonly botName: string } | null;
  /** 工具的授权与提问，由消息卡片 { kind: 'chat_request', requestId } 引用 */
  readonly requests: readonly ChatRequestRow[];
  readonly messages: readonly ChatMessage[];
  /** 这个对话的任务卡，由消息卡片 { kind: 'task_draft', draftId } 引用 */
  readonly drafts: readonly TaskDraftView[];
  readonly activeTasks: readonly TaskRow[];
}

export interface WorkspaceTask {
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly planId: string;
  readonly planTitle: string | null;
  readonly projectId: string | null;
  readonly diffStat: string | null;
  readonly verify: unknown;
  readonly suspicionsCount: number;
  readonly worktreePath: string | null;
  readonly updatedAt: string;
}

export interface EmployeeWorkspace {
  readonly employee: { readonly id: string; readonly name: string; readonly role: string; readonly roleName: string; readonly adapter: string; readonly model: string | null; readonly capabilityTags: readonly string[]; readonly isChief: boolean; readonly adapterOnline: boolean };
  readonly role: { readonly duty: string; readonly deliverable: string; readonly permissions: readonly string[] } | null;
  readonly mcpTools: { readonly chat: readonly string[]; readonly manager: readonly string[]; readonly task: readonly string[] };
  readonly sandboxSummary: string;
  readonly attention: { readonly approvals: readonly ApprovalRow[]; readonly questions: readonly TaskRow[]; readonly reviews: readonly TaskRow[] };
  readonly tasks: readonly WorkspaceTask[];
  readonly usage: { readonly today: UsageTotals; readonly week: UsageTotals };
  readonly knowledge: ReadonlyArray<{ readonly id: string; readonly title: string; readonly scope: string; readonly date: string | null; readonly excerpt: string }>;
}

/* ── Harbor 支撑接口类型契约（对齐 design.md §3.1 / T014） ── */

/** GET /api/events/recent */
export interface RecentEventsResponse {
  readonly events: readonly StoredEvent[];
  readonly hasMore: boolean;
  readonly nextBeforeSeq: number | null;
}

/** GET /api/plans/:id/timeline */
export interface PlanTimelineResponse {
  readonly plan: PlanRow;
  readonly tasks: readonly TaskRow[];
  readonly events: readonly StoredEvent[];
  readonly sleepGuardActive: boolean;
  readonly truncated: boolean;
}

export interface MergePreviewIncludedTask {
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly employeeName: string | null;
  readonly diffFiles: readonly DiffFileStat[] | null;
  readonly verifyOk: boolean | null;
  readonly suspicionsCount: number;
}

export interface MergePreviewExcludedTask {
  readonly id: string;
  readonly title: string;
  readonly employeeName: string | null;
  readonly diffFiles: readonly DiffFileStat[] | null;
}

/** GET /api/plans/:id/merge-preview */
export interface UncommittedResponse {
  readonly branch: string | null;
  readonly files: readonly string[];
  readonly total: number;
  readonly targetBranch: string;
}

export type AcceptAndMergeResponse =
  | { readonly status: 'merged'; readonly targetBranch: string; readonly before: string | null; readonly after: string | null }
  | { readonly status: 'conflict' }
  | { readonly status: 'accepted_not_merged'; readonly code: string | null; readonly message: string; readonly files: readonly string[] };

export interface MergePreviewResponse {
  readonly planId: string;
  readonly projectId: string;
  readonly targetBranch: string;
  readonly integrationBranch: string | null;
  readonly canFastForward: boolean;
  readonly fastForwardReason: string | null;
  readonly block: { readonly code: string; readonly reason: string; readonly files: readonly string[] } | null;
  readonly targetMoved: boolean;
  readonly testsNotRun: boolean;
  readonly includedTasks: readonly MergePreviewIncludedTask[];
  readonly excludedCancelledTasks: readonly MergePreviewExcludedTask[];
  readonly totalFiles: readonly DiffFileStat[];
  readonly totalAdded: number;
  readonly totalDeleted: number;
  readonly hasUnverifiedOrSuspicions: boolean;
  readonly unverifiedReasons: readonly string[];
}

export interface KnowledgeEntry {
  readonly id: string;
  readonly title: string;
  readonly scope: 'company' | 'project';
  readonly projectId: string | null;
  readonly date: string | null;
  readonly path: string;
  readonly content: string;
}

/** GET /api/knowledge */
export interface KnowledgeListResponse {
  readonly entries: readonly KnowledgeEntry[];
}

export type DeliverableStatus = 'reviewing' | 'rework' | 'completed' | 'conflict' | 'other';

export interface DeliverableItem {
  readonly id: string;
  readonly planId: string;
  readonly planTitle: string;
  readonly planState: PlanRow['state'];
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly state: TaskRow['state'];
  readonly status: DeliverableStatus;
  readonly employeeId: string | null;
  readonly employeeName: string | null;
  readonly adapter: string | null;
  readonly reviewer: 'manager' | 'boss';
  readonly reworkCount: number;
  readonly diffStat: string | null;
  readonly diffFiles: readonly DiffFileStat[] | null;
  readonly diffFilesCount: number;
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly verifyOk: boolean | null;
  readonly suspicionsCount: number;
  readonly sandboxDenialsCount: number;
  readonly updatedAt: string;
}

/** GET /api/deliverables */
export interface DeliverablesResponse {
  readonly deliverables: readonly DeliverableItem[];
}

/** 与 daemon/src/runtime/readiness.ts 同源的就绪预检条目 */
export interface ReadinessItem {
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
}

export interface ProjectReadinessRequest {
  readonly adapter?: string;
  readonly overnight?: boolean;
  readonly skipVerifyProbe?: boolean;
}

/** POST /api/projects/:id/readiness */
export interface ProjectReadinessResponse {
  readonly ok: boolean;
  readonly projectId: string;
  readonly blockers: readonly ReadinessItem[];
  readonly warnings: readonly ReadinessItem[];
  readonly checks: Readonly<Record<string, unknown>>;
}

export interface DiagnosticsBackupItem {
  readonly name: string;
  readonly sizeBytes: number;
  readonly modifiedAt: string;
}

export interface DiagnosticsAdapterItem {
  readonly type: string;
  readonly online: boolean;
  readonly consecutiveFailures: number;
}

export type AuditStatusResponse = AuditStatusSnapshot;

/** GET /api/diagnostics（脱敏运行态诊断） */
export interface DiagnosticsResponse {
  readonly version: string;
  readonly gitSha: string | null;
  readonly dataDirName: string;
  readonly companyDirName: string;
  readonly port: number;
  readonly auditStatus: AuditStatusResponse;
  readonly sleepGuard: SleepGuardStatus;
  readonly backups: readonly DiagnosticsBackupItem[];
  readonly adapters: readonly DiagnosticsAdapterItem[];
}

/** PATCH /api/company */
export interface CompanyPatchRequest {
  readonly name?: string;
  readonly mission?: string | null;
  readonly autonomy?: { readonly approvePlans?: boolean };
  readonly concurrency?: {
    readonly global?: number;
    readonly perAdapterDefault?: number;
    readonly perAdapter?: Readonly<Record<string, number>>;
  };
  readonly automations?: { readonly enabled?: boolean };
  readonly audit?: {
    readonly level?: AuditLevel;
    readonly rawLogRetentionDays?: number;
    readonly eventsRetentionDays?: number | null;
  };
}

export interface CompanyPatchResponse {
  readonly company: {
    readonly name: string;
    readonly mission?: string | null;
    readonly chief?: string | null;
    readonly autonomy: { readonly approvePlans: boolean };
    readonly concurrency?: {
      readonly global: number;
      readonly perAdapterDefault: number;
      readonly perAdapter: Readonly<Record<string, number>>;
    };
    readonly automations?: { readonly enabled: boolean };
    readonly audit?: {
      readonly level: AuditLevel;
      readonly rawLogRetentionDays: number;
      readonly eventsRetentionDays?: number | null;
    };
  };
  readonly auditStatus: AuditStatusResponse;
}

/** 与 GET /api/company 及 PATCH/POST /api/projects 返回同构的项目配置对象 */
export interface ProjectConfigSummary {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly targetBranch: string;
  /** 没有主控 Bot 也没指定主管时为 null：只能直接派活 */
  readonly manager: string | null;
  readonly kind: 'managed' | 'external';
  readonly verify_cmd?: string;
  readonly review?: ProjectReview;
  readonly worktree: {
    readonly setup?: string;
    readonly copy: readonly string[];
  };
  readonly executionMode: 'guarded' | 'auto_in_sandbox';
  readonly auditLevel?: AuditLevel;
  readonly sandbox: {
    readonly extraRead: readonly string[];
    readonly extraWrite: readonly string[];
  };
}

/** 独立审查设置；没有就是关闭 */
export interface ProjectReview {
  readonly by: readonly string[];
  readonly when: 'risk' | 'always';
  readonly max_rounds: number;
}

/** 文件范围核对结果（GET /api/tasks/:id 的 scope） */
export interface TaskScope {
  readonly status: 'unrestricted' | 'inside' | 'outside' | 'allowed' | 'unknown';
  readonly declared: readonly string[];
  readonly files: readonly string[];
  readonly head: string | null;
}

export interface ReviewFinding {
  readonly id: string;
  readonly severity: 'blocking' | 'advice';
  readonly path: string | null;
  readonly side: 'new' | 'old';
  readonly line: number | null;
  readonly message: string;
  readonly failure: string;
  readonly dismissed?: string;
}

/** 独立审查结果（GET /api/tasks/:id 的 review）；null = 没有审查记录 */
export interface TaskReview {
  readonly status: 'running' | 'passed' | 'findings' | 'incomplete' | 'skipped' | 'not_needed';
  readonly round: number;
  readonly head: string | null;
  readonly reviewer: { readonly id: string; readonly name: string; readonly adapter: string } | null;
  readonly reasons: readonly string[];
  readonly findings: readonly ReviewFinding[];
  readonly note: string | null;
  readonly at: string;
}

/** PATCH /api/projects/:id（严禁经 YAML 设 unsandboxed） */
export interface ProjectPatchRequest {
  readonly name?: string;
  readonly executionMode?: 'guarded' | 'auto_in_sandbox';
  readonly auditLevel?: AuditLevel | null;
  readonly verifyCmd?: string | null;
  readonly review?: ProjectReview | null;
}

export interface ProjectPatchResponse {
  readonly project: ProjectConfigSummary;
  readonly auditStatus: AuditStatusResponse;
  readonly effectiveAudit: EffectiveAudit;
}

/** POST /api/projects */
export interface ProjectCreateRequest {
  readonly id: string;
  readonly name: string;
  readonly kind: 'external' | 'managed';
  readonly repo?: string;
  readonly targetBranch?: string;
  readonly manager?: string;
  readonly executionMode?: 'guarded' | 'auto_in_sandbox';
  readonly verifyCmd?: string;
}

export interface ProjectCreateResponse {
  readonly project: ProjectConfigSummary;
}
