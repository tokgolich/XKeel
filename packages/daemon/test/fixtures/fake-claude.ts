/**
 * 假 claude CLI（零 Token）：按 FAKE_MODE 模拟 stream-json 输出，并真实调用 --settings 中的 PreToolUse Hook。
 * 把收到的参数与 Hook 判定写到 FAKE_LOG，供测试断言。
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const log = (o: unknown): void => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(o)}\n`);
};
const out = (o: unknown): void => void process.stdout.write(`${JSON.stringify(o)}\n`);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, email: 'secret@example.invalid' }));
  process.exit(0);
}

log({ args, autoMemoryOff: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null });
const mode = process.env.FAKE_MODE ?? 'ok';
const settings = JSON.parse(readFileSync(flag('--settings') as string, 'utf8'));
const hook = settings.hooks.PreToolUse[0];

function callHook(tool_name: string, tool_input: unknown): unknown {
  const stdout = execFileSync('/bin/sh', ['-c', hook.hooks[0].command], { input: JSON.stringify({ tool_name, tool_input }), encoding: 'utf8' });
  const decision = JSON.parse(stdout).hookSpecificOutput;
  log({ tool_name, decision: decision.permissionDecision, reason: decision.permissionDecisionReason });
  return decision;
}

out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'crash') {
  process.stderr.write('boom\n');
  process.exit(3);
} else {
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi' } }] } });
  callHook('Bash', { command: 'echo hi' });
  callHook('Read', { file_path: '/etc/hosts' });
  if (mode === 'ratelimit') {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 60 } });
  }
  out({ type: 'assistant', message: { content: [{ type: 'text', text: '完成' }] } });
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '完成',
    session_id: 'sess-1',
    usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
    total_cost_usd: 0.01,
    structured_output: { status: 'completed', summary: 's', changed_files: ['a.txt'], verification_notes: '', open_questions: [] },
  });
}
