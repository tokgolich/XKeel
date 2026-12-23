/**
 * Daemon HTTP API：鉴权分级、Host / Origin 防线、请求校验、FSM 驱动的真实数据流（SQLite 落盘）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';

import { AutomationScheduler } from '../src/runtime/automations.ts';
import { Sessions, SESSION_COOKIE } from '../src/auth/sessions.ts';
import { ChiefDesk } from '../src/company/chief.ts';
import { ProposalDesk } from '../src/company/proposals.ts';
import { ConfigStore } from '../src/config/company-config.ts';
import { Toolbox } from '../src/adapters/toolbox.ts';
import { Orchestrator } from '../src/runtime/orchestrator.ts';
import { makeCompany } from './helpers.ts';
import { Store } from '../src/db/store.ts';
import { Workflow } from '../src/domain/workflow.ts';
import { EventBus } from '../src/events/bus.ts';
import { createApp } from '../src/http/app.ts';

const PORT = 3737;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const READ_KEY = 'test-read-key-0123456789';
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-api-'));
after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function setup() {
  const bus = new EventBus();
  const store = new Store(path.join(root, `t${n++}.db`), bus);
  const sessions = new Sessions({ readKey: READ_KEY });
  const workflow = new Workflow(store);
  const dir = path.join(root, `c${n}`);
  const fixture = makeCompany(dir);
  const config = new ConfigStore(fixture.companyDir);
  // 本文件只测 HTTP 层：不接入任何适配器，主管唤醒去抖设为 1 分钟，测试期间不会真正启动主管轮次
  const orchestrator = new Orchestrator({
    store,
    workflow,
    config,
    adapters: new Map(),
    dataDir: dir,
    mcpUrl: () => `${ORIGIN}/mcp`,
    limits: { managerDebounceMs: 60_000 },
  });
  const proposals = new ProposalDesk({ store, config, orchestrator, dataDir: path.join(root, 'data') });
  const chief = new ChiefDesk({ store, bus, config, orchestrator, proposals, mcpUrl: () => `${ORIGIN}/mcp` });
  const automations = new AutomationScheduler({ store, bus, config, orchestrator, autoTick: false });
  const toolbox = new Toolbox({ adapters: new Map(), tools: [] });
  const app = createApp({ store, bus, sessions, workflow, orchestrator, config, chief, automations, toolbox, redetectTools: async () => ({ added: [], createdBotId: null }), initialized: false, port: PORT });
  const sid = sessions.consumeLoginNonce(sessions.issueLoginNonce()) as string;
  return { app, store, sessions, sid, orchestrator, chief };
}

type Ctx = ReturnType<typeof setup>;
let ctx: Ctx;
beforeEach(() => {
  ctx = setup();
});
afterEach(async () => {
  await ctx.chief.close();
  await ctx.orchestrator.close();
  ctx.store.close();
});

interface ReqOpts {
  method?: string;
  body?: unknown;
  as?: 'boss' | 'read' | 'none';
  host?: string;
  origin?: string | null;
}

async function call(p: string, o: ReqOpts = {}): Promise<{ status: number; json: any; res: Response }> {
  const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${PORT}` };
  const method = o.method ?? (o.body !== undefined ? 'POST' : 'GET');
  if (method !== 'GET' && o.origin !== null) headers.origin = o.origin ?? ORIGIN;
  if ((o.as ?? 'boss') === 'boss') headers.cookie = `${SESSION_COOKIE}=${ctx.sid}`;
  if (o.as === 'read') headers.authorization = `Bearer ${READ_KEY}`;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const res = await ctx.app.request(p, { method, headers, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}) });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, res };
}

describe('Host / Origin 防线', () => {
  it('非本机 Host 一律 403（防 DNS rebinding）', async () => {
    assert.equal((await call('/api/health', { host: 'evil.example:3737', as: 'none' })).status, 403);
    assert.equal((await call('/api/health', { host: `127.0.0.1:${PORT + 1}`, as: 'none' })).status, 403);
    assert.equal((await call('/api/health', { as: 'none' })).status, 200);
    assert.equal((await call('/api/health', { host: `localhost:${PORT}`, as: 'none' })).status, 200);
  });

  it('写操作缺少或伪造 Origin 一律 403（防 CSRF）', async () => {
    const body = { projectId: 'demo', title: 't', goal: 'g' };
    assert.equal((await call('/api/plans', { body, origin: null })).status, 403);
    assert.equal((await call('/api/plans', { body, origin: 'http://evil.example' })).status, 403);
    assert.equal((await call('/api/plans', { body })).status, 201);
  });
});

describe('鉴权分级（RFC §6.2-1）', () => {
  it('未鉴权：只能访问 health', async () => {
    assert.equal((await call('/api/plans', { as: 'none' })).status, 401);
    assert.equal((await call('/api/events', { as: 'none' })).status, 401);
  });

  it('只读密钥：能读，不能写（同用户员工读到密钥也无法批准任何东西）', async () => {
    assert.equal((await call('/api/plans', { as: 'read' })).status, 200);
    assert.equal((await call('/api/inbox', { as: 'read' })).status, 200);
    const w = await call('/api/plans', { as: 'read', body: { projectId: 'demo', title: 't', goal: 'g' } });
    assert.equal(w.status, 403);
    assert.equal(w.json.error, 'boss_session_required');
  });

  it('伪造或已撤销的会话 Cookie 无效', async () => {
    const forged = await ctx.app.request('/api/plans', { headers: { host: `127.0.0.1:${PORT}`, cookie: `${SESSION_COOKIE}=forged` } });
    assert.equal(forged.status, 401);
    ctx.sessions.revokeSession(ctx.sid);
    assert.equal((await call('/api/plans')).status, 401);
  });

  it('一次性登录链接：首次换取 HttpOnly + SameSite=Strict Cookie，再用即失效', async () => {
    const nonce = ctx.sessions.issueLoginNonce();
    const first = await call(`/auth/login?nonce=${nonce}`, { as: 'none' });
    assert.equal(first.status, 303);
    const cookie = first.res.headers.get('set-cookie') ?? '';
    assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.equal((await call(`/auth/login?nonce=${nonce}`, { as: 'none' })).status, 401);
  });

  it('登录链接过期后失效', () => {
    let t = 0;
    const s = new Sessions({ now: () => t });
    const nonce = s.issueLoginNonce();
    t = 11 * 60_000;
    assert.equal(s.consumeLoginNonce(nonce), null);
  });
});

describe('请求校验（Zod）', () => {
  it('缺字段、多余字段、非法 JSON 均 400', async () => {
    assert.equal((await call('/api/plans', { body: { projectId: 'demo', title: '', goal: 'g' } })).status, 400);
    assert.equal((await call('/api/plans', { body: { projectId: 'demo', title: 't', goal: 'g', admin: true } })).status, 400);
    const bad = await ctx.app.request('/api/plans', {
      method: 'POST',
      headers: { host: `127.0.0.1:${PORT}`, origin: ORIGIN, cookie: `${SESSION_COOKIE}=${ctx.sid}`, 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(bad.status, 400);
  });

  it('非 UUID 的 id 被拒绝（防路径注入）', async () => {
    assert.equal((await call('/api/plans/..%2F..%2Fetc', { as: 'read' })).status, 400);
  });

  it('老板接口不接受系统事件（如 PLAN_PROPOSED / VERIFY_PASSED 只能由内部服务产生）', async () => {
    const { json } = await call('/api/plans', { body: { projectId: 'demo', title: 't', goal: 'g' } });
    assert.equal((await call(`/api/plans/${json.plan.id}/events`, { body: { type: 'PLAN_PROPOSED' } })).status, 400);
  });
});

describe('FSM 驱动的真实数据流', () => {
  it('主管统筹：建计划 → 下达需求 → 非法转移 409 → 事件流完整落盘', async () => {
    const created = await call('/api/plans', { body: { projectId: 'demo', title: '登录页', goal: '做一个登录页' } });
    assert.equal(created.status, 201);
    const planId = created.json.plan.id;
    assert.equal(created.json.plan.state, 'CREATED');

    const r = await call(`/api/plans/${planId}/events`, { body: { type: 'BOSS_REQUEST' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.plan.state, 'PLANNING');
    assert.equal(r.json.plan.version, 1);

    const illegal = await call(`/api/plans/${planId}/events`, { body: { type: 'BOSS_MERGE_CONFIRMED' } });
    assert.equal(illegal.status, 409);
    assert.equal(illegal.json.error, 'illegal_transition');

    const events = ctx.store.listEvents(0).filter((e) => e.entityId === planId);
    assert.deepEqual(events.map((e) => e.type), ['plan.created', 'plan.transition']);
    const payload = events[1]?.payload as { rule: string; effects: string[] };
    assert.equal(payload.rule, 'plan.created.boss_request');
    assert.deepEqual(payload.effects, ['ACQUIRE_PLAN_LOCK_AND_WAKE_MANAGER']);
  });

  it('老板单兵直派：Plan 直接进入 EXECUTING，任务审核人为老板', async () => {
    const r = await call('/api/direct-dispatch', { body: { projectId: 'demo', title: '修错字', brief: '把 README 的错字修掉', employeeId: 'dev' } });
    assert.equal(r.status, 201);
    assert.equal(r.json.plan.state, 'EXECUTING');
    assert.equal(r.json.plan.ctx.reviewer, 'boss');
    assert.ok(r.json.plan.integrationPath, '副作用已执行：集成 Worktree 已创建');
    // 无依赖 → 已切出任务 Worktree 并入队；本测试没有接入适配器，所以停在 QUEUED 并提醒老板
    assert.equal(r.json.task.state, 'QUEUED');
    assert.equal(r.json.task.ctx.reviewer, 'boss');
    assert.ok(ctx.store.listEvents(0).some((e) => e.type === 'notify' && (e.payload as { kind: string }).kind === 'undispatchable'));

    const badEmp = await call('/api/direct-dispatch', { body: { projectId: 'demo', title: 't', brief: 'b', employeeId: 'ghost' } });
    assert.equal(badEmp.status, 400);
    const badProject = await call('/api/direct-dispatch', { body: { projectId: 'nope', title: 't', brief: 'b', employeeId: 'dev' } });
    assert.equal(badProject.status, 400);

    const detail = await call(`/api/plans/${r.json.plan.id}`, { as: 'read' });
    assert.equal(detail.json.tasks.length, 1);
  });

  it('任务依赖只能指向同一 Plan 的任务', async () => {
    const a = (await call('/api/plans', { body: { projectId: 'demo', title: 'a', goal: 'g' } })).json.plan.id;
    const b = (await call('/api/plans', { body: { projectId: 'demo', title: 'b', goal: 'g' } })).json.plan.id;
    const ta = (await call(`/api/plans/${a}/tasks`, { body: { title: 't', brief: 'b' } })).json.task.id;
    assert.equal((await call(`/api/plans/${b}/tasks`, { body: { title: 't', brief: 'b', dependsOn: [ta] } })).status, 404);
    assert.equal((await call(`/api/plans/${a}/tasks`, { body: { title: 't2', brief: 'b', dependsOn: [ta] } })).status, 201);
  });

  it('Boss Inbox 汇总待老板拍板的计划与任务', async () => {
    const plan = (await call('/api/plans', { body: { projectId: 'demo', title: 'p', goal: 'g' } })).json.plan.id;
    await call(`/api/plans/${plan}/events`, { body: { type: 'BOSS_REQUEST' } });
    // 内部服务产生的系统事件：主管提交计划
    new Workflow(ctx.store).applyPlanEvent(plan, { type: 'PLAN_PROPOSED' });
    const inbox = await call('/api/inbox', { as: 'read' });
    assert.deepEqual(inbox.json.plans.map((p: { id: string }) => p.id), [plan]);
  });

  it('BOSS_DIRECT_DISPATCH 只能走 /api/direct-dispatch', async () => {
    const plan = (await call('/api/plans', { body: { projectId: 'demo', title: 'p', goal: 'g' } })).json.plan.id;
    assert.equal((await call(`/api/plans/${plan}/events`, { body: { type: 'BOSS_DIRECT_DISPATCH' } })).status, 400);
  });

  it('公司配置只读视图', async () => {
    const r = await call('/api/company', { as: 'read' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.projects.map((p: { id: string }) => p.id), ['demo']);
    assert.deepEqual(r.json.employees.map((e: { id: string }) => e.id).sort(), ['dev', 'mgr']);
  });

  it('控制台首屏聚合 /api/overview：事件序号、访问级别、项目进行中计划数、花名册状态、收件箱计数', async () => {
    const plan = (await call('/api/plans', { body: { projectId: 'demo', title: 'p', goal: 'g' } })).json.plan.id;
    await call(`/api/plans/${plan}/events`, { body: { type: 'BOSS_REQUEST' } });
    new Workflow(ctx.store).applyPlanEvent(plan, { type: 'PLAN_PROPOSED' });
    const boss = await call('/api/overview');
    assert.equal(boss.status, 200);
    assert.equal(boss.json.access, 'boss');
    assert.equal(boss.json.seq, ctx.store.lastEventSeq());
    assert.ok(boss.json.seq > 0);
    assert.deepEqual(boss.json.projects.map((p: any) => [p.id, p.activePlans]), [['demo', 1]]);
    assert.deepEqual(boss.json.inboxCount, { approvals: 0, total: 1 });
    // 本测试没有接入适配器：员工一律离线
    assert.ok(boss.json.employees.every((e: any) => e.status === 'offline'));
    assert.equal((await call('/api/overview', { as: 'read' })).json.access, 'read');
    assert.equal((await call('/api/overview', { as: 'none' })).status, 401);
  });

  it('任务详情带 Daemon 疑点与该任务的事件流', async () => {
    const r = await call('/api/direct-dispatch', { body: { projectId: 'demo', title: '修错字', brief: 'b', employeeId: 'dev' } });
    const t = await call(`/api/tasks/${r.json.task.id}`, { as: 'read' });
    assert.equal(t.status, 200);
    assert.deepEqual(t.json.suspicions, []);
    assert.ok(t.json.events.length > 0);
    assert.ok(t.json.events.every((e: any) => e.entityType === 'task' && e.entityId === r.json.task.id));
    assert.ok(t.json.events.every((e: any, i: number, a: any[]) => i === 0 || a[i - 1].seq < e.seq), '按时间正序');
  });

  it('/mcp 只认主管轮次凭据：老板 Cookie、只读密钥、伪造凭据一律 401', async () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    assert.equal((await call('/mcp', { body, origin: null })).status, 401);
    assert.equal((await call('/mcp', { body, as: 'read', origin: null })).status, 401);
    // 带了跨站 Origin 的请求直接 403
    assert.equal((await call('/mcp', { body, origin: 'http://evil.example' })).status, 403);
  });

  it('乐观锁：基于旧版本的写入被拒绝，事务整体回滚', async () => {
    const plan = (await call('/api/plans', { body: { projectId: 'demo', title: 'p', goal: 'g' } })).json.plan;
    ctx.store.updatePlanState(plan.id, plan.version, 'PLANNING', plan.ctx);
    const before = ctx.store.listEvents(0).length;
    assert.throws(() => ctx.store.transaction(() => {
      ctx.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'x', payload: {} });
      ctx.store.updatePlanState(plan.id, plan.version, 'PLANNING', plan.ctx);
    }), /并发修改/);
    assert.equal(ctx.store.listEvents(0).length, before, '失败事务中的事件不得落盘');
  });
});
