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

import { TASK_TERMINAL_STATES, type ExecutionMode, type InputTrust } from '@xkeel/core';
import type { ConfigStore } from '../config/company-config.ts';
import { ConcurrentUpdateError, PrimaryThreadError, USAGE_GROUPS, type ChatImageAttachment, type PlanRow, type ProjectTrustGrant, type Store, type TaskRow } from '../db/store.ts';
import type { BotChatDesk } from '../company/bot-chat.ts';
import { bossAnswerEntry } from '../company/knowledge.ts';
import { DecisionBody } from '../company/proposals.ts';
import { botYaml, toYaml, writeCompanyFiles } from '../config/company-repo.ts';
import { ASSISTANT_ROLE } from '../config/templates.ts';
import { toolHints } from '../adapters/tool-catalog.ts';
import type { Toolbox } from '../adapters/toolbox.ts';
import { allocateBotId, assistantRoleFiles } from '../company/bots.ts';
import { allocateProjectId, detectDefaultBranch, findProjectByRepo, resolveProjectRepo, slugifyId } from '../company/project-registry.ts';
import { threadTaskDrafts } from '../company/task-drafts.ts';
import { mountFileRoutes } from './file-routes.ts';
import { mountWorkspaceRoutes } from './workspace-routes.ts';
import { PERSONA_CATEGORIES, PERSONA_PRESETS } from '../config/persona-presets.ts';
import { COMPANY_READ_TOOLS, handleCompanyMcp } from '../mcp/company-mcp.ts';
import { EMPLOYEE_CHAT_TOOLS, handleEmployeeChatMcp } from '../mcp/employee-chat-mcp.ts';
import { EXTERNAL_MCP_TOOLS, handleExternalClientMcp } from '../mcp/external-client-mcp.ts';
import { detectParallelPathConflicts } from '../runtime/path-conflict.ts';
import { handleReviewerMcp } from '../mcp/reviewer-mcp.ts';
import { handleManagerMcp, MANAGER_MCP_TOOLS } from '../mcp/manager-mcp.ts';
import { loadKnowledge } from '../company/knowledge.ts';
import { permissionsOf } from '../config/company-config.ts';
import { mountStatic } from './static.ts';
import { CommandInvalidError, CommandRejectedError, CoordinatorRequiredError, MergeBlockedError, type Orchestrator } from '../runtime/orchestrator.ts';
import { FREEZE_VERDICTS, REASON_CODES, type FreezeVerdict } from '../runtime/audit.ts';
import { createUnsandboxedGrant, evaluateUnsandboxedGrant, type TrustGrantEvaluation } from '../runtime/trust-grants.ts';
import type { AutomationScheduler } from '../runtime/automations.ts';
import { appendMemory, PROFILE_LIMITS, ProfileError, profileAt, profileView, restoreProfile, saveProfile, type ProfileKind } from '../company/profile.ts';
import { AnswersSchema, knowledgeOfAnswers, questionOfBossAsk, questionsOfResult } from '../company/questions.ts';
import type { EventBus, StoredEvent } from '../events/bus.ts';
import { SESSION_COOKIE, type AuthLevel, type Sessions } from '../auth/sessions.ts';
import { BOSS_PLAN_EVENTS, BOSS_TASK_EVENTS, IllegalTransitionError, NotFoundError, type Workflow } from '../domain/workflow.ts';
import { XKEEL_VERSION } from '../version.ts';
import { isCliSocketRequest } from './cli-socket.ts';
import { mountDraftRoutes } from './draft-routes.ts';
import { mountHarborRoutes, toOverviewSleepGuard } from './harbor-routes.ts';

export interface AppDeps {
  readonly store: Store;
  readonly bus: EventBus;
  readonly sessions: Sessions;
  readonly workflow: Workflow;
  readonly orchestrator: Orchestrator;
  readonly config: ConfigStore;
  readonly chief: BotChatDesk;
  readonly toolbox: Toolbox;
  /** 重新检测本机工具；工作区从未有过 Bot 时顺带建第一个 */
  readonly redetectTools: () => Promise<{ added: string[]; createdBotId: string | null }>;
  /** 本次启动是否刚创建了工作区 */
  readonly initialized: boolean;
  /** 定时自动化调度器（docs/20261203-定时自动化设计.md） */
  readonly automations: AutomationScheduler;
  /** 实际监听端口：Host / Origin 白名单据此计算 */
  readonly port: number;
  /** Daemon 运行态目录：透传给 writeCompanyFiles 防白名单校验漏拦自定义 dataDir（T004 M4） */
  readonly dataDir?: string;
  /** 控制台静态文件目录（packages/web/dist）；null 表示不托管 */
  readonly webDir?: string | null;
  /** SSE 心跳间隔，默认 15 秒（测试可调小） */
  readonly heartbeatMs?: number;
}

/** 与 T006 并行解耦的 Orchestrator 过夜扩展契约（鸭子类型，T006 合入前自动走安全兜底） */
interface OvernightOrchestratorExt {
  setPlanOvernight?(
    planId: string,
    opts: { enabled: boolean; deadlineAt?: string | null; maxOvernightMs?: number; maxCrashResumes?: number; maxAutoResumes?: number },
  ): Promise<PlanRow>;
  unfreezePlan?(planId: string, opts?: { readonly verdict?: FreezeVerdict }): Promise<PlanRow>;
  runPlanReadiness?(
    planId: string,
    opts: { stage: 'pre_dispatch' | 'pre_execute'; skipVerifyProbe?: boolean },
  ): Promise<{
    ok: boolean;
    stage: 'pre_dispatch' | 'pre_execute';
    blockers: readonly { code: string; message: string; hint?: string }[];
    warnings: readonly { code: string; message: string; hint?: string }[];
    checks: Record<string, unknown>;
  }>;
  getSleepGuardStatus?(): { active: boolean; supported: boolean; pid: number | null; activeCount: number; warning?: string };
  createPlan(input: { projectId: string; title: string; goal: string; inputTrust?: InputTrust }): Promise<PlanRow>;
  addTask(
    planId: string,
    input: { title: string; brief: string; employeeId: string | null; dependsOn: readonly string[]; ownedPaths?: readonly string[]; requestedMode?: ExecutionMode | null },
  ): Promise<TaskRow>;
  directDispatch(input: {
    projectId: string;
    title: string;
    brief: string;
    employeeId: string;
    ownedPaths?: readonly string[] | undefined;
    wallClockMs?: number | undefined;
    inputTrust?: InputTrust;
    requestedMode?: ExecutionMode | null;
    overnight?: {
      readonly enabled: boolean;
      readonly deadlineAt?: string | null;
      readonly maxOvernightMs?: number;
      readonly maxCrashResumes?: number;
      readonly maxAutoResumes?: number;
    };
  }): Promise<{ plan: PlanRow; task: TaskRow }>;
}

export type TrustGrantStatus = 'none' | 'active' | 'revoked' | 'expired' | 'invalid';

export type RequiredAuth = 'read' | 'cli_or_boss' | 'cli_only' | 'boss';

/** 没有任何可用工具，也没有现成的 Bot，派不了活 */
class NoAvailableToolError extends Error {}

type Env = { Variables: { auth: AuthLevel } };
export type AppEnv = Env;

const ProjectId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const Note = z.string().trim().min(1).max(20_000).optional();
const ExecutionModeParam = z.enum(['guarded', 'auto_in_sandbox', 'unsandboxed']);
const InputTrustParam = z.enum(['trusted_local', 'untrusted_external']);
const CreatePlanBody = z
  .object({
    projectId: ProjectId,
    title: z.string().trim().min(1).max(200),
    goal: z.string().trim().min(1).max(20_000),
    inputTrust: InputTrustParam.optional(),
  })
  .strict();
const AddTaskBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    brief: z.string().trim().min(1).max(20_000),
    employeeId: z.string().min(1).max(100).nullable().default(null),
    dependsOn: z.array(z.uuid()).max(10).default([]),
    requestedMode: ExecutionModeParam.nullable().optional(),
  })
  .strict();
const AutomationIdParam = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const MAX_OVERNIGHT_MS = 48 * 3600_000;
const MIN_OVERNIGHT_MS = 60_000;
const DEFAULT_OVERNIGHT_MS = 12 * 3600_000;

const OvernightConfigBody = z
  .object({
    enabled: z.boolean(),
    maxCrashResumes: z.number().int().min(0).max(20).optional(),
    maxAutoResumes: z.number().int().min(0).max(20).optional(),
    maxOvernightMs: z.number().int().min(MIN_OVERNIGHT_MS).max(MAX_OVERNIGHT_MS).optional(),
    deadlineAt: z.string().datetime().nullable().optional(),
  })
  .strict();

const DirectDispatchBody = z
  .object({
    projectId: ProjectId,
    title: z.string().trim().min(1).max(200),
    brief: z.string().trim().min(1).max(20_000),
    employeeId: z.string().min(1).max(100),
    ownedPaths: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    requestedMode: ExecutionModeParam.nullable().optional(),
    overnight: z.union([z.boolean(), OvernightConfigBody]).optional(),
  })
  .strict();
const TrustUnsandboxedBody = z
  .object({
    leaseDays: z.number().int().min(1).max(30).optional(),
  })
  .strict();
const PlanReadinessBody = z
  .object({
    stage: z.enum(['pre_dispatch', 'pre_execute']),
    skipVerifyProbe: z.boolean().optional(),
  })
  .strict();
const PlanOvernightBody = OvernightConfigBody;
const CliBootstrapProjectBody = z
  .object({
    repo: z
      .string()
      .min(1)
      .max(1024)
      .refine((p) => path.isAbsolute(p), 'repo 必须是绝对路径'),
    adapter: z.string().regex(/^[a-z0-9][a-z0-9-]{0,49}$/).optional(),
    name: z.string().trim().min(1).max(100).optional(),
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
const ReasonCodeParam = z.enum(REASON_CODES);
const FreezeVerdictParam = z.enum(FREEZE_VERDICTS);
const UnfreezeBody = z.object({ verdict: FreezeVerdictParam.optional() }).strict();
/** answers：结构化答复（选第几个选项 / 自己写），见 docs/20261203-结构化提问选项设计.md §3 */
const PlanEventBody = z
  .object({
    type: z.enum(BOSS_PLAN_EVENTS).exclude(['BOSS_DIRECT_DISPATCH']),
    note: Note,
    answers: AnswersSchema.optional(),
    reasonCode: ReasonCodeParam.optional(),
    ...KbOptions,
  })
  .strict();
const TaskEventBody = z
  .object({
    type: z.enum(BOSS_TASK_EVENTS),
    note: Note,
    answers: AnswersSchema.optional(),
    reasonCode: ReasonCodeParam.optional(),
    ...KbOptions,
  })
  .strict();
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
    reasonCode: ReasonCodeParam.optional(),
  })
  .strict();
const AcceptAndMergeBody = z.object({ head: z.string().regex(/^[0-9a-f]{40,64}$/), acknowledgeRisks: z.boolean().default(false) }).strict();
const ScopeDecisionBody = z
  .object({
    decision: z.enum(['allow', 'return']),
    head: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),
    files: z.array(z.string().min(1).max(4096)).max(20_000),
    note: z.string().trim().max(5000).optional(),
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
const PatchThreadBody = z.object({ title: ThreadTitle.optional(), projectId: ProjectId.nullable().optional(), resetSession: z.boolean().optional(), permission: z.enum(['ask', 'full']).optional() }).strict();
const ChatRequestAnswerBody = z.union([
  z.object({ decision: z.enum(['allow', 'allow_session', 'deny']), message: z.string().trim().max(2000).optional() }).strict(),
  z.object({ answers: z.record(z.string().max(200), z.array(z.string().max(10_000)).max(50)).nullable() }).strict(),
]);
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
export function securedApp(port: number, sessions: Sessions): { app: Hono<Env>; need: (level: RequiredAuth) => MiddlewareHandler<Env> } {
  const app = new Hono<Env>();
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  // 1) Host 校验：TCP 请求只接受 127.0.0.1 / localhost（防 DNS rebinding）；
  //    本机 Unix Socket（cli.sock）请求不可带浏览器 Origin，绝不经 Host 绕过白名单。
  app.use('*', async (c, next) => {
    if (isCliSocketRequest(c.req.raw)) {
      if (c.req.header('origin') !== undefined) return c.json({ error: 'cli_socket_forbidden', message: 'cli.sock 不接受 Origin 请求' }, 403);
      await next();
      return;
    }
    const host = c.req.header('host');
    if (!host || !allowedHosts.has(host)) return c.json({ error: 'forbidden_host' }, 403);
    await next();
  });

  // 2) 写操作必须带同源 Origin（防 CSRF；只读密钥本就不能写）。
  //    /mcp 例外：调用方是主管 CLI 而非浏览器，靠轮次 Bearer 鉴权；cli.sock 例外：同机 0600 Unix Socket 非浏览器。
  app.use('*', async (c, next) => {
    if (isCliSocketRequest(c.req.raw)) {
      await next();
      return;
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const origin = c.req.header('origin');
      const exempt = (c.req.path === '/mcp' || c.req.path === '/mcp/client') && origin === undefined;
      if (!exempt && (!origin || !allowedOrigins.has(origin))) return c.json({ error: 'forbidden_origin' }, 403);
    }
    await next();
  });

  // 3) 计算鉴权级别：来自 cli.sock 的请求强制锁定为 'cli'，即使夹带 Cookie/Bearer 也绝不提升为 'boss'
  app.use('*', async (c, next) => {
    if (isCliSocketRequest(c.req.raw)) {
      c.set('auth', 'cli');
    } else {
      const auth = c.req.header('authorization');
      const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;
      c.set('auth', sessions.levelOf(getCookie(c, SESSION_COOKIE), bearer));
    }
    await next();
  });

  const need =
    (level: RequiredAuth): MiddlewareHandler<Env> =>
    async (c, next) => {
      const have = c.get('auth');
      if (level === 'cli_only') {
        if (have !== 'cli') return c.json({ error: 'cli_socket_only', message: '该接口仅允许通过本机 cli.sock 调用' }, 403);
        await next();
        return;
      }
      if (have === 'none') return c.json({ error: 'unauthenticated' }, 401);
      if (level === 'boss' && have !== 'boss') {
        return c.json(
          {
            error: 'boss_session_required',
            ...(have === 'cli' ? { message: '高危审批、无沙箱授权与计划解冻仅可在 Web 控制台完成' } : {}),
          },
          403,
        );
      }
      if (level === 'cli_or_boss' && have !== 'boss' && have !== 'cli') {
        return c.json({ error: 'boss_session_required' }, 403);
      }
      await next();
    };

  app.onError((err, c) => {
    if (err instanceof z.ZodError) return c.json({ error: 'invalid_request', issues: err.issues }, 400);
    if (err instanceof NotFoundError) return c.json({ error: 'not_found', message: err.message }, 404);
    if (err instanceof IllegalTransitionError) return c.json({ error: 'illegal_transition', message: err.message }, 409);
    if (err instanceof ConcurrentUpdateError) return c.json({ error: 'conflict', message: err.message }, 409);
    if (err instanceof MergeBlockedError) return c.json({ error: 'merge_blocked', message: err.message, code: err.block.code, files: err.block.files }, 409);
    if (err instanceof CoordinatorRequiredError) return c.json({ error: 'coordinator_required', message: err.message }, 409);
    if (err instanceof NoAvailableToolError) return c.json({ error: 'no_available_tool', message: err.message }, 409);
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
    console.error('[xkeel] 未处理异常：', err);
    return c.json({ error: 'internal_error' }, 500);
  });

  // —— 无需鉴权 ——
  app.get('/api/health', (c) => c.json({ ok: true, service: 'xkeel-daemon', version: XKEEL_VERSION }));

  app.get('/auth/login', (c) => {
    if (isCliSocketRequest(c.req.raw)) {
      return c.json({ error: 'cli_socket_forbidden', message: 'cli.sock 禁止交换或获取登录会话' }, 403);
    }
    const sid = sessions.consumeLoginNonce(c.req.query('nonce') ?? '');
    if (!sid) return c.text('登录链接无效、已用过或已过期。请在登录过的浏览器里打开「设置」，点「在其他浏览器登录」复制新链接；没有的话，重启 XKeel 会显示新链接。', 401);
    setCookie(c, SESSION_COOKIE, sid, { httpOnly: true, sameSite: 'Strict', path: '/' });
    return c.redirect('/', 303);
  });

  return { app, need };
}

const isExternalMcpAdapter = (adapter: string): boolean => adapter.startsWith('mcp-');

export function createApp(deps: AppDeps): Hono<Env> {
  const { app, need } = securedApp(deps.port, deps.sessions);
  const id = (c: Context<Env>): string => IdParam.parse(c.req.param('id'));
  const ext = deps.orchestrator as unknown as OvernightOrchestratorExt;
  const companyWriteOpts = deps.dataDir ? { dataDir: deps.dataDir } : undefined;

  // —— 只读（会话、只读密钥或 cli.sock） ——
  app.get('/api/setup', need('read'), (c) => c.json({ mode: 'running', initialized: deps.initialized, companyDir: deps.config.companyDir, port: deps.port }));
  // 在其他浏览器登录：只有已登录的浏览器能签发，链接只放在响应里，不落库、不进日志
  app.post('/api/auth/login-link', need('boss'), (c) => {
    c.header('cache-control', 'no-store');
    return c.json({ url: `http://127.0.0.1:${deps.port}/auth/login?nonce=${deps.sessions.issueLoginNonce()}` });
  });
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
          resumeAfterAt: t.resumeAfterAt,
          diffFilesCount: t.diffFiles ? t.diffFiles.length : null,
          suspicionsCount: deps.orchestrator.suspicionsOf(t).length,
        };
      });
    };
    const chatRequests = deps.store.pendingChatRequestCounts();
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
        executionMode: p.executionMode,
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
          attentionCount: attentionOf(inbox.tasks, e.id).length + (chatRequests.get(e.id) ?? 0),
          lastPreview: last.get(e.id)?.preview ?? null,
          lastActivityAt: last.get(e.id)?.createdAt ?? null,
          primaryThreadId: deps.chief.primaryThread(e.id).id,
        })),
      adapters,
      concurrency: deps.orchestrator.concurrency(),
      sleepGuard: toOverviewSleepGuard(deps.orchestrator.getSleepGuardStatus()),
      plans,
      projectTasks: projectTasks(),
      usageToday: deps.store.usageTotals({ from: usageRangeStart('today') as string }),
      frozenPlansCount: inbox.frozenPlans.length,
      inboxCount: {
        approvals: inbox.tasks.filter((t) => t.state === 'APPROVAL_PENDING').length,
        total:
          inbox.plans.length +
          inbox.frozenPlans.filter((f) => !inbox.plans.some((p) => p.id === f.planId)).length +
          inbox.tasks.length +
          deps.store.listProposals('pending').length +
          deps.automations.tripped().length,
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
  // M1.5 P0 本地审计档位与保留期状态（只读，默认 off）
  app.get('/api/audit/status', need('read'), (c) => c.json(deps.orchestrator.auditStatus()));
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
  app.get('/api/tasks/:id', need('read'), async (c) => {
    const task = deps.store.getTask(id(c));
    if (!task) throw new NotFoundError('Task', c.req.param('id'));
    return c.json({
      task,
      pendingApproval: deps.store.pendingApprovalForTask(task.id),
      bossOverrides: deps.store.listBossOverrides(task.planId, task.id),
      // Daemon 客观核对（公司模型修订 §7.2），与主管 task_inspect 同源
      suspicions: deps.orchestrator.suspicionsOf(task),
      review: deps.orchestrator.reviewOf(task),
      scope: await deps.orchestrator.taskScope(task.id),
      acceptAndMerge: deps.orchestrator.acceptAndMergeTarget(task.id),
      events: deps.store.listEntityEvents('task', task.id),
    });
  });
  // 公司配置只读视图（花名册 / 项目），配置的唯一真相仍是 .xkeel/*.yaml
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
  app.get('/api/threads/:threadId/messages', need('read'), async (c) => {
    const thread = threadOf(c);
    const after = z.coerce.number().int().min(0).parse(c.req.query('after') ?? '0');
    const emp = deps.config.snapshot.employees.get(thread.employeeId);
    const snap = deps.config.snapshot;
    return c.json({
      thread,
      employee: emp ? { id: emp.id, name: emp.name, role: emp.role, roleName: snap.roles.get(emp.role)?.name ?? emp.role, adapter: emp.adapter, model: emp.model ?? null, archived: Boolean(emp.archived) } : null,
      busy: deps.chief.threadBusy(thread.id),
      ...deps.chief.activity(thread.id),
      requests: deps.store.listChatRequests(thread.id),
      messages: deps.store.listThreadMessages(thread.id, after),
      drafts: await threadTaskDrafts(deps, thread.id),
      activeTasks: deps.store.listTasks().filter((t) => t.employeeId === thread.employeeId && !TASK_TERMINAL_STATES.includes(t.state)),
    });
  });
  // 内置员工岗位身份模板库（供一键招募弹窗与右栏人设编辑套用）
  mountWorkspaceRoutes(app, deps, need);
  mountFileRoutes(app, deps, need);
  app.get('/api/persona-presets', need('read'), (c) => {
    const roles = [...deps.config.snapshot.roles.values()]
      .filter((r) => !r.permissions.includes('boss_chat'))
      .map((r) => ({ id: r.id, name: r.name, duty: r.duty, deliverable: r.deliverable }));
    return c.json({ categories: PERSONA_CATEGORIES, presets: PERSONA_PRESETS, roles });
  });

  // 老板直接添加 Bot：只有工具和名字必填，id 自动分配、岗位默认通用 Bot（原子写入 .xkeel/employees/<id>.yaml + 可选人设 <id>.md 并提交公司 Git）
  const DirectHireBody = z
    .object({
      employee_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'Bot ID 只允许小写字母、数字与连字符').optional(),
      name: z.string().trim().min(1, '请填写 Bot 名字').max(100),
      role: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional(),
      adapter: z.string().trim().min(1, '请选择工具适配器').max(50),
      model: z.string().trim().max(100).optional(),
      capability_tags: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
      persona: z.string().max(PROFILE_LIMITS.persona, `人设提示词不能超过 ${PROFILE_LIMITS.persona} 字`).optional(),
    })
    .strict();

  app.post('/api/employees', need('boss'), async (c) => {
    const body = DirectHireBody.parse(await c.req.json());
    const created = await deps.config.exclusive(async () => {
      const snap = deps.config.snapshot;
      const employeeId = body.employee_id ?? allocateBotId(body.adapter, snap.employees);
      const role = body.role ?? ASSISTANT_ROLE.id;
      const roleFiles = body.role ? {} : assistantRoleFiles(snap);
      if (snap.employees.has(employeeId)) throw new CommandInvalidError(`Bot id「${employeeId}」已被占用`);
      if (body.role && snap.roles.size && !snap.roles.has(role)) {
        throw new CommandInvalidError(`岗位「${role}」不存在，可用岗位：${[...snap.roles.keys()].join('、')}`);
      }
      if (snap.roles.get(role)?.permissions.includes('boss_chat')) {
        throw new CommandInvalidError('一个工作区只能有一个主控 Bot，不能重复添加');
      }
      const model = body.model?.trim() || undefined;
      const files: Record<string, string> = {
        ...roleFiles,
        [`.xkeel/employees/${employeeId}.yaml`]: botYaml({ id: employeeId, name: body.name, role, adapter: body.adapter, model, capability_tags: body.capability_tags }),
      };
      const personaText = body.persona?.trim() ?? '';
      if (personaText) files[`.xkeel/employees/${employeeId}.md`] = `${personaText}\n`;
      await writeCompanyFiles(deps.config.companyDir, files, `添加 Bot「${body.name}」（${role}）`, companyWriteOpts);
      deps.config.reload();
      return { employeeId, name: body.name, role, adapter: body.adapter, ...(model ? { model } : {}), hasPersona: Boolean(personaText) };
    });
    deps.store.appendEvent({ entityType: 'system', entityId: created.employeeId, type: 'config.reloaded', payload: { action: 'direct_hire', employeeId: created.employeeId } });
    return c.json(created, 201);
  });

  // 老板在线编辑员工配置（改名 / 切换 CLI↔IDE-MCP 引擎 / 调模型 / 改能力标签 / 归档停用）
  const PatchEmployeeBody = z
    .object({
      name: z.string().trim().min(1, 'Bot 名字不能为空').max(100).optional(),
      adapter: z.string().trim().min(1, '请选择运行载体').max(50).optional(),
      model: z.string().trim().max(100).nullable().optional(),
      effort: z.string().trim().max(32).nullable().optional(),
      capability_tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
      archived: z.boolean().optional(),
    })
    .strict();

  app.patch('/api/employees/:id', need('boss'), async (c) => {
    const body = PatchEmployeeBody.parse(await c.req.json());
    return deps.config.exclusive(async () => {
      const emp = employeeOf(c);
      const isChief = deps.chief.chief()?.id === emp.id;
      if (body.archived && isChief) throw new CommandInvalidError('请先停用主控 Bot');
      if (isChief && body.adapter && isExternalMcpAdapter(body.adapter)) {
        throw new CommandInvalidError('主控 Bot 需绑定本机 CLI / ACP 引擎以支持主动统筹对话');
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
      const actionLabel = body.archived ? '归档 Bot' : '更新 Bot 配置';
      await writeCompanyFiles(deps.config.companyDir, { [`.xkeel/employees/${emp.id}.yaml`]: yaml }, `${actionLabel}「${nextName}」(${nextAdapter})`, companyWriteOpts);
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
      if (!task || task.employeeId !== emp.id) throw new CommandInvalidError('任务不存在，或不是这个 Bot 的任务');
      source = `审阅任务「${task.title.slice(0, 60)}」时记下`;
    } else if (body.source.kind === 'chat') {
      const msg = deps.store.getChatMessage(body.source.messageId);
      const thread = msg?.threadId ? deps.store.getThread(msg.threadId) : null;
      if (!msg || !thread || thread.employeeId !== emp.id) throw new CommandInvalidError('消息不存在，或不在这个 Bot 的会话里');
      source = `和「${emp.name}」的聊天里记下`;
    } else {
      source = '手动记下';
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
      // 真实挂载的 XKeel MCP 工具（与各 MCP 的注册逻辑同源）；任务轮次不挂 XKeel MCP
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
        ? '外部 IDE / 桌面端通过 Streamable HTTP MCP (/mcp/client) 接入：开放 6 项只读查询、1 项立项提议与 2 项隔离 Worktree 任务认领/交卷工具（仍须走 Daemon 客观验证）；高危审批与合入主分支仅限你在控制台操作，绝不对外开放。'
        : isChief
          ? '主控 Bot 对话物理只读：工作目录为工作区目录，只有读文件工具与工作区 MCP；OS 沙箱禁写、禁读凭据目录。'
          : '对话和直接使用这个工具一样：在关联项目的目录里运行（未关联时为个人工作区），使用你自己的配置，按你选的档位询问或全部允许。放到后台跑的任务在独立 Worktree 中按风控规则写入。',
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
        suspicionsCount: deps.orchestrator.suspicionsOf(t).length,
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
          xkeel: {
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
      return c.json({ error: 'unauthorized', message: '缺少或无效的 XKeel External MCP Bearer Token' }, 401);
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
    if (chatGrant) return handleEmployeeChatMcp(deps.store, deps.config, chatGrant, c.req.raw);
    const reviewGrant = bearer ? deps.orchestrator.reviewGrantFor(bearer) : null;
    if (reviewGrant) return handleReviewerMcp(deps.orchestrator, reviewGrant, c.req.raw);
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
  app.post('/api/threads/:threadId/stop', need('boss'), async (c) => {
    await deps.chief.stopThread(threadOf(c).id);
    return c.json({ stopped: true });
  });
  app.post('/api/threads/:threadId/start-now', need('boss'), (c) => {
    deps.chief.startNow(threadOf(c).id);
    return c.json({ started: true });
  });
  // 处理对话中的授权或提问：只有浏览器里的用户本人可以，且只能处理一次
  app.post('/api/chat-requests/:id/answer', need('boss'), async (c) => {
    const requestId = IdParam.parse(c.req.param('id'));
    if (!deps.store.getChatRequest(requestId)) throw new NotFoundError('ChatRequest', requestId);
    return c.json({ request: await deps.chief.answerRequest(requestId, ChatRequestAnswerBody.parse(await c.req.json())) });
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
    await writeCompanyFiles(deps.config.companyDir, { [e.rel]: e.content }, '知识库：手动存入', companyWriteOpts);
    if (msg) deps.store.patchMessageMeta(msg.id, { savedToKb: e.rel });
    deps.store.appendEvent({ entityType: 'system', entityId: 'knowledge', type: 'knowledge.created', payload: { rel: e.rel, scope: body.scope, ...(msg?.threadId ? { threadId: msg.threadId } : {}) } });
    return c.json({ saved: e.rel, entryId: `kb:${path.basename(e.rel, '.md')}` }, 201);
  });
  app.post('/api/proposals/:id/decision', need('boss'), async (c) => {
    const body = DecisionBody.parse(await c.req.json());
    return c.json({ proposal: await deps.chief.proposalDesk.decide(id(c), body) });
  });

  // —— 项目级无沙箱信任治理（AC-4 / AC-12 / Q1） ——
  /**
   * 仅当项目级无沙箱授权经实时评估仍然有效时，才由老板浏览器 Cookie 操作刷新 last_used_at；
   * 若授权已超期（14d idle / 30d lease）或指纹/remote/tag/部署文件已变更（shouldRevoke），
   * 绝不刷新复活，而是立刻撤销并记录 trust.downgraded 事件（修复 H2）。
   */
  const touchTrustGrantIfValid = async (projectId: string): Promise<void> => {
    const grant = deps.store.getProjectTrustGrant(projectId);
    if (!grant || grant.revokedAt !== null) return;
    const project = deps.config.snapshot.projects.get(projectId);
    if (!project) return;
    const ev = await evaluateUnsandboxedGrant(grant, project.repo);
    if (ev.valid) {
      deps.store.touchProjectTrustGrantUsed(projectId);
    } else if (ev.shouldRevoke) {
      const reason = ev.reason ?? 'trust_invalid';
      deps.store.revokeProjectTrustGrant(projectId, reason);
      deps.store.appendEvent({
        entityType: 'system',
        entityId: `project:${projectId}`,
        type: 'trust.downgraded',
        payload: { projectId, reason, detail: ev.detail ?? null },
      });
    }
  };

  const trustResponse = async (projectId: string, grant: ProjectTrustGrant | null) => {
    const project = deps.config.snapshot.projects.get(projectId);
    if (!project) throw new NotFoundError('Project', projectId);
    const evaluation = await evaluateUnsandboxedGrant(grant, project.repo);
    const grantStatus = classifyGrantStatus(grant, evaluation);
    const effectiveMode: ExecutionMode = evaluation.valid ? 'unsandboxed' : project.executionMode;
    const downgradedReason = !evaluation.valid && grant !== null ? (evaluation.detail ?? evaluation.reason ?? null) : null;
    return {
      projectId,
      yamlMode: project.executionMode,
      effectiveMode,
      unsandboxedGrant: grant,
      grantStatus,
      downgradedReason,
      evaluation,
      effectiveExpiresAt: evaluation.effectiveExpiresAt ?? null,
    };
  };

  app.get('/api/projects/:id/trust', need('read'), async (c) => {
    const projectId = ProjectId.parse(c.req.param('id'));
    const grant = deps.store.getProjectTrustGrant(projectId);
    return c.json(await trustResponse(projectId, grant));
  });

  // 仅老板浏览器 HttpOnly Cookie 允许签发/续期项目级无沙箱授权（同步刷新 last_used_at）
  app.post('/api/projects/:id/trust/unsandboxed', need('boss'), async (c) => {
    const projectId = ProjectId.parse(c.req.param('id'));
    const project = deps.config.snapshot.projects.get(projectId);
    if (!project) throw new NotFoundError('Project', projectId);
    const rawText = await c.req.text();
    const body = rawText.trim() ? TrustUnsandboxedBody.parse(JSON.parse(rawText)) : {};
    let grant: ProjectTrustGrant;
    try {
      grant = await createUnsandboxedGrant(projectId, project.repo, body.leaseDays !== undefined ? { leaseDays: body.leaseDays } : undefined);
    } catch (err) {
      throw new CommandInvalidError(`无法签发无沙箱授权：${err instanceof Error ? err.message : String(err)}`);
    }
    const saved = deps.store.upsertProjectTrustGrant(grant);
    deps.store.appendEvent({
      entityType: 'system',
      entityId: `project:${projectId}`,
      type: 'trust.granted',
      payload: { projectId, expiresAt: saved.expiresAt, lastUsedAt: saved.lastUsedAt },
    });
    return c.json(await trustResponse(projectId, saved));
  });

  // 仅老板浏览器 HttpOnly Cookie 允许撤销项目级无沙箱授权
  app.delete('/api/projects/:id/trust/unsandboxed', need('boss'), async (c) => {
    const projectId = ProjectId.parse(c.req.param('id'));
    const project = deps.config.snapshot.projects.get(projectId);
    if (!project) throw new NotFoundError('Project', projectId);
    const revoked = deps.store.revokeProjectTrustGrant(projectId, 'boss_revoked');
    deps.store.appendEvent({
      entityType: 'system',
      entityId: `project:${projectId}`,
      type: 'trust.revoked',
      payload: { projectId, reason: 'boss_revoked' },
    });
    return c.json(await trustResponse(projectId, revoked));
  });

  // 仅老板浏览器 HttpOnly Cookie 允许解冻因安全核对冻结的计划（AC-4.4 / AC-12；M1.5 P0 支持可选 verdict 误报裁决）
  app.post('/api/plans/:id/unfreeze', need('boss'), async (c) => {
    const planId = id(c);
    const rawText = await c.req.text();
    let parsedBody: unknown = {};
    if (rawText.trim()) {
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        throw new CommandInvalidError('请求体不是合法 JSON');
      }
    }
    const body = UnfreezeBody.parse(parsedBody);
    const before = deps.store.getPlan(planId);
    if (!before) throw new NotFoundError('Plan', planId);
    if (ext.unfreezePlan) {
      const plan = await ext.unfreezePlan(planId, body.verdict !== undefined ? { verdict: body.verdict } : undefined);
      return c.json({ plan });
    }
    const previousReason = before.frozenReason;
    const auditOn = deps.orchestrator.auditForProject(before.projectId).level !== 'off';
    const verdict = auditOn ? body.verdict : undefined;
    deps.store.unfreezePlan(planId);
    if (verdict !== undefined) deps.store.setPlanFreezeVerdict(planId, verdict);
    const plan = deps.store.getPlan(planId)!;
    if (previousReason !== null) {
      deps.store.appendEvent({
        entityType: 'plan',
        entityId: planId,
        type: 'plan.security_unfrozen',
        payload: { projectId: plan.projectId, previousReason, ...(verdict !== undefined ? { verdict } : {}) },
      });
    }
    return c.json({ plan });
  });

  // 两阶段睡前就绪检查（老板 Cookie 或 cli.sock；T006 合入后走 orchestrator.runPlanReadiness，合入前安全兜底）
  app.post('/api/plans/:id/readiness', need('cli_or_boss'), async (c) => {
    const planId = id(c);
    const body = PlanReadinessBody.parse(await c.req.json());
    const plan = deps.store.getPlan(planId);
    if (!plan) throw new NotFoundError('Plan', planId);
    if (ext.runPlanReadiness) {
      return c.json(
        await ext.runPlanReadiness(planId, {
          stage: body.stage,
          ...(body.skipVerifyProbe !== undefined ? { skipVerifyProbe: body.skipVerifyProbe } : {}),
        }),
      );
    }
    const project = deps.config.snapshot.projects.get(plan.projectId);
    const blockers: Array<{ code: string; message: string; hint?: string }> = [];
    const warnings: Array<{ code: string; message: string; hint?: string }> = [];
    const checks: Record<string, unknown> = { fallback: true, stage: body.stage, platform: process.platform };
    if (plan.frozenReason) {
      blockers.push({ code: 'plan_frozen', message: `计划已安全冻结：${plan.frozenReason}`, hint: '请先在 Web 控制台核查主仓差异后手动解冻' });
    }
    if (!project) {
      blockers.push({ code: 'project_missing', message: `项目「${plan.projectId}」不在当前工作区配置中` });
    } else if (body.stage === 'pre_dispatch') {
      if (process.platform !== 'darwin') {
        warnings.push({ code: 'sleep_guard_unsupported', message: '当前平台不支持 macOS caffeinate 防休眠守护，请手动保持系统唤醒' });
      }
      const adapters = deps.orchestrator.adapterStatus();
      checks.onlineAdapters = adapters.filter((a) => a.online).map((a) => a.type);
      if (!adapters.some((a) => a.online)) {
        warnings.push({ code: 'no_online_adapter', message: '当前无在线 Agent 适配器，任务将停留在 QUEUED' });
      }
      const grant = deps.store.getProjectTrustGrant(project.id);
      if (grant && grant.revokedAt === null) {
        const deadline = plan.overnightDeadlineAt ? new Date(plan.overnightDeadlineAt) : new Date(Date.now() + 12 * 3600_000);
        const ev = await evaluateUnsandboxedGrant(grant, project.repo, { deadlineAt: deadline });
        checks.trustEvaluation = ev;
        if (!ev.valid && ev.reason === 'lease_insufficient_for_overnight') {
          blockers.push({ code: ev.reason, message: ev.detail ?? '无沙箱租期不足以覆盖过夜截止时间', hint: '请先在 Web 控制台续期无沙箱授权' });
        } else if (!ev.valid) {
          warnings.push({ code: ev.reason ?? 'trust_downgraded', message: ev.detail ?? '无沙箱授权已失效，将回落 guarded 沙箱执行' });
        }
      }
    } else {
      if (plan.state !== 'EXECUTING') {
        blockers.push({ code: 'plan_not_executing', message: `计划当前状态为 ${plan.state}，需处于 EXECUTING 才可执行开跑前检查` });
      }
      const pendingApprovals = deps.store.listTasks(planId).filter((t) => t.state === 'APPROVAL_PENDING').length;
      checks.pendingApprovals = pendingApprovals;
      if (pendingApprovals > 0) {
        warnings.push({ code: 'pending_approvals', message: `当前有 ${pendingApprovals} 个待人工审批任务，请在控制台处理` });
      }
      if (project.verify_cmd && body.skipVerifyProbe) {
        warnings.push({ code: 'verify_probe_skipped', message: '已按请求跳过基线 verify_cmd 探活' });
      }
      checks.verifyCmdConfigured = Boolean(project.verify_cmd);
    }
    return c.json({ ok: blockers.length === 0, stage: body.stage, blockers, warnings, checks });
  });

  // 过夜续航开关（老板 Cookie 或 cli.sock；deadlineAt 与 maxOvernightMs 统一钳位在 [1m, 48h]）
  app.post('/api/plans/:id/overnight', need('cli_or_boss'), async (c) => {
    const planId = id(c);
    const body = PlanOvernightBody.parse(await c.req.json());
    const existing = deps.store.getPlan(planId);
    if (!existing) throw new NotFoundError('Plan', planId);
    const normalized = normalizeOvernightOptions(body);
    if (ext.setPlanOvernight) {
      const plan = await ext.setPlanOvernight(planId, normalized);
      return c.json({ plan, ...(ext.getSleepGuardStatus ? { sleepGuard: ext.getSleepGuardStatus() } : {}) });
    }
    const plan = deps.store.setPlanOvernight(planId, {
      enabled: normalized.enabled,
      deadlineAt: normalized.deadlineAt,
      ...(normalized.maxCrashResumes !== undefined ? { maxCrashResumes: normalized.maxCrashResumes } : {}),
    });
    deps.store.appendEvent({
      entityType: 'plan',
      entityId: planId,
      type: 'plan.overnight_updated',
      payload: { enabled: plan.overnightEnabled, deadlineAt: plan.overnightDeadlineAt, maxCrashResumes: plan.maxCrashResumes },
    });
    return c.json({ plan });
  });

  // 仅本地 cli.sock 可用：隐式登记当前 Git 仓库项目与默认开发员工（已存在则直接复用）
  app.post('/api/cli/bootstrap-project', need('cli_only'), async (c) => {
    const body = CliBootstrapProjectBody.parse(await c.req.json());
    return c.json(
      await deps.config.exclusive(async () => {
        const repoRoot = await resolveProjectRepo(body.repo, { companyDir: deps.config.companyDir, dataDir: deps.dataDir });
        let snap = deps.config.snapshot;
        let project = findProjectByRepo(snap, repoRoot);

        const filesToWrite: Record<string, string> = {};
        let createdProject = false;
        let projectId = project?.id ?? '';

        if (!project) {
          const managerId = snap.company.chief ?? [...snap.employees.values()].find((e) => !e.archived && permissionsOf(snap, e.id).has('manage_plan'))?.id;
          projectId = allocateProjectId(repoRoot, snap.projects);
          const targetBranch = await detectDefaultBranch(repoRoot);
          const name = body.name ?? (path.basename(repoRoot) || projectId);
          filesToWrite[`.xkeel/projects/${projectId}.yaml`] = toYaml({
            id: projectId,
            name,
            repo: repoRoot,
            targetBranch,
            kind: 'external',
            ...(!snap.company.chief && managerId ? { manager: managerId } : {}),
          });
          createdProject = true;
        }

        const activeEmployees = [...snap.employees.values()].filter((e) => !e.archived);
        const isChiefId = (empId: string): boolean => snap.company.chief === empId;
        const preferredAdapter = body.adapter;

        let employee = preferredAdapter
          ? activeEmployees.find((e) => !isChiefId(e.id) && e.adapter === preferredAdapter) ??
            activeEmployees.find((e) => e.adapter === preferredAdapter)
          : activeEmployees.find((e) => !isChiefId(e.id) && deps.orchestrator.usableAdapter(e.adapter) !== null) ??
            activeEmployees.find((e) => !isChiefId(e.id));

        let createdEmployee = false;
        let employeeId = employee?.id ?? '';

        if (!employee) {
          if (!deps.toolbox.availableKeys().length && !snap.company.chief) {
            throw new NoAvailableToolError(`本机没有可用的 Agent 工具，任务没有派发。请先安装并登录其中一个：\n${toolHints(['claude', 'codex', 'agy'])}`);
          }
          const adapterStatuses = deps.orchestrator.adapterStatus();
          const onlinePreferred = ['claude', 'codex', 'agy'].find((k) => adapterStatuses.some((a) => a.type === k && a.online));
          const anyOnline = adapterStatuses.find((a) => a.online)?.type;
          const chiefAdapter = snap.company.chief ? snap.employees.get(snap.company.chief)?.adapter : undefined;
          const chosenAdapter = preferredAdapter ?? onlinePreferred ?? anyOnline ?? chiefAdapter ?? 'claude';
          const role = snap.roles.size ? (snap.roles.has('developer') ? 'developer' : [...snap.roles.values()].find((r) => !r.permissions.includes('boss_chat'))?.id ?? 'developer') : 'developer';
          employeeId = allocateEmployeeId(chosenAdapter, snap.employees);
          const empName = preferredAdapter ? `开发（${chosenAdapter}）` : '默认开发';
          filesToWrite[`.xkeel/employees/${employeeId}.yaml`] = toYaml({
            id: employeeId,
            name: empName,
            role,
            adapter: chosenAdapter,
            capability_tags: [],
          });
          createdEmployee = true;
        }

        if (Object.keys(filesToWrite).length > 0) {
          await writeCompanyFiles(
            deps.config.companyDir,
            filesToWrite,
            `CLI 隐式登记${createdProject ? `项目「${projectId}」` : ''}${createdProject && createdEmployee ? '与' : ''}${createdEmployee ? `Bot「${employeeId}」` : ''}`,
            companyWriteOpts,
          );
          deps.config.reload();
          snap = deps.config.snapshot;
          deps.store.appendEvent({
            entityType: 'system',
            entityId: 'config',
            type: 'config.reloaded',
            payload: { action: 'cli_bootstrap_project', projectId, employeeId, createdProject, createdEmployee },
          });
        }

        project = snap.projects.get(projectId);
        employee = snap.employees.get(employeeId);
        if (!project || !employee) {
          throw new CommandInvalidError('隐式登记项目或 Bot 后配置重载失败');
        }
        return {
          project: {
            id: project.id,
            name: project.name,
            repo: project.repo,
            targetBranch: project.targetBranch,
            executionMode: project.executionMode,
          },
          employee: {
            id: employee.id,
            name: employee.name,
            role: employee.role,
            adapter: employee.adapter,
          },
          createdProject,
          createdEmployee,
        };
      }),
    );
  });

  app.post('/api/plans', need('cli_or_boss'), async (c) => {
    const raw = (await c.req.json()) as unknown;
    if (c.get('auth') === 'cli' && isForbiddenCliDispatchPayload(raw)) {
      return c.json({ error: 'cli_socket_forbidden', message: 'CLI 禁止直接指定无沙箱模式或自动批准计划，请在 Web 控制台操作' }, 403);
    }
    const body = CreatePlanBody.parse(raw);
    if (deps.config.snapshot.projects.get(body.projectId)?.manager === null) throw new CoordinatorRequiredError();
    const inputTrust: InputTrust = body.inputTrust ?? 'trusted_local';
    return c.json({ plan: await ext.createPlan({ projectId: body.projectId, title: body.title, goal: body.goal, inputTrust }) }, 201);
  });

  // 向既有计划追加任务仅限老板浏览器会话（防止 cli.sock 往已批准 EXECUTING 计划注入任务绕过 Plan Gate，H1）
  app.post('/api/plans/:id/tasks', need('boss'), async (c) => {
    const body = AddTaskBody.parse(await c.req.json());
    let task = await ext.addTask(id(c), {
      title: body.title,
      brief: body.brief,
      employeeId: body.employeeId,
      dependsOn: body.dependsOn,
      ...(body.requestedMode !== undefined ? { requestedMode: body.requestedMode } : {}),
    });
    if (body.requestedMode !== undefined && body.requestedMode !== null && task.requestedMode === null) {
      task = deps.store.patchTask(task.id, { requestedMode: body.requestedMode });
    }
    return c.json({ task }, 201);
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
      await writeCompanyFiles(deps.config.companyDir, Object.fromEntries(entries.map((e) => [e.rel, e.content])), `知识库：沉淀答复（${o.source}）`, companyWriteOpts);
      return { saved: (entries[0] as { rel: string }).rel, savedAll: entries.map((e) => e.rel) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };

  app.post('/api/plans/:id/events', need('boss'), async (c) => {
    const body = PlanEventBody.parse(await c.req.json());
    const before = deps.store.getPlan(id(c));
    const plan = await deps.orchestrator.bossPlanEvent(id(c), body.type, body.note, body.answers, body.reasonCode);
    // Q1 铁律 + H2：仅控制台浏览器 HttpOnly Cookie 批准计划且授权当前有效时刷新 last_used_at（过期/失效直接撤销，绝不复活）
    if (c.get('auth') === 'boss' && body.type === 'PLAN_APPROVED') {
      await touchTrustGrantIfValid(plan.projectId);
    }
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
    return c.json({ plan: deps.store.getPlan(plan.id) ?? plan, knowledge });
  });

  app.post('/api/tasks/:id/events', need('boss'), async (c) => {
    const body = TaskEventBody.parse(await c.req.json());
    const before = deps.store.getTask(id(c));
    const task = await deps.orchestrator.bossTaskEvent(id(c), body.type, body.note, body.answers, body.reasonCode);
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
    return c.json({ task: deps.store.getTask(task.id) ?? task, knowledge });
  });

  // 直派任务（reviewer=boss）的验收出口
  app.post('/api/tasks/:id/review', need('boss'), async (c) => {
    const body = ReviewBody.parse(await c.req.json());
    const lines = body.comments?.length ? { head: body.head ?? '', comments: body.comments } : undefined;
    const task = await deps.orchestrator.reviewDecision(id(c), body.decision, body.feedback, { kind: 'boss' }, lines, body.reasonCode);
    return c.json({ task });
  });

  // 看过改动后一步验收并合并（只有浏览器会话；单任务计划）
  app.post('/api/tasks/:id/accept-and-merge', need('boss'), async (c) => {
    const body = AcceptAndMergeBody.parse(await c.req.json());
    const result = await deps.orchestrator.acceptAndMerge(id(c), body);
    return c.json({ ...result, task: deps.store.getTask(id(c)) });
  });
  // 越界文件：允许（只对当前这份改动有效）或退回（只有浏览器会话）
  app.post('/api/tasks/:id/scope-exception', need('boss'), async (c) => {
    const body = ScopeDecisionBody.parse(await c.req.json());
    return c.json({ task: await deps.orchestrator.decideScope(id(c), body) });
  });
  // 放到后台前的提醒：没提交的改动后台看不到
  app.get('/api/projects/:id/uncommitted', need('read'), async (c) => c.json(await deps.orchestrator.uncommitted(ProjectId.parse(c.req.param('id')))));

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

  // 单兵直派（老板浏览器 Cookie 或本地 cli.sock）：同一事务内完成 建 Plan → 直派转移 → 建任务
  app.post('/api/direct-dispatch', need('cli_or_boss'), async (c) => {
    const raw = (await c.req.json()) as unknown;
    const isCli = c.get('auth') === 'cli';
    if (isCli && isForbiddenCliDispatchPayload(raw)) {
      return c.json(
        { error: 'cli_socket_forbidden', message: 'CLI 禁止直接指定无沙箱模式或自动批准计划，请前往 Web 控制台操作' },
        403,
      );
    }
    const body = DirectDispatchBody.parse(raw);
    if (isCli && body.requestedMode === 'unsandboxed') {
      return c.json(
        { error: 'unsandboxed_console_only', message: 'CLI 禁止直接指定无沙箱模式，请前往 Web 控制台开启项目级无沙箱授权' },
        403,
      );
    }
    const normalizedOvernight =
      body.overnight !== undefined
        ? normalizeOvernightOptions(typeof body.overnight === 'boolean' ? { enabled: body.overnight } : body.overnight)
        : undefined;
    const result = await ext.directDispatch({
      projectId: body.projectId,
      title: body.title,
      brief: body.brief,
      employeeId: body.employeeId,
      ...(body.ownedPaths !== undefined ? { ownedPaths: body.ownedPaths } : {}),
      ...(body.requestedMode !== undefined ? { requestedMode: body.requestedMode } : {}),
      ...(normalizedOvernight !== undefined ? { overnight: normalizedOvernight } : {}),
      inputTrust: 'trusted_local',
    });
    let plan = result.plan;
    if (normalizedOvernight && plan.overnightEnabled !== normalizedOvernight.enabled) {
      if (ext.setPlanOvernight) {
        plan = await ext.setPlanOvernight(plan.id, normalizedOvernight);
      } else {
        plan = deps.store.setPlanOvernight(plan.id, {
          enabled: normalizedOvernight.enabled,
          deadlineAt: normalizedOvernight.deadlineAt,
          ...(normalizedOvernight.maxCrashResumes !== undefined ? { maxCrashResumes: normalizedOvernight.maxCrashResumes } : {}),
        });
        deps.store.appendEvent({
          entityType: 'plan',
          entityId: plan.id,
          type: 'plan.overnight_updated',
          payload: { enabled: plan.overnightEnabled, deadlineAt: plan.overnightDeadlineAt, maxCrashResumes: plan.maxCrashResumes },
        });
      }
    }
    let task = result.task;
    if (body.requestedMode !== undefined && body.requestedMode !== null && task.requestedMode === null) {
      task = deps.store.patchTask(task.id, { requestedMode: body.requestedMode });
    }
    // Q1 铁律 + H2：仅控制台浏览器 HttpOnly Cookie 确认直派且授权有效时刷新 last_used_at；cli.sock 绝不刷新，过期授权绝不复活！
    if (c.get('auth') === 'boss') {
      await touchTrustGrantIfValid(plan.projectId);
    }
    return c.json({ plan, task }, 201);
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

  // —— Harbor 控制台只读观测、时间线回放、合并预览与配置写入（T014） ——
  mountHarborRoutes(app, deps, need);
  mountDraftRoutes(app, deps, need, touchTrustGrantIfValid);

  mountStatic(app, deps.webDir ?? null);
  return app;
}

/** 员工当前需要老板处理的任务：待审批、已升级的问题、待老板验收的直派任务（与收件箱同源） */
function attentionOf(inboxTasks: readonly TaskRow[], employeeId: string): TaskRow[] {
  return inboxTasks.filter((t) => t.employeeId === employeeId && ['APPROVAL_PENDING', 'NEEDS_INPUT', 'REVIEWING'].includes(t.state));
}

function normalizeOvernightOptions(
  body: z.infer<typeof OvernightConfigBody>,
  nowMs = Date.now(),
): {
  readonly enabled: boolean;
  readonly deadlineAt: string | null;
  readonly maxOvernightMs?: number;
  readonly maxCrashResumes?: number;
  readonly maxAutoResumes?: number;
} {
  const maxCrashResumes = body.maxCrashResumes ?? body.maxAutoResumes;
  let deadlineAt: string | null = null;
  let clampedMs: number | undefined;
  if (body.enabled) {
    if (body.deadlineAt !== undefined && body.deadlineAt !== null) {
      const parsed = Date.parse(body.deadlineAt);
      if (!Number.isFinite(parsed)) throw new CommandInvalidError(`无效的过夜截止时间：${body.deadlineAt}`);
      const clamped = Math.min(Math.max(parsed, nowMs + MIN_OVERNIGHT_MS), nowMs + MAX_OVERNIGHT_MS);
      deadlineAt = new Date(clamped).toISOString();
      clampedMs = clamped - nowMs;
    } else {
      const dur = Math.min(Math.max(body.maxOvernightMs ?? DEFAULT_OVERNIGHT_MS, MIN_OVERNIGHT_MS), MAX_OVERNIGHT_MS);
      deadlineAt = new Date(nowMs + dur).toISOString();
      clampedMs = dur;
    }
  }
  return {
    enabled: body.enabled,
    deadlineAt,
    ...(clampedMs !== undefined ? { maxOvernightMs: clampedMs } : {}),
    ...(maxCrashResumes !== undefined ? { maxCrashResumes, maxAutoResumes: maxCrashResumes } : {}),
  };
}

function classifyGrantStatus(grant: ProjectTrustGrant | null, ev: TrustGrantEvaluation): TrustGrantStatus {
  if (!grant) return 'none';
  if (ev.valid) return 'active';
  if (ev.reason === 'revoked') return 'revoked';
  if (ev.reason === 'lease_expired' || ev.reason === 'idle_expired') return 'expired';
  return 'invalid';
}

function isForbiddenCliDispatchPayload(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  const reqMode = typeof obj.requestedMode === 'string' ? obj.requestedMode.trim().toLowerCase() : '';
  const mode = typeof obj.mode === 'string' ? obj.mode.trim().toLowerCase() : '';
  if (reqMode === 'unsandboxed' || mode === 'unsandboxed') return true;
  if (obj.autoApprovePlan !== undefined || obj.auto_approve_plan !== undefined) return true;
  return false;
}

function allocateEmployeeId(adapter: string, existing: ReadonlyMap<string, unknown>): string {
  const preferred = slugifyId(`dev-${adapter}`, 'dev');
  if (!existing.has('dev') && !preferred) return 'dev';
  if (!existing.has(preferred)) return preferred;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${preferred}-${i}`.slice(0, 62);
    if (!existing.has(candidate)) return candidate;
  }
  return `dev-${Date.now().toString(36)}`;
}

