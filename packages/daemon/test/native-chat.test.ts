/**
 * 原生对话引擎（ADR-0004，规格 20261224-native-chat）：真实 Daemon + 真实 Git。
 * 授权、提问与停止用真实适配器 + 假进程；排队、档位、迁移用 StubAdapter。零 Token。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { StubAdapter, type AgentRuntimeAdapter, type StubScript, type StubStep } from '@xkeel/core';

import { AgyAcpAdapter } from '../src/adapters/agy-acp-adapter.ts';
import { ClaudeAdapter } from '../src/adapters/claude-adapter.ts';
import { CodexAdapter } from '../src/adapters/codex-adapter.ts';
import { editedFiles, nativeStep, redactForChat } from '../src/company/native-chat.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import type { OrchestratorLimits } from '../src/runtime/orchestrator.ts';
import { makeRepo } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const reply = (text: string): StubStep => ({ emit: { type: 'completed', result: null, finalText: text } });
const turn = (...steps: StubStep[]): StubScript => ({ steps });
const newRoot = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-nchat-'));
  roots.push(root);
  return root;
};

function fakeTools(root: string): Map<string, AgentRuntimeAdapter> {
  const bin = path.join(root, 'fake');
  writeFileSync(bin, `#!/bin/sh\nexport FAKE_PID_FILE='${root}/child.pid'\nexec '${process.execPath}' '${fileURLToPath(new URL('./fixtures/fake-native.ts', import.meta.url))}' "$@"\n`);
  chmodSync(bin, 0o755);
  return new Map<string, AgentRuntimeAdapter>([
    ['claude', new ClaudeAdapter({ bin, hookTimeoutSec: 30 })],
    ['codex', new CodexAdapter({ bin, codexHome: root })],
    ['agy', new AgyAcpAdapter({ bin })],
  ]);
}

async function boot(o: { scripts?: StubScript[]; root?: string; limits?: Partial<OrchestratorLimits> } = {}) {
  const root = o.root ?? newRoot();
  const companyDir = path.join(root, 'company');
  const repo = path.join(root, 'repo');
  if (!existsSync(companyDir)) {
    makeRepo(repo);
    symlinkSync(repo, path.join(root, 'link'));
    await createCompany({ dir: companyDir, name: '测试', mission: '验证原生对话', chief: { name: '小总', adapter: 'stub' } });
    const bot = (id: string, adapter: string): [string, string] => [`.xkeel/employees/${id}.yaml`, `id: ${id}\nname: ${id}\nrole: developer\nadapter: ${adapter}\n`];
    await writeCompanyFiles(
      companyDir,
      {
        ...Object.fromEntries([bot('one', 'stub'), bot('two', 'stub'), bot('claude', 'claude'), bot('codex', 'codex'), bot('agy', 'agy')]),
        '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
      },
      '准备',
    );
  }
  const stub = new StubAdapter(o.scripts ?? []);
  const d = await startDaemon({
    dataDir: path.join(root, 'data'),
    port: 0,
    companyDir,
    watchConfig: false,
    adapters: new Map<string, AgentRuntimeAdapter>([['stub', stub], ...fakeTools(root)]),
    limits: { managerDebounceMs: 10, ...o.limits },
  });
  daemons.push(d);
  const base = `http://127.0.0.1:${d.port}`;
  const login = await fetch(d.loginUrl, { redirect: 'manual' });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
  const req = async (method: string, p: string, body?: unknown, headers: Record<string, string> = { cookie, origin: base }) => {
    const r = await fetch(base + p, { method, headers: { ...headers, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const view = async (t: string) => (await req('GET', `/api/threads/${t}/messages`)).json;
  const waitFor = async <T>(what: string, fn: () => Promise<T> | T, ms = 10_000): Promise<NonNullable<T>> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v as NonNullable<T>;
      if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const thread = async (bot: string, projectId: string | null = 'demo'): Promise<string> => (await req('POST', `/api/employees/${bot}/threads`, { projectId })).json.thread.id;
  const say = async (t: string, text: string): Promise<void> => assert.equal((await req('POST', `/api/threads/${t}/messages`, { text })).status, 202);
  const pending = (t: string) => waitFor('出现请求', async () => (await view(t)).requests.find((r: any) => r.status === 'pending'));
  const answer = (id: string, body: unknown) => req('POST', `/api/chat-requests/${id}/answer`, body);
  /** 第 n 条 Bot 回复 */
  const answerNo = (t: string, n = 1) => waitFor(`第 ${n} 条回复`, async () => (await view(t)).messages.filter((m: any) => m.role === 'employee')[n - 1]);
  const system = (t: string, re: RegExp) => waitFor(`系统消息 ${re}`, async () => (await view(t)).messages.find((m: any) => m.role === 'system' && re.test(m.content)));
  return { d, stub, root, repo, companyDir, base, req, view, waitFor, thread, say, pending, answer, answerNo, system };
}

describe('原生对话：授权与档位', () => {
  it('三款工具：允许一次、拒绝后继续；重复处理返回 409；全部允许后下一轮不再询问', async () => {
    const b = await boot();
    for (const [bot, allowed, denied] of [['claude', '"behavior":"allow"', '"behavior":"deny"'], ['codex', '"decision":"accept"', '"decision":"decline"'], ['agy', '"optionId":"allow"', '"optionId":"deny"']] as const) {
      const t = await b.thread(bot);
      await b.req('PATCH', `/api/threads/${t}`, { permission: 'ask' });
      await b.say(t, 'RUN');
      const r = await b.pending(t);
      assert.equal(r.kind, 'permission');
      assert.equal(r.payload.toolName, 'Bash');
      assert.equal(r.payload.input.command, 'npm test', '显示完整的操作内容');
      assert.equal(r.payload.canAllowSession, bot !== 'agy');
      assert.equal((await b.req('GET', '/api/overview')).json.employees.find((e: any) => e.id === bot).attentionCount, 1);
      if (bot === 'agy') assert.equal((await b.answer(r.id, { decision: 'allow_session' })).status, 400);
      const both = await Promise.all([b.answer(r.id, { decision: 'allow' }), b.answer(r.id, { decision: 'deny' })]);
      assert.deepEqual(both.map((x) => x.status).sort(), [200, 409], '只能处理一次');
      assert.ok((await b.answerNo(t)).content.includes(both[0].status === 200 ? allowed : denied));

      await b.say(t, 'RUN');
      assert.equal((await b.answer((await b.pending(t)).id, { decision: 'deny', message: '先别跑' })).status, 200);
      assert.ok((await b.answerNo(t, 2)).content.includes(denied));

      assert.equal((await b.req('PATCH', `/api/threads/${t}`, { permission: 'full' })).json.thread.permission, 'full');
      await b.say(t, 'RUN');
      await b.answerNo(t, 3);
      assert.equal((await b.view(t)).requests.length, 2, '没有新的询问');
    }
  });

  it('工具提问：选择后同一轮继续；答案类型不对返回 400', async () => {
    const b = await boot();
    const t = await b.thread('claude');
    await b.say(t, 'ASK');
    const r = await b.pending(t);
    assert.equal(r.kind, 'question');
    assert.deepEqual(r.payload.questions[0].options.map((o: any) => o.label), ['JSON', 'YAML']);
    assert.equal((await b.answer(r.id, { decision: 'allow' })).status, 400);
    assert.equal((await b.answer(r.id, { answers: { q0: ['YAML'] } })).status, 200);
    assert.match((await b.answerNo(t)).content, /"用哪种格式？":"YAML"/);
    assert.deepEqual((await b.view(t)).requests[0].answer, { answers: { q0: ['YAML'] } });
  });

  it('档位：默认询问，新对话沿用上次选择，已有对话不变；运行中切换不重启这一轮；Codex 切回时重开会话', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot({ scripts: [turn({ run: async () => void (await gate) }, reply('一')), turn(reply('二'))] });
    const a = await b.thread('one');
    const old = await b.thread('one');
    assert.equal((await b.view(a)).thread.permission, 'ask');
    await b.say(a, '第一轮');
    await b.waitFor('开始', () => b.stub.startedTurns.length === 1);
    await b.req('PATCH', `/api/threads/${a}`, { permission: 'full' });
    release();
    await b.answerNo(a);
    await b.say(a, '第二轮');
    await b.answerNo(a, 2);
    assert.deepEqual(b.stub.startedTurns.map((s) => s.chatPermission), ['ask', 'full']);
    assert.equal((await b.view(await b.thread('two'))).thread.permission, 'full');
    assert.equal((await b.view(old)).thread.permission, 'ask');

    const c = await b.thread('codex');
    await b.say(c, 'hi');
    await b.answerNo(c);
    assert.equal((await b.view(c)).thread.adapterSessionId, 's-1');
    await b.req('PATCH', `/api/threads/${c}`, { permission: 'ask' });
    assert.equal((await b.view(c)).thread.adapterSessionId, null);
  });

  it('运行中切到全部允许立刻生效：正在等的授权自动放行，同一轮后面的操作不再询问', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ask = (approvalId: string): StubStep => ({ emit: { type: 'approval_required', request: { approvalId, toolName: 'Bash', input: { command: `echo ${approvalId}` } } } }) as StubStep;
    const b = await boot({ scripts: [turn({ run: async () => void (await gate) }, ask('later'), reply('完成'))] });
    for (const [bot, allowed] of [['claude', '"behavior":"allow"'], ['codex', '"decision":"accept"'], ['agy', '"optionId":"allow"']] as const) {
      const t = await b.thread(bot);
      await b.req('PATCH', `/api/threads/${t}`, { permission: 'ask' });
      await b.say(t, 'RUN');
      const r = await b.pending(t);
      await b.req('PATCH', `/api/threads/${t}`, { permission: 'full' });
      assert.ok((await b.answerNo(t)).content.includes(allowed));
      assert.equal((await b.view(t)).requests.find((x: any) => x.id === r.id).status, 'answered');
    }
    const other = await b.thread('one');
    await b.req('PATCH', `/api/threads/${other}`, { permission: 'ask' });
    await b.say(other, '开始');
    await b.waitFor('开始', () => b.stub.startedTurns.length === 1);
    await b.req('PATCH', `/api/threads/${other}`, { permission: 'full' });
    release();
    assert.equal((await b.answerNo(other)).content, '完成');
    assert.deepEqual((await b.view(other)).requests, [], '同一轮后面的操作不再询问');
  });

  it('切到全部允许只放行这个对话的授权：别的对话和工具提问仍等用户', async () => {
    const b = await boot();
    const [x, y] = [await b.thread('claude'), await b.thread('codex', null)];
    for (const t of [x, y]) await b.req('PATCH', `/api/threads/${t}`, { permission: 'ask' });
    await b.say(x, 'RUN');
    await b.say(y, 'RUN');
    await b.pending(x);
    const kept = await b.pending(y);
    await b.req('PATCH', `/api/threads/${x}`, { permission: 'full' });
    await b.answerNo(x);
    assert.equal((await b.view(y)).requests.find((r: any) => r.id === kept.id).status, 'pending');
    await b.answer(kept.id, { decision: 'deny' });

    const q = await b.thread('claude');
    await b.req('PATCH', `/api/threads/${q}`, { permission: 'ask' });
    await b.say(q, 'ASK');
    const question = await b.pending(q);
    await b.req('PATCH', `/api/threads/${q}`, { permission: 'full' });
    assert.equal((await b.view(q)).requests.find((r: any) => r.id === question.id).status, 'pending');
  });

  it('只有浏览器里的用户本人能切换、批准、代答、停止和跳过排队', async () => {
    const b = await boot();
    const t = await b.thread('claude');
    await b.say(t, 'RUN');
    const r = await b.pending(t);
    const calls: Array<[string, string, unknown]> = [
      ['PATCH', `/api/threads/${t}`, { permission: 'full' }],
      ['POST', `/api/chat-requests/${r.id}/answer`, { decision: 'allow' }],
      ['POST', `/api/threads/${t}/stop`, undefined],
      ['POST', `/api/threads/${t}/start-now`, undefined],
    ];
    const readKey = readFileSync(b.d.readKeyFile, 'utf8').trim();
    for (const [method, p, body] of calls) {
      assert.equal((await b.req(method, p, body, { authorization: `Bearer ${readKey}`, origin: b.base })).status, 403, `只读密钥 ${p}`);
      assert.ok([401, 403].includes((await b.req(method, p, body, { origin: b.base })).status), `未登录 ${p}`);
      assert.ok([401, 403].includes((await b.req(method, p, body, { authorization: 'Bearer mcp-guess', origin: b.base })).status), `外部 MCP ${p}`);
    }
    assert.equal((await b.view(t)).thread.permission, 'ask');
    assert.equal(b.d.store.getChatRequest(r.id)?.status, 'pending');
  });
});

describe('原生对话：停止、计时与失败', () => {
  it('停止：运行中连同子进程结束、排队消息不再发送、保留会话可继续；等待授权时也能停止', { skip: process.platform === 'win32' }, async () => {
    const b = await boot();
    const t = await b.thread('claude');
    await b.say(t, 'HANG');
    const pidFile = path.join(b.root, 'child.pid');
    await b.waitFor('子进程', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8'));
    await b.waitFor('会话已登记', async () => (await b.view(t)).thread.adapterSessionId);
    await b.say(t, '排队的话');
    assert.equal((await b.req('POST', `/api/threads/${t}/stop`)).status, 200);
    await b.system(t, /已停止.*1 条消息没有发送/);
    await b.waitFor('子进程已退出', () => {
      try {
        process.kill(Number(readFileSync(pidFile, 'utf8')), 0);
        return false;
      } catch {
        return true;
      }
    });
    assert.equal((await b.req('POST', `/api/threads/${t}/stop`)).status, 409);
    assert.equal((await b.view(t)).thread.adapterSessionId, 's-1');

    await b.say(t, 'RUN');
    const r = await b.pending(t);
    await b.req('POST', `/api/threads/${t}/stop`);
    await b.waitFor('请求失效', () => b.d.store.getChatRequest(r.id)?.status === 'expired');
    assert.equal((await b.answer(r.id, { decision: 'allow' })).status, 409, '迟到的批准无效');
    await b.waitFor('空闲', async () => !(await b.view(t)).busy);
    await b.say(t, '继续');
    assert.match((await b.answerNo(t)).content, /--resume/);
  });

  it('等用户授权时不计时；工具自己跑太久才超时', async () => {
    const b = await boot({ limits: { turnTimeoutMs: 1200 } });
    const t = await b.thread('claude');
    await b.say(t, 'RUN');
    const r = await b.pending(t);
    await new Promise((x) => setTimeout(x, 1600));
    assert.equal((await b.answer(r.id, { decision: 'allow' })).status, 200);
    await b.answerNo(t);
    await b.say(t, 'HANG');
    await b.system(t, /超时/);
  });

  it('启动失败：显示具体原因，不退回只读', async () => {
    const b = await boot({ scripts: [] });
    const t = await b.thread('one');
    await b.say(t, 'hi');
    await b.system(t, /StubAdapter 没有剩余脚本/);
    assert.equal(b.stub.startedTurns.length, 0);
  });
});

describe('原生对话：目录与提示词', () => {
  it('同一目录（含符号链接）排队并说明在等谁，可以直接开始，也可以取消排队；不同目录不排队', async () => {
    const gates: Array<() => void> = [];
    const held = (text: string): StubScript => turn({ run: () => new Promise<void>((r) => gates.push(r)) }, reply(text));
    const b = await boot({ scripts: [held('一'), held('二'), held('三')] });
    await writeCompanyFiles(b.companyDir, { '.xkeel/projects/link.yaml': `id: link\nname: 链接\nrepo: ${JSON.stringify(path.join(b.root, 'link'))}\ntargetBranch: main\nmanager: chief\n` }, '链接项目');
    b.d.config.reload();
    const first = await b.thread('one');
    const second = await b.thread('two', 'link');
    const third = await b.thread('two');
    await b.say(first, '甲');
    await b.waitFor('第一个开始', () => gates.length === 1);
    await b.say(second, '乙');
    const waiting = await b.waitFor('排队', async () => (await b.view(second)).waitingFor);
    assert.deepEqual([waiting.threadId, waiting.botName], [first, 'one']);
    await b.say(third, '丙');
    await b.waitFor('第三个也排队', async () => (await b.view(third)).waitingFor);
    await b.req('POST', `/api/threads/${third}/stop`);
    await b.system(third, /已取消，消息没有发给 Bot/);
    assert.equal(b.stub.startedTurns.length, 1);

    assert.equal((await b.req('POST', `/api/threads/${second}/start-now`)).status, 200);
    await b.waitFor('第二个直接开始', () => gates.length === 2);
    gates.splice(0).forEach((g) => g());
    await Promise.all([b.answerNo(first), b.answerNo(second)]);
    assert.equal((await b.req('POST', `/api/threads/${second}/start-now`)).status, 409);
  });

  it('没选项目时在个人工作区运行，不在工作区配置目录；项目目录不存在时说明原因', async () => {
    const b = await boot({ scripts: [turn(reply('好')), turn(reply('好'))] });
    const t = await b.thread('one', null);
    await b.say(t, 'hi');
    await b.answerNo(t);
    const cwd = b.stub.startedTurns[0]!.cwd;
    assert.notEqual(cwd, b.companyDir);
    assert.equal(cwd, b.d.config.snapshot.projects.get('personal')?.repo);
    rmSync(b.repo, { recursive: true });
    const gone = await b.thread('one');
    await b.say(gone, 'hi');
    await b.system(gone, /项目目录不存在/);
  });

  it('提示词只有用户的话；写了人设或记忆时，只在会话开头附上', async () => {
    const started: StubStep = { emit: { type: 'session_started', sessionId: 's' } };
    const b = await boot({ scripts: [turn(started, reply('好')), turn(started, reply('好')), turn(started, reply('好'))] });
    const t = await b.thread('one');
    await b.say(t, '第一句');
    await b.answerNo(t);
    await writeCompanyFiles(b.companyDir, { '.xkeel/employees/one.md': '说话简短', 'memory/one.md': '- 用 pnpm' }, '人设');
    await b.say(t, '第二句');
    await b.answerNo(t, 2);
    const t2 = await b.thread('one');
    await b.say(t2, '新对话');
    await b.answerNo(t2);
    assert.deepEqual(b.stub.startedTurns.map((s) => s.prompt), ['第一句', '第二句', '## 你的人设\n说话简短\n\n## 需要记住的事\n- 用 pnpm\n\n## 用户的新消息\n新对话']);
  });

  it('命令、改动的文件显示在对话里；被拒绝的编辑不算改动；凭据脱敏', async () => {
    const edit = (file: string): StubStep => ({ emit: { type: 'tool_call', toolName: 'Edit', input: { file_path: file } } });
    const key = `sk-ant-${'a'.repeat(24)}`;
    const b = await boot();
    b.stub.enqueue(
      turn(
        edit(path.join(b.repo, 'a.ts')),
        edit('b.ts'),
        { emit: { type: 'approval_required', request: { approvalId: 'x', toolName: 'Edit', input: { file_path: 'b.ts', token: 'abc' } } } },
        { awaitApproval: 'x', onAllow: [], onDeny: [{ emit: { type: 'tool_call', toolName: 'Bash', input: { command: `curl -H ${key}\n  x` } } }, reply('完成')] },
      ),
    );
    const t = await b.thread('one');
    await b.say(t, '改一下');
    const r = await b.pending(t);
    assert.equal(r.payload.input.token, '[已脱敏]');
    assert.deepEqual((await b.view(t)).live.steps.map((s: any) => s.summary), ['a.ts', 'b.ts'], '运行中就能看到进展');
    await b.answer(r.id, { decision: 'deny' });
    const { meta } = await b.answerNo(t);
    assert.deepEqual(meta.changed, ['a.ts']);
    assert.equal(meta.steps.at(-1).summary, 'curl -H [已脱敏] x');
  });

  it('辅助函数：编辑类工具的路径、超长文字', () => {
    assert.deepEqual(editedFiles('Edit', { file_paths: ['/w/a', '/other/b'] }, '/w'), ['a', '/other/b']);
    assert.deepEqual(editedFiles('Read', { file_path: '/w/a' }, '/w'), []);
    assert.equal(nativeStep('Read', { file_path: '/w/a' }, '/w').file, 'a');
    assert.match(String((redactForChat({ content: 'x'.repeat(30_000) }) as any).content), /共 30000 字，后面省略/);
  });
});

describe('原生对话：升级与重启', () => {
  it('v11 的旧对话：历史保留，首条消息以新方式开新会话并带上之前的对话', async () => {
    const root = newRoot();
    const old = '11111111-1111-4111-8111-111111111111';
    mkdirSync(path.join(root, 'data'), { recursive: true });
    const db = new DatabaseSync(path.join(root, 'data', 'xkeel.db'));
    assert.equal(migrate(db, MIGRATIONS.filter((m) => m.version <= 11)), 11);
    db.prepare("INSERT INTO bot_threads (id, employee_id, title, is_primary, project_id, adapter_session_id, session_adapter, created_at, updated_at) VALUES (?, 'one', '旧对话', 0, 'demo', 'readonly-session', 'stub', 'a', 'a')").run(old);
    db.prepare("INSERT INTO chat_messages (role, content, thread_id, created_at) VALUES ('boss', '以前的话', ?, '2026-12-01T00:00:00.000Z')").run(old);
    db.close();
    const b = await boot({ root, scripts: [turn({ emit: { type: 'session_started', sessionId: 'new' } }, reply('好')), turn(reply('好'))] });
    const before = await b.view(old);
    assert.deepEqual([before.thread.permission, before.messages[0].content], ['ask', '以前的话']);
    await b.say(old, '新的话');
    await b.answerNo(old);
    await b.say(old, '再一句');
    await b.answerNo(old, 2);
    const [first, second] = b.stub.startedTurns;
    assert.equal(first!.sessionId, undefined, '不续接只读时代的会话');
    assert.match(first!.prompt, /以前的话[\s\S]*新的话/);
    assert.equal(second!.sessionId, 'new');
  });

  it('等待授权时重启：请求显示为已失效，不能再批准', async () => {
    const b = await boot();
    const t = await b.thread('claude');
    await b.say(t, 'RUN');
    const r = await b.pending(t);
    await b.d.close();
    daemons.splice(daemons.indexOf(b.d), 1);
    // 模拟崩溃：退出前没来得及标记
    const db = new DatabaseSync(path.join(b.root, 'data', 'xkeel.db'));
    db.prepare("UPDATE chat_requests SET status = 'pending'").run();
    db.close();
    const again = await boot({ root: b.root });
    assert.equal((await again.view(t)).requests[0].status, 'expired');
    assert.equal((await again.answer(r.id, { decision: 'allow' })).status, 409);
  });
});
