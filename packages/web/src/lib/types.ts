/** 与 Daemon 共用的数据类型（仅类型导入，不进打包产物） */
export type { AdapterModelEffortOption, AdapterModelOption, ExecutionMode, InputTrust } from '@xkeel/core';
export type { ApprovalRow, BossOverride, BotThreadRow, ChatImageAttachment, ChatMessage, ChatMessageMeta, ChatStepSummary, KnowledgeHit, PlanRow, ProposalRow, StoredEvent, TaskRow, UsageGroup, UsageGroupBy, UsageTotals } from '@xkeel/daemon';
import type { ExecutionMode } from '@xkeel/core';
import type { ApprovalRow, BotThreadRow, ChatMessage, PlanRow, TaskRow, UsageGroup, UsageGroupBy, UsageTotals } from '@xkeel/daemon';

export type Access = 'boss' | 'read' | 'none';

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

export interface Overview {
  readonly seq: number;
  readonly access: Access;
  readonly company: { name: string; mission: string | null; chief: string | null; autonomy: { approvePlans: boolean }; dir: string };
  readonly chief: { id: string; name: string } | null;
  readonly chatBusy: boolean;
  /** 定时自动化：总开关、条数、已熔断条数 */
  readonly automations: { enabled: boolean; count: number; tripped: number };
  readonly projects: ReadonlyArray<{ id: string; name: string; kind: string; manager: string; repo: string; activePlans: number; executionMode?: ExecutionMode }>;
  readonly employees: readonly OverviewEmployee[];
  readonly adapters: ReadonlyArray<{ type: string; online: boolean; consecutiveFailures: number }>;
  readonly concurrency: { used: number; limit: number };
  readonly plans: readonly PlanRow[];
  /** 左栏「按项目」视图：进行中计划的任务 */
  readonly projectTasks: readonly ProjectTask[];
  readonly inboxCount: { approvals: number; total: number };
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
  readonly defaultDir?: string;
  readonly companyDir?: string;
  readonly tools?: ReadonlyArray<{
    key: string;
    installed: boolean;
    loggedIn: boolean;
    version: string | null;
    canBeChief: boolean;
    label?: string;
    vendor?: string;
    region?: 'domestic' | 'global';
    protocol?: string;
    hint?: { install: string; login: string };
  }>;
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
  readonly employee: { id: string; name: string; role: string; roleName: string; adapter: string; model: string | null; archived: boolean } | null;
  readonly busy: boolean;
  readonly messages: readonly ChatMessage[];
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
  readonly employee: { id: string; name: string; role: string; roleName: string; adapter: string; model: string | null; capabilityTags: readonly string[]; isChief: boolean; adapterOnline: boolean };
  readonly role: { duty: string; deliverable: string; permissions: readonly string[] } | null;
  readonly mcpTools: { chat: readonly string[]; manager: readonly string[]; task: readonly string[] };
  readonly sandboxSummary: string;
  readonly attention: { approvals: readonly ApprovalRow[]; questions: readonly TaskRow[]; reviews: readonly TaskRow[] };
  readonly tasks: readonly WorkspaceTask[];
  readonly usage: { today: UsageTotals; week: UsageTotals };
  readonly knowledge: ReadonlyArray<{ id: string; title: string; scope: string; date: string | null; excerpt: string }>;
}
