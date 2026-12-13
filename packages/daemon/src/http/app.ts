/**
 * Daemon HTTP API（Hono）。
 * 防线顺序：Host 校验（防 DNS rebinding）→ 写操作 Origin 校验（防 CSRF）→ 鉴权级别（boss / read）→ Zod 校验请求体。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';

import type { ConfigStore } from '../config/company-config.ts';
import { ConcurrentUpdateError, PrimaryThreadError, USAGE_GROUPS, type ChatImageAttachment, type PlanRow, type Store, type TaskRow } from '../db/store.ts';
import type { BotChatDesk } from '../company/bot-chat.ts';
import { bossAnswerEntry } from '../company/knowledge.ts';
import { DecisionBody } from '../company/proposals.ts';
import { toYaml, writeCompanyFiles } from '../config/company-repo.ts';
import { PERSONA_CATEGORIES, PERSONA_PRESETS } from '../config/persona-presets.ts';
import { COMPANY_READ_TOOLS, handleCompanyMcp } from '../mcp/company-mcp.ts';
import { EMPLOYEE_CHAT_TOOLS, handleEmployeeChatMcp } from '../mcp/employee-chat-mcp.ts';
import { EXTERNAL_MCP_TOOLS, handleExternalClientMcp } from '../mcp/external-client-mcp.ts';
import { detectParallelPathConflicts } from '../runtime/path-conflict.ts';
import { handleManagerMcp, MANAGER_MCP_TOOLS } from '../mcp/manager-mcp.ts';
import { loadKnowledge } from '../company/knowledge.ts';
import { permissionsOf } from '../config/company-config.ts';
import { TASK_TERMINAL_STATES } from '@minkgo/core';
import { mountStatic } from './static.ts';
import { evidenceSuspicions } from '../company/evidence.ts';
import { CommandInvalidError, CommandRejectedError, type Orchestrator } from '../runtime/orchestrator.ts';
import type { AutomationScheduler } from '../runtime/automations.ts';
import { appendMemory, PROFILE_LIMITS, ProfileError, profileAt, profileView, restoreProfile, saveProfile, type ProfileKind } from '../company/profile.ts';
import { AnswersSchema, knowledgeOfAnswers, questionOfBossAsk, questionsOfResult } from '../company/questions.ts';
import type { EventBus, StoredEvent } from '../events/bus.ts';
import { SESSION_COOKIE, type AuthLevel, type Sessions } from '../auth/sessions.ts';
import { BOSS_PLAN_EVENTS, BOSS_TASK_EVENTS, IllegalTransitionError, NotFoundError, type Workflow } from '../domain/workflow.ts';
import { MINKGO_VERSION } from '../version.ts';

export interface AppDeps {
  readonly store: Store;
  readonly bus: EventBus;
  readonly sessions: Sessions;
  readonly workflow: Workflow;
  readonly orchestrator: Orchestrator;
  readonly config: ConfigStore;
  readonly chief: BotChatDesk;
  /** 定时自动化调度器（docs/20261203-定时自动化设计.md） */
  readonly automations: AutomationScheduler;
  /** 实际监听端口：Host / Origin 白名单据此计算 */
  readonly port: number;
  /** 控制台静态文件目录（packages/web/dist）；null 表示不托管 */
  readonly webDir?: string | null;
  /** SSE 心跳间隔，默认 15 秒（测试可调小） */
  readonly heartbeatMs?: number;
}

type Env = { Variables: { auth: AuthLevel } };
export type AppEnv = Env;

const ProjectId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const Note = z.string().trim().min(1).max(20_000).optional();
const CreatePlanBody = z
  .object({ projectId: ProjectId, title: z.string().trim().min(1).max(200), goal: z.string().trim().min(1).max(20_000) })
  .strict();
const AddTaskBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    brief: z.string().trim().min(1).max(20_000),
    employeeId: z.string().min(1).max(100).nullable().default(null),
    dependsOn: z.array(z.uuid()).max(10).default([]),
  })
  .strict();
const AutomationIdParam = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const DirectDispatchBody = z
  .object({
    projectId: ProjectId,
    title: z.string().trim().min(1).max(200),
    brief: z.string().trim().min(1).max(20_000),
    employeeId: z.string().min(1).max(100),
    ownedPaths: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  })
  .strict();
/** BOSS_DIRECT_DISPATCH 只能走 /api/direct-dispatch（需要同事务建任务） */
/** 老板答复时默认把问答存入知识库（公司模型修订 §7.3），一次性问题可取消；范围默认是本项目 */
const UsageRange = z.enum(['today', '7d', '30d', 'all']);

/** 时间范围起点（本机时区的零点，ISO 字符串）；all 返回 null */
export function usageRangeStart(range: z.infer<typeof UsageRange>, now = new Date()): string | null {
  if (range === 'all') return null;
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (range === '7d') d.setDate(d.getDate() - 6);
  if (range === '30d') d.setDate(d.getDate() - 29);
  return d.toISOString();
}

const KbOptions = { saveToKb: z.boolean().default(true), kbScope: z.enum(['project', 'company']).default('project') };
/** answers：结构化答复（选第几个选项 / 自己写），见 docs/20261203-结构化提问选项设计.md §3 */
const PlanEventBody = z.object({ type: z.enum(BOSS_PLAN_EVENTS).exclude(['BOSS_DIRECT_DISPATCH']), note: Note, answers: AnswersSchema.optional(), ...KbOptions }).strict();
const TaskEventBody = z.object({ type: z.enum(BOSS_TASK_EVENTS), note: Note, answers: AnswersSchema.optional(), ...KbOptions }).strict();
/** 逐行批注（docs/20261203-Diff行级批注设计.md §3.2）：head 为批注针对的任务分支 HEAD，过期返回 409 */
const ReviewComment = z
  .object({
    path: z.string().min(1).max(1000),
    side: z.enum(['new', 'old']),
    line: z.number().int().min(1),
    endLine: z.number().int().min(1).optional(),
    body: z.string().trim().min(1).max(2000),
  })
  .strict();
const ReviewBody = z
  .object({
    decision: z.enum(['approve', 'request_changes', 'escalate_boss']),
    feedback: z.string().trim().max(20_000).default(''),
    head: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
    comments: z.array(ReviewComment).max(50).optional(),
  })
  .strict();
const IdParam = z.uuid();
const UPLOAD_FILE_RE = /^[0-9]{8}-[a-f0-9]{12}\.(png|jpg|webp|gif)$/;
const UPLOAD_MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
} as const;
const UPLOAD_EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UploadImageBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    dataBase64: z.string().min(4).max(15_000_000),
  })
  .strict();
const ChatImageRef = z
  .object({
    id: z.string().regex(UPLOAD_FILE_RE),
    name: z.string().trim().min(1).max(200),
  })
  .strict();
const ChatBody = z
  .object({
    text: z.string().trim().max(20_000).default(''),
    images: z.array(ChatImageRef).max(6).optional(),
  })
  .strict()
  .refine((v) => v.text.length > 0 || (v.images?.length ?? 0) > 0, { message: '请输入消息内容或插入图片' });

function validImageMagic(buf: Buffer, ext: 'png' | 'jpg' | 'webp' | 'gif'): boolean {
  if (ext === 'png') return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (ext === 'jpg') return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (ext === 'gif') return buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF89a' || buf.subarray(0, 6).toString('ascii') === 'GIF87a');
  if (ext === 'webp') return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}
/** 员工 id 与配置文件的 id 规则一致 */
const EmployeeId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const ThreadTitle = z.string().trim().min(1).max(120);
const CreateThreadBody = z.object({ title: ThreadTitle.optional(), projectId: ProjectId.nullable().optional() }).strict();
const PatchThreadBody = z.object({ title: ThreadTitle.optional(), projectId: ProjectId.nullable().optional(), resetSession: z.boolean().optional() }).strict();
const KnowledgeBody = z
  .object({
    question: z.string().trim().min(1).max(500),
    answer: z.string().trim().min(1).max(20_000),
    scope: z.enum(['company', 'project']),
    projectId: ProjectId.optional(),
    sourceMessageId: z.number().int().positive().optional(),
  })
  .strict();

/**
 * 正常模式与向导模式共用的安全底座：Host / Origin / 鉴权级别 / 错误映射 / 健康检查 / 一次性登录。
 */
export function securedApp(port: number, sessions: Sessions): { app: Hono<Env>; need: (level: 'read' | 'boss') => MiddlewareHandler<Env> } {
  const app = new Hono<Env>();
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  // 1) Host 校验：只接受 127.0.0.1 / localhost（防 DNS rebinding）
  app.use('*', async (c, next) => {
    const host = c.req.header('host');
    if (!host || !allowedHosts.has(host)) return c.json({ error: 'forbidden_host' }, 403);
    await next();
  });

  // 2) 写操作必须带同源 Origin（防 CSRF；只读密钥本就不能写，所以 CLI 写入场景不存在）。
  //    /mcp 例外：调用方是主管 CLI 而非浏览器，靠轮次 Bearer 鉴权（浏览器跨站无法附带该头）；但若带了 Origin 仍必须同源。
  app.use('*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const origin = c.req.header('origin');
      const exempt = (c.req.path === '/mcp' || c.req.path === '/mcp/client') && origin === undefined;
      if (!exempt && (!origin || !allowedOrigins.has(origin))) return c.json({ error: 'forbidden_origin' }, 403);
    }
    await next();
  });

  // 3) 计算鉴权级别
  app.use('*', async (c, next) => {
    const auth = c.req.header('authorization');
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;
    c.set('auth', sessions.levelOf(getCookie(c, SESSION_COOKIE), bearer));
    await next();
  });

  const need =
    (level: 'read' | 'boss'): MiddlewareHandler<Env> =>
    async (c, next) => {
      const have = c.get('auth');
      if (have === 'none') return c.json({ error: 'unauthenticated' }, 401);
      if (level === 'boss' && have !== 'boss') return c.json({ error: 'boss_session_required' }, 403);
      await next();
    };

  app.onError((err, c) => {
    if (err instanceof z.ZodError) return c.json({ error: 'invalid_request', issues: err.issues }, 400);
    if (err instanceof NotFoundError) return c.json({ error: 'not_found', message: err.message }, 404);
    if (err instanceof IllegalTransitionError) return c.json({ error: 'illegal_transition', message: err.message }, 409);
    if (err instanceof ConcurrentUpdateError) return c.json({ error: 'conflict', message: err.message }, 409);
    if (err instanceof CommandRejectedError || err instanceof PrimaryThreadError) return c.json({ error: 'rejected', message: err.message }, 409);
    if (err instanceof CommandInvalidError) return c.json({ error: 'invalid_request', message: err.message }, 400);
    if (err instanceof ProfileError) {
      return err.kind === 'conflict'
        ? c.json({ error: 'conflict', message: err.message }, 409)
        : err.kind === 'not_found'
          ? c.json({ error: 'not_found', message: err.message }, 404)
          : c.json({ error: 'invalid_request', message: err.message }, 400);
    }
    if (err instanceof SyntaxError) return c.json({ error: 'invalid_json' }, 400);
    console.error('[minkgo] 未处理异常：', err);
    return c.json({ error: 'internal_error' }, 500);
  });

  // —— 无需鉴权 ——
  app.get('/api/health', (c) => c.json({ ok: true, service: 'minkgo-daemon', version: MINKGO_VERSION }));

  app.get('/auth/login', (c) => {
    const sid = sessions.consumeLoginNonce(c.req.query('nonce') ?? '');
    if (!sid) return c.text('登录链接无效或已过期，请查看 Daemon 终端输出的新链接。', 401);
    setCookie(c, SESSION_COOKIE, sid, { httpOnly: true, sameSite: 'Strict', path: '/' });
    return c.redirect('/', 303);
  });

  return { app, need };
}

const isExternalMcpAdapter = (adapter: string): boolean => adapter.startsWith('mcp-');

export function createApp(deps: AppDeps): Hono<Env> {
  const { app, need } = securedApp(deps.port, deps.sessions);
  const id = (c: Context<Env>): string => IdParam.parse(c.req.param('id'));

  // —— 只读（会话或只读密钥） ——
  app.get('/api/setup', need('read'), (c) => c.json({ mode: 'running', companyDir: deps.config.companyDir }));
  // 控制台首屏聚合查询（Web 控制台设计 §3）
  app.get('/api/overview', need('read'), (c) => {
    const seq = deps.store.lastEventSeq();
    const snap = deps.config.snapshot;
    const plans = deps.store.listPlans();
    const tasks = deps.store.listTasks();
    const inbox = deps.workflow.inbox();
    const adapters = deps.orchestrator.adapterStatus();
    const busy = new Set(tasks.filter((t) => t.state === 'RUNNING' && t.employeeId).map((t) => t.employeeId as string));
    const chief = deps.chief.chief();
    const last = deps.store.lastMessageByEmployee();
    /** 左栏「按项目」视图：进行中计划的全部任务（含已完成的，便于看清进度）；需要老板处理的与收件箱口径一致 */
    const projectTasks = () => {
      const active = new Map(plans.filter((p) => !['MERGED', 'CANCELLED', 'FAILED'].includes(p.state)).map((p) => [p.id, p]));
      const list = tasks.filter((t) => active.has(t.planId));
      const since = deps.store.taskStateSince(list.map((t) => t.id));
      const auto = deps.store.automationOfTasks(list.map((t) => t.id));
      const needsBoss = new Set(inbox.tasks.map((t) => t.id));
      return list.map((t) => {
        const plan = active.get(t.planId) as PlanRow;
        const emp = t.employeeId ? snap.employees.get(t.employeeId) : undefined;
        return {
          id: t.id,
          planId: t.planId,
          planTitle: plan.title,
          projectId: plan.projectId,
          title: t.title,
          state: t.state,
          employeeId: t.employeeId,
          employeeName: emp?.name ?? t.employeeId,
          adapter: emp?.adapter ?? null,
          model: emp?.model ?? null,
          needsBoss: needsBoss.has(t.id),
          stateSince: since.get(t.id) ?? t.updatedAt,
          automationId: auto.get(t.id) ?? null,
        };
      });
    };
    return c.json({
      // 先取序号再读数据：之后发生的变化一定会经 SSE 推到（可能重复刷新一次，但不会漏）
      seq,
      access: c.get('auth'),
      company: { name: snap.company.name, mission: snap.company.mission ?? null, chief: snap.company.chief ?? null, autonomy: snap.company.autonomy, dir: deps.config.companyDir },
      chief: chief ? { id: chief.id, name: chief.name } : null,
      chatBusy: deps.chief.busy,
      automations: { enabled: snap.company.automations.enabled, count: snap.automations.size, tripped: deps.automations.tripped().length },
      projects: [...snap.projects.values()].map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        manager: p.manager,
        repo: p.repo,
        activePlans: plans.filter((x) => x.projectId === p.id && !['MERGED', 'CANCELLED', 'FAILED'].includes(x.state)).length,
      })),
      employees: [...snap.employees.values()]
        .filter((e) => !e.archived)
        .map((e) => ({
          id: e.id,
          name: e.name,
          role: e.role,
          roleName: snap.roles.get(e.role)?.name ?? e.role,
          adapter: e.adapter,
          model: e.model ?? null,
          effort: e.effort ?? null,
          status: !isExternalMcpAdapter(e.adapter) && !adapters.some((a) => a.type === e.adapter && a.online) ? 'offline' : busy.has(e.id) ? 'busy' : 'idle',
          chatBusy: deps.chief.employeeBusy(e.id),
          activeTasks: tasks.filter((t) => t.employeeId === e.id && !TASK_TERMINAL_STATES.includes(t.state)).length,
          attentionCount: attentionOf(inbox.tasks, e.id).length,
          lastPreview: last.get(e.id)?.preview ?? null,
          lastActivityAt: last.get(e.id)?.createdAt ?? null,
          primaryThreadId: deps.chief.primaryThread(e.id).id,
        })),
      adapters,
      concurrency: deps.orchestrator.concurrency(),
      plans,
      projectTasks: projectTasks(),
      usageToday: deps.store.usageTotals({ from: usageRangeStart('today') as string }),
      inboxCount: {
        approvals: inbox.tasks.filter((t) => t.state === 'APPROVAL_PENDING').length,
        total: inbox.plans.length + inbox.tasks.length + deps.store.listProposals('pending').length + deps.automations.tripped().length,
      },
    });
  });
  app.get('/api/plans', need('read'), (c) => c.json({ plans: deps.store.listPlans() }));
  app.get('/api/plans/:id', need('read'), (c) => {
    const plan = deps.store.getPlan(id(c));
    if (!plan) throw new NotFoundError('Plan', c.req.param('id'));
    const tasks = deps.store.listTasks(plan.id);
    return c.json({ plan, tasks, pathConflicts: detectParallelPathConflicts(tasks), usage: deps.store.usageTotals({ planId: plan.id }) });
  });
  // 用量台账（第 7 批）：时间范围按 Daemon 本机时区计算；金额只有部分工具提供，costedTurns < turns 时页面注明
  app.get('/api/usage', need('read'), (c) => {
    const range = UsageRange.parse(c.req.query('range') ?? 'today');
    const groupBy = z.enum(USAGE_GROUPS).parse(c.req.query('groupBy') ?? 'adapter');
    const from = usageRangeStart(range);
    const filter = from ? { from } : {};
    return c.json({ range, groupBy, from: from ?? null, totals: deps.store.usageTotals(filter), groups: deps.store.usageGroups(filter, groupBy) });
  });
  app.get('/api/inbox', need('read'), (c) => c.json({ ...deps.workflow.inbox(), proposals: deps.store.listProposals('pending'), automationsTripped: deps.automations.tripped() }));
  // 和总控对话（公司模型修订 §4）
  app.get('/api/chat', need('read'), (c) => {
    const after = z.coerce.number().int().min(0).parse(c.req.query('after') ?? '0');
    const chief = deps.chief.chief();
    const thread = deps.chief.chiefThread();
    return c.json({ chief: chief ? { id: chief.id, name: chief.name } : null, busy: deps.chief.busy, messages: thread ? deps.store.listThreadMessages(thread.id, after) : [] });
  });
  app.get('/api/proposals', need('read'), (c) => {
    const status = z.enum(['pending', 'approved', 'rejected']).optional().parse(c.req.query('status'));
    return c.json({ proposals: deps.store.listProposals(status) });
  });
  app.get('/api/tasks/:id', need('read'), (c) => {
    const task = deps.store.getTask(id(c));
    if (!task) throw new NotFoundError('Task', c.req.param('id'));
    return c.json({
      task,
      pendingApproval: deps.store.pendingApprovalForTask(task.id),
      bossOverrides: deps.store.listBossOverrides(task.planId, task.id),
      // Daemon 客观核对（公司模型修订 §7.2），与主管 task_inspect 同源
      suspicions: evidenceSuspicions(task),
      events: deps.store.listEntityEvents('task', task.id),
    });
  });
  // 公司配置只读视图（花名册 / 项目），配置的唯一真相仍是 .minkgo/*.yaml
  app.get('/api/company', need('read'), (c) => {
    const snap = deps.config.snapshot;
    return c.json({
      company: snap.company,
      projects: [...snap.projects.values()],
      employees: [...snap.employees.values()],
      adapters: deps.orchestrator.adapterStatus(),
    });
  });

  // —— 多员工 Bot 聊天（设计 §5.4） ——
  const employeeOf = (c: Context<Env>) => {
    const empId = EmployeeId.parse(c.req.param('id'));
    const emp = deps.chief.employee(empId);
    if (!emp) throw new NotFoundError('Employee', empId);
    return emp;
  };
  const threadOf = (c: Context<Env>) => {
    const t = deps.store.getThread(IdParam.parse(c.req.param('threadId')));
    if (!t) throw new NotFoundError('Thread', c.req.param('threadId') ?? '');
    return t;
  };
  const threadView = (t: ReturnType<typeof threadOf>) => ({ ...t, busy: deps.chief.threadBusy(t.id), ...deps.store.threadStats(t.id) });

  app.get('/api/employees/:id/threads', need('read'), (c) => {
    const emp = employeeOf(c);
    deps.chief.primaryThread(emp.id);
    return c.json({ employeeId: emp.id, threads: deps.store.listThreads(emp.id).map(threadView) });
  });
  app.get('/api/threads/:threadId/messages', need('read'), (c) => {
    const thread = threadOf(c);
    const after = z.coerce.number().int().min(0).parse(c.req.query('after') ?? '0');
    const emp = deps.config.snapshot.employees.get(thread.employeeId);
    const snap = deps.config.snapshot;
    return c.json({
      thread,
      employee: emp ? { id: emp.id, name: emp.name, role: emp.role, roleName: snap.roles.get(emp.role)?.name ?? emp.role, adapter: emp.adapter, model: emp.model ?? null, archived: Boolean(emp.archived) } : null,
      busy: deps.chief.threadBusy(thread.id),
      messages: deps.store.listThreadMessages(thread.id, after),
      activeTasks: deps.store.listTasks().filter((t) => t.employeeId === thread.employeeId && !TASK_TERMINAL_STATES.includes(t.state)),
    });
  });
  // 内置员工岗位身份模板库（供一键招募弹窗与右栏人设编辑套用）
  app.get('/api/persona-presets', need('read'), (c) => {
    const roles = [...deps.config.snapshot.roles.values()]
      .filter((r) => !r.permissions.includes('boss_chat'))
      .map((r) => ({ id: r.id, name: r.name, duty: r.duty, deliverable: r.deliverable }));
    return c.json({ categories: PERSONA_CATEGORIES, presets: PERSONA_PRESETS, roles });
  });

  // 老板直接招募新员工（原子写入 .minkgo/employees/<id>.yaml + 可选人设 <id>.md 并提交公司 Git）
  const DirectHireBody = z
    .object({
      employee_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, '员工 ID 只允许小写字母、数字与连字符'),
      name: z.string().trim().min(1, '请填写员工姓名').max(100),
      role: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      adapter: z.string().trim().min(1, '请选择工具适配器').max(50),
      model: z.string().trim().max(100).optional(),
      capability_tags: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
      persona: z.string().max(PROFILE_LIMITS.persona, `人设提示词不能超过 ${PROFILE_LIMITS.persona} 字`).optional(),
    })
    .strict();

  app.post('/api/employees', need('boss'), async (c) => {
    const body = DirectHireBody.parse(await c.req.json());
    const snap = deps.config.snapshot;
    if (snap.employees.has(body.employee_id)) throw new CommandInvalidError(`员工 id「${body.employee_id}」已被占用`);
    if (snap.roles.size && !snap.roles.has(body.role)) {
      throw new CommandInvalidError(`岗位「${body.role}」不存在，可用岗位：${[...snap.roles.keys()].join('、')}`);
    }
    if (snap.roles.get(body.role)?.permissions.includes('boss_chat')) {
      throw new CommandInvalidError('总控岗位全公司只能有一位，不能重复招募');
    }
    const model = body.model?.trim() || undefined;
    const yaml = toYaml({
      id: body.employee_id,
      name: body.name,
      role: body.role,
      adapter: body.adapter,
      ...(model ? { model } : {}),
      capability_tags: body.capability_tags,
    });
    const files: Record<string, string> = { [`.minkgo/employees/${body.employee_id}.yaml`]: yaml };
    const personaText = body.persona?.trim() ?? '';
    if (personaText) files[`.minkgo/employees/${body.employee_id}.md`] = `${personaText}\n`;
    await writeCompanyFiles(deps.config.companyDir, files, `老板招募「${body.name}」（${body.role}）`);
    deps.config.reload();
    deps.store.appendEvent({ entityType: 'system', entityId: body.employee_id, type: 'config.reloaded', payload: { action: 'direct_hire', employeeId: body.employee_id } });
    return c.json(
      {
        employeeId: body.employee_id,
        name: body.name,
        role: body.role,
        adapter: body.adapter,
        ...(model ? { model } : {}),
        hasPersona: Boolean(personaText),
      },
      201,
    );
  });

  // 老板在线编辑员工配置（改名 / 切换 CLI↔IDE-MCP 引擎 / 调模型 / 改能力标签 / 归档停用）
  const PatchEmployeeBody = z
    .object({
      name: z.string().trim().min(1, '员工姓名不能为空').max(100).optional(),
      adapter: z.string().trim().min(1, '请选择运行载体').max(50).optional(),
      model: z.string().trim().max(100).nullable().optional(),
      effort: z.string().trim().max(32).nullable().optional(),
      capability_tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
      archived: z.boolean().optional(),
    })
    .strict();

  app.patch('/api/employees/:id', need('boss'), async (c) => {
    const emp = employeeOf(c);
    const body = PatchEmployeeBody.parse(await c.req.json());
    const isChief = deps.chief.chief()?.id === emp.id;
    if (body.archived && isChief) throw new CommandInvalidError('总控不可归档，请先更换总控人选');
    if (isChief && body.adapter && isExternalMcpAdapter(body.adapter)) {
      throw new CommandInvalidError('总控需绑定本机 CLI / ACP 引擎以支持主动统筹对话');
    }
    const nextName = body.name ?? emp.name;
    const nextAdapter = body.adapter ?? emp.adapter;
    const nextModel = body.model === undefined ? emp.model : body.model?.trim() || undefined;
    const nextEffort = body.effort === undefined ? emp.effort : body.effort?.trim() || undefined;
    const nextTags = body.capability_tags ?? emp.capability_tags;
    const nextArchived = body.archived ?? emp.archived;
    const yaml = toYaml({
      id: emp.id,
      name: nextName,
      role: emp.role,
      adapter: nextAdapter,
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextEffort ? { effort: nextEffort } : {}),
      capability_tags: nextTags,
      ...(nextArchived ? { archived: true } : {}),
    });
    const actionLabel = body.archived ? '归档员工' : '更新员工配置';
    await writeCompanyFiles(deps.config.companyDir, { [`.minkgo/employees/${emp.id}.yaml`]: yaml }, `老板${actionLabel}「${nextName}」(${nextAdapter})`);
    deps.config.reload();
    deps.store.appendEvent({ entityType: 'system', entityId: emp.id, type: 'config.reloaded', payload: { action: 'patch_employee', employeeId: emp.id, archived: Boolean(nextArchived) } });
    return c.json({
      employee: {
        id: emp.id,
        name: nextName,
        role: emp.role,
        adapter: nextAdapter,
        model: nextModel ?? null,
        effort: nextEffort ?? null,
        capabilityTags: nextTags,
        archived: Boolean(nextArchived),
      },
    });
  });

  // 右栏 4 Tab 检查器一次性聚合（概览 / 能力 / 会话 / 文件）
  // —— 员工人设与工作记忆（docs/20261203-员工人设与记忆设计.md §6）：只有老板能写 ——
  const profileKind = (c: Context<Env>): ProfileKind => z.enum(['persona', 'memory']).parse(c.req.param('kind'));
  const profileChanged = (employeeId: string, kind: ProfileKind) =>
    deps.store.appendEvent({ entityType: 'system', entityId: `employee:${employeeId}`, type: 'profile.updated', payload: { employeeId, kind } });
  app.get('/api/employees/:id/profile', need('read'), async (c) => {
    const emp = employeeOf(c);
    const dir = deps.config.companyDir;
    return c.json({ persona: await profileView(dir, 'persona', emp.id), memory: await profileView(dir, 'memory', emp.id) });
  });
  app.get('/api/employees/:id/:kind/versions/:sha', need('read'), async (c) => {
    const emp = employeeOf(c);
    return c.json({ text: await profileAt(deps.config.companyDir, profileKind(c), emp.id, c.req.param('sha') ?? '') });
  });
  app.put('/api/employees/:id/:kind', need('boss'), async (c) => {
    const emp = employeeOf(c);
    const kind = profileKind(c);
    const body = z.object({ text: z.string().max(50_000), baseSha: z.string().regex(/^[0-9a-f]{40}$/).nullable() }).strict().parse(await c.req.json());
    await saveProfile(deps.config.companyDir, kind, emp.id, body, emp.name);
    profileChanged(emp.id, kind);
    return c.json({ [kind]: await profileView(deps.config.companyDir, kind, emp.id) });
  });
  app.post('/api/employees/:id/:kind/restore', need('boss'), async (c) => {
    const emp = employeeOf(c);
    const kind = profileKind(c);
    const body = z.object({ sha: z.string() }).strict().parse(await c.req.json());
    await restoreProfile(deps.config.companyDir, kind, emp.id, body.sha);
    profileChanged(emp.id, kind);
    return c.json({ [kind]: await profileView(deps.config.companyDir, kind, emp.id) });
  });
  /** 「记住」：追加一条记忆。来源文字由服务端根据任务 / 消息生成，不信任前端传来的描述 */
  app.post('/api/employees/:id/memory/items', need('boss'), async (c) => {
    const emp = employeeOf(c);
    const body = z
      .object({
        text: z.string().min(1).max(2000),
        source: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('review'), taskId: IdParam }).strict(),
          z.object({ kind: z.literal('chat'), messageId: z.number().int().positive() }).strict(),
          z.object({ kind: z.literal('manual') }).strict(),
        ]),
      })
      .strict()
      .parse(await c.req.json());
    let source: string;
    if (body.source.kind === 'review') {
      const task = deps.store.getTask(body.source.taskId);
      if (!task || task.employeeId !== emp.id) throw new CommandInvalidError('任务不存在，或不是这位员工的任务');
      source = `老板审阅任务「${task.title.slice(0, 60)}」时记下`;
    } else if (body.source.kind === 'chat') {
      const msg = deps.store.getChatMessage(body.source.messageId);
      const thread = msg?.threadId ? deps.store.getThread(msg.threadId) : null;
      if (!msg || !thread || thread.employeeId !== emp.id) throw new CommandInvalidError('消息不存在，或不在这位员工的会话里');
      source = `老板在和「${emp.name}」的聊天里记下`;
    } else {
      source = '老板手动记下';
    }
    const entry = await appendMemory(deps.config.companyDir, emp.id, body.text, source);
    profileChanged(emp.id, 'memory');
    return c.json({ entry, memory: await profileView(deps.config.companyDir, 'memory', emp.id) }, 201);
  });

  app.get('/api/employees/:id/workspace', need('read'), (c) => {
    const emp = employeeOf(c);
    const projectId = ProjectId.optional().parse(c.req.query('projectId'));
    const snap = deps.config.snapshot;
    const role = snap.roles.get(emp.role) ?? null;
    const perms = permissionsOf(snap, emp.id);
    const isChief = deps.chief.chief()?.id === emp.id;
    const managesProjects = [...snap.projects.values()].some((p) => p.manager === emp.id);
    const plans = new Map(deps.store.listPlans().map((p) => [p.id, p]));
    const empTasks = deps.store.listTasks().filter((t) => t.employeeId === emp.id);
    const recent = [...empTasks].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).slice(0, 20);
    const inbox = deps.workflow.inbox();
    const mine = attentionOf(inbox.tasks, emp.id);
    const isMcp = isExternalMcpAdapter(emp.adapter);
    const week = new Date(usageRangeStart('7d') as string).toISOString();
    return c.json({
      employee: {
        id: emp.id,
        name: emp.name,
        role: emp.role,
        roleName: role?.name ?? emp.role,
        adapter: emp.adapter,
        model: emp.model ?? null,
        capabilityTags: emp.capability_tags,
        isChief,
        adapterOnline: isMcp ? true : deps.orchestrator.usableAdapter(emp.adapter) !== null,
      },
      role: role ? { duty: role.duty, deliverable: role.deliverable, permissions: role.permissions } : null,
      // 真实挂载的 MinkGo MCP 工具（与各 MCP 的注册逻辑同源）；任务轮次不挂 MinkGo MCP
      mcpTools: isMcp
        ? {
            chat: EXTERNAL_MCP_TOOLS.map((t) => t.name),
            manager: [],
            task: [],
          }
        : {
            chat: isChief ? [...COMPANY_READ_TOOLS, ...(['propose_project', 'propose_hire'] as const).filter((t) => perms.has(t))] : [...EMPLOYEE_CHAT_TOOLS],
            manager: managesProjects ? [...MANAGER_MCP_TOOLS, ...(perms.has('ask_boss') ? ['ask_boss'] : [])] : [],
            task: [],
          },
      sandboxSummary: isMcp
        ? '外部 IDE / 桌面端通过 Streamable HTTP MCP (/mcp/client) 接入：开放 6 项只读查询、1 项立项提议与 2 项隔离 Worktree 任务认领/交卷工具（仍须走 Daemon 客观验证）；高危审批与合入主分支仅限老板在控制台操作，绝不对外开放。'
        : isChief
          ? '总控对话物理只读：工作目录为公司目录，只有读文件工具与公司 MCP；OS 沙箱禁写、禁读凭据目录。'
          : '自由咨询物理只读：工作目录为关联项目仓库（未关联时为公司目录），只有读文件工具与只读 kb_search；OS 沙箱禁写、禁读凭据目录。派发任务时在独立 Worktree 中按风控规则写入。',
      attention: {
        approvals: mine.filter((t) => t.state === 'APPROVAL_PENDING').map((t) => deps.store.pendingApprovalForTask(t.id)).filter((a) => a !== null),
        questions: mine.filter((t) => t.state === 'NEEDS_INPUT'),
        reviews: mine.filter((t) => t.state === 'REVIEWING'),
      },
      tasks: recent.map((t) => ({
        id: t.id,
        title: t.title,
        state: t.state,
        planId: t.planId,
        planTitle: plans.get(t.planId)?.title ?? null,
        projectId: plans.get(t.planId)?.projectId ?? null,
        diffStat: t.diffStat,
        verify: t.verify,
        suspicionsCount: evidenceSuspicions(t).length,
        worktreePath: t.worktreePath,
        updatedAt: t.updatedAt,
      })),
      usage: {
        today: deps.store.usageTotals({ from: usageRangeStart('today') as string, employeeId: emp.id }),
        week: deps.store.usageTotals({ from: week, employeeId: emp.id }),
      },
      knowledge: loadKnowledge(deps.config.companyDir, snap.charter)
        .filter((k) => k.scope === 'company' || (projectId !== undefined && k.scope === `project:${projectId}`))
        .map((k) => ({ id: k.id, title: k.title, scope: k.scope, date: k.date, excerpt: k.body.slice(0, 200) })),
    });
  });

  // 外部桌面客户端 MCP 接入配置（仅老板会话可读/轮换，供 WorkBuddy / Cursor / Trae / 码道 IDE 等一键粘贴）
  const mcpClientInfo = () => {
    const endpoint = `http://127.0.0.1:${deps.port}/mcp/client`;
    const token = deps.sessions.getExternalMcpToken();
    return {
      endpoint,
      token,
      tools: EXTERNAL_MCP_TOOLS,
      configSnippet: {
        mcpServers: {
          minkgo: {
            type: 'http',
            url: endpoint,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
    };
  };
  app.get('/api/mcp-client', need('boss'), (c) => c.json(mcpClientInfo()));
  app.post('/api/mcp-client/rotate', need('boss'), (c) => {
    deps.sessions.rotateExternalMcpToken();
    return c.json(mcpClientInfo());
  });

  // 外部桌面客户端 MCP 端点（仅认纯内存 externalMcpToken，严禁接受浏览器 Cookie 或只读密钥）
  app.all('/mcp/client', async (c) => {
    const auth = c.req.header('authorization');
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!deps.sessions.verifyExternalMcpToken(bearer)) {
      return c.json({ error: 'unauthorized', message: '缺少或无效的 MinkGo External MCP Bearer Token' }, 401);
    }
    return await handleExternalClientMcp(
      { store: deps.store, workflow: deps.workflow, config: deps.config, orchestrator: deps.orchestrator, chief: deps.chief },
      c.req.raw,
    );
  });

  // 主管 MCP（轮次 Bearer 鉴权，不接受老板 Cookie / 只读密钥）
  // 总控轮次凭据 → 公司 MCP；否则按主管轮次凭据处理（两类凭据互不通用）
  app.all('/mcp', (c) => {
    const auth = c.req.header('authorization');
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
    const grant = bearer ? deps.chief.grantFor(bearer) : null;
    if (grant) return handleCompanyMcp({ store: deps.store, config: deps.config, orchestrator: deps.orchestrator, chief: deps.chief }, grant, c.req.raw);
    const chatGrant = bearer ? deps.chief.employeeChatGrantFor(bearer) : null;
    if (chatGrant) return handleEmployeeChatMcp(deps.config, chatGrant, c.req.raw);
    return handleManagerMcp(deps.orchestrator, c.req.raw);
  });

  // SSE：先按 after_seq（或 Last-Event-ID）补齐历史，再推实时事件；订阅先于补齐，按 seq 去重避免漏事件
  app.get('/api/events', need('read'), (c) => {
    const fromHeader = c.req.header('last-event-id');
    const after = z.coerce.number().int().min(0).parse(c.req.query('after_seq') ?? fromHeader ?? '0');
    return streamSSE(c, async (stream) => {
      let lastSent = after;
      const queue: StoredEvent[] = [];
      let wake: (() => void) | null = null;
      const unsubscribe = deps.bus.subscribe((e) => {
        queue.push(e);
        wake?.();
      });
      stream.onAbort(() => {
        unsubscribe();
        wake?.();
      });
      const send = async (e: StoredEvent): Promise<void> => {
        if (e.seq <= lastSent) return;
        lastSent = e.seq;
        await stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify(e) });
      };
      try {
        for (let batch = deps.store.listEvents(lastSent); batch.length; batch = deps.store.listEvents(lastSent)) {
          for (const e of batch) await send(e);
        }
        const heartbeatMs = deps.heartbeatMs ?? 15_000;
        while (!stream.aborted) {
          if (!queue.length) {
            let timer: NodeJS.Timeout | undefined;
            await new Promise<void>((resolve) => {
              wake = resolve;
              timer = setTimeout(resolve, heartbeatMs);
            });
            clearTimeout(timer);
            wake = null;
          }
          if (stream.aborted) break;
          if (!queue.length) {
            await stream.write(': heartbeat\n\n');
            continue;
          }
          for (const e of queue.splice(0)) await send(e);
        }
      } finally {
        unsubscribe();
      }
    });
  });

  const uploadsDir = () => path.join(deps.config.companyDir, 'attachments');
  const resolveChatImages = (refs: ReadonlyArray<z.infer<typeof ChatImageRef>> | undefined): ChatImageAttachment[] | undefined => {
    if (!refs?.length) return undefined;
    const dir = uploadsDir();
    return refs.map((ref) => {
      const absPath = path.join(dir, ref.id);
      if (!existsSync(absPath)) throw new CommandInvalidError(`附件图片不存在：${ref.name}`);
      const ext = ref.id.split('.').pop() ?? 'png';
      return { id: ref.id, url: `/api/uploads/${ref.id}`, name: ref.name, mime: UPLOAD_EXT_TO_MIME[ext] ?? 'image/png', absPath };
    });
  };

  app.get('/api/uploads/:name', need('read'), (c) => {
    const name = c.req.param('name');
    if (!UPLOAD_FILE_RE.test(name)) return c.json({ error: 'not_found', message: '图片不存在' }, 404);
    const absPath = path.join(uploadsDir(), name);
    if (!existsSync(absPath)) return c.json({ error: 'not_found', message: '图片不存在' }, 404);
    const ext = name.split('.').pop() ?? 'png';
    const data = readFileSync(absPath);
    return new Response(data, {
      status: 200,
      headers: {
        'content-type': UPLOAD_EXT_TO_MIME[ext] ?? 'application/octet-stream',
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  app.post('/api/uploads/image', need('boss'), async (c) => {
    const body = UploadImageBody.parse(await c.req.json());
    const ext = UPLOAD_MIME_TO_EXT[body.mime];
    const buf = Buffer.from(body.dataBase64, 'base64');
    if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES) throw new CommandInvalidError('图片大小需在 10 MB 以内');
    if (!validImageMagic(buf, ext)) throw new CommandInvalidError('图片内容格式与声明类型不匹配');
    const dir = uploadsDir();
    mkdirSync(dir, { recursive: true });
    const d = new Date();
    const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const idName = `${day}-${randomBytes(6).toString('hex')}.${ext}`;
    const absPath = path.join(dir, idName);
    writeFileSync(absPath, buf);
    return c.json({ id: idName, url: `/api/uploads/${idName}`, name: body.name, mime: body.mime, size: buf.length, relPath: `attachments/${idName}` }, 201);
  });

  // —— 老板写操作（仅内存会话 Cookie） ——
  app.post('/api/chat', need('boss'), async (c) => {
    const body = ChatBody.parse(await c.req.json());
    return c.json({ message: deps.chief.send(body.text, resolveChatImages(body.images)) }, 202);
  });
  app.post('/api/employees/:id/threads', need('boss'), async (c) => {
    const emp = employeeOf(c);
    const body = CreateThreadBody.parse(await c.req.json());
    if (body.projectId && !deps.config.snapshot.projects.has(body.projectId)) throw new CommandInvalidError(`项目不存在：${body.projectId}`);
    return c.json({ thread: deps.chief.createThread(emp.id, body) }, 201);
  });
  app.patch('/api/threads/:threadId', need('boss'), async (c) => {
    const thread = threadOf(c);
    const body = PatchThreadBody.parse(await c.req.json());
    if (body.projectId && !deps.config.snapshot.projects.has(body.projectId)) throw new CommandInvalidError(`项目不存在：${body.projectId}`);
    return c.json({ thread: deps.chief.patchThread(thread.id, body) });
  });
  app.delete('/api/threads/:threadId', need('boss'), (c) => {
    deps.chief.deleteThread(threadOf(c).id);
    return c.json({ deleted: true });
  });
  app.post('/api/threads/:threadId/messages', need('boss'), async (c) => {
    const thread = threadOf(c);
    const body = ChatBody.parse(await c.req.json());
    return c.json({ message: deps.chief.sendToThread(thread.id, body.text, resolveChatImages(body.images)) }, 202);
  });
  // 老板手动把一条回复 / 结论存入知识库（只有老板能写知识库：公司模型修订 §7.3）
  app.post('/api/knowledge', need('boss'), async (c) => {
    const body = KnowledgeBody.parse(await c.req.json());
    if (body.scope === 'project' && (!body.projectId || !deps.config.snapshot.projects.has(body.projectId))) {
      throw new CommandInvalidError('scope 为 project 时 projectId 必填且项目必须存在');
    }
    const msg = body.sourceMessageId !== undefined ? deps.store.getChatMessage(body.sourceMessageId) : null;
    if (body.sourceMessageId !== undefined && !msg) throw new CommandInvalidError(`消息不存在：${body.sourceMessageId}`);
    const e = bossAnswerEntry({
      question: body.question,
      answer: body.answer,
      scope: body.scope === 'company' ? 'company' : `project:${body.projectId}`,
      source: msg ? `chat-${msg.id}` : 'boss-note',
    });
    await writeCompanyFiles(deps.config.companyDir, { [e.rel]: e.content }, '知识库：老板手动存入');
    if (msg) deps.store.patchMessageMeta(msg.id, { savedToKb: e.rel });
    deps.store.appendEvent({ entityType: 'system', entityId: 'knowledge', type: 'knowledge.created', payload: { rel: e.rel, scope: body.scope, ...(msg?.threadId ? { threadId: msg.threadId } : {}) } });
    return c.json({ saved: e.rel, entryId: `kb:${path.basename(e.rel, '.md')}` }, 201);
  });
  app.post('/api/proposals/:id/decision', need('boss'), async (c) => {
    const body = DecisionBody.parse(await c.req.json());
    return c.json({ proposal: await deps.chief.proposalDesk.decide(id(c), body) });
  });

  app.post('/api/plans', need('boss'), async (c) => {
    const body = CreatePlanBody.parse(await c.req.json());
    return c.json({ plan: await deps.orchestrator.createPlan(body) }, 201);
  });

  app.post('/api/plans/:id/tasks', need('boss'), async (c) => {
    const body = AddTaskBody.parse(await c.req.json());
    return c.json({ task: await deps.orchestrator.addTask(id(c), body) }, 201);
  });

  /**
   * 答复成功后再写知识库：写入失败不影响答复本身，如实返回 knowledge.error。
   * 结构化答复每个问题一条（便于 kb_search 精确命中），同一次提交；saved 为第一条，savedAll 为全部。
   */
  const saveAnswer = async (o: { items: ReadonlyArray<{ question: string | null; answer: string | undefined }>; projectId: string; scope: 'project' | 'company'; source: string }) => {
    const items = o.items.filter((i): i is { question: string; answer: string } => !!i.question && !!i.answer);
    if (!items.length) return null;
    try {
      const scope = o.scope === 'company' ? 'company' : `project:${o.projectId}`;
      const entries = items.map((i) => bossAnswerEntry({ question: i.question, answer: i.answer, scope, source: o.source }));
      await writeCompanyFiles(deps.config.companyDir, Object.fromEntries(entries.map((e) => [e.rel, e.content])), `知识库：沉淀老板答复（${o.source}）`);
      return { saved: (entries[0] as { rel: string }).rel, savedAll: entries.map((e) => e.rel) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };

  app.post('/api/plans/:id/events', need('boss'), async (c) => {
    const body = PlanEventBody.parse(await c.req.json());
    const before = deps.store.getPlan(id(c));
    const plan = await deps.orchestrator.bossPlanEvent(id(c), body.type, body.note, body.answers);
    const source = `plan-${plan.id.slice(0, 8)}`;
    const knowledge =
      body.type === 'BOSS_ANSWERED' && body.saveToKb && before?.bossQuestion
        ? await saveAnswer({
            items: body.answers ? knowledgeOfAnswers(questionOfBossAsk(before.bossQuestion), body.answers, `计划 ${source}`) : [{ question: before.bossQuestion.question, answer: body.note }],
            projectId: plan.projectId,
            scope: body.kbScope,
            source,
          })
        : null;
    return c.json({ plan, knowledge });
  });

  app.post('/api/tasks/:id/events', need('boss'), async (c) => {
    const body = TaskEventBody.parse(await c.req.json());
    const before = deps.store.getTask(id(c));
    const task = await deps.orchestrator.bossTaskEvent(id(c), body.type, body.note, body.answers);
    let knowledge = null;
    if (body.type === 'BOSS_ANSWERED' && body.saveToKb && before?.state === 'NEEDS_INPUT') {
      const questions = questionsOfResult(before.result);
      const source = `task-${task.id.slice(0, 8)}`;
      const items = body.answers
        ? knowledgeOfAnswers(questions, body.answers, `任务「${before.title}」`)
        : [{ question: questions.length ? questions.map((q) => q.question).join('\n') : null, answer: body.note }];
      const plan = deps.store.getPlan(task.planId);
      if (plan) knowledge = await saveAnswer({ items, projectId: plan.projectId, scope: body.kbScope, source });
    }
    return c.json({ task, knowledge });
  });

  // 直派任务（reviewer=boss）的验收出口
  app.post('/api/tasks/:id/review', need('boss'), async (c) => {
    const body = ReviewBody.parse(await c.req.json());
    const lines = body.comments?.length ? { head: body.head ?? '', comments: body.comments } : undefined;
    return c.json({ task: await deps.orchestrator.reviewDecision(id(c), body.decision, body.feedback, { kind: 'boss' }, lines) });
  });

  // Diff 审阅（只读）：文件列表；?path= 时另带该文件的 hunk。员工写的代码按不可信数据由前端纯文本渲染
  app.get('/api/tasks/:id/diff', need('read'), async (c) => {
    const p = c.req.query('path');
    return c.json(await deps.orchestrator.taskDiffView(id(c), p === undefined ? undefined : z.string().min(1).max(1000).parse(p)));
  });
  // 历次审阅批注（按轮次，带「已过时」标记）
  app.get('/api/tasks/:id/review-comments', need('read'), async (c) => c.json({ rounds: await deps.orchestrator.reviewHistory(id(c)) }));

  // 实时查询指定本机 Agent 适配器的真实可用模型列表（不做硬编码假列表）
  app.get('/api/adapters/:type/models', need('read'), async (c) => {
    const type = z.string().regex(/^[a-z0-9-]{1,50}$/).parse(c.req.param('type'));
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    return c.json(await deps.orchestrator.listAdapterModels(type, refresh));
  });

  // 老板人工恢复熔断的适配器
  app.post('/api/adapters/:type/reset', need('boss'), async (c) => {
    const type = z.string().regex(/^[a-z0-9-]{1,50}$/).parse(c.req.param('type'));
    await deps.orchestrator.resetAdapter(type);
    return c.json({ adapters: deps.orchestrator.adapterStatus() });
  });

  // 老板单兵直派：同一事务内完成 建 Plan → 直派转移 → 建任务，提交后执行副作用（建集成分支、入队）
  app.post('/api/direct-dispatch', need('boss'), async (c) => {
    const body = DirectDispatchBody.parse(await c.req.json());
    return c.json(await deps.orchestrator.directDispatch(body), 201);
  });

  // —— 定时自动化（docs/20261203-定时自动化设计.md §7）：只有老板能新建、启用、试跑 ——
  const autoId = (c: Context<Env>): string => AutomationIdParam.parse(c.req.param('id'));
  app.get('/api/automations', need('read'), (c) => c.json(deps.automations.list()));
  app.get('/api/automations/:id/runs', need('read'), (c) => c.json({ runs: deps.automations.runs(autoId(c)) }));
  app.post('/api/automations/preview', need('boss'), async (c) => c.json(deps.automations.preview(await c.req.json())));
  app.put('/api/automations/:id', need('boss'), async (c) => c.json({ automation: await deps.automations.save(autoId(c), await c.req.json()) }));
  app.post('/api/automations/:id/enable', need('boss'), async (c) => {
    const body = z.object({ enabled: z.boolean() }).strict().parse(await c.req.json());
    return c.json({ automation: await deps.automations.setEnabled(autoId(c), body.enabled) });
  });
  app.delete('/api/automations/:id', need('boss'), async (c) => {
    await deps.automations.remove(autoId(c));
    return c.json({ ok: true });
  });
  app.post('/api/automations/:id/run', need('boss'), async (c) => c.json({ run: await deps.automations.runNow(autoId(c)) }, 201));
  app.post('/api/automations/:id/reset', need('boss'), async (c) => c.json({ automation: await deps.automations.reset(autoId(c)) }));

  mountStatic(app, deps.webDir ?? null);
  return app;
}

/** 员工当前需要老板处理的任务：待审批、已升级的问题、待老板验收的直派任务（与收件箱同源） */
function attentionOf(inboxTasks: readonly TaskRow[], employeeId: string): TaskRow[] {
  return inboxTasks.filter((t) => t.employeeId === employeeId && ['APPROVAL_PENDING', 'NEEDS_INPUT', 'REVIEWING'].includes(t.state));
}
