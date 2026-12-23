/** 替身 Bot：通过真实 MCP 起草一张任务卡 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { StubScript, TurnSpec } from '@xkeel/core';
import assert from 'node:assert/strict';

const done = (text: string) => ({ emit: { type: 'completed', result: null, finalText: text } }) as const;
async function draft(spec: TurnSpec, title: string, brief: string): Promise<void> {
  const server = spec.mcpServers?.[0];
  assert.ok(server);
  const client = new Client({ name: 'stub', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
  await client.callTool({ name: 'task_draft', arguments: { title, brief } });
  await client.close();
}
export const drafts = (title: string, brief: string): StubScript => ({ steps: [{ run: (spec) => draft(spec, title, brief) }, done('任务卡准备好了，看看对不对。')] });
