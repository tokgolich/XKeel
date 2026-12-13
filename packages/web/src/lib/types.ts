/** 与 Daemon 共用的数据类型（仅类型导入，不进打包产物） */
export type { AdapterModelEffortOption, AdapterModelOption } from '@minkgo/core';
export type { ApprovalRow, BossOverride, BotThreadRow, ChatImageAttachment, ChatMessage, ChatMessageMeta, ChatStepSummary, KnowledgeHit, PlanRow, ProposalRow, StoredEvent, TaskRow, UsageGroup, UsageGroupBy, UsageTotals } from '@minkgo/daemon';
import type { ApprovalRow, BotThreadRow, ChatMessage, PlanRow, TaskRow, UsageGroup, UsageGroupBy, UsageTotals } from '@minkgo/daemon';

export type Access = 'boss' | 'read' | 'none';

export interface Overview {
  readonly seq: number;
  readonly access: Access;
  readonly company: { name: string; mission: string | null; chief: string | null; autonomy: { approvePlans: boolean }; dir: string };
  readonly chief: { id: string; name: string } | null;
  readonly chatBusy: boolean;
  /** 定时自动化：总开关、条数、已熔断条数 */
  readonly automations: { enabled: boolean; count: number; tripped: number };
  readonly projects: ReadonlyArray<{ id: string; name: string; kind: string; manager: string; repo: string; activePlans: number }>;
  readonly employees: readonly OverviewEmployee[];
  readonly adapters: ReadonlyArray<{ type: string; online: boolean; consecutiveFailures: number }>;
  readonly concurrency: { used: number; limit: number };
  readonly plans: readonly PlanRow[];
  /** 左栏「按项目」视图：进行中计划的任务 */
  readonly projectTasks: readonly ProjectTask[];
  readonly inboxCount: { approvals: number; total: number };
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
