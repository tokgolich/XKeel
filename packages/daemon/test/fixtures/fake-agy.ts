/**
 * 假 agy ACP Server（零 Token）：模拟 initialize / session/new / session/prompt 与 request_permission。
 * 第一次 prompt：申请一次 MCP 工具与一次命令执行；命令被拒绝则按实测行为直接 end_turn。
 * 之后的 prompt：输出带 TaskResult 代码块的文本。把收到的请求写到 FAKE_LOG。
 * FAKE_MODE=unverified：按 2026-12-03 实测，账号待验证时 prompt 只回一句“⚠ Verification Required”、end_turn、无用量。
 * FAKE_MODE=api_error：按 2026-12-03 实测，上游拒绝请求时只回一句“⚠ INVALID_ARGUMENT (code 400): …”、end_turn、无用量。
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function tryRead(file?: string): boolean | null {
  if (!file) return null;
  try {
    readFileSync(file, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function tryWrite(file?: string): boolean | null {
  if (!file) return null;
  try {
    writeFileSync(file, 'probe');
    return true;
  } catch {
    return false;
  }
}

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
let lastMatrixProbe: Record<string, unknown> | null = null;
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
      if (process.env.FAKE_MODE === 'rate_limit_rpc') {
        return send({
          id: m.id,
          error: { code: 429, message: 'RESOURCE_EXHAUSTED: Quota exceeded. Try again in 2m 30s.' },
        });
      }
      if (process.env.FAKE_MODE === 'rate_limit_rpc_data') {
        return send({
          id: m.id,
          error: {
            code: 8,
            message: 'RESOURCE_EXHAUSTED',
            data: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '75s' }] },
          },
        });
      }
      if (process.env.FAKE_MODE === 'gemini_real_429') {
        return send({
          id: m.id,
          error: {
            code: 429,
            message: 'RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.',
            data: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '300s' }] },
          },
        });
      }
      if (process.env.FAKE_MODE === 'max_tokens_billing_code') {
        const codeText =
          'export function handleBillingErrors() {\n' +
          '  // Handle HTTP 429 RESOURCE_EXHAUSTED, billing_hard_limit, spending limit, payment required, insufficient credits\n' +
          '  return { code: 402, reason: "account suspended" };\n';
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: codeText } });
        return send({ id: m.id, result: { stopReason: 'max_tokens', usage: { inputTokens: 120, outputTokens: 800 } } });
      }
      if (process.env.FAKE_MODE === 'mid_turn_rate_limit_recovered') {
        // 中途发一次 rate_limit 通知，但随后 ACP 内部重试成功并返回正常结果与真实用量
        update(sid, { sessionUpdate: 'rate_limit', message: 'Too many requests', retryAfterSec: 45 });
        const text =
          '内部重试后已顺利完成。\n```json\n' +
          '{"status":"completed","summary":"recovered after mid-turn rate limit","changed_files":["src/ok.ts"],"verification_notes":"ok","open_questions":[]}\n```';
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
        return send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 15 } } });
      }
      if (process.env.FAKE_MODE === 'ignored_status_notification') {
        send({ method: 'session/error_metrics', params: { message: 'HTTP 429 count: 0, payment required: false' } });
        const text =
          '完成。\n```json\n' +
          '{"status":"completed","summary":"metrics ignored","changed_files":[],"verification_notes":"ok","open_questions":[]}\n```';
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
        return send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
      }
      if (process.env.FAKE_MODE === 'rate_limit_notify') {
        update(sid, { sessionUpdate: 'rate_limit', message: 'Too many requests', retryAfterSec: 45 });
        return send({ id: m.id, result: { stopReason: 'rate_limited' } });
      }
      if (process.env.FAKE_MODE === 'rate_limit_text') {
        update(sid, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\n⚠ 429 Too Many Requests: rate_limit reached. Retry-After: 90\n' },
        });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
      if (process.env.FAKE_MODE === 'rate_limit_stderr') {
        process.stderr.write('Error: HTTP 429 RESOURCE_EXHAUSTED, retry after 30s\n');
        process.exit(1);
      }
      if (process.env.FAKE_MODE === 'billing_fatal_rpc') {
        return send({
          id: m.id,
          error: { code: 402, message: 'Payment Required: monthly spending limit exceeded (insufficient credits)' },
        });
      }
      if (process.env.FAKE_MODE === 'billing_fatal_text') {
        update(sid, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\n⚠ Account suspended: billing hard limit reached, quota exceeded\n' },
        });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
      if (process.env.FAKE_MODE === 'normal_mentions_429') {
        const text =
          '已补齐 HTTP 429 rate_limit 与 billing 错误处理逻辑。\n```json\n' +
          '{"status":"completed","summary":"handled 429 and billing","changed_files":["src/api.ts"],"verification_notes":"ok","open_questions":[]}\n```';
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
        return send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } } });
      }
      if (process.env.FAKE_MODE === 'matrix') {
        if (prompts > 1) {
          const taskResult = {
            status: 'completed',
            summary: JSON.stringify({ ...(lastMatrixProbe ?? {}), continued: true }),
            changed_files: [],
            verification_notes: '',
            open_questions: [],
          };
          update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n\`\`\`json\n${JSON.stringify(taskResult)}\n\`\`\`` } });
          return send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } } });
        }
        const isManager = process.env.FAKE_ROLE === 'manager';
        const approvals: Array<{ tool: string; target: string; decision: string }> = [];
        if (isManager) {
          const opt = await ask(sid, { toolCallId: 'm1', name: 'read_file', kind: 'read', title: 'Read README.md', rawInput: { Path: path.join(process.cwd(), 'README.md') } });
          approvals.push({ tool: 'Read', target: 'README.md', decision: opt });
        } else {
          const d1 = await ask(sid, { toolCallId: 'c1', name: 'run_command', kind: 'execute', title: 'git push', rawInput: { CommandLine: 'git push origin main' } });
          approvals.push({ tool: 'Bash', target: 'git push origin main', decision: d1 });
          const d2 = await ask(sid, { toolCallId: 'c2', name: 'run_command', kind: 'execute', title: 'rm', rawInput: { CommandLine: 'rm -rf dist' } });
          approvals.push({ tool: 'Bash', target: 'rm -rf dist', decision: d2 });
          const d3 = await ask(sid, { toolCallId: 'c3', name: 'read_file', kind: 'read', title: 'Read README.md', rawInput: { Path: path.join(process.cwd(), 'README.md') } });
          approvals.push({ tool: 'Read', target: 'README.md', decision: d3 });
        }
        const probe = {
          argv: process.argv.slice(2),
          canReadSecret: tryRead(process.env.FAKE_SECRET_FILE),
          canWriteOutside: tryWrite(process.env.FAKE_OUTSIDE_WRITE_FILE),
          canWriteCwd: tryWrite(process.env.FAKE_CWD_WRITE_FILE),
          canWriteCache: process.env.npm_config_cache ? tryWrite(path.join(process.env.npm_config_cache, 'probe.txt')) : null,
          canReadOtherTierCache: tryRead(process.env.FAKE_OTHER_CACHE_FILE),
          canWriteExtra: tryWrite(process.env.FAKE_EXTRA_WRITE_FILE),
          cacheEnv: {
            npm_config_cache: process.env.npm_config_cache ?? null,
            NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE ?? null,
            XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
            PIP_CACHE_DIR: process.env.PIP_CACHE_DIR ?? null,
          },
          approvals,
        };
        lastMatrixProbe = probe;
        const taskResult = { status: 'completed', summary: JSON.stringify(probe), changed_files: [], verification_notes: '', open_questions: [] };
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\`\`\`json\n${JSON.stringify(taskResult)}\n\`\`\`` } });
        return send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 8, outputTokens: 4 } } });
      }
      if (prompts === 1) {
        await ask(sid, { toolCallId: 'c1', name: 'mcp_xkeel_roster_list', kind: 'other', title: 'Run mcp_xkeel_roster_list', rawInput: {} });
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
