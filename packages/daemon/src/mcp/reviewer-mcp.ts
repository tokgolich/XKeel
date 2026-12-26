/**
 * 审查员 MCP（规格 20261226-trusted-handoff-review）：只有看改动和提交结论两个工具。
 * 每轮一枚短期 Bearer，绑定一个任务；轮次结束立即作废，不能验收、合并或查看别的任务。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

import type { Orchestrator, ReviewGrant } from '../runtime/orchestrator.ts';
import { wrapUntrusted } from '../runtime/prompts.ts';
import { REVIEW_FINDINGS_MAX } from '../runtime/review.ts';
import { guarded } from './manager-mcp.ts';

export async function handleReviewerMcp(orch: Orchestrator, grant: ReviewGrant, req: Request): Promise<Response> {
  const server = new McpServer({ name: 'xkeel', version: '0.1.0' });
  server.registerTool(
    'task_diff',
    {
      description: '查看这次交付的改动。不带 path：返回文件清单和看不了内容的文件；带 path：分段返回该文件的改动，每行前面是旧行号和新行号。next_offset 不为 null 时，用它作为 offset 继续读。',
      inputSchema: { path: z.string().min(1).max(4096).optional(), offset: z.number().int().min(0).default(0) },
    },
    (args) =>
      guarded(async () => {
        const r = await orch.readDiffPage(grant.taskId, args.path, args.offset);
        return { ...r, content: wrapUntrusted(r.content), unreadable: r.unreadable.length ? wrapUntrusted(JSON.stringify(r.unreadable)) : null };
      }),
  );
  server.registerTool(
    'review_submit',
    {
      description: '提交审查结论，每轮一次。没有问题就提交空列表。',
      inputSchema: {
        findings: z
          .array(
            z.object({
              severity: z.enum(['blocking', 'advice']),
              path: z.string().min(1).max(1000).optional(),
              side: z.enum(['new', 'old']).default('new').describe('new = 改后的行号；old = 被删除的行，用旧行号'),
              line: z.number().int().min(1).optional(),
              message: z.string().trim().min(1).max(2000).describe('问题是什么'),
              failure: z.string().trim().max(2000).default('').describe('什么情况下会出什么错；blocking 必填'),
            }),
          )
          .max(REVIEW_FINDINGS_MAX),
      },
    },
    (args) => guarded(() => orch.submitReview(grant, args.findings)),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
