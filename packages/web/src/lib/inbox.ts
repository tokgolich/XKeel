/**
 * 收件箱条目排序（Web 控制台设计 §2）：高危审批 → 问题 / 自动化熔断 → 提议 → 计划审批 → 验收合并 → 其他待裁决。
 */
import type { PlanRow, ProposalRow, TaskRow } from './types.ts';

export type InboxKind = 'approval' | 'question' | 'automation' | 'proposal' | 'plan_gate' | 'acceptance' | 'other';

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
}

const RANK: Record<InboxKind, number> = { approval: 0, question: 1, automation: 1, proposal: 2, plan_gate: 3, acceptance: 4, other: 5 };
export const KIND_LABEL: Record<InboxKind, string> = {
  approval: '高危审批',
  question: '问题',
  automation: '自动化熔断',
  proposal: '提议',
  plan_gate: '计划审批',
  acceptance: '验收与合并',
  other: '待裁决',
};

export function buildInbox(data: { plans: readonly PlanRow[]; tasks: readonly TaskRow[]; proposals: readonly ProposalRow[]; automationsTripped?: readonly TrippedAutomation[] }): InboxItem[] {
  const items: InboxItem[] = [];
  for (const a of data.automationsTripped ?? []) {
    items.push({ key: `automation:${a.id}`, kind: 'automation', rank: RANK.automation, title: `自动化「${a.name}」已熔断`, at: a.trippedAt, automation: a });
  }
  const planTitle = new Map(data.plans.map((p) => [p.id, p.title]));
  for (const p of data.proposals) {
    items.push({ key: `proposal:${p.id}`, kind: 'proposal', rank: RANK.proposal, title: p.kind === 'hire' ? '招聘提议' : '立项提议', at: p.createdAt, proposal: p });
  }
  for (const p of data.plans) {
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
  return items.sort((a, b) => a.rank - b.rank || a.at.localeCompare(b.at));
}
