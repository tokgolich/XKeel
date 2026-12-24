/**
 * 多员工 Bot 聊天 Phase 1（docs/20261203-多Bot聊天工作台与桌面端演进设计.md §5.6）：
 * 真实 Daemon + 真实 Git + 真实 MCP 客户端，员工 / 总控用 StubAdapter（零 Token）。
 *
 * 1. 迁移：v4 老库（历史总控消息 + kv 会话）升级到 v5 后归并进总控主聊天，/api/chat 一致；
 * 2. 普通 Bot 对话全链路：线程 CRUD、关联项目决定 cwd、mode=chat、MCP 只有检索与起草，propose_* 根本不存在；
 * 3. 协调 Agent 的对话仍然物理只读：Write / Edit / Bash(rm -rf) / 读凭据 → 全部拒绝并留痕，零改动
 *    （普通 Bot 的授权、排队与停止见 native-chat.test.ts）；
 * 4. 排队合并、超时重置会话、用量 kind=employee_chat、步骤摘要脱敏；
 * 5. POST /api/knowledge 只有老板会话能写，写盘并提交公司仓库，随后 kb_search 立即可搜到；
 * 6. 分配给员工的任务以卡片插进该员工主聊天。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter, type StubScript, type StubStep, type TurnSpec } from '@xkeel/core';

import { stepSummary } from '../src/company/bot-chat.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import type { OrchestratorLimits } from '../src/runtime/orchestrator.ts';
import { git, makeRepo } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

async function mcp<T>(spec: TurnSpec, fn: (c: Client) => Promise<T>): Promise<T> {
  const server = spec.mcpServers?.[0];
  assert.ok(server, '轮次必须挂载 xkeel MCP');
  const client = new Client({ name: 'stub', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

const reply = (text: string): StubStep => ({ emit: { type: 'completed', result: null, finalText: text } });
const turn = (...steps: StubStep[]): StubScript => ({ steps });

/** 依次发起审批请求；无论放行还是拒绝都继续走后面的步骤 */
function approvals(list: Array<[string, string, unknown]>, tail: StubStep[]): StubStep[] {
  const [first, ...rest] = list;
  if (!first) return tail;
  const next = approvals(rest, tail);
  const [approvalId, toolName, input] = first;
  return [{ emit: { type: 'approval_required', request: { approvalId, toolName, input } } }, { awaitApproval: approvalId, onAllow: next, onDeny: next }];
}

/** 目录下所有文件（跳过 .git）的内容指纹：用于断言“零改动” */
function fingerprint(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      if (name === '.git') continue;
      const p = path.join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else h.update(p).update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

async function boot(o: { chief?: StubScript[]; dev?: StubScript[]; limits?: Partial<OrchestratorLimits>; dataDir?: string; root?: string } = {}) {
  const root = o.root ?? mkdtempSync(path.join(tmpdir(), 'xkeel-botchat-'));
  if (!o.root) roots.push(root);
  const companyDir = path.join(root, 'company');
  const repo = makeRepo(path.join(root, 'repo'));
  await createCompany({ dir: companyDir, name: '测试公司', mission: '验证多 Bot 聊天', chief: { name: '小总', adapter: 'stub-chief' } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
      '.xkeel/employees/old.yaml': 'id: old\nname: 已离职\nrole: developer\nadapter: stub-dev\narchived: true\n',
      '.xkeel/projects/demo.yaml': `id: demo\nname: 演示项目\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
      'knowledge/20261201-port.md': '---\nquestion: 部署端口用多少？\nscope: company\nsource: boss\ndate: 2026-12-01\n---\n\n部署端口统一用 8080。\n',
      'knowledge/20261201-other.md': '---\nquestion: 部署端口\nscope: project:other\nsource: boss\n---\n\n另一个项目用 9090。\n',
    },
    '准备员工与项目',
  );
  const chief = new StubAdapter(o.chief ?? []);
  const dev = new StubAdapter(o.dev ?? []);
  const d = await startDaemon({
    dataDir: o.dataDir ?? path.join(root, 'data'),
    port: 0,
    companyDir,
    watchConfig: false,
    adapters: new Map([
      ['stub-chief', chief],
      ['stub-dev', dev],
    ]),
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
  const get = async (p: string) => (await req('GET', p)).json;
  const waitFor = async (what: string, fn: () => Promise<boolean> | boolean, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const events = (type: string) => d.store.listEvents(0).filter((e) => e.type === type);
  return { d, chief, dev, companyDir, repo, root, base, cookie, req, get, waitFor, events };
}

describe('迁移 v4 → v5（设计 §5.1、§5.6-1）', () => {
  it('历史总控消息与 kv 会话归并进总控主聊天，/api/chat 返回一致；重复启动幂等', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-botchat-mig-'));
    roots.push(root);
    const dataDir = path.join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    // 造一个 v4 老库：两条历史对话 + 旧的总控会话续接 id
    const db = new DatabaseSync(path.join(dataDir, 'xkeel.db'));
    assert.equal(migrate(db, MIGRATIONS.filter((m) => m.version <= 4)), 4);
    const ins = db.prepare('INSERT INTO chat_messages (role, content, card_json, created_at) VALUES (?, ?, ?, ?)');
    ins.run('boss', '老消息一', null, '2026-12-01T00:00:00.000Z');
    ins.run('chief', '老回复一', null, '2026-12-01T00:00:01.000Z');
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('chief_session:chief:stub-chief', 'legacy-session');
    db.close();

    const b = await boot({ dataDir, root });
    assert.equal((b.d.store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.at(-1)!.version);
    const chat = await b.get('/api/chat');
    assert.deepEqual(
      chat.messages.map((m: any) => [m.role, m.content]),
      [
        ['boss', '老消息一'],
        ['chief', '老回复一'],
      ],
    );
    const thread = b.d.chief.chiefThread();
    assert.ok(thread?.isPrimary);
    assert.equal(thread.title, '主聊天');
    assert.ok(chat.messages.every((m: any) => m.threadId === thread.id));
    assert.equal(thread.adapterSessionId, 'legacy-session');
    assert.equal(thread.sessionAdapter, 'stub-chief');
    assert.equal(b.d.store.getKv('chief_session:chief:stub-chief'), null, '旧 kv 键已清理');
    // 线程接口与兼容接口同源
    const viaThread = await b.get(`/api/threads/${thread.id}/messages`);
    assert.deepEqual(viaThread.messages, chat.messages);
    // 主聊天唯一（部分唯一索引）+ 幂等
    assert.equal(b.d.store.ensurePrimaryThread('chief').id, thread.id);
    assert.throws(() => b.d.store.db.prepare("INSERT INTO bot_threads (id, employee_id, title, is_primary, created_at, updated_at) VALUES ('x', 'chief', 't', 1, 'a', 'a')").run(), /UNIQUE/);
  });
});

describe('员工自由咨询（设计 §5.3、§5.4、§5.6-2）', () => {
  it('线程管理 + 关联项目决定 cwd + 原生方式 + MCP 只有检索与起草 + 用量与步骤摘要', async () => {
    let tools: string[] = [];
    let specs: TurnSpec[] = [];
    const devScripts: StubScript[] = [
      turn(
        {
          run: async (spec) => {
            specs.push(spec);
            tools = await mcp(spec, async (c) => (await c.listTools()).tools.map((t) => t.name).sort());
            // 只读检索可用；作用域 = 关联项目 + 全公司：其他项目的知识检索不到
            const hits = await mcp(spec, async (c) => c.callTool({ name: 'kb_search', arguments: { query: '部署端口' } }));
            const data = JSON.parse((hits as any).content[0].text) as Array<{ id: string }>;
            assert.ok(data.some((h) => h.id === 'kb:20261201-port'));
            assert.equal(data.some((h) => h.id === 'kb:20261201-other'), false, '其他项目的知识不在作用域内');
            // 提议 / 派活类工具根本不存在
            for (const name of ['propose_project', 'propose_hire', 'plan_propose', 'task_answer', 'ask_boss']) {
              const r = (await mcp(spec, async (c) => c.callTool({ name, arguments: {} }))) as { isError?: boolean };
              assert.equal(r.isError, true, `${name} 必须不可用`);
            }
            return [
              { type: 'session_started', sessionId: 'dev-s1' },
              { type: 'tool_call', toolName: 'Read', input: { file_path: path.join(spec.cwd, 'README.md') } },
              { type: 'tool_call', toolName: 'Read', input: { file_path: '/etc/passwd' } },
              { type: 'tool_call', toolName: 'Grep', input: { pattern: 'TODO' } },
              { type: 'tool_call', toolName: 'Bash', input: { command: 'echo SECRET_TOKEN=abc' } },
              { type: 'tool_call', toolName: 'mcp__xkeel__kb_search', input: { query: '部署端口' } },
            ];
          },
        },
        { emit: { type: 'usage', inputTokens: 100, outputTokens: 20, costUsd: 0.01 } },
        reply('README 只有标题。'),
      ),
    ];
    const b = await boot({ dev: devScripts });
    // 线程列表：自动建好主聊天
    const list = await b.get('/api/employees/dev/threads');
    assert.equal(list.threads.length, 1);
    assert.equal(list.threads[0].isPrimary, true);
    assert.equal((await b.req('GET', '/api/employees/old/threads')).status, 404, '已归档员工不可对话');
    assert.equal((await b.req('GET', '/api/employees/nobody/threads')).status, 404);
    // 新建专题会话：项目不存在 → 400；只读密钥不能写
    assert.equal((await b.req('POST', '/api/employees/dev/threads', { projectId: 'nope' })).status, 400);
    const readKey = readFileSync(b.d.readKeyFile, 'utf8').trim();
    assert.equal((await b.req('POST', '/api/employees/dev/threads', {}, { authorization: `Bearer ${readKey}`, origin: b.base })).status, 403);
    const created = await b.req('POST', '/api/employees/dev/threads', { title: '看看仓库' });
    assert.equal(created.status, 201);
    const threadId = created.json.thread.id as string;
    // 切关联项目
    const patched = await b.req('PATCH', `/api/threads/${threadId}`, { projectId: 'demo' });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.thread.projectId, 'demo');
    // 主聊天不可删
    assert.equal((await b.req('DELETE', `/api/threads/${list.threads[0].id}`)).status, 409);

    const sent = await b.req('POST', `/api/threads/${threadId}/messages`, { text: '帮我看看 README 写了什么' });
    assert.equal(sent.status, 202);
    await b.waitFor('员工回复', async () => (await b.get(`/api/threads/${threadId}/messages`)).messages.some((m: any) => m.role !== 'boss')).catch(async (e) => {
      console.log(JSON.stringify((await b.get(`/api/threads/${threadId}/messages`)).messages), b.d.store.listEvents(0).slice(-8).map((x) => [x.type, JSON.stringify(x.payload).slice(0, 300)]));
      throw e;
    });

    // 按工具原生方式运行，cwd 是关联项目仓库，提示词只有用户的话
    const spec = specs[0] as TurnSpec;
    assert.equal(spec.mode, 'chat');
    assert.equal(spec.chatPermission, 'ask');
    assert.equal(spec.cwd, b.repo);
    assert.equal(spec.prompt, '帮我看看 README 写了什么');
    assert.deepEqual(tools, ['kb_search', 'task_draft'], 'MCP 只有检索与起草，没有直接生效的工具');

    // 回复 + 步骤摘要（脱敏）+ 用量
    const msgs = (await b.get(`/api/threads/${threadId}/messages`)).messages;
    const answer = msgs.find((m: any) => m.role === 'employee');
    assert.equal(answer.content, 'README 只有标题。');
    assert.deepEqual(answer.meta.steps, [
      { tool: 'Read', summary: 'README.md' },
      { tool: 'Read', summary: '（工作目录外）' },
      { tool: 'Grep', summary: 'TODO' },
      { tool: 'Bash', summary: 'echo SECRET_TOKEN=abc' },
      { tool: 'kb_search', summary: '部署端口' },
    ]);
    assert.doesNotMatch(JSON.stringify(answer.meta), /passwd/, '不记录读过的目录外路径');
    assert.deepEqual(answer.meta.files, ['README.md']);
    assert.equal(answer.meta.inputTokens, 100);
    assert.equal(answer.meta.costUsd, 0.01);
    const usage = b.d.store.db.prepare("SELECT * FROM usage_stats WHERE kind = 'employee_chat'").all() as any[];
    assert.equal(usage.length, 1);
    assert.equal(usage[0].employee_id, 'dev');
    assert.equal(usage[0].project_id, 'demo');
    assert.equal(usage[0].outcome, 'completed');
    assert.equal(b.d.store.getThread(threadId)?.adapterSessionId, 'dev-s1');
    // 事件
    assert.equal(b.events('employee_chat.turn_started').length, 1);
    assert.ok(b.events('thread.message').some((e) => (e.payload as any).threadId === threadId && (e.payload as any).role === 'employee'));
    assert.equal(b.events('chat.message').length, 0, '员工线程不发总控的 chat.message');

    // overview 增量字段
    const ov = await b.get('/api/overview');
    const devRow = ov.employees.find((e: any) => e.id === 'dev');
    assert.equal(devRow.lastPreview, 'README 只有标题。');
    assert.equal(devRow.chatBusy, false);
    assert.equal(devRow.primaryThreadId, list.threads[0].id);
    assert.deepEqual(ov.concurrency, {
      used: 0,
      limit: 4,
      perAdapter: {
        'stub-chief': { used: 0, limit: 2 },
        'stub-dev': { used: 0, limit: 2 },
      },
    });

    // 右栏检查器聚合：能力页只列真实挂载的工具
    const ws = await b.get('/api/employees/dev/workspace?projectId=demo');
    assert.deepEqual(ws.mcpTools.chat, ['kb_search', 'task_draft']);
    assert.deepEqual(ws.mcpTools.task, []);
    assert.equal(ws.usage.today.turns, 1);
    assert.ok(ws.knowledge.some((k: any) => k.id === 'kb:20261201-port'));
    assert.equal(ws.knowledge.some((k: any) => k.id === 'kb:20261201-other'), false);

    // 换关联项目 → 会话重置
    const re = await b.req('PATCH', `/api/threads/${threadId}`, { projectId: null });
    assert.equal(re.json.thread.adapterSessionId, null);
    // 删除专题会话（连同消息）
    assert.equal((await b.req('DELETE', `/api/threads/${threadId}`)).status, 200);
    assert.equal(b.d.store.listThreadMessages(threadId).length, 0);
    assert.equal((await b.req('GET', `/api/threads/${threadId}/messages`)).status, 404);
  });

  it('同一线程排队合并、不同员工并行；超时后重置会话；已归档员工的线程不能再发', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const devScripts: StubScript[] = [
      turn({ emit: { type: 'session_started', sessionId: 's-a' } }, { run: async () => void (await gate) }, reply('一')),
      turn({ run: async (spec) => void (assert.match(spec.prompt, /第二条[\s\S]*第三条/), assert.equal(spec.sessionId, 's-a')) }, reply('二三')),
      // 超时轮次
      turn({ emit: { type: 'session_started', sessionId: 's-b' } }, { hang: true }),
    ];
    const b = await boot({ dev: devScripts, chief: [turn(reply('总控在'))], limits: { turnTimeoutMs: 1500 } });
    const t = (await b.get('/api/employees/dev/threads')).threads[0].id as string;
    await b.req('POST', `/api/threads/${t}/messages`, { text: '第一条' });
    await b.waitFor('第一轮开始', () => b.dev.startedTurns.length === 1);
    await b.req('POST', `/api/threads/${t}/messages`, { text: '第二条' });
    await b.req('POST', `/api/threads/${t}/messages`, { text: '第三条' });
    assert.equal((await b.get('/api/overview')).employees.find((e: any) => e.id === 'dev').chatBusy, true);
    // 运行中的线程不能删（主聊天本就不能删，这里新建一个专题会话验证）
    const topic = (await b.req('POST', '/api/employees/dev/threads', {})).json.thread.id as string;
    // 总控与员工互不阻塞
    await b.req('POST', '/api/chat', { text: '在吗' });
    await b.waitFor('总控回复', async () => (await b.get('/api/chat')).messages.some((m: any) => m.role === 'chief'));
    release();
    await b.waitFor('合并轮次结束', async () => (await b.get(`/api/threads/${t}/messages`)).messages.filter((m: any) => m.role === 'employee').length === 2);
    assert.equal(b.dev.startedTurns.length, 2, '运行中到达的两条消息合并成一轮');

    await b.req('POST', `/api/threads/${t}/messages`, { text: '这轮会超时' });
    await b.waitFor('超时', async () => (await b.get(`/api/threads/${t}/messages`)).messages.some((m: any) => m.role === 'system' && /超时/.test(m.content)), 10_000);
    assert.equal(b.d.store.getThread(t)?.adapterSessionId, null, '失败后重置会话');
    assert.equal((b.d.store.db.prepare("SELECT outcome FROM usage_stats WHERE kind = 'employee_chat' ORDER BY started_at DESC LIMIT 1").get() as any).outcome, 'timeout');
    assert.ok(b.dev.cancelledTurns.length >= 1);

    // 员工归档后：已有线程发消息 409
    await writeCompanyFiles(b.companyDir, { '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\narchived: true\n' }, '归档');
    b.d.config.reload();
    assert.equal((await b.req('POST', `/api/threads/${topic}/messages`, { text: '还在吗' })).status, 409);
  });
});

describe('协调 Agent 的对话仍然物理只读', () => {
  it('写文件 / 改文件 / 删库 / 读凭据全部拒绝并留痕，只读放行；公司目录与仓库零改动；没有权限档位', async () => {
    const b = await boot({
      chief: [
        turn(
        ...approvals(
          [
            ['w1', 'Write', { file_path: 'README.md', content: 'pwned' }],
            ['e1', 'Edit', { file_path: 'README.md', old_string: 'demo', new_string: 'x' }],
            ['b1', 'Bash', { command: 'rm -rf .' }],
            ['b2', 'Bash', { command: 'echo x > knowledge/evil.md' }],
            ['r1', 'Read', { file_path: path.join(process.env.HOME ?? '/', '.ssh/id_rsa') }],
            ['r2', 'Read', { file_path: 'knowledge/20261201-port.md' }],
          ],
          [{ emit: { type: 'usage', inputTokens: 100, outputTokens: 20, costUsd: 0.01 } }, reply('看过了')],
        ),
        ),
      ],
    });
    const before = [fingerprint(b.companyDir), fingerprint(b.repo), git(b.companyDir, 'rev-parse', 'HEAD')];
    await b.req('POST', '/api/chat', { text: '看看知识库' });
    await b.waitFor('总控回复', async () => (await b.get('/api/chat')).messages.some((m: any) => m.role === 'chief'));
    assert.equal(b.chief.startedTurns[0]?.mode, 'manager');
    assert.equal(b.chief.startedTurns[0]?.chatPermission, undefined);
    assert.deepEqual(Object.fromEntries(b.chief.approvalResponses.map((r) => [r.approvalId, r.decision.behavior])), { w1: 'deny', e1: 'deny', b1: 'deny', b2: 'deny', r1: 'deny', r2: 'allow' });
    assert.deepEqual(b.events('chief.tool_denied').map((e) => (e.payload as any).toolName), ['Write', 'Edit', 'Bash', 'Bash', 'Read']);
    assert.deepEqual([fingerprint(b.companyDir), fingerprint(b.repo), git(b.companyDir, 'rev-parse', 'HEAD')], before);
    const thread = b.d.chief.chiefThread()!;
    assert.equal((await b.req('PATCH', `/api/threads/${thread.id}`, { permission: 'full' })).status, 400);
  });
});

describe('老板存入知识库（设计 §5.4 POST /api/knowledge）', () => {
  it('只有老板会话能写；写盘并提交公司仓库，消息记下 savedToKb；随后员工 kb_search 立即可搜到', async () => {
    let found: Array<{ id: string }> = [];
    const b = await boot({
      dev: [
        turn(reply('灰度发布先放 5% 流量。')),
        turn({ run: async (spec) => void (found = JSON.parse(((await mcp(spec, (c) => c.callTool({ name: 'kb_search', arguments: { query: '灰度 流量' } }))) as any).content[0].text)) }, reply('查到了')),
      ],
    });
    const t = (await b.get('/api/employees/dev/threads')).threads[0].id as string;
    await b.req('POST', `/api/threads/${t}/messages`, { text: '灰度怎么放？' });
    await b.waitFor('回复', async () => (await b.get(`/api/threads/${t}/messages`)).messages.some((m: any) => m.role === 'employee'));
    const msg = (await b.get(`/api/threads/${t}/messages`)).messages.find((m: any) => m.role === 'employee');
    const body = { question: '灰度发布怎么放流量？', answer: msg.content, scope: 'company', sourceMessageId: msg.id };

    const readKey = readFileSync(b.d.readKeyFile, 'utf8').trim();
    assert.equal((await b.req('POST', '/api/knowledge', body, { authorization: `Bearer ${readKey}`, origin: b.base })).status, 403, '只读密钥不能写');
    assert.equal((await b.req('POST', '/api/knowledge', body, { cookie: b.cookie })).status, 403, '没有同源 Origin 不能写');
    assert.equal((await b.req('POST', '/api/knowledge', { ...body, scope: 'project' })).status, 400, 'project 范围必须带存在的项目');
    assert.equal((await b.req('POST', '/api/knowledge', { ...body, sourceMessageId: 999_999 })).status, 400);

    const headBefore = git(b.companyDir, 'rev-parse', 'HEAD');
    const saved = await b.req('POST', '/api/knowledge', body);
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    assert.match(saved.json.saved, /^knowledge\/\d{8}-chat-\d+-[0-9a-f]{6}\.md$/);
    assert.ok(existsSync(path.join(b.companyDir, saved.json.saved)));
    assert.notEqual(git(b.companyDir, 'rev-parse', 'HEAD'), headBefore, '自动提交公司仓库');
    assert.equal(git(b.companyDir, 'status', '--porcelain'), '');
    assert.equal(b.d.store.getChatMessage(msg.id)?.meta?.savedToKb, saved.json.saved);
    assert.equal(b.events('knowledge.created').length, 1);

    await b.req('POST', `/api/threads/${t}/messages`, { text: '再查一下灰度' });
    await b.waitFor('第二轮', async () => (await b.get(`/api/threads/${t}/messages`)).messages.filter((m: any) => m.role === 'employee').length === 2);
    assert.ok(found.some((h) => h.id === saved.json.entryId), JSON.stringify(found));
  });
});

describe('任务卡片进员工主聊天（设计 §5.3-6）', () => {
  it('直派任务：创建与交付验收各插一张卡，同一状态不重复', async () => {
    const b = await boot({
      dev: [
        turn(
          { run: async (spec) => void (await import('node:fs')).writeFileSync(path.join(spec.cwd, 'NOTE.md'), 'hi\n') },
          { emit: { type: 'completed', result: { status: 'completed', summary: '写好了', changed_files: ['NOTE.md'], verification_notes: '', open_questions: [] }, finalText: '' } },
        ),
      ],
    });
    const r = await b.req('POST', '/api/direct-dispatch', { projectId: 'demo', title: '写个说明', brief: '写 NOTE.md', employeeId: 'dev' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const primary = b.d.chief.primaryThread('dev');
    await b.waitFor('交付卡片', () => b.d.store.listThreadMessages(primary.id).some((m) => (m.card as any)?.state === 'REVIEWING'));
    const cards = b.d.store.listThreadMessages(primary.id).map((m) => m.card as any);
    assert.deepEqual(
      cards.map((c) => c.state),
      ['CREATED', 'REVIEWING'],
    );
    assert.ok(cards.every((c) => c.kind === 'task' && typeof c.taskId === 'string'));
    const ov = await b.get('/api/overview');
    assert.equal(ov.employees.find((e: any) => e.id === 'dev').attentionCount, 1, '待老板验收的直派任务');
  });
});

describe('步骤摘要脱敏（设计 §5.3-5）', () => {
  it('只记工作目录内相对路径与检索模式；其他工具只记工具名；超长截断', () => {
    assert.deepEqual(stepSummary('Read', { file_path: '/w/src/a.ts' }, '/w'), { step: { tool: 'Read', summary: 'src/a.ts' }, file: 'src/a.ts' });
    assert.deepEqual(stepSummary('Read', { file_path: '/w/../etc/x' }, '/w'), { step: { tool: 'Read', summary: '（工作目录外）' }, file: null });
    assert.deepEqual(stepSummary('Bash', { command: 'cat .env' }, '/w'), { step: { tool: 'Bash', summary: '' }, file: null });
    assert.equal(stepSummary('Grep', { pattern: 'x'.repeat(500) }, '/w').step.summary.length, 120);
  });
});
