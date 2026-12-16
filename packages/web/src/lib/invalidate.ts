/**
 * SSE 事件 → 需要失效的缓存 key（Web 控制台设计 §3）。SSE 只带元数据，界面数据一律重新拉取。
 * key 约定：overview、inbox、proposals、plan:<id>、task:<id>、setup、usage（用量页，前缀匹配）、
 * threads:<员工>（会话列表）、thread:<线程>（会话消息）、workspace:<员工>:<项目>（右栏检查器，前缀匹配）。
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
    if (t === 'task.transition' || t === 'notify' || t === 'task.question_escalated' || t === 'task.created') {
      out.add('inbox');
      out.add('overview');
      // 右栏检查器的当前事项 / 最近任务
      out.add('workspace');
    }
  }
  return [...out];
}
