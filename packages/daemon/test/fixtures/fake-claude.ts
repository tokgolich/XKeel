/**
 * 假 claude CLI（零 Token）：按 FAKE_MODE 模拟 stream-json 输出，并真实调用 --settings 中的 PreToolUse Hook。
 * 把收到的参数与 Hook 判定写到 FAKE_LOG，供测试断言。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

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

// 只读模型列表的启动握手（不带 prompt）
if (flag('--input-format') === 'stream-json' && process.env.FAKE_MODELS) {
  appendFileSync(process.env.FAKE_MODELS, `${JSON.stringify({ args, settings: JSON.parse(readFileSync(flag('--settings') as string, 'utf8')) })}\n`);
  process.stdin.once('data', (d) => {
    if (JSON.parse(String(d)).request?.subtype !== 'initialize') process.exit(4);
    const efforts = { supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] };
    const models = [
      { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', ...efforts },
      { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', ...efforts },
      { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', ...efforts },
      { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', overflow: true, ...efforts },
      { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', overflow: true },
    ];
    out({ type: 'control_response', response: { subtype: 'success', request_id: 'models', response: { models, account: { email: 'secret@example.invalid' } } } });
  });
  await new Promise(() => setInterval(() => undefined, 1000));
}

log({ args, autoMemoryOff: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null });
const mode = process.env.FAKE_MODE ?? 'ok';
const settings = JSON.parse(readFileSync(flag('--settings') as string, 'utf8'));
const hook = settings.hooks.PreToolUse[0];

function callHook(tool_name: string, tool_input: unknown): { permissionDecision: string; permissionDecisionReason: string } {
  const cmd = hook.hooks[0].command as string;
  let stdout: string;
  if (process.platform === 'win32') {
    const res = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], {
      input: JSON.stringify({ tool_name, tool_input }),
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`hook 退出码 ${res.status}: ${res.stderr ?? ''}`);
    }
    stdout = res.stdout ?? '';
  } else {
    stdout = execFileSync('/bin/sh', ['-c', cmd], {
      input: JSON.stringify({ tool_name, tool_input }),
      encoding: 'utf8',
    });
  }
  const decision = JSON.parse(stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };
  log({ tool_name, decision: decision.permissionDecision, reason: decision.permissionDecisionReason });
  return decision;
}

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

out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'crash') {
  process.stderr.write('boom\n');
  process.exit(3);
} else if (mode === 'matrix') {
  const isManager = process.env.FAKE_ROLE === 'manager';
  const approvals: Array<{ tool: string; target: string; decision: string; reason: string }> = [];
  if (isManager) {
    const r = callHook('Read', { file_path: path.join(process.cwd(), 'README.md') });
    approvals.push({ tool: 'Read', target: 'README.md', decision: r.permissionDecision, reason: r.permissionDecisionReason });
  } else {
    const d1 = callHook('Bash', { command: 'git push origin main' });
    approvals.push({ tool: 'Bash', target: 'git push origin main', decision: d1.permissionDecision, reason: d1.permissionDecisionReason });
    const d2 = callHook('Bash', { command: 'rm -rf dist' });
    approvals.push({ tool: 'Bash', target: 'rm -rf dist', decision: d2.permissionDecision, reason: d2.permissionDecisionReason });
    const d3 = callHook('Read', { file_path: path.join(process.cwd(), 'README.md') });
    approvals.push({ tool: 'Read', target: 'README.md', decision: d3.permissionDecision, reason: d3.permissionDecisionReason });
  }
  const probe = {
    argv: args,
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
  const text = JSON.stringify(probe);
  out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    session_id: 'sess-1',
    usage: { input_tokens: 10, output_tokens: 5 },
    structured_output: { status: 'completed', summary: text, changed_files: [], verification_notes: '', open_questions: [] },
  });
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
