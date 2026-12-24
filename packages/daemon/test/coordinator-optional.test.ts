/**
 * 没有主控 Bot 也能用（规格 20261223-bot-first-workspace AC-6 ~ AC-9）：
 * 直派、过夜、自动化、验收、合并全部可用；需要拆解的计划在创建前就拒绝；主控 Bot 可启停；老工作区原样。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { StubAdapter, type AgentRuntimeAdapter, type StubScript } from '@xkeel/core';

import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { git, makeCompany, makeRepo } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const writes = (file: string): StubScript => ({
  steps: [{ run: async (spec) => writeFileSync(path.join(spec.cwd, file), 'ok\n') }, { emit: { type: 'completed', finalText: '完成', result: null } }],
}) as StubScript;

async function boot(o: { scripts?: StubScript[]; prepare?: (companyDir: string, root: string) => Promise<unknown> } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-coord-'));
  roots.push(root);
  const companyDir = path.join(root, 'company');
  const repo = makeRepo(path.join(root, 'repo'));
  await o.prepare?.(companyDir, root);
  const claude = new StubAdapter(o.scripts ?? []);
  const adapters = new Map<string, AgentRuntimeAdapter>([['claude', claude], ['codex', new StubAdapter([])]]);
  const open = async () => {
    const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters, limits: { managerDebounceMs: 60_000 } });
    daemons.push(d);
    const base = `http://127.0.0.1:${d.port}`;
    const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
    const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = { cookie, origin: base }) => {
      const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: r.status, json: (await r.json()) as any };
    };
    return { d, call };
  };
  const first = await open();
  const waitTask = async (id: string, state: string) => {
    for (const end = Date.now() + 15_000; ; ) {
      const t = (await first.call('GET', `/api/tasks/${id}`)).json.task;
      if (t.state === state) return;
      if (Date.now() > end) throw new Error(`等待 ${state} 超时，当前 ${t.state}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { root, companyDir, repo, open, waitTask, ...first };
}

const project = (repo: string) => ({ id: 'demo', name: '演示', kind: 'external', repo, targetBranch: 'main' });

describe('AC-6 没有主控 Bot', () => {
  it('建项目 → 直派 → 验收 → 合并，全程可用；概览与只读接口的主管为 null', async () => {
    const t = await boot({ scripts: [writes('a.txt'), writes('b.txt')] });
    const created = await t.call('POST', '/api/projects', project(t.repo));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.project.manager, null);
    const o = (await t.call('GET', '/api/overview')).json;
    assert.deepEqual([o.chief, o.company.chief, o.projects[0].manager], [null, null, null]);

    // 改项目配置不会写坏主管字段
    assert.equal((await t.call('PATCH', '/api/projects/demo', { name: '改名' })).status, 200);
    assert.doesNotMatch(readFileSync(path.join(t.companyDir, '.xkeel/projects/demo.yaml'), 'utf8'), /manager/);

    const run = await t.call('POST', '/api/direct-dispatch', { projectId: 'demo', title: '写 a', brief: '写 a.txt', employeeId: 'claude' });
    assert.ok(run.status < 300, JSON.stringify(run.json));
    await t.waitTask(run.json.task.id, 'REVIEWING');
    const review = await t.call('POST', `/api/tasks/${run.json.task.id}/review`, { decision: 'approve' });
    assert.equal(review.status, 200, JSON.stringify(review.json));
    await t.waitTask(run.json.task.id, 'COMPLETED');
    git(t.repo, 'checkout', '-q', '-b', 'mine'); // 主分支没有被检出时才由 XKeel 快进
    const merged = await t.call('POST', `/api/plans/${run.json.plan.id}/events`, { type: 'BOSS_MERGE_CONFIRMED' });
    assert.equal(merged.status, 200, JSON.stringify(merged.json));
    assert.ok(git(t.repo, 'ls-tree', '--name-only', 'main').includes('a.txt'));

    const night = await t.call('POST', '/api/direct-dispatch', { projectId: 'demo', title: '过夜', brief: '写 b.txt', employeeId: 'claude', overnight: { enabled: true } });
    assert.equal(night.json.plan.overnightEnabled, true);
    await t.waitTask(night.json.task.id, 'REVIEWING');
  });

  it('定时自动化可保存并试跑', async () => {
    const t = await boot({ scripts: [writes('a.txt')] });
    await t.call('POST', '/api/projects', project(t.repo));
    await t.d.automations.save('daily', {
      name: '日报',
      schedule: { preset: 'daily', at: '09:00', timezone: 'Asia/Shanghai' },
      action: { kind: 'dispatch', project: 'demo', employee: 'claude', title: '日报', brief: '汇总' },
    });
    const r = await t.call('POST', '/api/automations/daily/run', {});
    assert.ok(r.status < 300, JSON.stringify(r.json));
    const task = t.d.store.listTasks()[0];
    assert.ok(task);
    await t.waitTask(task.id, 'REVIEWING');
  });

  it('需要拆解的计划：两个入口都在开始前拒绝，不留下卡住的计划', async () => {
    const t = await boot();
    await t.call('POST', '/api/projects', project(t.repo));
    const plan = await t.call('POST', '/api/plans', { projectId: 'demo', title: '大活', goal: '拆解' });
    assert.deepEqual([plan.status, plan.json.error], [409, 'coordinator_required']);
    assert.equal(t.d.store.listPlans().length, 0);
    const legacy = await t.d.orchestrator.createPlan({ projectId: 'demo', title: '遗留草稿', goal: 'x' });
    const ev = await t.call('POST', `/api/plans/${legacy.id}/events`, { type: 'BOSS_REQUEST' });
    assert.deepEqual([ev.status, ev.json.error], [409, 'coordinator_required']);
    assert.equal(t.d.store.getPlan(legacy.id)?.state, legacy.state);
  });
});

describe('AC-7 启用与停用主控 Bot', () => {
  it('停用前用的是旧默认名「协调 Agent」：再启用时换成「主控 Bot」', async () => {
    const t = await boot({});
    await t.call('POST', '/api/coordinator', { adapter: 'codex', name: '协调 Agent' });
    assert.equal((await t.call('DELETE', '/api/coordinator')).status, 200);
    assert.equal((await t.call('POST', '/api/coordinator', { adapter: 'codex' })).json.coordinator.name, '主控 Bot');
  });

  it('启用后可建计划；有未结束计划时拒绝停用并列出；停用后其他 Bot、项目、对话不受影响；再次启用恢复原 Bot', async () => {
    const t = await boot();
    await t.call('POST', '/api/projects', project(t.repo));
    assert.equal((await t.call('POST', '/api/coordinator', { adapter: 'kimi' })).status, 400, '不可用的工具');
    const on = await t.call('POST', '/api/coordinator', { adapter: 'codex', name: '小协' });
    assert.equal(on.status, 201, JSON.stringify(on.json));
    const id = on.json.coordinator.id;
    assert.equal((await t.call('POST', '/api/coordinator', { adapter: 'codex' })).status, 409);
    assert.equal(t.d.config.snapshot.projects.get('demo')?.manager, id, '已有项目自动由它负责');
    const thread = t.d.chief.primaryThread(id).id;
    t.d.store.addThreadMessage({ threadId: thread, role: 'boss', content: '记住这句话' });

    const archived = await t.call('PATCH', `/api/employees/${id}`, { archived: true });
    assert.equal(archived.status, 400);
    assert.match(archived.json.message, /请先停用主控 Bot/);

    const plan = await t.call('POST', '/api/plans', { projectId: 'demo', title: '大活', goal: '拆解' });
    assert.equal(plan.status, 201);
    assert.equal((await t.call('POST', `/api/plans/${plan.json.plan.id}/events`, { type: 'BOSS_REQUEST' })).status, 200);
    const busy = await t.call('DELETE', '/api/coordinator');
    assert.deepEqual([busy.status, busy.json.error, busy.json.plans.map((p: any) => p.title)], [409, 'coordinator_busy', ['大活']]);
    assert.match(busy.json.message, /计划「大活」/);
    const planning = t.d.store.getPlan(plan.json.plan.id)!;
    t.d.store.updatePlanState(planning.id, planning.version, 'FAILED', planning.ctx); // 模拟主管拆解失败后计划结束

    // 项目里写死了主管也要一并清掉，否则配置会失效
    await writeCompanyFiles(t.companyDir, { '.xkeel/projects/demo.yaml': `${readFileSync(path.join(t.companyDir, '.xkeel/projects/demo.yaml'), 'utf8')}manager: ${id}\n` }, 'x');
    t.d.config.reload();
    const off = await t.call('DELETE', '/api/coordinator');
    assert.equal(off.status, 200, JSON.stringify(off.json));
    const snap = t.d.config.snapshot;
    assert.equal(snap.company.chief, undefined);
    assert.equal(snap.projects.get('demo')?.manager, null);
    assert.equal(snap.employees.get(id)?.archived, true);
    assert.equal(Boolean(snap.employees.get('claude')?.archived), false);
    assert.equal((await t.call('DELETE', '/api/coordinator')).status, 409);
    assert.equal((await t.call('PATCH', `/api/employees/${id}`, { archived: false })).status, 404, '只能走启用入口恢复');

    const back = await t.call('POST', '/api/coordinator', { adapter: 'claude' });
    assert.deepEqual([back.json.coordinator.id, back.json.coordinator.name], [id, '小协']);
    assert.equal(t.d.chief.primaryThread(id).id, thread, '对话记录恢复');
    assert.ok(t.d.store.listThreadMessages(thread, 0).some((m) => m.content === '记住这句话'));
    daemons.splice(daemons.indexOf(t.d), 1);
    await t.d.close();
    const again = await t.open();
    assert.equal(again.d.config.snapshot.company.chief, id);
  });

  it('没有 roles/ 的老式配置也能启用，且不会擅自补岗位文件', async () => {
    const t = await boot({
      prepare: async (_c, root) => {
        makeCompany(root, { repo: path.join(root, 'repo'), managerAdapter: 'claude', employees: [{ id: 'dev', adapter: 'claude' }] });
      },
    });
    assert.equal((await t.call('POST', '/api/coordinator', { adapter: 'claude' })).status, 201);
    assert.equal(t.d.config.snapshot.roles.size, 0);
  });
});

describe('AC-8 添加 Bot', () => {
  it('只填工具和名字；id 自动分配且不冲突；并发添加也不互相覆盖', async () => {
    const t = await boot();
    const made = await Promise.all(['甲', '乙', '丙'].map((name) => t.call('POST', '/api/employees', { name, adapter: 'claude' })));
    assert.deepEqual(made.map((r) => r.status), [201, 201, 201]);
    assert.deepEqual(made.map((r) => r.json.employeeId).sort(), ['claude-2', 'claude-3', 'claude-4']);
    assert.ok(made.every((r) => r.json.role === 'assistant'));
    assert.equal(t.d.config.snapshot.employees.size, 4);
    assert.equal((await t.call('POST', '/api/employees', { name: '', adapter: 'claude' })).status, 400);
    assert.equal((await t.call('POST', '/api/employees', { name: 'x', adapter: 'claude', role: 'ghost' })).status, 400);
  });

  it('老工作区没有通用岗位时一并补上，其余岗位不动', async () => {
    const t = await boot({ prepare: (dir) => createCompany({ dir, name: '老公司', mission: '老使命', chief: { name: '小总', adapter: 'claude' } }) });
    const before = [...t.d.config.snapshot.roles.keys()];
    assert.equal(before.includes('assistant'), false);
    const r = await t.call('POST', '/api/employees', { name: '帮手', adapter: 'codex' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual([...t.d.config.snapshot.roles.keys()].filter((k) => k !== 'assistant').sort(), before.sort());
    assert.equal(git(t.companyDir, 'status', '--porcelain'), '');
  });
});

describe('AC-9 老工作区兼容', () => {
  it('设有总控的工作区：启动前后配置文件逐字节不变，不新增 Bot、不新增提交', async () => {
    let before = '';
    let head = '';
    const t = await boot({
      prepare: async (dir) => {
        await createCompany({ dir, name: '老公司', mission: '老使命', chief: { name: '小总', adapter: 'claude' } });
        before = git(dir, 'ls-files', '-s');
        head = git(dir, 'rev-parse', 'HEAD');
      },
    });
    assert.deepEqual([git(t.companyDir, 'ls-files', '-s'), git(t.companyDir, 'rev-parse', 'HEAD'), git(t.companyDir, 'status', '--porcelain')], [before, head, '']);
    const o = (await t.call('GET', '/api/overview')).json;
    assert.deepEqual([o.company.name, o.chief.name, o.employees.length], ['老公司', '小总', 1]);
    assert.equal((await t.call('GET', '/api/setup')).json.initialized, false);
    const p = await t.call('POST', '/api/projects', project(t.repo));
    assert.equal(p.json.project.manager, 'chief');
    assert.equal((await t.call('POST', '/api/plans', { projectId: 'demo', title: '计划', goal: 'x' })).status, 201);
  });
});
