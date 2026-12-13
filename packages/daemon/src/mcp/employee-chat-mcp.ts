/**
 * 员工自由咨询 MCP（多 Bot 聊天工作台设计 §5.3-3）：只挂给员工自由咨询轮次，凭据绑定这一次轮次。
 *
 * 只注册一个只读工具 kb_search（作用域 = 线程关联项目 + 全公司）；
 * 绝不注册提议、派活、审批、写知识库等任何写工具——权限 = 挂载哪些工具，由 Daemon 执行，不依赖 Prompt 自觉。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

import type { EmployeeChatGrant } from '../company/bot-chat.ts';
import { loadKnowledge, searchKnowledge } from '../company/knowledge.ts';
import type { ConfigStore } from '../config/company-config.ts';

/** 员工自由咨询轮次挂载的全部工具名（控制台「能力」页与安全测试共用） */
export const EMPLOYEE_CHAT_TOOLS = ['kb_search'] as const;

function buildServer(config: ConfigStore, grant: EmployeeChatGrant): McpServer {
  const server = new McpServer({ name: 'minkgo', version: '0.1.0' });
  server.registerTool(
    'kb_search',
    {
      description: '按关键词检索公司知识库（老板回答过的问题）和公司章程条款，范围是当前关联项目与全公司。返回的 id 可作为依据引用。',
      inputSchema: { query: z.string().min(1).max(500) },
    },
    (args) => {
      // 没有关联项目时只查全公司范围的条目（不把其他项目的知识带进来）
      const entries = loadKnowledge(config.companyDir, config.snapshot.charter).filter((e) => e.scope === 'company' || e.scope === `project:${grant.projectId}`);
      const hits = searchKnowledge(entries, args.query);
      return { content: [{ type: 'text', text: JSON.stringify(hits, null, 2) }] };
    },
  );
  return server;
}

export async function handleEmployeeChatMcp(config: ConfigStore, grant: EmployeeChatGrant, req: Request): Promise<Response> {
  const server = buildServer(config, grant);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
