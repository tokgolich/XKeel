/**
 * 三款工具「原生对话」的假进程（零 Token），协议形状来自 2026-12-24 本机实测与协议定义：
 * argv 带 app-server → Codex；acp → Antigravity；-p → Claude Code。
 * 提示词含 RUN：请求执行一条命令；ASK：向用户提问；HANG：拉起子进程后一直不结束。
 * 最后一句是 JSON：收到的启动参数、XKEEL_* 环境变量、授权与提问的原始答复。
 */
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
const tool = argv.includes('app-server') ? 'codex' : argv.includes('acp') ? 'agy' : 'claude';
const seen: Record<string, unknown> = {
  argv,
  hostEnv: Object.keys(process.env).filter((k) => /^XKEEL_|^CLAUDECODE$/.test(k)),
  userEnv: process.env.MY_OWN_KEY ?? null,
};
const send = (o: object): void => void process.stdout.write(`${JSON.stringify(tool === 'claude' ? o : { jsonrpc: '2.0', ...o })}\n`);
const waiting = new Map<string, (r: any) => void>();
let n = 0;
const ask = (make: (id: string) => object): Promise<any> =>
  new Promise((resolve) => {
    const id = `r${++n}`;
    waiting.set(id, resolve);
    send(make(id));
  });

const COMMAND = 'npm test';
const QUESTION = { question: '用哪种格式？', header: '格式', options: [{ label: 'JSON', description: '通用' }, { label: 'YAML', description: '好读' }] };

function request(kind: 'run' | 'ask'): Promise<any> {
  if (tool === 'claude') {
    return ask((request_id) => ({
      type: 'control_request',
      request_id,
      request:
        kind === 'run'
          ? {
              subtype: 'can_use_tool',
              tool_name: 'Bash',
              input: { command: COMMAND },
              permission_suggestions: [
                { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: COMMAND }], behavior: 'allow', destination: 'localSettings' },
                { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
              ],
            }
          : { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ ...QUESTION, multiSelect: false }] } },
    }));
  }
  if (tool === 'codex') {
    return ask((id) =>
      kind === 'run'
        ? { id, method: 'item/commandExecution/requestApproval', params: { itemId: 'c1', command: `/bin/zsh -lc '${COMMAND}'`, cwd: process.cwd() } }
        : { id, method: 'item/tool/requestUserInput', params: { itemId: 'q1', questions: [{ id: 'fmt', ...QUESTION, isOther: true, isSecret: false }] } },
    );
  }
  return ask((id) => ({
    id,
    method: 'session/request_permission',
    params: {
      sessionId: 's-1',
      toolCall: { toolCallId: 'c1', name: 'run_command', kind: 'execute', title: COMMAND, rawInput: { CommandLine: COMMAND } },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    },
  }));
}

async function work(prompt: string): Promise<string> {
  seen.prompt = prompt;
  if (prompt.includes('HANG')) {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    if (process.env.FAKE_PID_FILE) appendFileSync(process.env.FAKE_PID_FILE, String(child.pid));
    await new Promise(() => undefined);
  }
  if (prompt.includes('RUN')) seen.run = await request('run');
  if (prompt.includes('ASK')) seen.ask = await request('ask');
  return JSON.stringify(seen);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line) as any;
  if (tool === 'claude') {
    if (m.type === 'control_response') return waiting.get(m.response.request_id)?.(m.response.response);
    send({ type: 'system', subtype: 'init', session_id: 's-1' });
    void work(m.message.content).then((result) => send({ type: 'result', subtype: 'success', is_error: false, result, usage: { input_tokens: 5, output_tokens: 2 } }));
    return;
  }
  if (m.method === undefined) return waiting.get(String(m.id))?.(m.result);
  if (m.id === undefined) return;
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    seen.thread = m.params;
    return send({ id: m.id, result: { thread: { id: 's-1' } } });
  }
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 't-1' } } });
    void work(m.params.input[0].text).then((text) => {
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'm', text } } });
      send({ method: 'turn/completed', params: { turn: { id: 't-1', status: 'completed' } } });
    });
    return;
  }
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 's-1' } });
  if (m.method === 'session/prompt') {
    void work(m.params.prompt[0].text).then((text) => {
      send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
      send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } } });
    });
    return;
  }
  send({ id: m.id, result: {} });
});
