/**
 * 员工自由咨询 MCP（多 Bot 聊天工作台设计 §5.3-3）：只挂给员工自由咨询轮次，凭据绑定这一次轮次。
 *
 * 只读的 kb_search（作用域 = 线程关联项目 + 全公司），以及只写草稿表的 task_draft（用户点「开始」后才有任务）；
 * 绝不注册提议、派活、审批、写知识库等任何直接生效的工具——权限 = 挂载哪些工具，由 Daemon 执行，不依赖 Prompt 自觉。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

import type { EmployeeChatGrant } from '../company/bot-chat.ts';
import { loadKnowledge, searchKnowledge } from '../company/knowledge.ts';
import { DraftBrief, DraftTitle, proposeTaskDraft } from '../company/task-drafts.ts';
import type { ConfigStore } from '../config/company-config.ts';
import type { Store } from '../db/store.ts';

/** 员工自由咨询轮次挂载的全部工具名（控制台「能力」页与安全测试共用） */
export const EMPLOYEE_CHAT_TOOLS = ['kb_search', 'task_draft'] as const;

function buildServer(store: Store, config: ConfigStore, grant: EmployeeChatGrant): McpServer {
  const server = new McpServer({ name: 'xkeel', version: '0.1.0' });
  server.registerTool(
    'kb_search',
    {
      description: '检索用户保存在 XKeel 里的知识库和工作区说明，范围是当前项目与整个工作区。返回的 id 可作为依据引用。',
      inputSchema: { query: z.string().min(1).max(500) },
    },
    (args) => {
      // 没有关联项目时只查全公司范围的条目（不把其他项目的知识带进来）
      const entries = loadKnowledge(config.companyDir, config.snapshot.charter).filter((e) => e.scope === 'company' || e.scope === `project:${grant.projectId}`);
      const hits = searchKnowledge(entries, args.query);
      return { content: [{ type: 'text', text: JSON.stringify(hits, null, 2) }] };
    },
  );
  server.registerTool(
    'task_draft',
    {
      description:
        '把一件事放到后台单独执行：起草一张任务卡。只在用户明确要求放到后台、稍后或过夜做时使用；平时直接在对话里完成。这只是草稿：用户看过并点「开始」后才会执行。每轮最多一张，重复调用以最后一次为准。执行的项目和模式由用户在卡上决定，不能在这里指定。',
      inputSchema: {
        title: DraftTitle.describe('一句话标题，不超过 200 字'),
        brief: DraftBrief.describe('完整的任务说明，不超过 8000 字：目标、范围、相关文件和验收方式。执行时看不到这段对话，必须写全'),
      },
    },
    (args) => ({ content: [{ type: 'text', text: proposeTaskDraft(store, config, grant, args) }] }),
  );
  return server;
}

export async function handleEmployeeChatMcp(store: Store, config: ConfigStore, grant: EmployeeChatGrant, req: Request): Promise<Response> {
  const server = buildServer(store, config, grant);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
