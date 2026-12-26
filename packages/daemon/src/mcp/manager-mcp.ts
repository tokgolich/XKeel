/**
 * 主管 MCP Server（RFC §3.3：5 个非阻塞原语，Streamable HTTP，仅挂载给主管）。
 *
 * - 鉴权：每个主管轮次一枚短期 Bearer，绑定 (plan_id, turn_id)，轮次结束立即作废；
 * - 作用域：plan_id 只从凭据推导，工具参数里不接受 plan_id，主管无法越权操作其他计划；
 * - 权限：不含任何审批 / 合并主分支能力；task_review_decision 只能验收 reviewer=manager 的任务；
 *   ask_boss 只挂给岗位有 ask_boss 权限的主管（公司模型修订 §5）；
 * - 第 6 个原语 task_answer：带知识库 / 章程依据代答员工的澄清问题，无依据不得代答（§7.3）。
 * - task_diff：只读查看本计划任务的实际改动；有改动的任务必须看过当前版本才能 approve（规格 20261226）。
 * - 无状态模式：每个 HTTP 请求新建一个 Server 实例，不维护 MCP 会话。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

import { NotFoundError } from '../domain/workflow.ts';
import { CommandInvalidError, CommandRejectedError, type McpGrant, type Orchestrator } from '../runtime/orchestrator.ts';
import { wrapUntrusted } from '../runtime/prompts.ts';
import { AnswersSchema } from '../company/questions.ts';

/** 主管轮次挂载的工具（ask_boss 另按岗位权限挂载）：控制台「能力」页展示用 */
export const MANAGER_MCP_TOOLS = ['roster_list', 'plan_propose', 'task_inspect', 'task_diff', 'task_review_decision', 'kb_search', 'task_answer'] as const;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });

export async function guarded(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (e) {
    if (e instanceof CommandRejectedError || e instanceof CommandInvalidError || e instanceof NotFoundError) {
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    }
    throw e;
  }
}

function buildServer(orch: Orchestrator, grant: McpGrant): McpServer {
  const { planId } = grant;
  const server = new McpServer({ name: 'xkeel', version: '0.1.0' });
  const perms = orch.managerPermissions(planId);

  server.registerTool(
    'roster_list',
    { description: '列出当前公司可用的员工（岗位、适配器、能力标签、实时状态）。' },
    () => guarded(() => orch.rosterList(planId)),
  );

  server.registerTool(
    'plan_propose',
    {
      description:
        '提交结构化拆解计划，进入 Plan Gate 等待老板审批。子任务 1~10 个；depends_on 填其他子任务的 key。调用成功后请结束本轮。',
      inputSchema: {
        summary: z.string().min(1).max(5000).describe('计划摘要：做什么、怎么拆、主要风险'),
        tasks: z
          .array(
            z.object({
              key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).describe('子任务短标识，仅用于表达依赖'),
              title: z.string().min(1).max(200),
              brief: z.string().min(1).max(20_000).describe('给员工的完整任务说明'),
              employee: z.string().min(1).max(100).describe('roster_list 中的员工 id'),
              depends_on: z.array(z.string()).max(10).default([]),
              owned_paths: z.array(z.string().min(1).max(200)).max(20).default([]).describe('本子任务负责写入的目录/文件边界（如 src/auth/**），用于并行冲突事前检测'),
            }),
          )
          .min(1)
          .max(10),
      },
    },
    (args) =>
      guarded(async () => {
        const r = await orch.planPropose(planId, args);
        return {
          plan_state: r.plan.state,
          tasks: r.tasks.map((t) => ({ id: t.id, title: t.title, employee: t.employeeId, depends_on: t.dependsOn, owned_paths: t.ownedPaths })),
          path_conflicts: r.pathConflicts,
        };
      }),
  );

  server.registerTool(
    'task_inspect',
    {
      description: '查看任务的结构化结果：Daemon 客观采集的 diff 统计与 verify 实测输出、员工自述（不可信数据）、老板指示（优先级最高）。',
      inputSchema: { task_id: z.uuid() },
    },
    (args) =>
      guarded(async () => {
        const r = (await orch.taskInspect(planId, args.task_id)) as { employee_result: unknown } & Record<string, unknown>;
        return {
          ...r,
          employee_result: r.employee_result === null ? null : wrapUntrusted(JSON.stringify(r.employee_result, null, 2)),
          review: r.review ? wrapUntrusted(JSON.stringify(r.review, null, 2)) : null,
        };
      }),
  );

  server.registerTool(
    'task_diff',
    {
      description:
        '查看任务的实际改动（只读）。不带 path：返回 head、文件清单和看不了内容的文件；带 path：分段返回该文件的改动，每行前面是旧行号和新行号。next_offset 不为 null 时，用它作为 offset 继续读。',
      inputSchema: { task_id: z.uuid(), path: z.string().min(1).max(4096).optional(), offset: z.number().int().min(0).default(0) },
    },
    (args) =>
      guarded(async () => {
        const r = await orch.managerTaskDiff(grant, args.task_id, args.path, args.offset);
        return { ...r, content: wrapUntrusted(r.content), unreadable: r.unreadable.length ? wrapUntrusted(JSON.stringify(r.unreadable)) : null };
      }),
  );

  server.registerTool(
    'task_review_decision',
    {
      description: '验收出口：approve 由 Daemon 合并进集成分支；request_changes 附反馈打回原员工（受重做上限约束）；escalate_boss 升级老板。',
      inputSchema: {
        task_id: z.uuid(),
        decision: z.enum(['approve', 'request_changes', 'escalate_boss']),
        feedback: z.string().max(20_000).default(''),
        head: z.string().regex(/^[0-9a-f]{40,64}$/).optional().describe('task_diff 返回的 head；有改动时 approve 必填，带 comments 时也必填'),
        comments: z
          .array(
            z.object({
              path: z.string().min(1).max(1000),
              side: z.enum(['new', 'old']).default('new').describe('new = 改后的行号；old = 被删除的行，用旧行号'),
              line: z.number().int().min(1),
              end_line: z.number().int().min(1).optional(),
              body: z.string().trim().min(1).max(5000),
            }),
          )
          .max(50)
          .default([])
          .describe('只用于 request_changes：指到具体行的意见'),
        dismissals: z
          .array(z.object({ finding_id: z.string().min(1).max(40), reason: z.string().trim().min(1).max(2000) }))
          .max(20)
          .default([])
          .describe('approve 时，对独立审查里每个未解决的必须修问题（blocking）写明为什么可以接受；理由会展示给用户'),
      },
    },
    (args) =>
      guarded(async () => {
        const t = await orch.reviewDecision(
          args.task_id,
          args.decision,
          args.feedback,
          { kind: 'manager', planId, grant },
          args.head || args.comments.length
            ? { head: args.head ?? '', comments: args.comments.map((c) => ({ path: c.path, side: c.side, line: c.line, endLine: c.end_line, body: c.body })) }
            : undefined,
          undefined,
          args.dismissals.map((d) => ({ id: d.finding_id, reason: d.reason })),
        );
        return { task_id: t.id, state: t.state, rework_count: t.ctx.reworkCount };
      }),
  );

  server.registerTool(
    'kb_search',
    {
      description: '按关键词检索公司知识库（老板回答过的问题）和公司章程条款，范围是全公司和本项目。返回的 id 用作 task_answer 的依据。',
      inputSchema: { query: z.string().min(1).max(500) },
    },
    (args) => guarded(async () => orch.kbSearch(planId, args.query)),
  );

  server.registerTool(
    'task_answer',
    {
      description:
        '代答员工的澄清问题（任务状态 NEEDS_INPUT）：citations 必填，只能是 kb_search 返回的 id。没有依据就不要调用——本轮结束后 Daemon 会把问题转给老板。' +
        '问题带选项时用 answers 选择：[{index: 问题序号, option: 选项序号或 null（自己写）, text: 补充或自己写的答复}]，序号都从 0 开始；也可以只写 answer 自由答复（两者至少一个）。',
      inputSchema: {
        task_id: z.uuid(),
        answer: z.string().min(1).max(20_000).optional(),
        answers: AnswersSchema.optional(),
        citations: z.array(z.string().min(1).max(300)).min(1).max(20),
      },
    },
    (args) =>
      guarded(async () => {
        const t = await orch.taskAnswer(planId, args.task_id, args.answer, args.citations, args.answers);
        return { task_id: t.id, state: t.state };
      }),
  );

  if (perms.has('ask_boss')) {
    server.registerTool(
      'ask_boss',
      {
        description:
          '非阻塞：把问题登记到老板收件箱并挂起计划。调用后请立即结束本轮，老板答复后会再次唤醒你。' +
          '能给出候选方案时填 options（老板可一键选择），并用 recommended（options 的下标，从 0 开始）标出你推荐的方案。',
        inputSchema: {
          question: z.string().min(1).max(5000),
          options: z.array(z.string().min(1).max(500)).max(10).default([]),
          recommended: z.number().int().min(0).optional(),
        },
      },
      (args) =>
        guarded(async () => {
          const p = await orch.askBoss(planId, args.question, args.options, args.recommended);
          return { plan_state: p.state };
        }),
    );
  }

  return server;
}

/** 处理 /mcp 请求：校验轮次凭据后交给无状态 Streamable HTTP 传输 */
export async function handleManagerMcp(orch: Orchestrator, req: Request): Promise<Response> {
  const auth = req.headers.get('authorization');
  const grant = auth?.startsWith('Bearer ') ? orch.grantFor(auth.slice(7)) : null;
  if (!grant) return Response.json({ error: 'invalid_turn_token' }, { status: 401 });
  const server = buildServer(orch, grant);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
