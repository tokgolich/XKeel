/**
 * 原生对话（ADR-0004，规格 20261224-native-chat AC-2/3/4/6/7/12）：三款适配器的 chat 方式。
 * 用户自己的配置照常加载、授权只转达不拦截、「本会话」跨轮有效、提问可回答、取消后不留子进程。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { AgentEvent, AgentRuntimeAdapter, ApprovalDecision, QuestionAnswers, TurnSpec } from '@xkeel/core';

import { DOMESTIC_ACP_SPECS, GenericAcpAdapter } from '../src/adapters/acp-domestic-adapter.ts';
import { AgyAcpAdapter } from '../src/adapters/agy-acp-adapter.ts';
import { ClaudeAdapter, sessionUpdates } from '../src/adapters/claude-adapter.ts';
import { CodexAdapter } from '../src/adapters/codex-adapter.ts';
import { chatEnv } from '../src/adapters/process.ts';

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-native-'));
const bin = path.join(root, 'fake');
writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${fileURLToPath(new URL('./fixtures/fake-native.ts', import.meta.url))}' "$@"\n`);
chmodSync(bin, 0o755);
async function waitFor(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`等待超时：${what}`);
}
const open: Array<{ close(): Promise<void> }> = [];
after(async () => {
  await Promise.all(open.map((a) => a.close()));
  rmSync(root, { recursive: true, force: true });
});

const TOOLS = {
  claude: () => new ClaudeAdapter({ bin, hookTimeoutSec: 30 }),
  codex: () => new CodexAdapter({ bin, codexHome: root }),
  agy: () => new AgyAcpAdapter({ bin }),
} as const;
type Tool = keyof typeof TOOLS;
const make = (t: Tool): AgentRuntimeAdapter => {
  const a = TOOLS[t]();
  open.push(a);
  return a;
};

let turnNo = 0;
async function chat(
  a: AgentRuntimeAdapter,
  prompt: string,
  o: Partial<TurnSpec> & { decide?: ApprovalDecision; answers?: QuestionAnswers | null } = {},
): Promise<{ events: AgentEvent[]; seen: any }> {
  const { decide, answers, ...spec } = o;
  const h = await a.startTurn({ turnId: `t${++turnNo}`, cwd: root, env: {}, prompt, mode: 'chat', wallClockMs: 20_000, ...spec });
  const events: AgentEvent[] = [];
  for await (const ev of h.events) {
    events.push(ev);
    if (ev.type === 'approval_required') await a.respondApproval(ev.request.approvalId, decide ?? { behavior: 'allow' });
    if (ev.type === 'question_required') await a.respondQuestion?.(ev.questionId, answers ?? null);
  }
  const end = events.at(-1);
  assert.equal(end?.type, 'completed', JSON.stringify(end));
  return { events, seen: JSON.parse((end as { finalText: string }).finalText) };
}
const asked = (events: AgentEvent[]) => events.filter((e) => e.type === 'approval_required');

describe('原生对话：三款适配器', () => {
  for (const tool of Object.keys(TOOLS) as Tool[]) {
    it(`${tool}：授权转给用户，允许与拒绝都如实送达，拒绝后不追加提示词`, async () => {
      const a = make(tool);
      const yes = await chat(a, 'RUN');
      const req = asked(yes.events)[0];
      assert.ok(req?.type === 'approval_required');
      assert.equal(req.request.toolName, 'Bash');
      assert.equal((req.request.input as { command: string }).command, 'npm test');
      const allowed = { claude: 'allow', codex: 'accept', agy: 'allow' }[tool];
      const answerOf = (seen: any): unknown => (tool === 'claude' ? seen.run.behavior : tool === 'codex' ? seen.run.decision : seen.run.outcome.optionId);
      assert.equal(answerOf(yes.seen), allowed);

      const no = await chat(a, 'RUN', { decide: { behavior: 'deny', message: '不行' } });
      assert.equal(answerOf(no.seen), { claude: 'deny', codex: 'decline', agy: 'deny' }[tool]);
      assert.equal(no.seen.prompt, 'RUN', '没有续跑或追问');
    });

    it(`${tool}：全部允许时不询问，并使用工具原生的跳过权限方式`, async () => {
      const { events, seen } = await chat(make(tool), 'RUN', { chatPermission: 'full' });
      assert.equal(asked(events).length, 0);
      if (tool === 'claude') assert.equal(seen.argv[seen.argv.indexOf('--permission-mode') + 1], 'bypassPermissions');
      if (tool === 'codex') assert.deepEqual([seen.thread.approvalPolicy, seen.thread.sandbox], ['never', 'danger-full-access']);
      if (tool === 'agy') assert.ok(seen.argv.includes('--dangerously-skip-permissions'));
    });

    it(`${tool}：取消后子进程一并结束`, { skip: process.platform === 'win32' }, async () => {
      const a = make(tool);
      const pidFile = path.join(root, `${tool}.pid`);
      const h = await a.startTurn({ turnId: `hang-${tool}`, cwd: root, env: { FAKE_PID_FILE: pidFile }, prompt: 'HANG', mode: 'chat', wallClockMs: 20_000 });
      const events: AgentEvent[] = [];
      const done = (async () => {
        for await (const ev of h.events) events.push(ev);
      })();
      await waitFor('子进程已启动', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '');
      await a.cancel(h.turnId);
      await done;
      assert.deepEqual(events.at(-1), { type: 'failed', error: '轮次已取消' });
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await waitFor('子进程已退出', () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
    });
  }

  it('加载用户自己的配置：不裁剪工具、不换数据目录、不关 MCP，只加挂 xkeel', async () => {
    process.env.MY_OWN_KEY = 'mine';
    process.env.XKEEL_TEST_SECRET = 'x';
    try {
      const mcpServers = [{ name: 'xkeel', url: 'http://127.0.0.1:1/mcp', bearer: 'b' }];
      const c = (await chat(make('claude'), 'hi', { mcpServers })).seen;
      for (const flag of ['--setting-sources', '--settings', '--tools', '--strict-mcp-config', '--json-schema', '--permission-mode']) assert.ok(!c.argv.includes(flag), flag);
      assert.ok(c.argv.includes('--mcp-config') && c.argv.includes('mcp__xkeel__*'));
      assert.ok(!c.argv.includes('b'), '凭据不进命令行');
      writeFileSync(path.join(root, 'config.toml'), '[mcp_servers.mine]\ncommand = "x"\n');
      const x = (await chat(make('codex'), 'hi', { mcpServers })).seen;
      assert.deepEqual(x.argv, ['app-server']);
      assert.deepEqual(Object.keys(x.thread.config), ['mcp_servers.xkeel']);
      assert.ok(!('approvalPolicy' in x.thread) && !('sandbox' in x.thread), '沿用用户 config.toml');
      const g = (await chat(make('agy'), 'hi', { mcpServers })).seen;
      assert.deepEqual(g.argv, ['acp', '--stdio']);
      for (const s of [c, x, g]) {
        assert.equal(s.userEnv, 'mine');
        assert.deepEqual(s.hostEnv, []);
      }
    } finally {
      delete process.env.MY_OWN_KEY;
      delete process.env.XKEEL_TEST_SECRET;
    }
  });

  it('本会话都允许：下一轮续接时仍有效，别的会话不受影响；Antigravity 不支持则不提供', async () => {
    const session: ApprovalDecision = { behavior: 'allow', scope: 'session' };
    const canSession = (events: AgentEvent[]) => asked(events).map((e) => e.type === 'approval_required' && e.request.canAllowSession === true);
    const codex = make('codex');
    const x1 = await chat(codex, 'RUN', { decide: session });
    assert.deepEqual(canSession(x1.events), [true]);
    assert.equal(x1.seen.run.decision, 'acceptForSession');
    assert.equal(asked((await chat(codex, 'RUN', { sessionId: 's-1' })).events).length, 0);
    assert.equal(asked((await chat(codex, 'RUN', { sessionId: 'other' })).events).length, 1);

    const claude = make('claude');
    const c1 = await chat(claude, 'RUN', { decide: session });
    assert.deepEqual(canSession(c1.events), [true]);
    assert.deepEqual(c1.seen.run.updatedPermissions, [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'session' }], '只放进本会话，不写用户设置');
    assert.ok((await chat(claude, 'hi', { sessionId: 's-1' })).seen.argv.includes('Bash(npm test)'));
    assert.ok(!(await chat(claude, 'hi', { sessionId: 'other' })).seen.argv.includes('Bash(npm test)'));

    assert.deepEqual(canSession((await chat(make('agy'), 'RUN')).events), [false]);
  });

  it('会话规则不接受切到更高权限的建议', () => {
    assert.deepEqual(sessionUpdates([{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }, { type: 'removeRules' }, null]), []);
    assert.deepEqual(sessionUpdates([{ type: 'setMode', mode: 'acceptEdits', destination: 'userSettings' }]), [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
  });

  it('工具提问：选项如实给出，答案按各自协议送回；全部允许时仍会问用户', async () => {
    for (const chatPermission of ['ask', 'full'] as const) {
      const c = await chat(make('claude'), 'ASK', { chatPermission, answers: { q0: ['YAML'] } });
      const q = c.events.find((e) => e.type === 'question_required');
      assert.deepEqual(q?.type === 'question_required' && q.questions[0], { id: 'q0', question: '用哪种格式？', options: [{ label: 'JSON', detail: '通用' }, { label: 'YAML', detail: '好读' }], multiSelect: false });
      assert.deepEqual(c.seen.ask.updatedInput.answers, { '用哪种格式？': 'YAML' });
      const x = await chat(make('codex'), 'ASK', { chatPermission, answers: { fmt: ['自己写的'] } });
      assert.deepEqual(x.seen.ask, { answers: { fmt: { answers: ['自己写的'] } } });
    }
    assert.equal((await chat(make('claude'), 'ASK')).seen.ask.behavior, 'deny', '不回答也不会卡住');
  });

  it('其他工具不支持原生对话；宿主标记不传给工具', async () => {
    const other = new GenericAcpAdapter({ ...DOMESTIC_ACP_SPECS[0]!, bin });
    await assert.rejects(() => other.startTurn({ turnId: 'x', cwd: root, env: {}, prompt: 'x', mode: 'chat', wallClockMs: 1000 }), /不支持原生对话/);
    assert.deepEqual(chatEnv({ A: '1' }, { PATH: '/bin', XKEEL_X: '1', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'k' }), { PATH: '/bin', ANTHROPIC_API_KEY: 'k', A: '1' });
  });
});
