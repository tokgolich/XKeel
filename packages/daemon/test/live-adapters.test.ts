/**
 * 真实适配器全链路（会消耗真实额度，默认跳过）：
 *   XKEEL_LIVE_ADAPTERS=claude,agy,codex npm test -w @xkeel/daemon -- --test-name-pattern=真实
 *
 * 主管和员工都用真实工具：主管经 MCP 拆解 → 老板批准 → 员工在 Worktree 中交付 → 主管验收 → 汇总 → 老板合并。
 * 结束时打印本次消耗（Claude 给出折算美元，agy / codex 只给 Token 数），并打印原始事件日志里的沙箱拒绝行（排查沙箱噪音）。
 * XKEEL_LIVE_KEEP_RAW=<目录>：把本次原始事件日志（已脱敏）复制到该目录，便于逐条排查。
 */
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { detectAdapters, type ManagedAdapter } from '../src/adapters/registry.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { RawLog } from '../src/runtime/raw-log.ts';
import { git, makeCompany } from './helpers.ts';

const LIVE = (process.env.XKEEL_LIVE_ADAPTERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups) await c().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** 原始事件日志里的沙箱拒绝提示（去重，最多 20 条）；设置了 XKEEL_LIVE_KEEP_RAW 时顺带复制日志 */
function sandboxNoise(runsDir: string): string[] {
  const keep = process.env.XKEEL_LIVE_KEEP_RAW;
  if (keep && existsSync(runsDir)) cpSync(runsDir, path.join(keep, path.basename(path.dirname(path.dirname(runsDir)))), { recursive: true });
  const hits = new Set<string>();
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else for (const m of readFileSync(p, 'utf8').matchAll(/.{0,120}(?:operation not permitted|packed-refs\.lock).{0,80}/gi)) hits.add(m[0]);
    }
  };
  walk(runsDir);
  return [...hits].slice(0, 20);
}

describe('真实适配器全链路（XKEEL_LIVE_ADAPTERS）', () => {
  for (const key of ['claude', 'agy', 'codex']) {
    it(`${key}：主管拆解 → 员工交付 → 主管验收 → 老板合并`, { skip: !LIVE.includes(key) && `未设置 XKEEL_LIVE_ADAPTERS=${key}`, timeout: 20 * 60_000 }, async () => {
      const root = mkdtempSync(path.join(tmpdir(), `xkeel-live-${key}-`));
      roots.push(root);
      const sandboxOff = process.env.XKEEL_AGENT_SANDBOX === 'off';
      const { adapters, tools, sandboxed } = await detectAdapters({
        approvalWaitMs: 60_000,
        only: [key],
        osSandbox: sandboxOff ? null : { protectDirs: [path.join(root, 'data')] },
        rawLog: new RawLog({ dataDir: path.join(root, 'data') }),
      });
      assert.equal(sandboxed, !sandboxOff && process.platform === 'darwin');
      const adapter = adapters.get(key) as ManagedAdapter | undefined;
      assert.ok(adapter, `${key} 不可用：${JSON.stringify(tools)}`);
      cleanups.push(() => adapter.close());

      const fixture = makeCompany(root, { managerAdapter: key, employees: [{ id: 'dev', adapter: key }] });
      const d: RunningDaemon = await startDaemon({
        dataDir: path.join(root, 'data'),
        port: 0,
        companyDir: fixture.companyDir,
        watchConfig: false,
        adapters: new Map([[key, adapter]]),
        limits: { managerDebounceMs: 10, maxManagerWakes: 6 },
        auditEnv: { level: 'full', rawLog: 'on', rawLogRetentionDays: 14, eventsRetentionDays: null },
      });
      cleanups.push(() => d.close());
      const base = `http://127.0.0.1:${d.port}`;
      const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
      const post = async (p: string, body: unknown) => {
        const r = await fetch(base + p, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, json: (await r.json()) as any };
      };
      const get = async (p: string) => (await fetch(base + p, { headers: { cookie } })).json() as Promise<any>;
      const waitState = async (planId: string, states: string[], ms: number) => {
        const deadline = Date.now() + ms;
        for (;;) {
          const plan = (await get(`/api/plans/${planId}`)).plan;
          if (states.includes(plan.state)) return plan.state as string;
          const trail = (): string =>
            d.store
              .listEvents(0, 100_000)
              .filter((e) => e.type !== 'agent.usage')
              .map((e) => `${e.type} ${JSON.stringify(e.payload).slice(0, 300)}`)
              .join('\n');
          if (['FAILED', 'CANCELLED', 'ABANDONED', 'AWAITING_BOSS'].includes(plan.state) && !states.includes(plan.state)) {
            console.log(`[live:${key}] 沙箱拒绝行：${JSON.stringify(sandboxNoise(path.join(root, 'data', 'runs')))}`);
            throw new Error(`计划进入 ${plan.state}：${JSON.stringify(plan.bossQuestion ?? null)}\n${trail()}`);
          }
          if (Date.now() > deadline) {
            console.log(`[live:${key}] 沙箱拒绝行：${JSON.stringify(sandboxNoise(path.join(root, 'data', 'runs')))}`);
            throw new Error(`等待 ${states.join('/')} 超时，当前 ${plan.state}\n${trail()}`);
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
      };

      const planId = (
        await post('/api/plans', {
          projectId: 'demo',
          title: '新增 hello.txt',
          goal: '在仓库根目录新增文件 hello.txt，内容只有一行 hi。这是很小的改动：只拆 1 个子任务，派给员工 dev。',
        })
      ).json.plan.id as string;
      await post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
      await waitState(planId, ['PLAN_PENDING'], 8 * 60_000);
      await post(`/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' });
      await waitState(planId, ['READY_FOR_BOSS'], 12 * 60_000);
      await d.orchestrator.idle(60_000);

      git(fixture.repo, 'merge', '-q', '--no-edit', `xkeel/plan-${planId}`);
      const merged = await post(`/api/plans/${planId}/events`, { type: 'BOSS_MERGE_CONFIRMED' });
      assert.equal(merged.json.plan?.state, 'MERGED', JSON.stringify(merged.json));
      assert.equal(readFileSync(path.join(fixture.repo, 'hello.txt'), 'utf8').trim(), 'hi');

      const events = d.store.listEvents(0, 100_000);
      const usage = events.filter((e) => e.type === 'agent.usage').map((e) => e.payload as { inputTokens: number; outputTokens: number; costUsd?: number });
      const turns = events.filter((e) => e.type === 'plan.manager_turn_started' || e.type === 'task.turn_started').length;
      const denied = events.filter((e) => e.type === 'plan.manager_tool_denied').map((e) => e.payload);
      const sum = (f: (u: (typeof usage)[number]) => number) => usage.reduce((a, u) => a + f(u), 0);
      console.log(
        `[live:${key}] 轮次 ${turns}；总用量 输入 ${sum((u) => u.inputTokens)} / 输出 ${sum((u) => u.outputTokens)} Token；` +
          `折算 $${sum((u) => u.costUsd ?? 0).toFixed(4)}；主管被拒工具 ${JSON.stringify(denied)}`,
      );
      console.log(`[live:${key}] 沙箱拒绝行：${JSON.stringify(sandboxNoise(path.join(root, 'data', 'runs')))}`);
    });
  }
});

/**
 * 真实总控（会消耗额度，默认跳过）：XKEEL_LIVE_CHIEF=claude|agy|codex
 * 向导建公司 → 和总控对话 → 总控提交招聘 + 立项提议 → 老板批准 → 总控以主管身份拆解（停在 Plan Gate，不派员工，控制消耗）。
 */
describe('真实总控（XKEEL_LIVE_CHIEF）', () => {
  const key = process.env.XKEEL_LIVE_CHIEF ?? '';
  it(`${key || '未指定'}：向导 → 对话 → 提议 → 批准 → 拆解`, { skip: !key && '未设置 XKEEL_LIVE_CHIEF', timeout: 20 * 60_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-live-chief-'));
    roots.push(root);
    const dataDir = path.join(root, 'data');
    const sandboxOff = process.env.XKEEL_AGENT_SANDBOX === 'off';
    const { adapters, tools } = await detectAdapters({ approvalWaitMs: 60_000, only: [key], osSandbox: sandboxOff ? null : { protectDirs: [dataDir] } });
    const adapter = adapters.get(key) as ManagedAdapter | undefined;
    assert.ok(adapter, `${key} 不可用：${JSON.stringify(tools)}`);
    cleanups.push(() => adapter.close());

    const companyDir = path.join(root, 'company');
    const d: RunningDaemon = await startDaemon({
      dataDir,
      port: 0,
      companyDir,
      watchConfig: false,
      adapters: new Map([[key, adapter]]),
      tools,
      limits: { managerDebounceMs: 10 },
    });
    cleanups.push(() => d.close());
    const base = `http://127.0.0.1:${d.port}`;
    const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
    const post = async (p: string, body: unknown) => {
      const r = await fetch(base + p, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as any };
    };
    const get = async (p: string) => (await fetch(base + p, { headers: { cookie } })).json() as Promise<any>;
    const until = async (what: string, fn: () => Promise<boolean>, ms: number) => {
      const deadline = Date.now() + ms;
      while (!(await fn())) {
        if (Date.now() > deadline) throw new Error(`等待超时：${what}\n${JSON.stringify((await get('/api/chat')).messages, null, 1)}`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    const replies = async () => ((await get('/api/chat')).messages as any[]).filter((m) => m.role === 'chief' || (m.role === 'system' && !m.card)).length;

    // 1) 向导
    const setup = await post('/api/setup', { name: '试跑公司', mission: '验证 XKeel 公司模型', chief: { adapter: key, name: '总控' } });
    assert.equal(setup.status, 201, JSON.stringify(setup.json));

    // 2) 对话：最多 3 轮，直到总控提交招聘 + 立项两个提议
    const asks = [
      `我想做一个很小的非代码项目：在一个新的托管工作区里写一份 README.md，用一句话介绍“XKeel 是一人 AI 公司的总控台”。需要招一名内容写作员工（岗位 writer，工具 ${key}，员工 id 用 writer1）来做。项目 id 用 intro。需求就这些，请直接提交招聘提议和立项提议（立项时附带第一个计划），不用再问我。`,
      '信息已经够了，请按你的理解直接调用 propose_hire 和 propose_project 提交。',
      '请现在就提交，两个提议都要。',
    ];
    for (const text of asks) {
      const before = await replies();
      assert.equal((await post('/api/chat', { text })).status, 202);
      await until('总控回复', async () => (await replies()) > before && !(await get('/api/chat')).busy, 8 * 60_000);
      const pending = (await get('/api/inbox')).proposals as any[];
      if (pending.some((p) => p.kind === 'hire') && pending.some((p) => p.kind === 'project')) break;
    }
    const proposals = (await get('/api/inbox')).proposals as any[];
    const hire = proposals.find((p) => p.kind === 'hire');
    const project = proposals.find((p) => p.kind === 'project');
    assert.ok(hire && project, `总控没有提交两个提议：${JSON.stringify(proposals)}\n${JSON.stringify((await get('/api/chat')).messages, null, 1)}`);

    // 3) 老板批准
    const h = await post(`/api/proposals/${hire.id}/decision`, { decision: 'approve' });
    assert.equal(h.status, 200, JSON.stringify(h.json));
    const pr = await post(`/api/proposals/${project.id}/decision`, { decision: 'approve' });
    assert.equal(pr.status, 200, JSON.stringify(pr.json));
    const hiredId = h.json.proposal.result.employeeId as string;
    let planId = pr.json.proposal.result.planId as string | undefined;
    if (!planId) {
      const projectId = pr.json.proposal.result.projectId as string;
      planId = (await post('/api/plans', { projectId, title: '写 README', goal: '在仓库根目录写 README.md，一句话介绍 XKeel。' })).json.plan.id as string;
      await post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    }

    // 4) 总控以主管身份拆解 → Plan Gate（不再往下，控制消耗）
    await until(
      '计划待批准',
      async () => {
        const plan = (await get(`/api/plans/${planId}`)).plan;
        if (['FAILED', 'CANCELLED', 'AWAITING_BOSS'].includes(plan.state)) throw new Error(`计划进入 ${plan.state}：${JSON.stringify(plan.bossQuestion)}`);
        return plan.state === 'PLAN_PENDING';
      },
      8 * 60_000,
    );
    const tasks = (await get(`/api/plans/${planId}`)).tasks as any[];
    assert.ok(tasks.length >= 1);
    assert.ok(git(companyDir, 'log', '--format=%s').includes('招聘'), '公司仓库有招聘提交');

    const events = d.store.listEvents(0, 100_000);
    const usage = events.filter((e) => e.type === 'agent.usage').map((e) => e.payload as { inputTokens: number; outputTokens: number; costUsd?: number });
    const sum = usage.reduce((a, u) => ({ i: a.i + u.inputTokens, o: a.o + u.outputTokens, c: a.c + (u.costUsd ?? 0) }), { i: 0, o: 0, c: 0 });
    const denied = events.filter((e) => e.type === 'chief.tool_denied' || e.type === 'plan.manager_tool_denied').map((e) => (e.payload as any).toolName);
    console.log(
      `[live:chief:${key}] 总控轮次 ${events.filter((e) => e.type === 'chief.turn_started').length}；主管轮次 ${events.filter((e) => e.type === 'plan.manager_turn_started').length}；` +
        `用量 输入 ${sum.i} / 输出 ${sum.o} Token；折算 $${sum.c.toFixed(4)}；被拒工具 ${JSON.stringify(denied)}`,
    );
    for (const m of (await get('/api/chat')).messages as any[]) console.log(`[live:chat] ${m.role}：${String(m.content).slice(0, 400).replaceAll('\n', ' ')}`);
    console.log(`[live:plan] ${JSON.stringify(tasks.map((t) => ({ title: t.title, employee: t.employeeId })))}；招聘员工 ${hiredId}`);
  });
});
