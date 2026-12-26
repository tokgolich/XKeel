/**
 * 公司模型闭环（公司模型修订 §4、§5、§6、§8）：真实 Daemon + 真实 Git + 真实 MCP 客户端，总控 / 主管 / 员工用 StubAdapter（零 Token）。
 *
 * 老板发消息 → 总控轮次（只读 + 公司 MCP）→ 提交招聘 / 立项提议 → 老板在收件箱批准 → Daemon 写配置并自动提交、
 * 建托管工作区、开计划 → 总控以主管身份拆解 → 计划节点以卡片回到对话。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter, type StubScript, type StubStep, type TurnSpec } from '@xkeel/core';

import { evidenceSuspicions } from '../src/company/evidence.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import type { OrchestratorLimits } from '../src/runtime/orchestrator.ts';
import { git, makeRepo } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

async function withMcp<T>(spec: TurnSpec, fn: (c: Client) => Promise<T>): Promise<T> {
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

async function call(spec: TurnSpec, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any; text: string }> {
  return withMcp(spec, async (c) => {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    const text = r.content[0]?.text ?? '';
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* 纯文本错误 */
    }
    return { isError: Boolean(r.isError), data, text };
  });
}

const reply = (text: string): StubStep => ({ emit: { type: 'completed', result: null, finalText: text } });
const turn = (...steps: StubStep[]): StubScript => ({ steps });

async function boot(o: { chief?: StubScript[]; dev?: StubScript[]; limits?: Partial<OrchestratorLimits>; approvePlans?: boolean; automationClock?: () => number } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-company-'));
  roots.push(root);
  const companyDir = path.join(root, 'company');
  await createCompany({ dir: companyDir, name: '测试公司', mission: '验证公司闭环', chief: { name: '小总', adapter: 'stub-chief' } });
  if (o.approvePlans) {
    await writeCompanyFiles(companyDir, { '.xkeel/company.yaml': 'name: 测试公司\nmission: 验证公司闭环\nchief: chief\nautonomy:\n  approvePlans: true\n' }, '下放计划审批');
  }
  const chief = new StubAdapter(o.chief ?? []);
  const dev = new StubAdapter(o.dev ?? []);
  const d = await startDaemon({
    dataDir: path.join(root, 'data'),
    port: 0,
    companyDir,
    watchConfig: false,
    adapters: new Map([
      ['stub-chief', chief],
      ['stub-dev', dev],
    ]),
    limits: { managerDebounceMs: 10, ...o.limits },
    ...(o.automationClock ? { automationClock: o.automationClock } : {}),
  });
  daemons.push(d);
  const base = `http://127.0.0.1:${d.port}`;
  const login = await fetch(d.loginUrl, { redirect: 'manual' });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
  const send = async (method: string, p: string, body: unknown) => {
    const r = await fetch(base + p, { method, headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const post = (p: string, body: unknown) => send('POST', p, body);
  const put = (p: string, body: unknown) => send('PUT', p, body);
  const get = async (p: string) => (await fetch(base + p, { headers: { cookie } })).json() as Promise<any>;
  const waitFor = async (what: string, fn: () => Promise<boolean> | boolean, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const chat = async () => (await get('/api/chat')).messages as Array<{ role: string; content: string; card: any }>;
  return { d, chief, dev, companyDir, root, post, put, get, waitFor, chat };
}


const needsInput = (question: string): StubStep => ({
  emit: { type: 'completed', result: { status: 'needs_input', summary: '需要澄清', changed_files: [], verification_notes: '', open_questions: [question] }, finalText: '' },
});

describe('升级链与防编造（公司模型修订 §7）', () => {
  it('员工提问 → 主管查知识库带依据代答（无依据被拒）→ 答不了自动转老板 → 老板答复存入知识库 → 验收时 Daemon 列出疑点', async () => {
    let taskId = '';
    const chiefScripts: StubScript[] = [
      // m1：拆解
      turn({
        run: async (spec) => {
          const r = await call(spec, 'plan_propose', { summary: 's', tasks: [{ key: 'a', title: '写部署文档', brief: '写 DEPLOY.md', employee: 'dev' }] });
          assert.equal(r.isError, false, r.text);
          taskId = r.data.tasks[0].id;
        },
      }, reply('ok')),
      // m2：知识库能答
      turn({
        run: async (spec) => {
          assert.match(spec.prompt, /等你答复的员工问题[\s\S]*<untrusted_employee_output>[\s\S]*部署用哪个端口/);
          const inbox = await b.get('/api/inbox');
          assert.equal(inbox.tasks.some((t: any) => t.id === taskId), false, '升级前不打扰老板');
          const hits = await call(spec, 'kb_search', { query: '部署端口' });
          const id = hits.data[0]?.id as string;
          assert.match(id, /^kb:/, JSON.stringify(hits.data));
          assert.equal((await call(spec, 'task_answer', { task_id: taskId, answer: '用 8080', citations: ['kb:不存在'] })).isError, true, '引用不存在的依据被拒');
          assert.equal((await call(spec, 'task_answer', { task_id: taskId, answer: '用 8080', citations: [' '] })).isError, true, '空依据被拒');
          assert.equal((await call(spec, 'task_answer', { task_id: taskId, answer: '用 9090', citations: ['kb:20261201-other'] })).isError, true, '其他项目的知识不适用');
          assert.equal((await call(spec, 'kb_search', { query: '部署端口 9090' })).data.some((h: any) => h.id === 'kb:20261201-other'), false, '检索也按项目范围过滤');
          const ok = await call(spec, 'task_answer', { task_id: taskId, answer: '用 8080', citations: [id] });
          assert.equal(ok.isError, false, ok.text);
        },
      }, reply('已代答')),
      // m3：知识库答不了 → 什么都不做，本轮结束后 Daemon 升级给老板
      turn({ run: async (spec) => void assert.match(spec.prompt, /要不要开源/) }, reply('答不了')),
      // m4：验收：看到疑点后打回
      turn({
        run: async (spec) => {
          const r = await call(spec, 'task_inspect', { task_id: taskId });
          const sus = (r.data.suspicions as string[]).join('\n');
          assert.match(sus, /依据引用的文件不存在：docs\/missing\.md/);
          assert.match(sus, /任务工作区之外/);
          assert.doesNotMatch(sus, /官网|DEPLOY\.md|evidence 为空/, '存在的文件与链接不算疑点');
          const diff = await call(spec, 'task_diff', { task_id: taskId });
          const d = await call(spec, 'task_review_decision', { task_id: taskId, decision: 'approve', ...(diff.data.head ? { head: diff.data.head } : {}) });
          assert.equal(d.isError, false, d.text);
        },
      }, reply('看过了')),
      // m5：全部结束后的总结轮次
      turn(reply('总结')),
    ];
    const b = await boot({
      chief: chiefScripts,
      dev: [
        turn(needsInput('部署用哪个端口？')),
        turn({ run: async (spec) => void assert.match(spec.prompt, /主管代答（依据：kb:[^）]+）：用 8080/) }, needsInput('要不要开源？')),
        turn(
          { run: async (spec) => void (assert.match(spec.prompt, /老板：先不开源/), writeFileSync(path.join(spec.cwd, 'DEPLOY.md'), '8080\n')) },
          {
            emit: {
              type: 'completed',
              result: {
                status: 'completed',
                summary: '写好了',
                changed_files: ['DEPLOY.md'],
                verification_notes: '测试全部通过',
                open_questions: [],
                evidence: [
                  { claim: '端口 8080', source: 'DEPLOY.md:1' },
                  { claim: '有说明', source: 'docs/missing.md:3' },
                  { claim: '越界', source: '../../etc/passwd' },
                  { claim: '官网', source: 'https://example.invalid/x' },
                ],
              },
              finalText: '',
            },
          },
        ),
      ],
      limits: { maxManagerWakes: 20 },
    });
    // 员工 + 知识条目 + 项目
    await writeCompanyFiles(
      b.companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
        'knowledge/20261201-port.md': '---\nquestion: 部署端口用多少？\nscope: company\nsource: boss\ndate: 2026-12-01\n---\n\n部署端口统一用 8080。\n',
        'knowledge/20261201-other.md': '---\nquestion: 部署端口\nscope: project:other\nsource: boss\n---\n\n另一个项目用 9090。\n',
      },
      '准备',
    );
    b.d.config.reload();
    const desk = b.d.chief.proposalDesk;
    const prop = await desk.propose(
      'chief',
      'project',
      { project_id: 'web', name: '官网', verify_cmd: process.platform === 'win32' ? 'echo ok' : 'true', plan: { title: '部署文档', goal: '写部署文档' } },
      'r',
    );
    const planId = ((await desk.decide(prop.id, { decision: 'approve' })).result as any).planId as string;
    await b.waitFor('计划待批准', () => b.d.store.getPlan(planId)?.state === 'PLAN_PENDING');
    assert.equal((await b.post(`/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' })).status, 200);

    // 第二个问题：主管答不了 → 升级 → 进老板收件箱
    await b.waitFor('升级给老板', async () => (await b.get('/api/inbox')).tasks.some((t: any) => t.id === taskId));
    const t = b.d.store.getTask(taskId);
    assert.equal(t?.state, 'NEEDS_INPUT');
    assert.ok(t?.escalatedAt);
    assert.ok(b.d.store.listEvents(0, 100_000).some((e) => e.type === 'task.question_escalated' && e.entityId === taskId));

    const ans = await b.post(`/api/tasks/${taskId}/events`, { type: 'BOSS_ANSWERED', note: '先不开源' });
    assert.equal(ans.status, 200, JSON.stringify(ans.json));
    const saved = ans.json.knowledge.saved as string;
    assert.match(saved, /^knowledge\/\d{8}-task-[0-9a-f]{8}-[0-9a-f]{6}\.md$/);
    const kb = readFileSync(path.join(b.companyDir, saved), 'utf8');
    assert.match(kb, /question: 要不要开源？/);
    assert.match(kb, /scope: project:web/);
    assert.match(kb, /\n先不开源\n$/);
    assert.match(git(b.companyDir, 'log', '-1', '--format=%s'), /知识库/);

    await b.waitFor('计划完成待老板合并', () => b.d.store.getPlan(planId)?.state === 'READY_FOR_BOSS', 30_000).catch((e) => {
      if (process.env.DEBUG_EVENTS) for (const ev of b.d.store.listEvents(0, 100_000).slice(-40)) console.log('EV', ev.type, ev.entityType, JSON.stringify(ev.payload).slice(0, 300));
      throw e;
    });
    assert.equal(b.chief.remainingScripts, 0);
    assert.equal(b.dev.remainingScripts, 0);
    assert.deepEqual(
      b.d.store.listEvents(0, 100_000).filter((e) => e.type === 'task.manager_answered').map((e) => (e.payload as any).citations[0]),
      ['kb:20261201-port'],
    );
  });

  it('疑点核对：自述验证通过但实测失败；完成却没有依据', () => {
    assert.deepEqual(
      evidenceSuspicions({
        result: { status: 'completed', summary: 's', changed_files: [], verification_notes: 'All tests passed', open_questions: [] },
        worktreePath: null,
        verify: { passed: false },
      }),
      ['Bot 没有给出任何依据（evidence 为空）：没有依据的结论应打回', 'Bot 自述验证通过，但 Daemon 实测 verify_cmd 失败：自述与实测不符'],
    );
    assert.deepEqual(
      evidenceSuspicions({
        result: { status: 'needs_input', summary: 's', changed_files: [], verification_notes: '未运行测试', open_questions: ['q'] },
        worktreePath: null,
        verify: { passed: false },
      }),
      [],
    );
    for (const notes of ['测试未通过，原因见下', '有 2 个用例 failed', 'tests did not pass']) {
      assert.deepEqual(
        evidenceSuspicions({ result: { status: 'blocked', summary: 's', changed_files: [], verification_notes: notes, open_questions: [] }, worktreePath: null, verify: { passed: false } }),
        [],
        notes,
      );
    }
  });
});

describe('公司模型闭环', () => {
  it('对话 → 招聘 / 立项提议 → 老板批准 → 写配置并提交、建托管工作区、开计划 → 总控以主管身份拆解 → 卡片回到对话', async () => {
    let tools: string[] = [];
    const b = await boot({
      chief: [
        // 1) 总控对话轮次：查信息 + 提交两个提议
        turn(
          { emit: { type: 'session_started', sessionId: 'chief-s1' } },
          {
            run: async (spec) => {
              assert.equal(spec.mode, 'manager', '总控轮次物理只读');
              assert.match(spec.prompt, /不许编造/, '注入公司规矩');
              assert.match(spec.prompt, /公司章程/);
              assert.match(spec.prompt, /帮我做一份竞品调研/);
              tools = await withMcp(spec, async (c) => (await c.listTools()).tools.map((t) => t.name).sort());
              const roles = await call(spec, 'role_list');
              assert.ok(roles.data.some((r: any) => r.id === 'researcher'));
              const bad = await call(spec, 'propose_hire', { employee_id: 'chief', name: 'x', role: 'researcher', adapter: 'stub-dev', reason: 'x' });
              assert.equal(bad.isError, true, 'id 冲突在提议时就报错');
              const h = await call(spec, 'propose_hire', { employee_id: 'res1', name: '调研一号', role: 'researcher', adapter: 'stub-dev', reason: '需要一名调研员' });
              assert.equal(h.isError, false, h.text);
              const p = await call(spec, 'propose_project', {
                project_id: 'market',
                name: '竞品调研',
                workspace: 'managed',
                plan: { title: '第一轮竞品调研', goal: '整理 3 个同类产品的功能对比' },
                reason: '老板想要竞品调研',
              });
              assert.equal(p.isError, false, p.text);
              // 主管原语不在公司 MCP 里
              const mgr = await call(spec, 'plan_propose', { summary: 'x', tasks: [] }).catch((e: unknown) => ({ isError: true, text: String(e), data: null }));
              assert.equal(mgr.isError, true);
            },
          },
          reply('已提交招聘和立项两个提议，等你在收件箱批准。'),
        ),
        // 2) 计划开工后，总控以项目主管身份拆解（另一类轮次，凭据是主管 MCP）
        turn({
          run: async (spec) => {
            assert.match(spec.prompt, /项目「竞品调研」的主管/);
            assert.ok(spec.cwd.endsWith(path.join('workspaces', 'market')), '主管 cwd 是托管工作区');
            const r = await call(spec, 'plan_propose', {
              summary: '一人调研',
              tasks: [{ key: 'r1', title: '调研', brief: '整理功能对比表', employee: 'res1' }],
            });
            assert.equal(r.isError, false, r.text);
          },
        }, reply('已提交计划')),
      ],
    });

    const sent = await b.post('/api/chat', { text: '帮我做一份竞品调研' });
    assert.equal(sent.status, 202);
    await b.waitFor('总控回复', async () => (await b.chat()).some((m) => m.role === 'chief'));
    assert.deepEqual(tools, ['kb_search', 'plan_status', 'project_list', 'propose_hire', 'propose_project', 'role_list', 'roster_list']);
    const spec = b.chief.startedTurns[0] as TurnSpec;
    assert.equal(spec.cwd, b.companyDir);
    // 会话续接 id 存在总控主聊天线程上（v5 起不再用 kv），并记下所属工具
    const chiefThread = b.d.chief.chiefThread();
    assert.equal(chiefThread?.adapterSessionId, 'chief-s1');
    assert.equal(chiefThread?.sessionAdapter, 'stub-chief');
    assert.equal(b.d.store.getKv('chief_session:chief:stub-chief'), null);

    const inbox = await b.get('/api/inbox');
    assert.equal(inbox.proposals.length, 2);
    const hire = inbox.proposals.find((p: any) => p.kind === 'hire');
    const project = inbox.proposals.find((p: any) => p.kind === 'project');

    // 批准招聘（老板改模型）→ 员工 yaml 落盘并提交，立即生效
    const h = await b.post(`/api/proposals/${hire.id}/decision`, { decision: 'approve', overrides: { model: 'stub-model-x' } });
    assert.equal(h.status, 200, JSON.stringify(h.json));
    assert.equal(b.d.config.snapshot.employees.get('res1')?.model, 'stub-model-x');
    assert.match(git(b.companyDir, 'log', '-1', '--format=%s'), /添加 Bot「调研一号」/);
    assert.equal((await b.post(`/api/proposals/${hire.id}/decision`, { decision: 'approve' })).status, 409, '同一提议只能决定一次');

    // 批准立项 → 托管工作区 + 项目 yaml + 计划进入 PLANNING → 总控（主管）拆解 → PLAN_PENDING
    const pr = await b.post(`/api/proposals/${project.id}/decision`, { decision: 'approve' });
    assert.equal(pr.status, 200, JSON.stringify(pr.json));
    const ws = path.join(b.companyDir, 'workspaces', 'market');
    assert.equal(git(ws, 'log', '--format=%s'), '创建工作区「竞品调研」');
    assert.equal(b.d.config.snapshot.projects.get('market')?.manager, 'chief');
    assert.equal(git(b.companyDir, 'status', '--porcelain'), '');
    const planId = pr.json.proposal.result.planId as string;
    const approvedPlan = (await b.get(`/api/plans/${planId}`)).plan;
    assert.equal(approvedPlan.inputTrust, 'trusted_local', '老板在控制台批准提议创建的计划应标记为 trusted_local');
    await b.waitFor('计划待批准', async () => (await b.get(`/api/plans/${planId}`)).plan.state === 'PLAN_PENDING');
    await b.waitFor('计划卡片', async () => (await b.chat()).some((m) => m.card?.kind === 'plan' && m.card.state === 'PLAN_PENDING'));

    const msgs = await b.chat();
    assert.deepEqual(
      msgs.filter((m) => m.card?.kind === 'proposal').map((m) => m.card.status),
      ['pending', 'pending', 'approved', 'approved'],
    );
    assert.equal(msgs.filter((m) => m.role === 'boss').length, 1);
    assert.match(msgs.find((m) => m.role === 'chief')?.content ?? '', /等你在收件箱批准/);
  });

  it('轮次进行中老板连发的消息合并成下一轮；总控不会自己唤醒自己', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot({
      chief: [
        turn({ emit: { type: 'session_started', sessionId: 'c1' } }, { run: async () => void (await gate) }, reply('第一轮')),
        turn({ run: async (spec) => void assert.match(spec.prompt, /消息二[\s\S]*消息三/) }, reply('第二轮')),
      ],
    });
    await b.post('/api/chat', { text: '消息一' });
    await b.waitFor('第一轮开始', () => b.chief.startedTurns.length === 1);
    assert.equal((await b.get('/api/chat')).busy, true);
    await b.post('/api/chat', { text: '消息二' });
    await b.post('/api/chat', { text: '消息三' });
    release();
    await b.waitFor('两轮回复', async () => (await b.chat()).filter((m) => m.role === 'chief').length === 2);
    await b.d.chief.idle();
    assert.equal(b.chief.startedTurns.length, 2, '三条消息只触发两轮');
    assert.equal(b.chief.remainingScripts, 0);
    // 第二轮是续接会话：只带新消息
    assert.equal((b.chief.startedTurns[1] as TurnSpec).sessionId, 'c1');
    assert.doesNotMatch((b.chief.startedTurns[1] as TurnSpec).prompt, /消息一/);
  });

  it('新会话（上一轮失败后）带上最近对话做上下文，包括总控自己的回复', async () => {
    const b = await boot({
      chief: [
        turn({ emit: { type: 'usage', inputTokens: 12, outputTokens: 4, costUsd: 0.03 } }, reply('第一轮回复')),
        turn({ run: async (spec) => void assert.match(spec.prompt, /之前的对话[\s\S]*消息一[\s\S]*\*\*你\*\*：第一轮回复[\s\S]*老板的新消息[\s\S]*消息二/) }, reply('第二轮')),
      ],
    });
    await b.post('/api/chat', { text: '消息一' });
    await b.waitFor('第一轮回复', async () => (await b.chat()).some((m) => m.role === 'chief'));
    await b.post('/api/chat', { text: '消息二' });
    await b.waitFor('第二轮回复', async () => (await b.chat()).filter((m) => m.role === 'chief').length === 2);
    // 用量台账：总控轮次没有项目 / 计划归属
    const rows = b.d.store.db.prepare(`SELECT * FROM usage_stats WHERE kind = 'chief' ORDER BY started_at`).all() as any[];
    assert.deepEqual(
      rows.map((r) => [r.adapter, r.employee_id, r.project_id, r.plan_id, r.input_tokens, r.output_tokens, r.cost_usd, r.outcome]),
      [
        ['stub-chief', 'chief', null, null, 12, 4, 0.03, 'completed'],
        ['stub-chief', 'chief', null, null, 0, 0, null, 'completed'],
      ],
    );
  });

  it('总控超时：取消轮次、清掉会话、对话里如实告知；工具不可用时直接提示', async () => {
    const b = await boot({ chief: [turn({ emit: { type: 'session_started', sessionId: 's-x' } }, { hang: true })], limits: { turnTimeoutMs: 300 } });
    await b.post('/api/chat', { text: '在吗' });
    await b.waitFor('超时提示', async () => (await b.chat()).some((m) => m.role === 'system' && /超时/.test(m.content)));
    assert.equal(b.chief.cancelledTurns.length, 1);
    assert.equal(b.d.store.getKv('chief_session:chief:stub-chief'), null);
    assert.equal((b.d.store.db.prepare(`SELECT outcome FROM usage_stats WHERE kind = 'chief'`).get() as { outcome: string }).outcome, 'timeout');

    // 换成未接入的工具
    await writeCompanyFiles(b.companyDir, { '.xkeel/employees/chief.yaml': 'id: chief\nname: 小总\nrole: chief\nadapter: nothere\n' }, '换工具');
    b.d.config.reload();
    await b.post('/api/chat', { text: '还在吗' });
    await b.waitFor('不可用提示', async () => (await b.chat()).some((m) => m.role === 'system' && /nothere/.test(m.content)));
  });

  it('权限由挂载的工具决定：岗位去掉 propose_hire 后总控就没有这个工具；拒绝提议只记录', async () => {
    let tools: string[] = [];
    const b = await boot({
      chief: [
        turn({ run: async (spec) => void (tools = await withMcp(spec, async (c) => (await c.listTools()).tools.map((t) => t.name))) }, reply('ok')),
        turn(
          {
            run: async (spec) => {
              const r = await call(spec, 'propose_project', { project_id: 'x1', name: 'X', workspace: 'external', repo: path.join(b.root, 'nope'), reason: 'r' });
              assert.equal(r.isError, true, '不是 Git 仓库');
              git(b.root, 'init', '-q');
              const r2 = await call(spec, 'propose_project', { project_id: 'x2', name: 'X', workspace: 'external', repo: b.root, reason: 'r' });
              assert.equal(r2.isError, true, '是 Git 仓库，但包含运行态目录和公司目录');
              assert.match(r2.text, /包含 XKeel 运行态目录或工作区目录/);
              const ok = await call(spec, 'propose_project', { project_id: 'x3', name: 'X3', reason: '托管' });
              assert.equal(ok.isError, false, ok.text);
            },
          },
          reply('ok'),
        ),
      ],
    });
    const role = readFileSync(path.join(b.companyDir, '.xkeel', 'roles', 'chief.yaml'), 'utf8').replace(/\s+- propose_hire\n/, '\n');
    await writeCompanyFiles(b.companyDir, { '.xkeel/roles/chief.yaml': role }, '收回招聘权限');
    b.d.config.reload();
    await b.post('/api/chat', { text: '看看你能做什么' });
    await b.waitFor('回复', async () => (await b.chat()).some((m) => m.role === 'chief'));
    assert.equal(tools.includes('propose_hire'), false);
    assert.equal(tools.includes('propose_project'), true);

    await b.post('/api/chat', { text: '立个项' });
    await b.waitFor('提议', async () => (await b.get('/api/inbox')).proposals.length === 1);
    const p = (await b.get('/api/inbox')).proposals[0];
    const r = await b.post(`/api/proposals/${p.id}/decision`, { decision: 'reject', note: '先不做' });
    assert.equal(r.json.proposal.status, 'rejected');
    assert.equal(existsSync(path.join(b.companyDir, 'workspaces', 'x3')), false);
    assert.equal(b.d.config.snapshot.projects.has('x3'), false);

    // 批准时再校验一次：两份同 id 的招聘提议，先批的生效，后批的被拒且不覆盖
    const desk = b.d.chief.proposalDesk;
    const hireRole = 'researcher';
    const restore = readFileSync(path.join(b.companyDir, '.xkeel', 'roles', 'chief.yaml'), 'utf8').replace('permissions:\n', 'permissions:\n  - propose_hire\n');
    await writeCompanyFiles(b.companyDir, { '.xkeel/roles/chief.yaml': restore }, '恢复招聘权限');
    b.d.config.reload();
    const a1 = await desk.propose('chief', 'hire', { employee_id: 'dup', name: '甲', role: hireRole, adapter: 'stub-dev' }, 'r');
    const a2 = await desk.propose('chief', 'hire', { employee_id: 'dup', name: '乙', role: hireRole, adapter: 'stub-dev' }, 'r');
    await desk.decide(a1.id, { decision: 'approve' });
    await assert.rejects(desk.decide(a2.id, { decision: 'approve' }), /已被占用/);
    assert.equal(b.d.config.snapshot.employees.get('dup')?.name, '甲');
    assert.equal(b.d.store.getProposal(a2.id)?.status, 'pending', '执行失败的提议保持待处理');
  });

  it('老板下放计划审批（autonomy.approvePlans）：计划拆解后由 Daemon 代为批准并留痕', async () => {
    const b = await boot({
      approvePlans: true,
      chief: [
        turn({
          run: async (spec) =>
            void assert.equal((await call(spec, 'plan_propose', { summary: 's', tasks: [{ key: 'a', title: 't', brief: 'b', employee: 'chief' }] })).isError, false),
        }, reply('ok')),
      ],
    });
    writeFileSync(path.join(b.root, 'x'), '');
    const proj = await b.d.chief.proposalDesk.propose('chief', 'project', { project_id: 'p1', name: 'P1', plan: { title: 'T', goal: 'G' } }, 'r');
    const r = await b.d.chief.proposalDesk.decide(proj.id, { decision: 'approve' });
    const planId = (r.result as any).planId as string;
    await b.waitFor('自动批准', () => b.d.store.listEvents(0, 10_000).some((e) => e.type === 'plan.auto_approved' && e.entityId === planId));
    await b.waitFor('进入执行', () => b.d.store.getPlan(planId)?.state !== 'PLAN_PENDING');
    assert.ok((await b.chat()).some((m) => m.card?.autoApproved === true));
  });

  it('主管统筹的任务：总控主聊天里依次出现「已派出 → 已交付 → 已验收」卡片；Daemon 逐文件统计改动行数', async () => {
    const holder: { b?: Awaited<ReturnType<typeof boot>> } = {};
    const taskOf = () => holder.b?.d.store.listTasks().find((t) => t.employeeId === 'dev');
    const b = await boot({
      approvePlans: true,
      chief: [
        // 1) 主管拆解：一个任务派给 dev
        turn({
          run: async (spec) =>
            void assert.equal((await call(spec, 'plan_propose', { summary: 's', tasks: [{ key: 'a', title: '写说明', brief: '写 NOTE.md', employee: 'dev' }] })).isError, false),
        }, reply('已拆解')),
        // 2) 员工交付后主管被唤醒：验收通过
        turn({
          run: async (spec) => {
            const t = taskOf();
            assert.ok(t);
            const diff = await call(spec, 'task_diff', { task_id: t.id });
            const r = await call(spec, 'task_review_decision', { task_id: t.id, decision: 'approve', feedback: '可以', head: diff.data.head });
            assert.equal(r.isError, false, r.text);
          },
        }, reply('已验收')),
        // 之后计划收尾可能再唤醒主管
        turn(reply('收到')),
        turn(reply('收到')),
      ],
      dev: [
        turn(
          {
            run: async (spec) => {
              writeFileSync(path.join(spec.cwd, 'NOTE.md'), '第一行\n第二行\n第三行\n');
              writeFileSync(path.join(spec.cwd, 'logo.bin'), Buffer.from([0, 1, 2, 0, 255]));
              git(spec.cwd, 'add', '-A');
              git(spec.cwd, 'commit', '-qm', '写说明');
            },
          },
          { emit: { type: 'completed', result: { status: 'completed', summary: '写好了 NOTE.md', changed_files: ['NOTE.md', 'logo.bin'], verification_notes: '', open_questions: [] }, finalText: '' } },
        ),
      ],
    });
    holder.b = b;
    const hire = await b.d.chief.proposalDesk.propose('chief', 'hire', { employee_id: 'dev', name: '开发小王', role: 'developer', adapter: 'stub-dev' }, '需要开发');
    await b.d.chief.proposalDesk.decide(hire.id, { decision: 'approve' });
    const proj = await b.d.chief.proposalDesk.propose('chief', 'project', { project_id: 'p1', name: 'P1', plan: { title: 'T', goal: 'G' } }, 'r');
    await b.d.chief.proposalDesk.decide(proj.id, { decision: 'approve' });

    const dispatchCards = async () => (await b.chat()).filter((m) => m.card?.kind === 'dispatch');
    await b.waitFor('验收卡片', async () => (await dispatchCards()).some((m) => m.card.state === 'COMPLETED'));
    const cards = await dispatchCards();
    assert.deepEqual(
      cards.map((m) => [m.card.phase, m.card.state]),
      [
        ['dispatch', 'CREATED'],
        ['report', 'REVIEWING'],
        ['report', 'COMPLETED'],
      ],
    );
    const t = taskOf();
    assert.ok(t);
    assert.ok(cards.every((m) => m.card.taskId === t.id && m.card.employeeId === 'dev' && m.card.planId === t.planId));
    assert.equal(cards[0]?.content, '已派给 开发小王：「写说明」');
    assert.equal(cards[1]?.content, '开发小王 汇报「写说明」：已交付，等待验收');

    // Daemon 实测的逐文件行数：文本 3 行新增；二进制文件行数为 null；有补发的刷新事件
    assert.deepEqual(
      [...(t.diffFiles ?? [])].sort((x, y) => (x.path < y.path ? -1 : 1)),
      [
        { path: 'NOTE.md', added: 3, deleted: 0 },
        { path: 'logo.bin', added: null, deleted: null },
      ],
    );
    assert.ok(b.d.store.listEvents(0, 10_000).some((e) => e.type === 'task.diff_collected' && e.entityId === t.id));
    const api = await b.get(`/api/tasks/${t.id}`);
    assert.equal(api.task.diffFiles.length, 2);
  });

  it('老板直派的任务不在总控主聊天里重复插卡', async () => {
    const b = await boot({
      dev: [turn({ emit: { type: 'completed', result: { status: 'completed', summary: 'ok', changed_files: [], verification_notes: '', open_questions: [] }, finalText: '' } })],
    });
    const hire = await b.d.chief.proposalDesk.propose('chief', 'hire', { employee_id: 'dev', name: '开发小王', role: 'developer', adapter: 'stub-dev' }, '需要开发');
    await b.d.chief.proposalDesk.decide(hire.id, { decision: 'approve' });
    writeFileSync(path.join(b.root, 'x'), '');
    await writeCompanyFiles(b.companyDir, { '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(makeRepo(path.join(b.root, 'repo')))}\ntargetBranch: main\nmanager: chief\n` }, '加项目');
    assert.equal(b.d.config.reload(), true);
    const r = await b.post('/api/direct-dispatch', { projectId: 'demo', title: '直派', brief: 'b', employeeId: 'dev' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    await b.waitFor('交付', () => b.d.store.getTask(r.json.task.id)?.state === 'REVIEWING');
    assert.equal((await b.chat()).filter((m) => m.card?.kind === 'dispatch').length, 0);
  });
});

describe('结构化提问选项（docs/20261203-结构化提问选项设计.md）', () => {
  const PAY = {
    question: '新支付按钮怎么上线？',
    options: [
      { label: '放在开关后面', detail: '可随时关闭' },
      { label: '直接全量上线', detail: '最简单' },
    ],
    recommended: 0,
    why_recommended: '风险可控',
  };
  const ask = (open_questions: unknown[]): StubStep => ({
    emit: { type: 'completed', result: { status: 'needs_input', summary: '需要澄清', changed_files: [], verification_notes: '', open_questions } as any, finalText: '' },
  });
  const done: StubStep = { emit: { type: 'completed', result: { status: 'completed', summary: 'ok', changed_files: [], verification_notes: '', open_questions: [] }, finalText: '' } };

  it('老板直派：选项答复由服务端生成确定性文字注入员工；非法答复 400；每个问题各存一条知识', async () => {
    const b = await boot({
      dev: [
        turn(ask([PAY, '还要不要 iOS？'])),
        turn({
          run: async (spec) =>
            void assert.match(spec.prompt, /问题 1：新支付按钮怎么上线？\n老板选择：直接全量上线\n补充：赶时间\n\n问题 2：还要不要 iOS？\n老板答复：先不做\n\n其他说明：辛苦/),
        }, done),
      ],
    });
    await writeCompanyFiles(
      b.companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
        '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(makeRepo(path.join(b.root, 'repo')))}\ntargetBranch: main\nmanager: chief\n`,
      },
      '准备',
    );
    assert.equal(b.d.config.reload(), true);
    const r = await b.post('/api/direct-dispatch', { projectId: 'demo', title: '支付按钮', brief: 'b', employeeId: 'dev' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const taskId = r.json.task.id as string;
    await b.waitFor('员工提问', () => b.d.store.getTask(taskId)?.state === 'NEEDS_INPUT');
    // 左栏「按项目」视图的数据：进行中计划的任务，需要老板处理的与收件箱口径一致，stateSince 是进入当前状态的事件时间
    const ov = await b.get('/api/overview');
    const pt = ov.projectTasks.find((t: any) => t.id === taskId);
    const enteredAt = b.d.store.listEvents(0, 100_000).filter((e) => e.entityId === taskId && e.type === 'task.transition').at(-1)?.ts;
    assert.deepEqual(
      { ...pt, stateSince: pt.stateSince === enteredAt },
      { id: taskId, planId: r.json.task.planId, planTitle: '支付按钮', projectId: 'demo', title: '支付按钮', state: 'NEEDS_INPUT', employeeId: 'dev', employeeName: '开发', adapter: 'stub-dev', model: null, needsBoss: true, stateSince: true, automationId: null, resumeAfterAt: null, diffFilesCount: null, suspicionsCount: 0 },
    );

    const bad = async (answers: unknown) => (await b.post(`/api/tasks/${taskId}/events`, { type: 'BOSS_ANSWERED', answers })).status;
    assert.equal(await bad([{ index: 5, option: 0 }]), 400, '问题序号越界');
    assert.equal(await bad([{ index: 0, option: 9 }]), 400, '选项越界');
    assert.equal(await bad([{ index: 1, option: null }]), 400, '自己写却为空');
    assert.equal(await bad([]), 400, '空答复');
    assert.equal(b.d.store.getTask(taskId)?.state, 'NEEDS_INPUT', '非法答复不改变状态');

    const ans = await b.post(`/api/tasks/${taskId}/events`, {
      type: 'BOSS_ANSWERED',
      note: '辛苦',
      answers: [{ index: 0, option: 1, text: '赶时间' }, { index: 1, option: null, text: '先不做' }],
    });
    assert.equal(ans.status, 200, JSON.stringify(ans.json));
    const files = ans.json.knowledge.savedAll as string[];
    assert.equal(files.length, 2);
    const kb = files.map((f) => readFileSync(path.join(b.companyDir, f), 'utf8'));
    assert.match(kb[0] as string, /question: 新支付按钮怎么上线？/);
    assert.match(kb[0] as string, /1\. 放在开关后面：可随时关闭（Bot 推荐）/);
    assert.match(kb[0] as string, /用户选择：直接全量上线，没有采纳 Bot 推荐\n理由 \/ 补充：赶时间/);
    assert.match(kb[1] as string, /question: 还要不要 iOS？[\s\S]*用户答复：先不做/);
    assert.equal(git(b.companyDir, 'log', '-1', '--format=%s').includes('知识库'), true);
    await b.waitFor('交付', () => b.d.store.getTask(taskId)?.state === 'REVIEWING');
    assert.equal((await b.post(`/api/tasks/${taskId}/events`, { type: 'BOSS_ANSWERED', answers: [{ index: 0, option: 0 }] })).status, 409, '不在等待答复时拒绝');
    assert.equal(b.dev.remainingScripts, 0);
  });

  it('主管：Prompt 列出带编号的选项；task_answer 用 answers 选择（仍须依据）；ask_boss 带推荐项，老板一键选择', async () => {
    let taskId = '';
    const holder: { b?: Awaited<ReturnType<typeof boot>> } = {};
    const b = await boot({
      approvePlans: true,
      chief: [
        turn({
          run: async (spec) => {
            const r = await call(spec, 'plan_propose', { summary: 's', tasks: [{ key: 'a', title: '支付按钮', brief: 'b', employee: 'dev' }] });
            assert.equal(r.isError, false, r.text);
            taskId = r.data.tasks[0].id;
          },
        }, reply('ok')),
        turn({
          run: async (spec) => {
            assert.match(spec.prompt, /\[0\] 新支付按钮怎么上线？\n    \(0\) 放在开关后面：可随时关闭 ← 员工推荐\n    \(1\) 直接全量上线/);
            const id = (await call(spec, 'kb_search', { query: '上线 开关' })).data[0]?.id as string;
            assert.match(id ?? '', /^kb:/);
            assert.equal((await call(spec, 'task_answer', { task_id: taskId, answers: [{ index: 0, option: 0 }], citations: ['kb:不存在'] })).isError, true, '没有依据仍然不能代答');
            assert.equal((await call(spec, 'task_answer', { task_id: taskId, answers: [{ index: 0, option: 7 }], citations: [id] })).isError, true, '选项越界');
            assert.equal((await call(spec, 'task_answer', { task_id: taskId, citations: [id] })).isError, true, 'answer 与 answers 至少一个');
            const ok = await call(spec, 'task_answer', { task_id: taskId, answers: [{ index: 0, option: 0 }], citations: [id] });
            assert.equal(ok.isError, false, ok.text);
          },
        }, reply('已代答')),
        // 员工交付后：先问老板（推荐项越界被拒）
        turn({
          run: async (spec) => {
            assert.equal((await call(spec, 'ask_boss', { question: '下一步先做哪个？', options: ['官网', '小程序'], recommended: 5 })).isError, true);
            const r = await call(spec, 'ask_boss', { question: '下一步先做哪个？', options: ['官网', '小程序'], recommended: 1 });
            assert.equal(r.isError, false, r.text);
          },
        }, reply('等老板')),
        // 老板选了 → 主管看到确定性文字，验收
        turn({
          run: async (spec) => {
            assert.match(spec.prompt, /老板：问题 1：下一步先做哪个？\n老板选择：小程序（主管推荐）/);
            const t = holder.b?.d.store.getTask(taskId);
            const diff = await call(spec, 'task_diff', { task_id: taskId });
          const d = await call(spec, 'task_review_decision', { task_id: taskId, decision: 'approve', ...(diff.data.head ? { head: diff.data.head } : {}) });
            assert.equal(d.isError, false, `${d.text} ${t?.state}`);
          },
        }, reply('验收')),
        turn(reply('收尾')),
        turn(reply('收尾')),
      ],
      dev: [
        turn(ask([PAY])),
        turn({ run: async (spec) => void assert.match(spec.prompt, /主管代答（依据：kb:[^）]+）：问题 1：新支付按钮怎么上线？\n主管选择：放在开关后面（员工推荐）/) }, done),
      ],
      limits: { maxManagerWakes: 20 },
    });
    holder.b = b;
    await writeCompanyFiles(
      b.companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
        'knowledge/20261201-flag.md': '---\nquestion: 新功能怎么上线？\nscope: company\nsource: boss\n---\n\n新功能一律先放在开关后面上线。\n',
      },
      '准备',
    );
    assert.equal(b.d.config.reload(), true);
    const proj = await b.d.chief.proposalDesk.propose('chief', 'project', { project_id: 'pay', name: '支付', plan: { title: 'T', goal: 'G' } }, 'r');
    const planId = ((await b.d.chief.proposalDesk.decide(proj.id, { decision: 'approve' })).result as any).planId as string;
    await b.waitFor('主管提问', () => b.d.store.getPlan(planId)?.state === 'AWAITING_BOSS', 30_000);
    assert.deepEqual(b.d.store.getPlan(planId)?.bossQuestion, { question: '下一步先做哪个？', options: ['官网', '小程序'], recommended: 1 });
    assert.equal((await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_ANSWERED', answers: [{ index: 0, option: 2 }] })).status, 400);
    const r = await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_ANSWERED', answers: [{ index: 0, option: 1 }], saveToKb: true });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(readFileSync(path.join(b.companyDir, r.json.knowledge.saved), 'utf8'), /用户选择：小程序，与主控 Bot 推荐一致/);
    await b.waitFor('计划完成', () => b.d.store.getPlan(planId)?.state === 'READY_FOR_BOSS', 30_000);
    assert.equal(b.dev.remainingScripts, 0);
  });
});

describe('Diff 行级批注（docs/20261203-Diff行级批注设计.md）', () => {
  it('老板直派：看 diff → 带批注要求修改（过期 409 / 越界 400）→ 员工收到确定性清单 → 返工后历史标出已过时', async () => {
    const commitAll = (cwd: string, msg: string) => {
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', msg);
    };
    const finish: StubStep = { emit: { type: 'completed', result: { status: 'completed', summary: 'ok', changed_files: ['addr.ts'], verification_notes: '', open_questions: [] }, finalText: '' } };
    const b = await boot({
      dev: [
        turn({ run: async (spec) => (writeFileSync(path.join(spec.cwd, 'addr.ts'), 'export function check(a) {\n  if (isPoBox(a)) return true;\n  return valid(a);\n}\n'), commitAll(spec.cwd, 'v1')) }, finish),
        turn(
          {
            run: async (spec) => {
              assert.match(
                spec.prompt,
                /老板审核反馈（第 1 轮）：\n总体：校验不完整\n\n逐行批注（共 2 条，行号对应你上次提交 [0-9a-f]{7}）：\n1\. addr\.ts 第 2 行：\n   代码：  if \(isPoBox\(a\)\) return true;\n   批注：PO 信箱也要拒绝\n2\. addr\.ts 第 3 行：\n   代码：  return valid\(a\);\n   批注：这行保持/,
              );
              writeFileSync(path.join(spec.cwd, 'addr.ts'), 'export function check(a) {\n  if (isPoBox(a)) return false;\n  return valid(a);\n}\n');
              commitAll(spec.cwd, 'v2');
            },
          },
          finish,
        ),
      ],
    });
    await writeCompanyFiles(
      b.companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
        '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(makeRepo(path.join(b.root, 'repo')))}\ntargetBranch: main\nmanager: chief\n`,
      },
      '准备',
    );
    assert.equal(b.d.config.reload(), true);
    const r = await b.post('/api/direct-dispatch', { projectId: 'demo', title: '地址校验', brief: 'b', employeeId: 'dev' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const taskId = r.json.task.id as string;
    await b.waitFor('交付', () => b.d.store.getTask(taskId)?.state === 'REVIEWING');

    const diff = await b.get(`/api/tasks/${taskId}/diff`);
    assert.deepEqual(diff.files.map((f: any) => [f.path, f.added, f.deleted, f.binary]), [['addr.ts', 4, 0, false]]);
    const file = await b.get(`/api/tasks/${taskId}/diff?path=addr.ts`);
    assert.deepEqual(file.hunks[0].lines[1], { kind: 'add', old: null, new: 2, text: '  if (isPoBox(a)) return true;' });
    assert.equal((await b.get(`/api/tasks/${taskId}/diff?path=${encodeURIComponent('../etc/passwd')}`)).error, 'not_found', '不在 diff 里的路径一律 404');

    const comments = [
      { path: 'addr.ts', side: 'new', line: 2, body: 'PO 信箱也要拒绝' },
      { path: 'addr.ts', side: 'new', line: 3, body: '这行保持' },
    ];
    const review = (body: unknown) => b.post(`/api/tasks/${taskId}/review`, body);
    assert.equal((await review({ decision: 'request_changes', feedback: 'x', head: '0'.repeat(40), comments })).status, 409, '版本过期');
    assert.equal((await review({ decision: 'request_changes', feedback: 'x', comments })).status, 409, '缺少版本号');
    assert.equal((await review({ decision: 'request_changes', head: diff.head, comments: [{ path: 'addr.ts', side: 'new', line: 9, body: 'x' }] })).status, 400, '行号越界');
    assert.equal((await review({ decision: 'approve', head: diff.head, comments })).status, 400, '验收通过不能带批注');
    assert.equal(b.d.store.getTask(taskId)?.state, 'REVIEWING');

    const ok = await review({ decision: 'request_changes', feedback: '校验不完整', head: diff.head, comments });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    await b.waitFor('返工后再次交付', () => b.d.store.getTask(taskId)?.state === 'REVIEWING' && (b.d.store.getTask(taskId)?.ctx.reworkCount ?? 0) === 1);

    const hist = (await b.get(`/api/tasks/${taskId}/review-comments`)).rounds;
    assert.equal(hist.length, 1);
    assert.equal(hist[0].round, 1);
    assert.equal(hist[0].head, diff.head);
    assert.equal(hist[0].feedback, '校验不完整');
    assert.deepEqual(
      hist[0].comments.map((c: any) => [c.line, c.quote, c.outdated]),
      [
        [2, ['  if (isPoBox(a)) return true;'], true],
        [3, ['  return valid(a);'], false],
      ],
    );
    assert.equal(b.dev.remainingScripts, 0);
  });
});

describe('定时自动化（docs/20261203-定时自动化设计.md）', () => {
  it('新建（强制禁用、进公司 Git）→ 预览 → 试跑 → 任务带墙钟进入待验收、带「⏱」标记 → 验收通过 → 运行记为成功 → 启用后到点自动派单', async () => {
    const clock = { now: Date.parse('2026-12-07T00:30:00Z') }; // 上海周一 08:30
    const done = (summary: string): StubStep => ({ emit: { type: 'completed', result: { status: 'completed', summary, changed_files: ['reports/r.md'], verification_notes: '', open_questions: [] }, finalText: '' } });
    const write = (file: string): StubStep => ({
      run: async (spec) => {
        mkdirSync(path.join(spec.cwd, 'reports'), { recursive: true });
        writeFileSync(path.join(spec.cwd, 'reports', file), '# 日报\n');
        git(spec.cwd, 'add', '-A');
        git(spec.cwd, 'commit', '-qm', file);
      },
    });
    const b = await boot({ dev: [turn(write('a.md'), done('试跑日报')), turn(write('b.md'), done('定时日报'))], automationClock: () => clock.now });
    await writeCompanyFiles(
      b.companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
        '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(makeRepo(path.join(b.root, 'repo')))}\ntargetBranch: main\nmanager: chief\n`,
      },
      '准备',
    );
    assert.equal(b.d.config.reload(), true);
    const def = {
      name: '工作日日报',
      enabled: true,
      schedule: { preset: 'weekdays', at: '09:00', timezone: 'Asia/Shanghai' },
      action: { kind: 'dispatch', project: 'demo', employee: 'dev', title: '日报 {{date}}（{{weekday}}）', brief: '写日报到 reports/' },
      limits: { timeoutMinutes: 10 },
    };
    const preview = await b.post('/api/automations/preview', { ...def, id: 'daily' });
    assert.deepEqual(preview.json.nextRuns.slice(0, 2), ['2026-12-07T01:00:00.000Z', '2026-12-08T01:00:00.000Z']);
    assert.equal((await b.put('/api/automations/daily', { ...def, schedule: { cron: '*/10 * * * *' } })).status, 400, '间隔过短');
    const saved = (await b.put('/api/automations/daily', def)).json.automation;
    assert.equal(saved.config.enabled, false, '新建一律禁用');
    assert.match(git(b.companyDir, 'log', '-1', '--format=%s'), /自动化：新建「工作日日报」/);
    assert.match(readFileSync(path.join(b.companyDir, '.xkeel', 'automations', 'daily.yaml'), 'utf8'), /enabled: false/);

    // 试跑
    const run = await b.post('/api/automations/daily/run', {});
    assert.equal(run.status, 201, JSON.stringify(run.json));
    const taskId = run.json.run.taskId as string;
    assert.equal(b.d.store.getTask(taskId)?.title, '日报 2026-12-07（周一）');
    assert.equal(b.d.store.getTask(taskId)?.wallClockMs, 10 * 60_000);
    await b.waitFor('试跑交付', () => b.d.store.getTask(taskId)?.state === 'REVIEWING');
    assert.equal(b.dev.startedTurns[0]?.wallClockMs, 10 * 60_000, '员工轮次用自动化的墙钟');
    const ov = await b.get('/api/overview');
    assert.equal(ov.projectTasks.find((t: any) => t.id === taskId)?.automationId, 'daily');
    assert.deepEqual(ov.automations, { enabled: true, count: 1, tripped: 0 });
    assert.equal((await b.post(`/api/tasks/${taskId}/review`, { decision: 'approve' })).status, 200);
    await b.waitFor('验收后运行记为成功', async () => (await b.get('/api/automations/daily/runs')).runs[0]?.status === 'succeeded');

    // 启用 → 到点自动派单
    const en = await b.post('/api/automations/daily/enable', { enabled: true });
    assert.equal(en.status, 200, JSON.stringify(en.json));
    assert.match(git(b.companyDir, 'log', '-1', '--format=%s'), /自动化：启用「工作日日报」/);
    clock.now = Date.parse('2026-12-07T01:00:30Z');
    await b.d.automations.tick();
    const runs = (await b.get('/api/automations/daily/runs')).runs;
    assert.deepEqual(runs.map((r: any) => [r.trigger, r.status]), [
      ['schedule', 'started'],
      ['manual', 'succeeded'],
    ]);
    await b.waitFor('定时运行交付', () => b.d.store.getTask(runs[0].taskId)?.state === 'REVIEWING');
    const list = await b.get('/api/automations');
    assert.equal(list.automations[0].scheduleText, '工作日（周一至周五）09:00（Asia/Shanghai）');
    assert.equal(list.automations[0].lastRun.trigger, 'schedule');
    // 非法 id 与不存在的自动化
    assert.equal((await b.post('/api/automations/..%2Fx/run', {})).status, 400);
    assert.equal((await b.post('/api/automations/ghost/run', {})).status, 404);
    assert.equal(b.dev.remainingScripts, 0);
  });
});

describe('员工人设与工作记忆（docs/20261203-员工人设与记忆设计.md）', () => {
  it('老板写人设 / 记一条记忆 → 员工任务与总控对话的 Prompt 带上；来源由服务端生成；冲突 409、越权来源 400；历史与恢复', async () => {
    const PERSONA = '## 你的个人风格（老板写的；岗位职责、交付标准和公司规矩优先于这里）\n先写测试再改代码。';
    const b = await boot({
      dev: [
        turn(
          {
            run: async (spec) => {
              assert.ok(spec.prompt.includes(PERSONA), spec.prompt);
              assert.match(spec.prompt, /## 你的工作记忆[^\n]*\n- 提交信息用中文（\d{4}-\d{2}-\d{2}，手动记下）\n/);
              writeFileSync(path.join(spec.cwd, 'a.txt'), 'a\n');
            },
          },
          { emit: { type: 'completed', result: { status: 'completed', summary: 'ok', changed_files: ['a.txt'], verification_notes: '', open_questions: [] }, finalText: '' } },
        ),
      ],
      chief: [turn({ run: async (spec) => assert.match(spec.prompt, /## 你的工作记忆[^\n]*\n- 回答老板先给结论/) }, reply('好的'))],
    });
    await writeCompanyFiles(
      b.companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
        '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(makeRepo(path.join(b.root, 'repo')))}\ntargetBranch: main\nmanager: chief\n`,
      },
      '准备',
    );
    assert.equal(b.d.config.reload(), true);

    const empty = await b.get('/api/employees/dev/profile');
    assert.deepEqual([empty.persona.text, empty.persona.sha, empty.memory.limit], ['', null, 4000]);
    const saved = await b.put('/api/employees/dev/persona', { text: '先写测试再改代码。', baseSha: null });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(git(b.companyDir, 'log', '-1', '--format=%s'), '人设：修改 开发');
    assert.equal((await b.put('/api/employees/dev/persona', { text: 'x', baseSha: null })).status, 409, '基于旧版本保存');
    assert.equal((await b.put('/api/employees/dev/other', { text: 'x', baseSha: null })).status, 400);
    assert.equal((await b.put('/api/employees/ghost/persona', { text: 'x', baseSha: null })).status, 404);
    const m = await b.post('/api/employees/dev/memory/items', { text: '提交信息用中文', source: { kind: 'manual' } });
    assert.equal(m.status, 201, JSON.stringify(m.json));
    await b.post('/api/employees/chief/memory/items', { text: '回答老板先给结论', source: { kind: 'manual' } });

    // 员工任务带上人设与记忆
    const r = await b.post('/api/direct-dispatch', { projectId: 'demo', title: '小改动', brief: 'b', employeeId: 'dev' });
    const taskId = r.json.task.id as string;
    await b.waitFor('交付', () => b.d.store.getTask(taskId)?.state === 'REVIEWING');
    // 「记住」：审阅来源由服务端生成；别人的任务 → 400
    const rev = await b.post('/api/employees/dev/memory/items', { text: '改动前先跑测试', source: { kind: 'review', taskId } });
    assert.equal(rev.status, 201);
    assert.match(rev.json.entry, /审阅任务「小改动」时记下/);
    assert.equal((await b.post('/api/employees/chief/memory/items', { text: 'x', source: { kind: 'review', taskId } })).status, 400);
    assert.equal((await b.post('/api/employees/dev/memory/items', { text: 'x', source: { kind: 'manual', note: '伪造来源' } })).status, 400);

    // 总控对话带上总控自己的记忆；聊天来源只能是这位员工会话里的消息
    await b.post('/api/chat', { text: '你好' });
    await b.waitFor('总控回复', async () => (await b.chat()).some((m) => m.role === 'chief'));
    const chiefMsg = (await b.chat()).find((x) => x.role === 'chief') as any;
    assert.equal((await b.post('/api/employees/chief/memory/items', { text: '别太长', source: { kind: 'chat', messageId: chiefMsg.id } })).status, 201);
    assert.equal((await b.post('/api/employees/dev/memory/items', { text: 'x', source: { kind: 'chat', messageId: chiefMsg.id } })).status, 400);

    // 历史、查看旧版、恢复
    const prof = await b.get('/api/employees/dev/profile');
    assert.deepEqual(prof.memory.history.map((h: any) => h.message), ['记忆：dev +1 条（审阅任务「小改动」时记下）', '记忆：dev +1 条（手动记下）']);
    const first = prof.memory.history[1].sha;
    assert.match((await b.get(`/api/employees/dev/memory/versions/${first}`)).text, /^- 提交信息用中文/);
    const restored = await b.post('/api/employees/dev/memory/restore', { sha: first });
    assert.equal(restored.status, 200);
    assert.doesNotMatch(restored.json.memory.text, /改动前先跑测试/);
    assert.equal((await b.post('/api/employees/dev/memory/restore', { sha: 'f'.repeat(40) })).status, 404);
    assert.ok(b.d.store.listEvents(0, 100_000).some((e) => e.type === 'profile.updated'));
    assert.equal(b.dev.remainingScripts, 0);
  });
});

