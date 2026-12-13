/**
 * 假 agy ACP Server（零 Token）：模拟 initialize / session/new / session/prompt 与 request_permission。
 * 第一次 prompt：申请一次 MCP 工具与一次命令执行；命令被拒绝则按实测行为直接 end_turn。
 * 之后的 prompt：输出带 TaskResult 代码块的文本。把收到的请求写到 FAKE_LOG。
 * FAKE_MODE=unverified：按 2026-12-03 实测，账号待验证时 prompt 只回一句“⚠ Verification Required”、end_turn、无用量。
 * FAKE_MODE=api_error：按 2026-12-03 实测，上游拒绝请求时只回一句“⚠ INVALID_ARGUMENT (code 400): …”、end_turn、无用量。
 */
import { appendFileSync } from 'node:fs';

const log = (o: unknown): void => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(o)}\n`);
};
const send = (o: unknown): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...(o as object) })}\n`);

if (process.argv[2] === '--version') {
  console.log('agy 9.9.9');
  process.exit(0);
}
if (process.argv[2] === 'models') process.exit(0);
log({ method: 'argv', params: process.argv.slice(2) });

let prompts = 0;
let permId = 0;
const waiting = new Map<string, (optionId: string) => void>();
const update = (sessionId: string, u: Record<string, unknown>): void => send({ method: 'session/update', params: { sessionId, update: u } });
const ask = (sessionId: string, toolCall: Record<string, unknown>): Promise<string> =>
  new Promise((resolve) => {
    const id = `p${++permId}`;
    waiting.set(id, resolve);
    send({
      id,
      method: 'session/request_permission',
      params: { sessionId, toolCall, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] },
    });
  });

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
});

async function handle(m: { id?: string | number; method?: string; params?: any; result?: any }): Promise<void> {
  log({ method: m.method ?? 'response', params: m.params, result: m.result });
  if (m.method === undefined && m.id !== undefined) {
    waiting.get(String(m.id))?.(m.result?.outcome?.optionId ?? 'cancelled');
    waiting.delete(String(m.id));
    return;
  }
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { protocolVersion: 1 } });
    case 'session/new':
      return send({ id: m.id, result: { sessionId: 'agy-sess' } });
    case 'session/resume':
    case 'session/set_model':
      return send({ id: m.id, result: {} });
    case 'session/cancel':
      return;
    case 'session/prompt': {
      const sid = m.params.sessionId as string;
      prompts++;
      if (process.env.FAKE_MODE === 'hang') return;
      if (process.env.FAKE_MODE === 'unverified') {
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ Verification Required\n' } });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
      if (process.env.FAKE_MODE === 'api_error') {
        update(sid, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\n⚠ INVALID_ARGUMENT (code 400): * GenerateContentRequest.tools[0].function_declarations[87].parameters.properties[args].items: missing field.\n' },
        });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
      if (prompts === 1) {
        await ask(sid, { toolCallId: 'c1', name: 'mcp_minkgo_roster_list', kind: 'other', title: 'Run mcp_minkgo_roster_list', rawInput: {} });
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'run_command', kind: 'execute', title: 'rm', rawInput: { CommandLine: 'rm -rf /' } });
        const opt = await ask(sid, { toolCallId: 'c2', name: 'run_command', kind: 'execute', title: 'rm', rawInput: { CommandLine: 'rm -rf /' } });
        if (opt === 'deny') return send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 7, outputTokens: 2 } } });
      }
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成。\n```json\n' } });
      update(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '{"status":"completed","summary":"ok","changed_files":[],"verification_notes":"","open_questions":[]}\n```' },
      });
      return send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1, cachedReadTokens: 2, thoughtTokens: 1 } } });
    }
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'nope' } });
  }
}
