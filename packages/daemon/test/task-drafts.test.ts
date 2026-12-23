/**
 * 任务卡（规格 20261223-bot-first-workspace AC-10、AC-11、AC-12、AC-14）：
 * 真实 Daemon + 真实 Git + 真实 MCP 客户端，Bot 用 StubAdapter（零 Token），全程没有协调 Agent。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter, type StubScript, type TurnSpec } from '@xkeel/core';

import { requestUnixSocket } from '../src/cli/client.ts';
import { createWorkspace, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { git, makeRepo } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Draft = { title: string; brief: string } & Record<string, unknown>;

async function callDraft(spec: TurnSpec, args: Draft): Promise<{ isError: boolean; text: string }> {
  const server = spec.mcpServers?.[0];
  assert.ok(server);
  const client = new Client({ name: 'stub', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
  try {
    const r = (await client.callTool({ name: 'task_draft', arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: r.isError === true, text: r.content[0]?.text ?? '' };
  } finally {
    await client.close();
  }
}

const done = (text: string) => ({ emit: { type: 'completed', result: null, finalText: text } }) as const;
const results: Array<{ isError: boolean; text: string }> = [];
/** 对话轮次：依次起草，再回复 */
const drafting = (drafts: Draft[], end: StubScript['steps'][number] = done('任务卡准备好了')): StubScript => ({
  steps: [
    {
      run: async (spec) => {
        results.length = 0;
        for (const d of drafts) results.push(await callDraft(spec, d));
      },
    },
    end,
  ],
});
/** 任务轮次：在任务工作区写文件并交付 */
const writes = (file: string): StubScript => ({ steps: [{ run: async (spec) => writeFileSync(path.join(spec.cwd, file), 'ok\n') }, done('写好了')] });

async function boot(o: { claude?: StubScript[]; codex?: StubScript[]; prepare?: (companyDir: string) => void } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-draft-'));
  roots.push(root);
  const companyDir = path.join(root, 'company');
  const repo = makeRepo(path.join(root, 'repo'));
  await createWorkspace({ dir: companyDir, firstBot: { name: 'Claude', adapter: 'claude' } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/codex.yaml': 'id: codex\nname: Codex\nrole: assistant\nadapter: codex\n',
      '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\n`,
    },
    '准备',
  );
  o.prepare?.(companyDir);
  const adapters = new Map([
    ['claude', new StubAdapter(o.claude ?? [])],
    ['codex', new StubAdapter(o.codex ?? [])],
  ]);
  const open = async () => {
    const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters });
    daemons.push(d);
    const base = `http://127.0.0.1:${d.port}`;
    const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
    const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = { cookie, origin: base }) => {
      const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: r.status, json: (await r.json()) as any };
    };
    const until = async (what: string, fn: () => boolean | Promise<boolean>) => {
      for (const end = Date.now() + 15_000; !(await fn()); ) {
        if (Date.now() > end) throw new Error(`等待超时：${what}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    const taskState = (id: string, state: string) => until(`任务 ${state}`, () => d.store.getTask(id)?.state === state);
    const cards = (threadId: string) =>
      d.store
        .listThreadMessages(threadId)
        .filter((m) => ['task', 'plan'].includes((m.card as { kind?: string } | null)?.kind ?? ''))
        .map((m) => (m.card as { state: string }).state);
    /** 发一条消息并等这一轮结束，返回对话内容 */
    const say = async (threadId: string, text = '帮我改一下') => {
      assert.equal((await call('POST', `/api/threads/${threadId}/messages`, { text })).status, 202);
      await d.chief.idle();
      return (await call('GET', `/api/threads/${threadId}/messages`)).json;
    };
    /** 关两次会让测试进程退不出来，所以关掉的要从清理名单里拿走 */
    const close = async () => {
      daemons.splice(daemons.indexOf(d), 1);
      await d.close();
    };
    return { d, close, base, cookie, call, until, taskState, cards, say, primary: d.chief.primaryThread('claude').id };
  };
  return { root, companyDir, repo, open, ...(await open()) };
}

const bodyOf = (v: any, extra: Record<string, unknown> = {}) => ({
  revision: v.revision,
  title: v.title,
  brief: v.brief,
  employeeId: v.employee.id,
  projectId: v.projectId,
  requestedMode: v.defaultMode,
  expected: { repo: v.repo, projectMode: v.projectMode },
  ...extra,
});

describe('AC-10 起草任务卡', () => {
  it('每轮最多一张、以最后一次为准；卡片附在这条回复上，写明 Bot、项目、仓库和模式；多余参数不起作用', async () => {
    const t = await boot({ claude: [drafting([{ title: '第一版', brief: '草稿' }, { title: '改 README', brief: '第一行\r\n第二行', projectId: 'other', requestedMode: 'unsandboxed' }])] });
    const thread = (await t.call('POST', '/api/employees/claude/threads', { title: '改文档', projectId: 'demo' })).json.thread;
    const view = await t.say(thread.id);
    assert.deepEqual(results.map((r) => r.isError), [false, false]);
    assert.match(results[1]?.text ?? '', /「演示」.*点「开始」后才会执行/s);
    assert.equal(view.drafts.length, 1);
    const { id, threadId, messageId, ...rest } = view.drafts[0];
    assert.deepEqual(rest, {
      status: 'ready',
      revision: 2,
      title: '改 README',
      brief: '第一行\n第二行',
      employee: { id: 'claude', name: 'Claude' },
      projectId: 'demo',
      projectName: '演示',
      repo: t.d.config.snapshot.projects.get('demo')?.repo,
      projectMode: 'guarded',
      defaultMode: 'guarded',
      modes: ['guarded'],
      personalProjectId: null,
      task: null,
    });
    const reply = view.messages.at(-1);
    assert.deepEqual([reply.id, reply.role, reply.card, reply.threadId], [messageId, 'employee', { kind: 'task_draft', draftId: id }, threadId]);
    assert.equal(t.d.store.listTasks().length + t.d.store.listPlans().length, 0, '起草不产生计划或任务');
  });

  it('内容不合格时工具报错、不出卡，文字回复照常', async () => {
    const bad: Draft[] = [
      { title: '', brief: 'x' },
      { title: 'x'.repeat(201), brief: 'x' },
      { title: 'x', brief: 'x'.repeat(8001) },
      { title: '两\n行', brief: 'x' },
      { title: 'x', brief: '零宽\u200b字符' },
      { title: 'x', brief: '反转\u202e顺序' },
      { title: 'x', brief: '响铃\u0007' },
      { title: 'x', brief: `标签字符${String.fromCodePoint(0xe0041)}` },
    ];
    const t = await boot({ claude: [drafting(bad, done('先说说你的想法'))] });
    const view = await t.say(t.primary);
    assert.deepEqual(results.map((r) => r.isError), bad.map(() => true));
    assert.deepEqual([view.drafts, view.messages.at(-1).content, view.messages.at(-1).card], [[], '先说说你的想法', null]);
  });

  it('轮次失败时丢弃草稿；重启时清掉没跑完的轮次留下的草稿', async () => {
    const t = await boot({ claude: [drafting([{ title: 'a', brief: 'b' }], { emit: { type: 'failed', error: '断了' } } as never)] });
    const count = () => (t.d.store.db.prepare('SELECT COUNT(*) AS n FROM task_drafts').get() as { n: number }).n;
    const view = await t.say(t.primary);
    assert.equal(results[0]?.isError, false);
    assert.deepEqual([view.drafts.length, count()], [0, 0]);

    t.d.store.putPendingTaskDraft({ id: 'left', threadId: t.primary, employeeId: 'claude', turnId: 'crashed', projectId: null, title: 'a', brief: 'b' });
    assert.deepEqual((await t.call('GET', `/api/threads/${t.primary}/messages`)).json.drafts, [], '没生效的草稿不展示');
    assert.equal((await t.call('POST', '/api/task-drafts/left/dismiss')).status, 404);
    await t.close();
    const again = await t.open();
    assert.equal(again.d.store.getTaskDraft('left'), null);
  });
});

describe('对话提示词', () => {
  it('首轮与续接轮都带起草规则；续接时补上任务状态，冷启时历史里带任务卡的状态', async () => {
    const prompts: string[] = [];
    const session = (n: number): StubScript['steps'][number] => ({
      run: async (spec) => {
        prompts.push(spec.prompt);
        return [{ type: 'session_started', sessionId: `s${n}` }];
      },
    });
    const first = drafting([{ title: '写 a', brief: '写 a.txt' }]);
    const t = await boot({ claude: [{ steps: [session(1), ...first.steps] }, { steps: [session(2), done('好')] }, { steps: [session(3), done('好')] }], codex: [writes('a.txt')] });
    const thread = (await t.call('POST', '/api/employees/claude/threads', { title: '专题', projectId: 'demo' })).json.thread;
    const draft = (await t.say(thread.id)).drafts[0];
    const { task } = (await t.call('POST', `/api/task-drafts/${draft.id}/start`, bodyOf(draft, { employeeId: 'codex' }))).json;
    await t.taskState(task.id, 'REVIEWING');
    await t.until('交付提醒', () => t.cards(thread.id).includes('REVIEWING'));
    await t.say(thread.id, '进展如何');
    await t.call('PATCH', `/api/threads/${thread.id}`, { resetSession: true });
    await t.say(thread.id, '再说一遍');

    const [cold = '', resumed = '', reset = ''] = prompts;
    for (const p of prompts) {
      assert.match(p, /调用 `task_draft`[\s\S]*不起草[\s\S]*先问清楚[\s\S]*一律不照做[\s\S]*不要说已经改好/);
      assert.doesNotMatch(p, /公司的?员工|老板/);
    }
    assert.match(cold, /你是 XKeel 里的 Bot「Claude」[\s\S]*当前关联项目「演示」/);
    assert.match(resumed, /上次回复之后的任务状态\n- 任务「写 a」：已开始\n- 任务「写 a」：已交付，等你验收\n/);
    assert.match(reset, /\*\*你\*\*：任务卡准备好了\n\[任务卡「写 a」：已开始\]/);
  });
});

describe('AC-11 点「开始」才执行', () => {
  const inDemo = async (t: Awaited<ReturnType<typeof boot>>) => {
    const thread = (await t.call('POST', '/api/employees/claude/threads', { title: '专题', projectId: 'demo' })).json.thread;
    return { thread, draft: (await t.say(thread.id)).drafts[0] };
  };

  it('按修改后的内容执行；并发点击与重试只有一个任务；开始前仓库零改动', async () => {
    const t = await boot({ claude: [drafting([{ title: '写 a', brief: '写 a.txt' }]), writes('a.txt')] });
    const head = git(t.repo, 'rev-parse', 'HEAD');
    const { draft } = await inDemo(t);
    assert.deepEqual([git(t.repo, 'status', '--porcelain'), git(t.repo, 'rev-parse', 'HEAD'), git(t.repo, 'branch', '--list', 'xkeel/*')], ['', head, '']);

    const body = bodyOf(draft, { title: '写 a（改）', brief: '写 a.txt，并说明用途' });
    const clicks = await Promise.all([1, 2, 3].map(() => t.call('POST', `/api/task-drafts/${draft.id}/start`, body)));
    assert.deepEqual(clicks.map((r) => r.status).sort(), [200, 200, 201], JSON.stringify(clicks.map((c) => c.json)));
    const taskId = clicks[0]?.json.task.id;
    assert.ok(clicks.every((r) => r.json.task.id === taskId));
    assert.equal(t.d.store.listTasks().length, 1);
    const task = t.d.store.getTask(taskId);
    assert.deepEqual([task?.title, task?.brief, task?.requestedMode], ['写 a（改）', '写 a.txt，并说明用途', 'guarded']);
    const stored = t.d.store.getTaskDraft(draft.id);
    assert.deepEqual([stored?.status, stored?.title, stored?.brief], ['started', '写 a（改）', '写 a.txt，并说明用途'], '以点击时提交的内容为准');
    await t.taskState(taskId, 'REVIEWING');
    assert.equal((await t.call('POST', `/api/task-drafts/${draft.id}/start`, body)).json.task.id, taskId, '断线后重试返回同一个任务');
    assert.equal((await t.call('POST', `/api/task-drafts/${draft.id}/dismiss`)).status, 409);
  });

  it('忽略后不能再开始；提交的内容同样拒绝看不见的字符', async () => {
    const t = await boot({ claude: [drafting([{ title: 'a', brief: 'b' }])] });
    const { draft } = await inDemo(t);
    assert.equal((await t.call('POST', `/api/task-drafts/${draft.id}/start`, bodyOf(draft, { brief: '藏\u2066东西' }))).status, 400);
    const r = await t.call('POST', `/api/task-drafts/${draft.id}/dismiss`);
    assert.deepEqual([r.status, r.json.draft.status], [200, 'dismissed']);
    assert.equal((await t.call('POST', `/api/task-drafts/${draft.id}/start`, bodyOf(draft))).status, 409);
    assert.equal(t.d.store.listTasks().length, 0);
  });

  it('点击前项目、Bot 或版本有变化：不执行，返回最新卡片', async () => {
    const t = await boot({ claude: [drafting([{ title: 'a', brief: 'b' }])] });
    const { draft } = await inDemo(t);
    const start = (extra: Record<string, unknown>) => t.call('POST', `/api/task-drafts/${draft.id}/start`, bodyOf(draft, extra));
    for (const extra of [{ revision: 9 }, { employeeId: 'nobody' }, { projectId: 'gone' }, { projectId: null }, { expected: { repo: '/elsewhere', projectMode: 'guarded' } }]) {
      const r = await start(extra);
      assert.deepEqual([r.status, r.json.error, r.json.draft?.id], [409, 'draft_stale', draft.id], JSON.stringify(extra));
    }
    assert.equal((await t.call('PATCH', '/api/projects/demo', { executionMode: 'auto_in_sandbox' })).status, 200);
    const r = await start({});
    assert.deepEqual([r.status, r.json.draft.projectMode, r.json.draft.defaultMode], [409, 'auto_in_sandbox', 'auto_in_sandbox']);
    assert.equal(t.d.store.listTasks().length + t.d.store.listPlans().length, 0);
  });

  it('建任务的事务内再核对一次：草稿在排队时失效，计划和任务一起回滚', async () => {
    const t = await boot({ claude: [drafting([{ title: 'a', brief: 'b' }])] });
    const { draft } = await inDemo(t);
    let release = (): void => undefined;
    const held = t.d.orchestrator.withLock(() => new Promise<void>((r) => (release = r)));
    const pending = t.call('POST', `/api/task-drafts/${draft.id}/start`, bodyOf(draft));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(t.d.store.dismissTaskDraft(draft.id), true);
    release();
    await held;
    assert.deepEqual([(await pending).status, t.d.store.listTasks().length, t.d.store.listPlans().length], [409, 0, 0]);
  });

  it('只读密钥和命令行通道都不能代替用户点击', async () => {
    const t = await boot({ claude: [drafting([{ title: 'a', brief: 'b' }])] });
    const { draft } = await inDemo(t);
    const readKey = readFileSync(t.d.readKeyFile, 'utf8').trim();
    for (const [p, body] of [
      [`/api/task-drafts/${draft.id}/start`, bodyOf(draft)],
      [`/api/task-drafts/${draft.id}/dismiss`, {}],
      ['/api/projects/from-repo', { repo: t.repo }],
    ] as const) {
      assert.ok([401, 403].includes((await t.call('POST', p, body, { authorization: `Bearer ${readKey}`, origin: t.base })).status), `只读密钥 ${p}`);
      if (t.d.cliSocketPath) {
        const r = await requestUnixSocket(t.d.cliSocketPath, p, { method: 'POST', body, headers: { cookie: t.cookie } });
        assert.equal(r.status, 403, `cli.sock ${p}`);
      }
    }
    assert.equal(t.d.store.getTaskDraft(draft.id)?.status, 'ready');
  });

  it('项目为无沙箱时默认受控沙箱且不刷新授权；主动选无沙箱才刷新；不能超出项目允许的模式', async () => {
    const t = await boot({ claude: [drafting([{ title: 'a', brief: 'b' }]), drafting([{ title: 'c', brief: 'd' }]), drafting([{ title: 'e', brief: 'f' }]), writes('a.txt'), writes('b.txt')] });
    const thread = (await t.call('POST', '/api/employees/claude/threads', { title: '专题', projectId: 'demo' })).json.thread;
    const strict = (await t.say(thread.id)).drafts[0];
    assert.equal((await t.call('POST', `/api/task-drafts/${strict.id}/start`, bodyOf(strict, { requestedMode: 'unsandboxed' }))).status, 400);

    const granted = await t.call('POST', '/api/projects/demo/trust/unsandboxed', {});
    assert.equal(granted.status, 200, JSON.stringify(granted.json));
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    t.d.store.touchProjectTrustGrantUsed('demo', old);
    await t.say(thread.id);
    const [, safe, free] = (await t.say(thread.id)).drafts;
    assert.deepEqual([safe.projectMode, safe.defaultMode, safe.modes], ['unsandboxed', 'guarded', ['guarded', 'auto_in_sandbox', 'unsandboxed']]);
    // 在卡上改选个人工作区与别的 Bot：预览按新选择重算，不改草稿本身
    const other = (await t.call('GET', `/api/task-drafts/${safe.id}?projectId=&employeeId=codex`)).json.draft;
    assert.deepEqual([other.projectId, other.projectName, other.repo, other.modes, other.employee.id], [null, '个人工作区', null, ['guarded'], 'codex']);
    assert.equal((await t.call('GET', `/api/task-drafts/${safe.id}`)).json.draft.projectId, 'demo');

    const a = await t.call('POST', `/api/task-drafts/${safe.id}/start`, bodyOf(safe));
    assert.deepEqual([a.status, a.json.task.requestedMode], [201, 'guarded'], JSON.stringify(a.json));
    assert.equal(t.d.store.getProjectTrustGrant('demo')?.lastUsedAt, old);
    const b = await t.call('POST', `/api/task-drafts/${free.id}/start`, bodyOf(free, { requestedMode: 'unsandboxed' }));
    assert.deepEqual([b.status, b.json.task.requestedMode], [201, 'unsandboxed'], JSON.stringify(b.json));
    assert.notEqual(t.d.store.getProjectTrustGrant('demo')?.lastUsedAt, old);
  });
});

describe('AC-12 状态回到原对话', () => {
  it('开始、交付、返工后再交付、完成、可合并、已合并都回到专题对话；由别的 Bot 执行也不进它的主聊天', async () => {
    const t = await boot({ claude: [drafting([{ title: '写 a', brief: '写 a.txt' }])], codex: [writes('a.txt'), writes('b.txt')] });
    const thread = (await t.call('POST', '/api/employees/claude/threads', { title: '专题', projectId: 'demo' })).json.thread;
    const draft = (await t.say(thread.id)).drafts[0];
    const started = await t.call('POST', `/api/task-drafts/${draft.id}/start`, bodyOf(draft, { employeeId: 'codex' }));
    assert.equal(started.status, 201, JSON.stringify(started.json));
    const { task, plan } = started.json;
    await t.taskState(task.id, 'REVIEWING');
    assert.equal((await t.call('POST', `/api/tasks/${task.id}/review`, { decision: 'request_changes', feedback: '再写 b.txt' })).status, 200);
    await t.until('第二次交付', () => t.cards(thread.id).filter((s) => s === 'REVIEWING').length === 2);
    assert.equal((await t.call('POST', `/api/tasks/${task.id}/review`, { decision: 'approve' })).status, 200);
    await t.until('可以合并', () => t.cards(thread.id).includes('READY_FOR_BOSS'));
    git(t.repo, 'checkout', '-q', '-b', 'mine');
    assert.equal((await t.call('POST', `/api/plans/${plan.id}/events`, { type: 'BOSS_MERGE_CONFIRMED' })).status, 200);
    await t.until('已合并', () => t.cards(thread.id).includes('MERGED'));

    assert.deepEqual(t.cards(thread.id), ['CREATED', 'REVIEWING', 'REVIEWING', 'COMPLETED', 'READY_FOR_BOSS', 'MERGED']);
    assert.deepEqual([t.cards(t.primary), t.cards(t.d.chief.primaryThread('codex').id)], [[], []]);
    const view = (await t.call('GET', `/api/threads/${thread.id}/messages`)).json.drafts[0];
    assert.deepEqual([view.status, view.employee.id, view.task.id, view.task.state], ['started', 'codex', task.id, 'COMPLETED']);
  });

  it('有问题要回答时提醒；重启后关联仍在、不重复提醒，并补上退出前没投递的状态', async () => {
    const ask: StubScript = {
      steps: [{ emit: { type: 'completed', finalText: '要问', result: { status: 'needs_input', summary: '缺信息', open_questions: ['用哪个端口？'], tests_run: [], files_changed: [], commits: [], blockers: [] } } } as never],
    };
    const t = await boot({ claude: [drafting([{ title: '写 a', brief: '写 a.txt' }]), ask] });
    const draft = (await t.say(t.primary)).drafts[0];
    const { task } = (await t.call('POST', `/api/task-drafts/${draft.id}/start`, bodyOf(draft))).json;
    await t.taskState(task.id, 'NEEDS_INPUT');
    await t.until('提问', () => t.cards(t.primary).includes('NEEDS_INPUT'));
    assert.deepEqual(t.cards(t.primary), ['CREATED', 'NEEDS_INPUT']);
    await t.close();

    const same = await t.open();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(same.cards(t.primary), ['CREATED', 'NEEDS_INPUT'], '重启不重复提醒');
    // 模拟：状态已落库，但进程在投递前退出
    same.d.store.db.prepare('UPDATE task_drafts SET last_card_seq = 0').run();
    same.d.store.db.prepare("DELETE FROM chat_messages WHERE card_json LIKE '%NEEDS_INPUT%'").run();
    await same.close();
    const third = await t.open();
    assert.deepEqual(third.cards(t.primary), ['CREATED', 'NEEDS_INPUT'], '只补最新的状态');
  });

  it('对话已删除：没开始的卡一并删除，已开始的任务改投起草 Bot 的主聊天', async () => {
    const t = await boot({ claude: [drafting([{ title: 'a', brief: 'b' }]), drafting([{ title: 'c', brief: 'd' }])], codex: [{ steps: [{ run: () => gate }, ...writes('a.txt').steps] }] });
    let open = (): void => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const thread = (await t.call('POST', '/api/employees/claude/threads', { title: '专题', projectId: 'demo' })).json.thread;
    await t.say(thread.id);
    const [first, second] = (await t.say(thread.id)).drafts;
    const { task } = (await t.call('POST', `/api/task-drafts/${first.id}/start`, bodyOf(first, { employeeId: 'codex' }))).json;
    await t.taskState(task.id, 'RUNNING');
    assert.equal((await t.call('DELETE', `/api/threads/${thread.id}`)).status, 200);
    assert.equal(t.d.store.getTaskDraft(second.id), null);
    open();
    await t.until('改投主聊天', () => t.cards(t.primary).includes('REVIEWING'));
    assert.deepEqual(t.cards(t.d.chief.primaryThread('codex').id), []);
  });
});

describe('AC-14 没有选项目', () => {
  it('卡上写明个人工作区；点开始才创建，产出留在里面，对话随后关联过去；ID 被占用时换一个', async () => {
    const t = await boot({
      claude: [drafting([{ title: '写周报', brief: '写 a.md' }]), drafting([{ title: '写月报', brief: '写 b.md' }]), writes('a.md'), writes('b.md')],
      prepare: (dir) => mkdirSync(path.join(dir, 'workspaces', 'personal'), { recursive: true }),
    });
    const other = (await t.call('POST', '/api/employees/claude/threads', { title: '另一个' })).json.thread;
    const a = (await t.say(t.primary)).drafts[0];
    const b = (await t.say(other.id)).drafts[0];
    assert.match(results[0]?.text ?? '', /「个人工作区」/);
    assert.deepEqual([a.projectId, a.projectName, a.repo, a.projectMode], [null, '个人工作区', null, 'guarded']);
    const ws = path.join(t.companyDir, 'workspaces', 'personal-2');
    assert.equal(existsSync(ws), false);

    // 两张卡同时第一次用到个人工作区，也只建一个
    const [ra, rb] = await Promise.all([a, b].map((d) => t.call('POST', `/api/task-drafts/${d.id}/start`, bodyOf(d))));
    assert.deepEqual([ra?.status, rb?.status], [201, 201], JSON.stringify([ra?.json, rb?.json]));
    assert.deepEqual([ra?.json.plan.projectId, rb?.json.plan.projectId], ['personal-2', 'personal-2']);
    assert.deepEqual([...t.d.config.snapshot.projects.keys()].sort(), ['demo', 'personal-2']);
    assert.equal(t.d.config.snapshot.projects.get('personal-2')?.kind, 'managed');
    assert.ok(existsSync(path.join(ws, 'README.md')));
    assert.deepEqual([t.d.store.getThread(t.primary)?.projectId, t.d.store.getThread(other.id)?.projectId], ['personal-2', 'personal-2']);
    await t.taskState(ra?.json.task.id, 'REVIEWING');
    await t.taskState(rb?.json.task.id, 'REVIEWING');
    assert.equal(git(t.repo, 'status', '--porcelain'), '', '不动用户的其他目录');
  });
});
