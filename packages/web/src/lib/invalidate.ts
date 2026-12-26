/**
 * SSE 事件 → 需要失效的缓存 key（Web 控制台设计 §3 + Harbor 设计 §5）。SSE 只带元数据，界面数据一律重新拉取。
 * - 既有 key：overview、inbox、proposals、plan:<id>、task:<id>、setup、usage、threads:<员工>、thread:<线程>、workspace:<员工>:<项目>、project-trust:<项目>、task-draft:<任务卡>:<项目>:<Bot>、profile:<员工>、automations；
 * - Harbor 新增 key（经 harborInvalidationsFor 暴露，保证旧 invalidationsFor 与既有测试 100% 兼容）：
 *   events-recent、timeline:<planId> / timeline、merge-preview:<planId> / merge-preview、knowledge、deliverables、diagnostics、audit-status。
 */
import type { SseEvent } from './sse.ts';

export function invalidationsFor(e: SseEvent): string[] {
  const out = new Set<string>();
  const t = e.type;
  const p = (e.payload ?? {}) as { threadId?: unknown; employeeId?: unknown };
  const threadId = typeof p.threadId === 'string' ? p.threadId : null;
  const employeeId = typeof p.employeeId === 'string' ? p.employeeId : null;
  // 会话：消息、线程增删改、轮次开始 / 结束（忙碌状态）
  if (t.startsWith('thread.') || t.startsWith('chief.') || t.startsWith('employee_chat.') || t === 'chat.message') {
    if (threadId) out.add(`thread:${threadId}`);
    if (employeeId) out.add(`threads:${employeeId}`);
    // 左栏的最后动态与忙碌点
    if (t === 'thread.message' || /turn_(started|ended)$/.test(t) || t === 'thread.deleted') out.add('overview');
  }
  if (t === 'task_draft.updated' && threadId) out.add(`thread:${threadId}`);
  // 对话里的授权与提问：左栏的待处理数也会变
  if (t === 'chat_request.updated' && threadId) {
    out.add(`thread:${threadId}`);
    out.add('overview');
  }
  // 任务卡上的 Bot、仓库与可选执行模式来自配置和授权
  if (t.startsWith('config.') || t.startsWith('trust.')) out.add('task-draft');
  if (t.startsWith('employee_chat.') && employeeId) out.add(`workspace:${employeeId}`);
  if (t === 'knowledge.created') {
    out.add('workspace');
    if (threadId) out.add(`thread:${threadId}`);
  }
  if (t.startsWith('proposal.')) {
    out.add('inbox');
    out.add('proposals');
    // 顶部收件箱计数含待批提议：新提议与决定都要刷新概览
    out.add('overview');
  }
  if (t.startsWith('config.') || t.startsWith('adapter.') || t === 'company.created') {
    out.add('overview');
    out.add('setup');
    out.add('tools');
    // 自动化定义在公司配置里；适配器离线会影响能否触发
    out.add('automations');
    if (t.startsWith('config.')) out.add('project-trust');
  }
  // 项目级无沙箱授权签发 / 续期 / 撤销 / 自动回落
  if (t.startsWith('trust.')) {
    const projectId = (e.payload as { projectId?: unknown } | null)?.projectId;
    if (typeof projectId === 'string') out.add(`project-trust:${projectId}`);
    else out.add('project-trust');
    out.add('overview');
    out.add('inbox');
  }
  // 员工人设与工作记忆
  if (t === 'profile.updated') {
    const p2 = (e.payload ?? {}) as { employeeId?: unknown };
    if (typeof p2.employeeId === 'string') out.add(`profile:${p2.employeeId}`);
  }
  // 定时自动化：开跑、跳过、结束、熔断、恢复 → 列表、运行记录、收件箱（熔断项）与左栏红点
  if (t.startsWith('automation.')) {
    out.add('automations');
    out.add('overview');
    out.add('inbox');
  }
  // 用量台账：用量累加、轮次开始 / 结束（写入耗时与结果）都会改变用量页和顶部的今日合计
  if (t === 'agent.usage' || /turn_(started|ended)$/.test(t) || t === 'task.transition') {
    out.add('usage');
    if (t === 'agent.usage') out.add('overview');
  }
  if (e.entityType === 'plan') {
    out.add(`plan:${e.entityId}`);
    if (
      t === 'plan.transition' ||
      t === 'plan.created' ||
      t === 'notify' ||
      t === 'plan.final_merge' ||
      t === 'plan.security_frozen' ||
      t === 'plan.security_unfrozen'
    ) {
      out.add('overview');
      out.add('inbox');
    }
  } else if (t === 'plan.security_frozen' || t === 'plan.security_unfrozen') {
    out.add('overview');
    out.add('inbox');
    out.add('plan');
  }
  if (e.entityType === 'task') {
    out.add(`task:${e.entityId}`);
    const planId = (e.payload as { planId?: unknown } | null)?.planId;
    if (typeof planId === 'string') out.add(`plan:${planId}`);
    // 任务事件不一定带 planId：让所有已打开的计划视图刷新（数量很少）
    out.add('plan');
    if (t === 'task.transition' || t === 'notify' || t === 'task.question_escalated' || t === 'task.created' || t.startsWith('task.scope_') || t.startsWith('task.review_')) {
      out.add('inbox');
      out.add('overview');
      // 右栏检查器的当前事项 / 最近任务
      out.add('workspace');
    }
  }
  return [...out];
}

/**
 * Harbor 完整 SSE 失效映射（在 invalidationsFor 基础上叠加 Harbor 新缓存键）：
 * events-recent、timeline:*、merge-preview:*、knowledge、deliverables、diagnostics、audit-status。
 */
export function harborInvalidationsFor(e: SseEvent): string[] {
  const out = new Set<string>(invalidationsFor(e));
  const t = e.type;
  const payload = (e.payload ?? {}) as { planId?: unknown };
  const planId = typeof payload.planId === 'string' ? payload.planId : null;

  // 活动记录流：任何落库事件均令 events-recent 失效
  if (t) out.add('events-recent');

  // 知识库全文页
  if (t === 'knowledge.created' || t.startsWith('knowledge.')) {
    out.add('knowledge');
  }

  // 诊断与审计状态
  if (t.startsWith('config.') || t.startsWith('adapter.') || t === 'company.created' || t === 'daemon.started' || t.startsWith('trust.') || t.startsWith('audit.') || t.startsWith('sleep_guard.')) {
    out.add('diagnostics');
  }
  if (t.startsWith('config.') || t === 'company.created' || t.startsWith('audit.')) {
    out.add('audit-status');
  }

  // 计划时间线、合并预览与交付中心
  if (e.entityType === 'plan') {
    out.add(`timeline:${e.entityId}`);
    if (
      t === 'plan.transition' ||
      t === 'plan.created' ||
      t === 'notify' ||
      t === 'plan.final_merge' ||
      t === 'plan.security_frozen' ||
      t === 'plan.security_unfrozen'
    ) {
      out.add(`merge-preview:${e.entityId}`);
      out.add('deliverables');
    }
  } else if (t === 'plan.security_frozen' || t === 'plan.security_unfrozen') {
    out.add('timeline');
    out.add('merge-preview');
    out.add('deliverables');
  }

  if (e.entityType === 'task') {
    if (planId) {
      out.add(`timeline:${planId}`);
      out.add(`merge-preview:${planId}`);
    } else {
      out.add('timeline');
      out.add('merge-preview');
    }
    if (
      t === 'task.transition' ||
      t === 'task.created' ||
      t === 'notify' ||
      t === 'task.question_escalated' ||
      t.startsWith('task.review') ||
      t.startsWith('task.scope_') ||
      t.startsWith('approval.')
    ) {
      out.add('deliverables');
      // 无 planId 的任务跃迁也令已打开的时间线/合并预览刷新
      out.add('timeline');
      out.add('merge-preview');
    }
  }

  return [...out];
}
