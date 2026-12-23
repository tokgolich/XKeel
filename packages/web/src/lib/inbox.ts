/**
 * 收件箱条目排序（Web 控制台设计 §2 + M1 AC-4.4）：
 * 高危审批 → 安全冻结计划 → 问题 / 自动化熔断 → 提议 → 计划审批 → 验收合并 → 其他待裁决。
 */
import type { FrozenPlanInboxItem, PlanRow, ProposalRow, TaskRow } from './types.ts';

export type InboxKind = 'approval' | 'plan_frozen' | 'question' | 'automation' | 'proposal' | 'plan_gate' | 'acceptance' | 'other';

export interface TrippedAutomation {
  readonly id: string;
  readonly name: string;
  readonly trippedAt: string;
  readonly consecutiveFailures: number;
}

export interface InboxItem {
  readonly key: string;
  readonly kind: InboxKind;
  readonly rank: number;
  readonly title: string;
  readonly at: string;
  readonly plan?: PlanRow;
  readonly task?: TaskRow;
  readonly proposal?: ProposalRow;
  readonly automation?: TrippedAutomation;
  readonly frozen?: FrozenPlanInboxItem;
}

const RANK: Record<InboxKind, number> = {
  approval: 0,
  plan_frozen: 1,
  question: 2,
  automation: 2,
  proposal: 3,
  plan_gate: 4,
  acceptance: 5,
  other: 6,
};
export const KIND_LABEL: Record<InboxKind, string> = {
  approval: '高危审批',
  plan_frozen: '安全冻结',
  question: '问题',
  automation: '自动化熔断',
  proposal: '提议',
  plan_gate: '计划审批',
  acceptance: '验收与合并',
  other: '待裁决',
};

const DEFAULT_FROZEN_HINT = '检测到主仓关键配置、钩子或受保护分支异常变更，已阻断派发、合并与外部认领；请核查原因后在控制台手动解冻。';

export function buildInbox(data: {
  plans: readonly PlanRow[];
  tasks: readonly TaskRow[];
  proposals: readonly ProposalRow[];
  frozenPlans?: readonly FrozenPlanInboxItem[];
  automationsTripped?: readonly TrippedAutomation[];
}): InboxItem[] {
  const items: InboxItem[] = [];
  const frozenIds = new Set<string>();
  const planTitle = new Map<string, string>();
  for (const p of data.plans) planTitle.set(p.id, p.title);
  for (const f of data.frozenPlans ?? []) {
    frozenIds.add(f.planId);
    if (!planTitle.has(f.planId)) planTitle.set(f.planId, f.planTitle);
    items.push({
      key: `plan_frozen:${f.planId}`,
      kind: 'plan_frozen',
      rank: RANK.plan_frozen,
      title: f.planTitle || f.title,
      at: f.updatedAt,
      frozen: { ...f, hint: f.hint || DEFAULT_FROZEN_HINT },
    });
  }
  for (const a of data.automationsTripped ?? []) {
    items.push({ key: `automation:${a.id}`, kind: 'automation', rank: RANK.automation, title: `自动化「${a.name}」已熔断`, at: a.trippedAt, automation: a });
  }
  for (const p of data.proposals) {
    items.push({ key: `proposal:${p.id}`, kind: 'proposal', rank: RANK.proposal, title: p.kind === 'hire' ? '添加 Bot 的提议' : '立项提议', at: p.createdAt, proposal: p });
  }
  for (const p of data.plans) {
    if (frozenIds.has(p.id)) continue;
    // 兼容未传 frozenPlans 但计划本身带有 frozenReason 的兜底场景
    if (typeof p.frozenReason === 'string' && p.frozenReason.length > 0) {
      frozenIds.add(p.id);
      items.push({
        key: `plan_frozen:${p.id}`,
        kind: 'plan_frozen',
        rank: RANK.plan_frozen,
        title: p.title,
        at: p.updatedAt,
        frozen: {
          kind: 'plan_frozen',
          planId: p.id,
          projectId: p.projectId,
          planTitle: p.title,
          planState: p.state,
          frozenReason: p.frozenReason,
          title: `安全冻结：${p.title}`,
          hint: DEFAULT_FROZEN_HINT,
          updatedAt: p.updatedAt,
        },
      });
      continue;
    }
    const kind: InboxKind = p.state === 'PLAN_PENDING' ? 'plan_gate' : p.state === 'AWAITING_BOSS' ? 'question' : p.state === 'READY_FOR_BOSS' ? 'acceptance' : 'other';
    items.push({ key: `plan:${p.id}`, kind, rank: RANK[kind], title: p.title, at: p.updatedAt, plan: p });
  }
  for (const t of data.tasks) {
    const kind: InboxKind =
      t.state === 'APPROVAL_PENDING'
        ? 'approval'
        : t.state === 'NEEDS_INPUT'
          ? 'question'
          : (t.state === 'REVIEWING' && t.ctx.reviewer === 'boss') || t.state === 'MERGE_CONFLICT'
            ? 'acceptance'
            : 'other';
    items.push({ key: `task:${t.id}`, kind, rank: RANK[kind], title: `${planTitle.get(t.planId) ?? '计划'} · ${t.title}`, at: t.updatedAt, task: t });
  }
  // 同一类按时间先后（先来的先处理）
  return items.sort((a, b) => a.rank - b.rank || a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
}
