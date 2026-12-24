/**
 * T014 Harbor 后端只读观测、时间线回放、合并预览与配置写入 API 完整验收测试（AC-1 & AC-2）。
 * 全部运行在真实 SQLite + 临时 Git 仓库 + 真实 Daemon（StubAdapter，零额度消耗）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { initialPlan, initialTask, StubAdapter } from '@xkeel/core';

import { SESSION_COOKIE } from '../src/auth/sessions.ts';
import { requestUnixSocket } from '../src/cli/client.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { auditEnvFromEnv, startDaemon, type RunningDaemon } from '../src/index.ts';
import { createIntegrationWorktree, createTaskWorktree, mergeTaskIntoIntegration, planBranch } from '../src/runtime/git-ops.ts';
import { createUnsandboxedGrant } from '../src/runtime/trust-grants.ts';
import { git, makeRepo } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];

after(async () => {
  for (const d of daemons.splice(0)) {
    await d.close().catch(() => undefined);
  }
  for (const r of roots.splice(0)) {
    rmSync(r, { recursive: true, force: true });
  }
});

function makeTmp(prefix = 'xkeel-harbor-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

interface Harness {
  readonly root: string;
  readonly companyDir: string;
  readonly dataDir: string;
  readonly repo: string;
  readonly d: RunningDaemon;
  readonly base: string;
  readonly bossCookie: string;
  readonly readKey: string;
  req(
    method: string,
    urlPath: string,
    opts?: { body?: unknown; as?: 'boss' | 'read' | 'none'; origin?: string | null },
  ): Promise<{ status: number; json: any; text: string }>;
}

async function bootHarness(opts: {
  verifyCmd?: string;
  auditEnv?: ReturnType<typeof auditEnvFromEnv>;
  adapters?: Map<string, StubAdapter>;
} = {}): Promise<Harness> {
  const root = makeTmp();
  const companyDir = path.join(root, 'company');
  const dataDir = path.join(root, 'data');
  const repo = makeRepo(path.join(root, 'repo'));

  await createCompany({
    dir: companyDir,
    name: '海港实验室',
    mission: '验证 Harbor 后端支撑接口',
    chief: { name: '小总', adapter: 'stub-chief' },
  });

  const verifyLine = opts.verifyCmd ? `verify_cmd: ${JSON.stringify(opts.verifyCmd)}\n` : '';
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发小张\nrole: developer\nadapter: stub-dev\nmodel: m-1\n',
      '.xkeel/projects/demo.yaml':
        `id: demo\nname: 演示仓库\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\nkind: external\n${verifyLine}` +
        'worktree:\n  copy:\n    - .env.local\n',
      'knowledge/20261210-company-style.md': '---\nquestion: 代码风格约定\nscope: company\nsource: boss\ndate: 2026-12-10\n---\n\n统一使用 TypeScript 严格模式。\n',
      'knowledge/20261215-demo-api.md': '---\nquestion: 演示项目端口规范\nscope: project:demo\nsource: boss\ndate: 2026-12-15\n---\n\n服务固定监听 127.0.0.1。\n',
      'knowledge/20261212-other-api.md': '---\nquestion: 其他项目约定\nscope: project:other\nsource: boss\ndate: 2026-12-12\n---\n\n其他项目专用知识。\n',
    },
    '初始化测试员工、项目与知识库',
  );

  const adapters =
    opts.adapters ??
    new Map<string, StubAdapter>([
      ['stub-chief', new StubAdapter([])],
      ['stub-dev', new StubAdapter([])],
    ]);

  const d = await startDaemon({
    dataDir,
    companyDir,
    port: 0,
    watchConfig: false,
    webDir: null,
    adapters,
    ...(opts.auditEnv ? { auditEnv: opts.auditEnv } : {}),
  });
  daemons.push(d);

  const base = `http://127.0.0.1:${d.port}`;
  const loginRes = await fetch(d.loginUrl, { redirect: 'manual' });
  assert.equal(loginRes.status, 303);
  const bossCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] as string;
  assert.match(bossCookie, new RegExp(`^${SESSION_COOKIE}=`));
  const readKey = readFileSync(d.readKeyFile, 'utf8').trim();

  const req: Harness['req'] = async (method, urlPath, o = {}) => {
    const headers: Record<string, string> = {};
    const as = o.as ?? 'boss';
    if (as === 'boss') headers.cookie = bossCookie;
    else if (as === 'read') headers.authorization = `Bearer ${readKey}`;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && o.origin !== null) {
      headers.origin = o.origin ?? base;
    }
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      ...(o.body !== undefined ? { body: typeof o.body === 'string' ? o.body : JSON.stringify(o.body) } : {}),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json, text };
  };

  return { root, companyDir, dataDir, repo, d, base, bossCookie, readKey, req };
}

describe('AC-1：Harbor 只读观测、时间线回放、合并预览、知识库、交付中心、预检与脱敏诊断', () => {
  it('GET /api/overview 扩展 concurrency.perAdapter / sleepGuard / projectTasks 增量字段；GET /api/usage 透出缓存与思考 Token 且全空为 null', async () => {
    const h = await bootHarness();

    // 插入一个活跃计划与两个任务（一个带 resumeAfterAt/diffFiles/疑点，一个为旧式 null diffFiles）
    const plan = h.d.store.insertPlan({
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'demo',
      title: '观测测试计划',
      goal: '验证 overview 扩展字段',
      state: 'EXECUTING',
      ctx: initialPlan().ctx,
      inputTrust: 'trusted_local',
    });
    const task1 = h.d.store.insertTask({
      id: '22222222-2222-4222-8222-222222222221',
      planId: plan.id,
      title: '带疑点与限流续跑任务',
      brief: 'b1',
      employeeId: 'dev',
      dependsOn: [],
      ownedPaths: ['src/allowed.ts'],
      state: 'RATE_LIMITED',
      ctx: initialTask('boss').ctx,
    });
    const resumeAt = '2026-12-22T01:00:00.000Z';
    h.d.store.patchTask(task1.id, {
      resumeAfterAt: resumeAt,
      diffFiles: [
        { path: 'src/allowed.ts', added: 10, deleted: 2 },
        { path: 'src/outside.ts', added: 3, deleted: 0 },
      ],
      result: { status: 'completed', summary: 'done', changed_files: [], verification_notes: 'ok', open_questions: [] },
    });
    const task2 = h.d.store.insertTask({
      id: '22222222-2222-4222-8222-222222222222',
      planId: plan.id,
      title: '无 diffFiles 任务',
      brief: 'b2',
      employeeId: 'dev',
      dependsOn: [],
      state: 'QUEUED',
      ctx: initialTask('boss').ctx,
    });

    const ov = await h.req('GET', '/api/overview', { as: 'read' });
    assert.equal(ov.status, 200);
    assert.deepEqual(ov.json.concurrency, {
      used: 0,
      limit: 4,
      perAdapter: {
        'stub-chief': { used: 0, limit: 2 },
        'stub-dev': { used: 0, limit: 2 },
      },
    });
    assert.equal(typeof ov.json.sleepGuard.active, 'boolean');
    assert.equal(typeof ov.json.sleepGuard.supported, 'boolean');
    assert.ok(ov.json.sleepGuard.reason === null || typeof ov.json.sleepGuard.reason === 'string');
    assert.equal('pid' in ov.json.sleepGuard, false, 'overview.sleepGuard 不应暴露本机进程 PID');

    const pt1 = ov.json.projectTasks.find((t: any) => t.id === task1.id);
    assert.equal(pt1.resumeAfterAt, resumeAt);
    assert.equal(pt1.diffFilesCount, 2);
    assert.ok(pt1.suspicionsCount >= 2, `应检测到越界改动与空 evidence 疑点，实际 ${pt1.suspicionsCount}`);
    const pt2 = ov.json.projectTasks.find((t: any) => t.id === task2.id);
    assert.equal(pt2.resumeAfterAt, null);
    assert.equal(pt2.diffFilesCount, null);
    assert.equal(pt2.suspicionsCount, 0);

    // Usage：当所有轮次均为 NULL 时，cacheReadTokens/cacheWriteTokens/thoughtTokens 必须为 null（绝不伪造 0）
    h.d.store.startUsage({
      turnId: 'turn-null',
      kind: 'employee',
      adapter: 'stub-dev',
      model: 'm-1',
      employeeId: 'dev',
      projectId: 'demo',
      planId: plan.id,
      taskId: task1.id,
    });
    h.d.store.addUsage('turn-null', 100, 20, 0.05);
    h.d.store.endUsage('turn-null', 'completed');

    const uNull = await h.req('GET', '/api/usage?range=all&groupBy=adapter', { as: 'read' });
    assert.equal(uNull.status, 200);
    assert.equal(uNull.json.totals.inputTokens, 100);
    assert.equal(uNull.json.totals.outputTokens, 20);
    assert.equal(uNull.json.totals.costUsd, 0.05);
    assert.equal(uNull.json.totals.cacheReadTokens, null, '全 NULL 时绝不能伪造 0');
    assert.equal(uNull.json.totals.cacheWriteTokens, null);
    assert.equal(uNull.json.totals.thoughtTokens, null);
    assert.equal(uNull.json.groups[0].cacheReadTokens, null);

    // 写入带实测 breakdown 的轮次（显式 0 与正整数，cacheWrite 仍保持未采集 NULL）
    h.d.store.startUsage({
      turnId: 'turn-audited',
      kind: 'employee',
      adapter: 'stub-dev',
      model: 'm-1',
      employeeId: 'dev',
      projectId: 'demo',
      planId: plan.id,
      taskId: task2.id,
    });
    h.d.store.addUsage('turn-audited', 50, 10, undefined, { cacheReadTokens: 42, thoughtTokens: 0 });
    h.d.store.endUsage('turn-audited', 'completed');

    const uWith = await h.req('GET', '/api/usage?range=all&groupBy=adapter', { as: 'read' });
    assert.equal(uWith.status, 200);
    assert.equal(uWith.json.totals.inputTokens, 150);
    assert.equal(uWith.json.totals.outputTokens, 30);
    assert.equal(uWith.json.totals.cacheReadTokens, 42);
    assert.equal(uWith.json.totals.cacheWriteTokens, null, '未采集的 cacheWriteTokens 仍为 null');
    assert.equal(uWith.json.totals.thoughtTokens, 0, '显式采集到的 0 应保留为 0');
    assert.equal(uWith.json.groups[0].cacheReadTokens, 42);
    assert.equal(uWith.json.groups[0].thoughtTokens, 0);
  });

  it('GET /api/events/recent 倒序分页、limit 钳制 1..200 与敏感凭据脱敏', async () => {
    const h = await bootHarness();
    const mcpRes = await h.req('GET', '/api/mcp-client');
    const extToken = mcpRes.json.token as string;
    assert.ok(extToken.length >= 16);

    // 写入 5 条事件（其中 1 条夹带多种敏感凭据，验证脱敏防泄露）
    const seqs: number[] = [];
    for (let i = 1; i <= 4; i++) {
      seqs.push(h.d.store.appendEvent({ entityType: 'system', entityId: `ev-${i}`, type: 'test.ev', payload: { idx: i } }).seq);
    }
    const secretEv = h.d.store.appendEvent({
      entityType: 'system',
      entityId: 'sec',
      type: 'test.secret',
      payload: {
        token: 'raw-token-value',
        cookie: 'xkeel_sid=fake_cookie_val',
        note: `Authorization: Bearer live_secret_abc sk-ant-api03-abcdefghijklmnopqrstuvwx ${extToken}`,
        safeField: 'keep-me',
      },
    });
    seqs.push(secretEv.seq);

    // 倒序第一页（limit=2）
    const p1 = await h.req('GET', '/api/events/recent?limit=2', { as: 'read' });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.events.length, 2);
    assert.equal(p1.json.events[0].seq, secretEv.seq);
    assert.equal(p1.json.hasMore, true);
    assert.equal(p1.json.nextBeforeSeq, p1.json.events[1].seq);

    // 敏感字段全部脱敏，正常字段保留
    const serialized = JSON.stringify(p1.json.events[0]);
    assert.equal(p1.json.events[0].payload.token, '[已脱敏]');
    assert.equal(p1.json.events[0].payload.cookie, '[已脱敏]');
    assert.equal(p1.json.events[0].payload.safeField, 'keep-me');
    assert.ok(!serialized.includes('raw-token-value'));
    assert.ok(!serialized.includes('fake_cookie_val'));
    assert.ok(!serialized.includes('live_secret_abc'));
    assert.ok(!serialized.includes('sk-ant-api03-'));
    assert.ok(!serialized.includes(extToken));

    // 翻第二页：严格 < beforeSeq 且无重叠
    const p2 = await h.req('GET', `/api/events/recent?limit=2&beforeSeq=${p1.json.nextBeforeSeq}`, { as: 'read' });
    assert.equal(p2.status, 200);
    assert.equal(p2.json.events.length, 2);
    assert.ok(p2.json.events[0].seq < p1.json.nextBeforeSeq);

    // limit 钳制边界（0 → 1，999 → 最多 200，非整数 → 400）
    const minClamped = await h.req('GET', '/api/events/recent?limit=0', { as: 'read' });
    assert.equal(minClamped.status, 200);
    assert.equal(minClamped.json.events.length, 1);

    // 再塞 210 条验证上限钳制 200
    const stmt = h.d.store.db.prepare('INSERT INTO events (ts, entity_type, entity_id, type, payload_json) VALUES (?, ?, ?, ?, ?)');
    const nowIso = new Date().toISOString();
    h.d.store.transaction(() => {
      for (let i = 0; i < 210; i++) stmt.run(nowIso, 'system', 'bulk', 'test.bulk', JSON.stringify({ i }));
    });
    const maxClamped = await h.req('GET', '/api/events/recent?limit=999', { as: 'read' });
    assert.equal(maxClamped.status, 200);
    assert.equal(maxClamped.json.events.length, 200);
    assert.equal(maxClamped.json.hasMore, true);

    assert.equal((await h.req('GET', '/api/events/recent?limit=abc', { as: 'read' })).status, 400);
  });

  it('GET /api/plans/:id/timeline 返回计划与下属任务升序事件，并在超过 2000 条时标记 truncated=true', async () => {
    const h = await bootHarness();
    const planA = h.d.store.insertPlan({
      id: '33333333-3333-4333-8333-333333333331',
      projectId: 'demo',
      title: '计划 A',
      goal: 'g',
      state: 'EXECUTING',
      ctx: initialPlan().ctx,
    });
    const planB = h.d.store.insertPlan({
      id: '33333333-3333-4333-8333-333333333332',
      projectId: 'demo',
      title: '计划 B',
      goal: 'g',
      state: 'EXECUTING',
      ctx: initialPlan().ctx,
    });
    const taskA = h.d.store.insertTask({
      id: '44444444-4444-4444-8444-444444444441',
      planId: planA.id,
      title: '任务 A1',
      brief: 'b',
      employeeId: 'dev',
      dependsOn: [],
      state: 'RUNNING',
      ctx: initialTask('boss').ctx,
    });

    h.d.store.appendEvent({ entityType: 'plan', entityId: planA.id, type: 'plan.created', payload: {} });
    h.d.store.appendEvent({ entityType: 'plan', entityId: planB.id, type: 'plan.created', payload: {} });
    h.d.store.appendEvent({ entityType: 'task', entityId: taskA.id, type: 'task.created', payload: {} });
    h.d.store.appendEvent({ entityType: 'task', entityId: taskA.id, type: 'task.transition', payload: { to: 'RUNNING' } });

    const tl = await h.req('GET', `/api/plans/${planA.id}/timeline`, { as: 'read' });
    assert.equal(tl.status, 200);
    assert.equal(tl.json.plan.id, planA.id);
    assert.equal(tl.json.tasks.length, 1);
    assert.equal(tl.json.truncated, false);
    assert.equal(typeof tl.json.sleepGuardActive, 'boolean');
    assert.deepEqual(
      tl.json.events.map((e: any) => `${e.entityType}:${e.type}`),
      ['plan:plan.created', 'task:task.created', 'task:task.transition'],
    );
    // 升序保证
    for (let i = 1; i < tl.json.events.length; i++) {
      assert.ok(tl.json.events[i].seq > tl.json.events[i - 1].seq);
    }

    // 注入 2005 条该任务事件，验证截断到 2000 条且 truncated === true
    const ins = h.d.store.db.prepare('INSERT INTO events (ts, entity_type, entity_id, type, payload_json) VALUES (?, ?, ?, ?, ?)');
    const ts = new Date().toISOString();
    h.d.store.transaction(() => {
      for (let i = 0; i < 2005; i++) ins.run(ts, 'task', taskA.id, 'task.tick', JSON.stringify({ i }));
    });
    const big = await h.req('GET', `/api/plans/${planA.id}/timeline`, { as: 'read' });
    assert.equal(big.status, 200);
    assert.equal(big.json.events.length, 2000);
    assert.equal(big.json.truncated, true);

    assert.equal((await h.req('GET', '/api/plans/99999999-9999-4999-8999-999999999999/timeline', { as: 'read' })).status, 404);
    assert.equal((await h.req('GET', '/api/plans/not-a-uuid/timeline', { as: 'read' })).status, 400);
  });

  it('GET /api/plans/:id/merge-preview 精确分离已完成与已取消排除项、检查快进状态且绝不改动主工作区', async () => {
    const h = await bootHarness();
    const planId = '55555555-5555-4555-8555-555555555555';
    const doneTaskId = '66666666-6666-4666-8666-666666666661';
    const cancelledTaskId = '66666666-6666-4666-8666-666666666662';

    const intPath = path.join(h.dataDir, 'worktrees', planId, 'integration');
    const wtDone = path.join(h.dataDir, 'worktrees', planId, doneTaskId);
    const wtCancelled = path.join(h.dataDir, 'worktrees', planId, cancelledTaskId);

    // 真实 Git 集成分支与两个任务 Worktree
    await createIntegrationWorktree(h.repo, 'main', planId, intPath);
    await createTaskWorktree(h.repo, planId, doneTaskId, wtDone, []);
    await createTaskWorktree(h.repo, planId, cancelledTaskId, wtCancelled, []);

    // 已完成任务提交 src/included.ts 并合并进集成分支
    mkdirSync(path.join(wtDone, 'src'), { recursive: true });
    writeFileSync(path.join(wtDone, 'src/included.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    git(wtDone, 'add', '-A');
    git(wtDone, 'commit', '-q', '-m', 'add included feature');
    const mergeRes = await mergeTaskIntoIntegration(intPath, doneTaskId, '已完成功能');
    assert.equal(mergeRes.ok, true);

    // 已取消任务提交 src/cancelled-only.ts 但从未合入集成分支
    mkdirSync(path.join(wtCancelled, 'src'), { recursive: true });
    writeFileSync(path.join(wtCancelled, 'src/cancelled-only.ts'), 'export const dropped = true;\n');
    git(wtCancelled, 'add', '-A');
    git(wtCancelled, 'commit', '-q', '-m', 'work that gets cancelled');

    const plan = h.d.store.insertPlan({
      id: planId,
      projectId: 'demo',
      title: '合并预览测试计划',
      goal: '验证排除已取消项',
      state: 'READY_FOR_BOSS',
      ctx: initialPlan().ctx,
    });
    h.d.store.patchPlan(plan.id, { integrationPath: intPath });

    h.d.store.insertTask({
      id: doneTaskId,
      planId: plan.id,
      title: '实现核心功能',
      brief: 'b',
      employeeId: 'dev',
      dependsOn: [],
      state: 'COMPLETED',
      ctx: initialTask('boss').ctx,
    });
    h.d.store.patchTask(doneTaskId, {
      diffFiles: [{ path: 'src/included.ts', added: 3, deleted: 0 }],
      verify: { passed: true, skipped: true, note: '未配置 verify_cmd' },
      result: { status: 'completed', summary: 'ok', changed_files: ['src/included.ts'], verification_notes: 'ok', open_questions: [] },
    });

    h.d.store.insertTask({
      id: cancelledTaskId,
      planId: plan.id,
      title: '被老板取消的实验改动',
      brief: 'b',
      employeeId: 'dev',
      dependsOn: [],
      state: 'CANCELLED',
      ctx: initialTask('boss').ctx,
    });

    const mainHeadBefore = git(h.repo, 'rev-parse', 'main');
    const statusBefore = git(h.repo, 'status', '--porcelain');

    // 1) 主工作区正检出 main、本地没有重叠的改动 → 可以合并（ADR-0005），且预览不改动主工作区
    const pv1 = await h.req('GET', `/api/plans/${planId}/merge-preview`, { as: 'read' });
    assert.equal(pv1.status, 200);
    assert.equal(pv1.json.planId, planId);
    assert.equal(pv1.json.projectId, 'demo');
    assert.equal(pv1.json.targetBranch, 'main');
    assert.equal(pv1.json.integrationBranch, planBranch(planId));
    assert.deepEqual([pv1.json.canFastForward, pv1.json.fastForwardReason, pv1.json.block, pv1.json.targetMoved, pv1.json.testsNotRun], [true, null, null, false, true]);

    assert.equal(pv1.json.includedTasks.length, 1);
    assert.equal(pv1.json.includedTasks[0].id, doneTaskId);
    assert.equal(pv1.json.includedTasks[0].employeeName, '开发小张');
    assert.equal(pv1.json.includedTasks[0].verifyOk, null, 'skipped verify 不得伪装成 true');
    assert.ok(pv1.json.includedTasks[0].suspicionsCount >= 1);

    assert.equal(pv1.json.excludedCancelledTasks.length, 1);
    assert.equal(pv1.json.excludedCancelledTasks[0].id, cancelledTaskId);
    assert.deepEqual(
      pv1.json.excludedCancelledTasks[0].diffFiles.map((f: any) => f.path),
      ['src/cancelled-only.ts'],
    );

    assert.deepEqual(pv1.json.totalFiles, [{ path: 'src/included.ts', added: 3, deleted: 0 }]);
    assert.equal(pv1.json.totalAdded, 3);
    assert.equal(pv1.json.totalDeleted, 0);
    assert.equal(pv1.json.hasUnverifiedOrSuspicions, true);
    assert.ok(pv1.json.unverifiedReasons.length >= 1);

    // 确认用户主工作区绝对未受任何改动
    assert.equal(git(h.repo, 'rev-parse', 'main'), mainHeadBefore);
    assert.equal(git(h.repo, 'status', '--porcelain'), statusBefore);
    assert.equal(existsSync(path.join(h.repo, 'src/included.ts')), false);

    // 本地有同名文件 → 如实说明不能合并，文件不动
    mkdirSync(path.join(h.repo, 'src'), { recursive: true });
    writeFileSync(path.join(h.repo, 'src/included.ts'), '我的\n');
    const pvBlocked = await h.req('GET', `/api/plans/${planId}/merge-preview`, { as: 'read' });
    assert.equal(pvBlocked.json.canFastForward, false);
    assert.deepEqual([pvBlocked.json.block.code, pvBlocked.json.block.files], ['local_changes_overlap', ['src/included.ts']]);
    assert.equal(readFileSync(path.join(h.repo, 'src/included.ts'), 'utf8'), '我的\n');
    rmSync(path.join(h.repo, 'src/included.ts'));

    // 2) 主工作区切到 detached HEAD 后，main 未被检出且可快进 → canFastForward=true
    git(h.repo, 'checkout', '-q', '--detach');
    const pv2 = await h.req('GET', `/api/plans/${planId}/merge-preview`, { as: 'read' });
    assert.equal(pv2.status, 200);
    assert.equal(pv2.json.canFastForward, true);
    assert.equal(pv2.json.fastForwardReason, null);
    assert.equal(git(h.repo, 'rev-parse', 'main'), mainHeadBefore, '预览绝不推进 main');
  });

  it('GET /api/knowledge 全文阅读与 scope/projectId 筛选；GET /api/deliverables 按状态与项目聚合', async () => {
    const h = await bootHarness();

    // 知识库
    const kbAll = await h.req('GET', '/api/knowledge', { as: 'read' });
    assert.equal(kbAll.status, 200);
    assert.ok(kbAll.json.entries.some((e: any) => e.id.startsWith('charter:') && e.path === '.xkeel/charter.md'));
    const styleEntry = kbAll.json.entries.find((e: any) => e.id === 'kb:20261210-company-style');
    assert.equal(styleEntry.scope, 'company');
    assert.equal(styleEntry.projectId, null);
    assert.equal(styleEntry.path, 'knowledge/20261210-company-style.md');
    assert.match(styleEntry.content, /TypeScript 严格模式/);

    const kbCompany = await h.req('GET', '/api/knowledge?scope=company', { as: 'read' });
    assert.ok(kbCompany.json.entries.every((e: any) => e.scope === 'company'));

    const kbDemo = await h.req('GET', '/api/knowledge?scope=project&projectId=demo', { as: 'read' });
    assert.deepEqual(
      kbDemo.json.entries.map((e: any) => e.id),
      ['kb:20261215-demo-api'],
    );
    assert.equal(kbDemo.json.entries[0].projectId, 'demo');

    // 交付中心
    const plan = h.d.store.insertPlan({
      id: '77777777-7777-4777-8777-777777777771',
      projectId: 'demo',
      title: '交付测试计划',
      goal: 'g',
      state: 'EXECUTING',
      ctx: initialPlan().ctx,
    });
    const mkTask = (id: string, title: string, state: any, reworkCount = 0, patch?: any) => {
      h.d.store.insertTask({
        id,
        planId: plan.id,
        title,
        brief: 'b',
        employeeId: 'dev',
        dependsOn: [],
        state,
        ctx: { reviewer: 'boss', reworkCount },
      });
      if (patch) h.d.store.patchTask(id, patch);
    };
    mkTask('88888888-8888-4888-8888-888888888881', '待验收交付', 'REVIEWING', 0, {
      diffFiles: [{ path: 'a.ts', added: 5, deleted: 1 }],
      verify: { passed: true },
    });
    mkTask('88888888-8888-4888-8888-888888888882', '返工中交付', 'QUEUED', 1, {
      diffFiles: [{ path: 'b.ts', added: 2, deleted: 0 }],
    });
    mkTask('88888888-8888-4888-8888-888888888883', '已完成交付', 'COMPLETED', 0, {
      diffFiles: [{ path: 'c.ts', added: 9, deleted: 3 }],
      verify: { passed: true },
    });
    mkTask('88888888-8888-4888-8888-888888888884', '冲突交付', 'MERGE_CONFLICT', 0, {
      diffStat: ' 1 file changed',
    });
    mkTask('88888888-8888-4888-8888-888888888885', '未开工任务', 'PENDING', 0);

    const dAll = await h.req('GET', '/api/deliverables?status=all&projectId=demo', { as: 'read' });
    assert.equal(dAll.status, 200);
    assert.equal(dAll.json.deliverables.length, 4, '无产出的 PENDING 不进交付中心');
    const revItem = dAll.json.deliverables.find((x: any) => x.title === '待验收交付');
    assert.equal(revItem.status, 'reviewing');
    assert.equal(revItem.projectName, '演示仓库');
    assert.equal(revItem.employeeName, '开发小张');
    assert.equal(revItem.addedLines, 5);
    assert.equal(revItem.deletedLines, 1);
    assert.equal(revItem.verifyOk, true);

    assert.deepEqual(
      (await h.req('GET', '/api/deliverables?status=reviewing', { as: 'read' })).json.deliverables.map((x: any) => x.title),
      ['待验收交付'],
    );
    assert.deepEqual(
      (await h.req('GET', '/api/deliverables?status=rework', { as: 'read' })).json.deliverables.map((x: any) => x.title),
      ['返工中交付'],
    );
    assert.deepEqual(
      (await h.req('GET', '/api/deliverables?status=completed', { as: 'read' })).json.deliverables.map((x: any) => x.title),
      ['已完成交付'],
    );
    assert.deepEqual(
      (await h.req('GET', '/api/deliverables?status=conflict', { as: 'read' })).json.deliverables.map((x: any) => x.title),
      ['冲突交付'],
    );
  });

  it('POST /api/projects/:id/readiness 不建计划执行预检（含可选沙箱 verify_cmd 与租期检测）', async () => {
    const h = await bootHarness({ verifyCmd: process.platform === 'win32' ? 'echo ok' : 'true' });

    // 未鉴权 401，只读 token 403
    assert.equal((await h.req('POST', '/api/projects/demo/readiness', { as: 'none', body: {} })).status, 401);
    assert.equal((await h.req('POST', '/api/projects/demo/readiness', { as: 'read', body: {} })).status, 403);

    // 正常通过（走临时 Worktree guarded 沙箱探活）
    const okRes = await h.req('POST', '/api/projects/demo/readiness', { body: { adapter: 'stub-dev', overnight: true } });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.ok, true);
    assert.equal(okRes.json.projectId, 'demo');
    assert.deepEqual(okRes.json.blockers, []);
    assert.equal(okRes.json.checks.verifyProbe.ok, true);
    assert.equal(okRes.json.checks.verifyProbe.sandboxMode, 'guarded');
    assert.equal(h.d.store.listPlans().length, 0, '项目预检绝不创建计划');
    assert.equal(git(h.repo, 'status', '--porcelain'), '', '预检绝不污染主工作区');

    // skipVerifyProbe=true 跳过探活并给出 warning
    const skipRes = await h.req('POST', '/api/projects/demo/readiness', { body: { adapter: 'stub-dev', skipVerifyProbe: true } });
    assert.equal(skipRes.status, 200);
    assert.equal(skipRes.json.ok, true);
    assert.equal(skipRes.json.checks.verifyProbe.skipped, true);
    assert.ok(skipRes.json.warnings.some((w: any) => w.code === 'verify_probe_skipped'));

    // 指定未接入的离线适配器 → blocker
    const offlineRes = await h.req('POST', '/api/projects/demo/readiness', { body: { adapter: 'missing-tool', skipVerifyProbe: true } });
    assert.equal(offlineRes.status, 200);
    assert.equal(offlineRes.json.ok, false);
    assert.ok(offlineRes.json.blockers.some((b: any) => b.code === 'adapter_offline'));

    // 签发 1 天即将到期的无沙箱授权并检查过夜覆盖不足 → blocker
    const shortGrant = await createUnsandboxedGrant('demo', h.repo, { leaseDays: 1 });
    const expiringSoon = {
      ...shortGrant,
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    };
    h.d.store.upsertProjectTrustGrant(expiringSoon);
    const leaseRes = await h.req('POST', '/api/projects/demo/readiness', { body: { adapter: 'stub-dev', overnight: true, skipVerifyProbe: true } });
    assert.equal(leaseRes.status, 200);
    assert.equal(leaseRes.json.ok, false);
    assert.ok(leaseRes.json.blockers.some((b: any) => b.code === 'unsandboxed_lease_insufficient'));

    // 基线 verify_cmd 失败时在 guarded 沙箱临时 Worktree 中检出 blocker，不污染主仓
    const failH = await bootHarness({ verifyCmd: 'exit 1' });
    const failProbe = await failH.req('POST', '/api/projects/demo/readiness', { body: { adapter: 'stub-dev' } });
    assert.equal(failProbe.status, 200);
    assert.equal(failProbe.json.ok, false);
    assert.ok(failProbe.json.blockers.some((b: any) => b.code === 'baseline_verify_failed'));
    assert.equal(failProbe.json.checks.verifyProbe.sandboxMode, 'guarded');
    assert.equal(git(failH.repo, 'status', '--porcelain'), '');

    // 项目不存在 404
    assert.equal((await h.req('POST', '/api/projects/nope/readiness', { body: {} })).status, 404);
  });

  it('GET /api/diagnostics 严格脱敏（无绝对路径/凭据/Token）+ 备份清单；全部只读接口未鉴权返回 401', async () => {
    const h = await bootHarness();
    const backupsDir = path.join(h.dataDir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    writeFileSync(path.join(backupsDir, 'xkeel-v9-20261221T010203000Z.db'), 'sqlite-backup-bytes');
    writeFileSync(path.join(backupsDir, 'ignored-secret.txt'), 'must-not-appear');

    const mcpToken = (await h.req('GET', '/api/mcp-client')).json.token as string;
    const diag = await h.req('GET', '/api/diagnostics', { as: 'read' });
    assert.equal(diag.status, 200);
    assert.equal(diag.json.dataDirName, path.basename(h.dataDir));
    assert.equal(diag.json.companyDirName, path.basename(h.companyDir));
    assert.equal(diag.json.port, h.d.port);
    assert.equal(typeof diag.json.version, 'string');
    assert.equal(diag.json.auditStatus.level, 'off');
    assert.equal(typeof diag.json.sleepGuard.supported, 'boolean');
    assert.deepEqual(
      diag.json.backups.map((b: any) => b.name),
      ['xkeel-v9-20261221T010203000Z.db'],
    );
    assert.equal(diag.json.backups[0].sizeBytes, Buffer.byteLength('sqlite-backup-bytes'));
    assert.equal(diag.json.adapters.length, 2);

    // 脱敏断言：绝对路径、Token、Cookie、无关文件名一律不得出现
    const raw = diag.text;
    assert.ok(!raw.includes(h.dataDir), '不得泄露 dataDir 绝对路径');
    assert.ok(!raw.includes(h.companyDir), '不得泄露 companyDir 绝对路径');
    assert.ok(!raw.includes(h.readKey), '不得泄露 readKey');
    assert.ok(!raw.includes(mcpToken), '不得泄露 externalMcpToken');
    assert.ok(!raw.includes(SESSION_COOKIE), '不得泄露 Cookie 标识');
    assert.ok(!raw.includes('ignored-secret.txt'), '不得列出非备份文件');

    // 所有新增 GET 只读接口未鉴权一律返回 401
    for (const p of [
      '/api/events/recent',
      '/api/plans/11111111-1111-4111-8111-111111111111/timeline',
      '/api/plans/11111111-1111-4111-8111-111111111111/merge-preview',
      '/api/knowledge',
      '/api/deliverables',
      '/api/diagnostics',
    ]) {
      assert.equal((await h.req('GET', p, { as: 'none' })).status, 401, `${p} 未鉴权应返回 401`);
    }
  });
});

describe('AC-2：配置写入 API（PATCH /api/company、PATCH /api/projects/:id、POST /api/projects）与安全护栏', () => {
  it('严格 need("boss") 隔离：未鉴权 401，daemon.token 与 cli.sock（含夹带 Cookie）一律 403', async () => {
    const h = await bootHarness();
    assert.ok(h.d.cliSocketPath, '应启用 cli.sock');
    const sock = h.d.cliSocketPath;

    const cases: Array<{ method: string; path: string; body: unknown }> = [
      { method: 'PATCH', path: '/api/company', body: { name: '黑客改名' } },
      { method: 'PATCH', path: '/api/projects/demo', body: { name: '黑客项目' } },
      { method: 'POST', path: '/api/projects', body: { id: 'p-new', name: '黑客立项', kind: 'managed' } },
    ];

    for (const tc of cases) {
      assert.equal((await h.req(tc.method, tc.path, { as: 'none', body: tc.body })).status, 401, `${tc.method} ${tc.path} 无凭据应 401`);
      const readRes = await h.req(tc.method, tc.path, { as: 'read', body: tc.body });
      assert.equal(readRes.status, 403, `${tc.method} ${tc.path} 只读 token 应 403`);
      assert.equal(readRes.json.error, 'boss_session_required');

      const badOrigin = await h.req(tc.method, tc.path, { as: 'boss', body: tc.body, origin: 'http://evil.example' });
      assert.equal(badOrigin.status, 403, `${tc.method} ${tc.path} 非法 Origin 应 403`);

      const cliRes = await requestUnixSocket(sock, tc.path, {
        method: tc.method,
        body: tc.body,
        headers: { cookie: h.bossCookie },
      });
      assert.equal(cliRes.status, 403, `${tc.method} ${tc.path} 经 cli.sock 夹带 Cookie 也必须 403`);
    }
  });

  it('PATCH /api/company 合法更新写入 YAML、提交公司 Git 并热重载；非法参数 400 不落盘；XKEEL_AUDIT_LEVEL=off 急停绝不突破', async () => {
    const h = await bootHarness({ auditEnv: auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'off' }) });
    const headBefore = git(h.companyDir, 'rev-parse', 'HEAD');

    // 非法请求：超范围并发上限、未知字段 → 400 且 Git HEAD 不变
    assert.equal((await h.req('PATCH', '/api/company', { body: { concurrency: { global: 99 } } })).status, 400);
    assert.equal((await h.req('PATCH', '/api/company', { body: { unknownFlag: true } })).status, 400);
    assert.equal(git(h.companyDir, 'rev-parse', 'HEAD'), headBefore);

    // 合法更新（试图将公司审计档位调为 full，但存在环境变量急停 XKEEL_AUDIT_LEVEL=off）
    const res = await h.req('PATCH', '/api/company', {
      body: {
        name: '海港旗舰公司',
        mission: '全链路真实数据驱动',
        autonomy: { approvePlans: true },
        concurrency: { global: 6, perAdapterDefault: 3, perAdapter: { 'stub-dev': 4 } },
        automations: { enabled: false },
        audit: { level: 'full', rawLogRetentionDays: 21, eventsRetentionDays: 90 },
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.company.name, '海港旗舰公司');
    assert.equal(res.json.company.autonomy.approvePlans, true);
    assert.equal(res.json.company.concurrency.global, 6);
    assert.equal(res.json.company.concurrency.perAdapter['stub-dev'], 4);
    assert.equal(res.json.company.automations.enabled, false);
    assert.equal(res.json.company.audit.level, 'full');
    assert.equal(res.json.company.audit.eventsRetentionDays, 90);

    // 急停不可突破！
    assert.equal(res.json.auditStatus.level, 'off', 'XKEEL_AUDIT_LEVEL=off 急停时生效档位必须保持 off');
    assert.equal(res.json.auditStatus.envLocked, true);
    assert.equal(res.json.auditStatus.rawLogEnabled, false);

    // 公司 Git 已自动提交且工作区干净
    const headAfter = git(h.companyDir, 'rev-parse', 'HEAD');
    assert.notEqual(headAfter, headBefore);
    assert.equal(git(h.companyDir, 'status', '--porcelain'), '');

    // 热重载已生效：/api/overview 立即反映新公司名与新并发上限
    const ov = await h.req('GET', '/api/overview', { as: 'read' });
    assert.equal(ov.json.company.name, '海港旗舰公司');
    assert.equal(ov.json.concurrency.limit, 6);
    assert.equal(ov.json.concurrency.perAdapter['stub-dev'].limit, 4);
    assert.equal(ov.json.automations.enabled, false);

    // 允许清空 mission 与 eventsRetentionDays
    const clearRes = await h.req('PATCH', '/api/company', {
      body: { mission: null, audit: { eventsRetentionDays: null } },
    });
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.json.company.mission, undefined);
    assert.equal(clearRes.json.company.audit.eventsRetentionDays, undefined);
  });

  it('PATCH /api/projects/:id 严禁设置 unsandboxed（400），合法修改落盘提交热重载并保留原 worktree 配置，不突破急停', async () => {
    const h = await bootHarness({ auditEnv: auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'off' }) });
    const headBefore = git(h.companyDir, 'rev-parse', 'HEAD');

    // 严禁把 executionMode 设为 unsandboxed
    const badMode = await h.req('PATCH', '/api/projects/demo', { body: { executionMode: 'unsandboxed' } });
    assert.equal(badMode.status, 400);
    assert.equal(git(h.companyDir, 'rev-parse', 'HEAD'), headBefore);

    // 未知字段 400，不存在项目 404
    assert.equal((await h.req('PATCH', '/api/projects/demo', { body: { repo: '/tmp/hijack' } })).status, 400);
    assert.equal((await h.req('PATCH', '/api/projects/ghost', { body: { name: 'x' } })).status, 404);

    // 合法更新
    const ok = await h.req('PATCH', '/api/projects/demo', {
      body: {
        name: '演示仓库 v2',
        executionMode: 'auto_in_sandbox',
        auditLevel: 'full',
        verifyCmd: 'npm test',
      },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.project.name, '演示仓库 v2');
    assert.equal(ok.json.project.executionMode, 'auto_in_sandbox');
    assert.equal(ok.json.project.auditLevel, 'full');
    assert.equal(ok.json.project.verify_cmd, 'npm test');
    assert.deepEqual(ok.json.project.worktree.copy, ['.env.local'], '既有 worktree 配置不得丢失');
    // 急停仍锁死单项目 full
    assert.equal(ok.json.auditStatus.envLocked, true);
    assert.equal(ok.json.effectiveAudit.level, 'off');
    assert.equal(ok.json.effectiveAudit.recordRawLog, false);
    assert.notEqual(git(h.companyDir, 'rev-parse', 'HEAD'), headBefore);
    assert.equal(git(h.companyDir, 'status', '--porcelain'), '');

    // 清空 auditLevel 与 verifyCmd
    const cleared = await h.req('PATCH', '/api/projects/demo', {
      body: { auditLevel: null, verifyCmd: null },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.project.auditLevel, undefined);
    assert.equal(cleared.json.project.verify_cmd, undefined);
  });

  it('POST /api/projects 支持 managed（自动 git init）与 external，并拦截非法 ID、unsandboxed、越界/互相包含路径', async () => {
    const h = await bootHarness();
    const extRepo = makeRepo(path.join(h.root, 'external-repo'));
    const nonGitDir = path.join(h.root, 'plain-dir');
    mkdirSync(nonGitDir, { recursive: true });
    // 在公司目录内部伪造一个子 Git 仓库，必须被互相包含校验拦截
    const insideCompanyRepo = makeRepo(path.join(h.companyDir, 'sub-repo'));
    // 在 dataDir 内部伪造一个子 Git 仓库，必须被互相包含校验拦截
    const insideDataRepo = makeRepo(path.join(h.dataDir, 'sub-data-repo'));

    // 1) 各类非法输入均返回 400
    const badPayloads: Array<[string, unknown]> = [
      ['非法 ID 含大写', { id: 'BadId', name: 'x', kind: 'managed' }],
      ['非法 ID 含穿越', { id: '../escape', name: 'x', kind: 'managed' }],
      ['重复项目 ID', { id: 'demo', name: 'x', kind: 'managed' }],
      ['禁止 unsandboxed', { id: 'p-badmode', name: 'x', kind: 'managed', executionMode: 'unsandboxed' }],
      ['managed 传入 repo', { id: 'p-mrepo', name: 'x', kind: 'managed', repo: extRepo }],
      ['external 缺 repo', { id: 'p-norepo', name: 'x', kind: 'external' }],
      ['external 相对路径', { id: 'p-rel', name: 'x', kind: 'external', repo: 'relative/path' }],
      ['external 含 .. 穿越段', { id: 'p-dotdot', name: 'x', kind: 'external', repo: `${extRepo}/../external-repo` }],
      ['external 路径不存在', { id: 'p-missing', name: 'x', kind: 'external', repo: path.join(h.root, 'does-not-exist') }],
      ['external 非 Git 目录', { id: 'p-nongit', name: 'x', kind: 'external', repo: nonGitDir }],
      ['external 与公司目录互相包含', { id: 'p-in-co', name: 'x', kind: 'external', repo: insideCompanyRepo }],
      ['external 与 dataDir 互相包含', { id: 'p-in-data', name: 'x', kind: 'external', repo: insideDataRepo }],
      ['非法分支名（参数注入）', { id: 'p-badbr', name: 'x', kind: 'managed', targetBranch: '--upload-pack=evil' }],
      ['主管不存在', { id: 'p-badmgr', name: 'x', kind: 'managed', manager: 'ghost' }],
    ];
    for (const [label, body] of badPayloads) {
      const r = await h.req('POST', '/api/projects', { body });
      assert.equal(r.status, 400, `${label} 应返回 400，实际 ${r.status}: ${r.text}`);
    }

    // 2) managed 项目：自动 git init 工作区、写入 YAML 提交并热重载
    const managedRes = await h.req('POST', '/api/projects', {
      body: {
        id: 'harbor-lab',
        name: '海港托管项目',
        kind: 'managed',
        executionMode: 'auto_in_sandbox',
        verifyCmd: process.platform === 'win32' ? 'echo ok' : 'true',
      },
    });
    assert.equal(managedRes.status, 201, managedRes.text);
    assert.equal(managedRes.json.project.id, 'harbor-lab');
    assert.equal(managedRes.json.project.kind, 'managed');
    assert.equal(managedRes.json.project.targetBranch, 'main');
    assert.equal(managedRes.json.project.executionMode, 'auto_in_sandbox');
    const wsPath = path.join(h.companyDir, 'workspaces', 'harbor-lab');
    assert.equal(existsSync(path.join(wsPath, '.git')), true, 'managed 项目必须自动 git init');
    assert.equal(git(wsPath, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(existsSync(path.join(h.companyDir, '.xkeel', 'projects', 'harbor-lab.yaml')), true);

    // 3) external 项目：关联外部仓库、写 YAML 提交并热重载
    const extRes = await h.req('POST', '/api/projects', {
      body: {
        id: 'ext-app',
        name: '外部业务仓',
        kind: 'external',
        repo: extRepo,
      },
    });
    assert.equal(extRes.status, 201, extRes.text);
    assert.equal(extRes.json.project.id, 'ext-app');
    assert.equal(extRes.json.project.kind, 'external');
    assert.equal(extRes.json.project.targetBranch, 'main');
    assert.equal(extRes.json.project.executionMode, 'guarded');

    // 验证配置已热重载
    const companyView = await h.req('GET', '/api/company', { as: 'read' });
    const ids = companyView.json.projects.map((p: any) => p.id).sort();
    assert.deepEqual(ids, ['demo', 'ext-app', 'harbor-lab']);
  });
});
