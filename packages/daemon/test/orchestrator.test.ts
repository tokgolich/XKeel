/**
 * 调度器全链路（RFC §3.1、§3.3、§4、§4.4）：真实 Daemon + 真实 SQLite + 真实 Git 仓库 + 沙箱 verify_cmd，
 * Agent 用 StubAdapter（零 Token）替身，主管通过真实 MCP 客户端调用 5 个原语。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter, type StubScript, type StubStep, type TaskResult, type TurnSpec } from '@xkeel/core';

import { startDaemon, type RunningDaemon } from '../src/index.ts';
import type { OrchestratorLimits } from '../src/runtime/orchestrator.ts';
import { RawLog } from '../src/runtime/raw-log.ts';
import { git, makeCompany, type CompanyFixture } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const verifyFileCmd = (file: string): string =>
  process.platform === 'win32'
    ? `node -e "process.exit(require('node:fs').existsSync('${file}')?0:1)"`
    : `test -f ${file}`;

const result = (status: TaskResult['status'], summary = 'done'): TaskResult => ({
  status,
  summary,
  changed_files: [],
  verification_notes: '',
  open_questions: status === 'needs_input' ? ['需要老板确认'] : [],
});
const done = (status: TaskResult['status'] = 'completed', summary = 'done'): StubStep => ({
  emit: { type: 'completed', result: result(status, summary), finalText: summary },
});
const session = (id: string): StubStep => ({ emit: { type: 'session_started', sessionId: id } });

/** 员工脚本：在 Worktree 里写文件（可选提交）后交卷 */
function writeFiles(files: Record<string, string>, commit = true, check?: (spec: TurnSpec) => void): StubStep {
  return {
    run: async (spec) => {
      check?.(spec);
      for (const [f, c] of Object.entries(files)) writeFileSync(path.join(spec.cwd, f), c);
      if (commit) {
        git(spec.cwd, 'add', '-A');
        git(spec.cwd, 'commit', '-q', '-m', `add ${Object.keys(files).join(',')}`);
      }
    },
  };
}

/** 以主管身份调用 MCP 原语（真实 Streamable HTTP 客户端） */
async function mcp(spec: TurnSpec, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any; text: string }> {
  const server = spec.mcpServers?.[0];
  assert.ok(server, '主管轮次必须挂载 xkeel MCP');
  const client = new Client({ name: 'stub-manager', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: `Bearer ${server.bearer}` } },
  });
  await client.connect(transport);
  try {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    const text = r.content[0]?.text ?? '';
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* 错误信息是纯文本 */
    }
    return { isError: Boolean(r.isError), data, text };
  } finally {
    await client.close();
  }
}

interface Booted {
  d: RunningDaemon;
  mgr: StubAdapter;
  dev: StubAdapter;
  fixture: CompanyFixture;
  root: string;
  post: (p: string, body: unknown) => Promise<{ status: number; json: any }>;
  get: (p: string) => Promise<any>;
  plan: (id: string) => Promise<any>;
  task: (id: string) => Promise<any>;
  waitFor: (what: string, fn: () => Promise<boolean>, ms?: number) => Promise<void>;
  cookie: string;
}

async function boot(o: {
  verifyCmd?: string;
  global?: number;
  limits?: Partial<OrchestratorLimits>;
  mgr?: StubScript[];
  dev?: StubScript[];
  reuse?: { root: string; fixture: CompanyFixture };
  rawLog?: (root: string) => RawLog;
  enableRawLogAudit?: boolean;
}): Promise<Booted> {
  const root = o.reuse?.root ?? mkdtempSync(path.join(tmpdir(), 'xkeel-orch-'));
  if (!o.reuse) roots.push(root);
  const fixture =
    o.reuse?.fixture ??
    makeCompany(root, { ...(o.verifyCmd ? { verifyCmd: o.verifyCmd } : {}), ...(o.global ? { global: o.global } : {}) });
  const mgr = new StubAdapter(o.mgr ?? []);
  const dev = new StubAdapter(o.dev ?? []);
  const d = await startDaemon({
    dataDir: path.join(root, 'data'),
    port: 0,
    companyDir: fixture.companyDir,
    watchConfig: false,
    adapters: new Map([
      ['stub-mgr', mgr],
      ['stub-dev', dev],
    ]),
    limits: { managerDebounceMs: 10, ...o.limits },
    ...(o.rawLog ? { rawLog: o.rawLog(path.join(root, 'data')) } : {}),
    ...(o.enableRawLogAudit ? { auditEnv: { level: 'full', rawLog: 'on', rawLogRetentionDays: 14, eventsRetentionDays: null } } : {}),
  });
  daemons.push(d);
  const base = `http://127.0.0.1:${d.port}`;
  const login = await fetch(d.loginUrl, { redirect: 'manual' });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
  const post = async (p: string, body: unknown) => {
    const r = await fetch(base + p, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const get = async (p: string) => (await fetch(base + p, { headers: { cookie } })).json() as Promise<any>;
  const waitFor = async (what: string, fn: () => Promise<boolean>, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return {
    d,
    mgr,
    dev,
    fixture,
    root,
    post,
    get,
    plan: async (id) => (await get(`/api/plans/${id}`)).plan,
    task: async (id) => (await get(`/api/tasks/${id}`)).task,
    waitFor,
    cookie,
  };
}

const planIs = (b: Booted, id: string, state: string) => async () => (await b.plan(id)).state === state;
const taskIs = (b: Booted, id: string, state: string) => async () => (await b.task(id)).state === state;

describe('主管统筹全链路（Plan Gate → DAG 派发 → 沙箱 Verify → 主管验收合并 → 汇总 → 老板合并）', () => {
  it('两个有依赖的子任务按 DAG 顺序完成，最终进入目标分支', async () => {
    const ids: Record<string, string> = {};
    let firstToken = '';
    let firstUrl = '';
    const b = await boot({
      verifyCmd: verifyFileCmd('a.txt'),
      mgr: [
        {
          steps: [
            session('mgr-session-1'),
            {
              run: async (spec) => {
                firstToken = spec.mcpServers?.[0]?.bearer ?? '';
                firstUrl = spec.mcpServers?.[0]?.url ?? '';
                assert.equal(spec.mode, 'manager');
                const roster = await mcp(spec, 'roster_list');
                assert.deepEqual(roster.data.map((e: { id: string }) => e.id).sort(), ['dev', 'mgr']);
                const r = await mcp(spec, 'plan_propose', {
                  summary: '先做 a 再做 b',
                  tasks: [
                    { key: 'b', title: '任务 B', brief: '写 b.txt', employee: 'dev', depends_on: ['a'] },
                    { key: 'a', title: '任务 A', brief: '写 a.txt', employee: 'dev' },
                  ],
                });
                assert.equal(r.isError, false, r.text);
                assert.equal(r.data.plan_state, 'PLAN_PENDING');
                for (const t of r.data.tasks) ids[t.title] = t.id;
              },
            },
            done(),
          ],
        },
        {
          steps: [
            {
              run: async (spec) => {
                assert.equal(spec.sessionId, 'mgr-session-1', '同一 Plan 的主管会话优先 resume');
                const a = ids['任务 A'] as string;
                const inspect = await mcp(spec, 'task_inspect', { task_id: a });
                assert.match(inspect.data.diff_stat, /a\.txt/, 'diff 由 Daemon 客观采集');
                assert.equal(inspect.data.verify.passed, true);
                assert.match(inspect.data.employee_result, /^<untrusted_employee_output>/, '员工自述包裹为不可信数据');
                const diff = await mcp(spec, 'task_diff', { task_id: a });
                const r = await mcp(spec, 'task_review_decision', { task_id: a, decision: 'approve', head: diff.data.head });
                assert.equal(r.data.state, 'COMPLETED', r.text);
              },
            },
            done(),
          ],
        },
        {
          steps: [
            {
              run: async (spec) => {
                const diff = await mcp(spec, 'task_diff', { task_id: ids['任务 B'] });
                const r = await mcp(spec, 'task_review_decision', { task_id: ids['任务 B'], decision: 'approve', head: diff.data.head });
                assert.equal(r.data.state, 'COMPLETED', r.text);
              },
            },
            done(),
          ],
        },
        { steps: [{ run: async (spec) => assert.match(spec.prompt, /总结/) }, done('completed', '交付了 a.txt 与 b.txt')] },
      ],
      dev: [
        { steps: [writeFiles({ 'a.txt': 'A\n' }), done()] },
        {
          steps: [
            // b 依赖 a：必须从“已合并 a 的集成分支”切出，且员工忘记提交时由 Daemon 代提交
            writeFiles({ 'b.txt': 'B\n' }, false, (spec) => assert.ok(existsSync(path.join(spec.cwd, 'a.txt')), 'b 的 Worktree 应包含 a 的改动')),
            done(),
          ],
        },
      ],
    });

    const { json } = await b.post('/api/plans', { projectId: 'demo', title: '两步走', goal: '写 a.txt 和 b.txt' });
    const planId = json.plan.id as string;
    await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    await b.waitFor('Plan Gate', planIs(b, planId, 'PLAN_PENDING'));

    // 轮次结束后凭据立即作废
    const stale = await fetch(firstUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${firstToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(stale.status, 401);

    // Plan Gate 期间不派发
    assert.equal(b.dev.startedTurns.length, 0);
    const inbox = await b.get('/api/inbox');
    assert.deepEqual(inbox.plans.map((p: { id: string }) => p.id), [planId]);

    await b.post(`/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' });
    await b.waitFor('READY_FOR_BOSS', planIs(b, planId, 'READY_FOR_BOSS'), 30_000);
    assert.equal(b.mgr.startedTurns.length, 4, '规划 + 2 次验收 + 汇总');
    assert.equal(b.dev.startedTurns.length, 2);

    const tasks = (await b.get(`/api/plans/${planId}`)).tasks;
    assert.ok(tasks.every((t: { state: string }) => t.state === 'COMPLETED'));
    await b.d.orchestrator.idle();

    // 主工作区正检出 main，但有重叠的本地文件：不合并，文件不动（ADR-0005）
    writeFileSync(path.join(b.fixture.repo, 'b.txt'), '我的\n');
    const blocked = await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_MERGE_CONFIRMED' });
    assert.equal(blocked.status, 409);
    assert.deepEqual([blocked.json.code, blocked.json.files], ['local_changes_overlap', ['b.txt']]);
    assert.equal((await b.plan(planId)).state, 'READY_FOR_BOSS');
    assert.equal(readFileSync(path.join(b.fixture.repo, 'b.txt'), 'utf8'), '我的\n');
    rmSync(path.join(b.fixture.repo, 'b.txt'));

    const merged = await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_MERGE_CONFIRMED' });
    assert.equal(merged.status, 200, JSON.stringify(merged.json));
    assert.equal(merged.json.plan.state, 'MERGED');
    assert.equal(readFileSync(path.join(b.fixture.repo, 'b.txt'), 'utf8').replaceAll('\r\n', '\n'), 'B\n');
    // 干净的 Worktree 已清理
    for (const t of tasks) assert.equal(existsSync(t.worktreePath), false);
  });
});

describe('老板直派：Verify 自修、老板验收打回、快进合并', () => {
  it('verify 失败自动附报错打回；老板打回再改；目标分支未检出时快进', async () => {
    const b = await boot({
      verifyCmd: verifyFileCmd('ok.txt'),
      dev: [
        { steps: [session('dev-s1'), writeFiles({ 'x.txt': 'x\n' }), done()] },
        {
          steps: [
            writeFiles({ 'ok.txt': 'ok\n' }, true, (spec) => {
              assert.equal(spec.sessionId, 'dev-s1', '自修轮次 resume 原会话');
              assert.match(spec.prompt, /verify_cmd 未通过/);
            }),
            done(),
          ],
        },
        {
          steps: [
            writeFiles({ 'ok.txt': 'ok v2\n' }, true, (spec) => assert.match(spec.prompt, /老板审核反馈：改成 v2/)),
            done(),
          ],
        },
      ],
    });
    const r = await b.post('/api/direct-dispatch', { projectId: 'demo', title: '写 ok', brief: '写 ok.txt', employeeId: 'dev' });
    assert.equal(r.status, 201);
    const taskId = r.json.task.id as string;
    const planId = r.json.plan.id as string;

    await b.waitFor('首次验收', taskIs(b, taskId, 'REVIEWING'));
    let t = await b.task(taskId);
    assert.equal(t.ctx.reworkCount, 1, 'verify 自修计入重做次数');
    assert.equal(t.verify.passed, true);

    // 直派任务由老板验收；主管不能插手，老板也不能对主管任务越权（见上一组用例）
    assert.equal((await b.post(`/api/tasks/${taskId}/review`, { decision: 'request_changes' })).status, 400, '打回必须附反馈');
    await b.post(`/api/tasks/${taskId}/review`, { decision: 'request_changes', feedback: '改成 v2' });
    await b.waitFor('二次验收', taskIs(b, taskId, 'REVIEWING'));
    t = await b.task(taskId);
    assert.equal(t.ctx.reworkCount, 2);

    const ok = await b.post(`/api/tasks/${taskId}/review`, { decision: 'approve' });
    assert.equal(ok.json.task.state, 'COMPLETED');
    await b.waitFor('READY_FOR_BOSS', planIs(b, planId, 'READY_FOR_BOSS'));
    assert.equal(b.mgr.startedTurns.length, 0, '直派全程不唤醒主管');

    // 老板主工作区切到别的分支 → main 未被检出 → Daemon 可安全快进
    git(b.fixture.repo, 'checkout', '-q', '-b', 'boss-wip');
    const merged = await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_MERGE_CONFIRMED' });
    assert.equal(merged.json.plan.state, 'MERGED');
    assert.equal(git(b.fixture.repo, 'show', 'main:ok.txt'), 'ok v2');
  });
});

describe('审批与风控（RFC §6.3）', () => {
  it('ALLOW 静默放行、HARD_DENY 直接拒绝、ASK_BOSS 挂起等老板；审批期间墙钟暂停，批准后按剩余时间继续计时', async () => {
    const b = await boot({
      limits: { turnTimeoutMs: 400 },
      dev: [
        {
          // StubAdapter 的 awaitApproval 是分支点：后续步骤写在 onAllow / onDeny 里
          steps: [
            { emit: { type: 'approval_required', request: { approvalId: 'r1', toolName: 'Read', input: { file_path: 'README.md' } } } },
            {
              awaitApproval: 'r1',
              onDeny: [done('blocked', 'unexpected deny')],
              onAllow: [
                { emit: { type: 'approval_required', request: { approvalId: 'r2', toolName: 'Bash', input: { command: 'cat ~/.ssh/id_ed25519' } } } },
                {
                  awaitApproval: 'r2',
                  onAllow: [done('blocked', 'unexpected allow')],
                  onDeny: [
                    { emit: { type: 'approval_required', request: { approvalId: 'r3', toolName: 'Bash', input: { command: 'npm publish' } } } },
                    // 批准后继续长时间运行：应在剩余墙钟耗尽时超时
                    { awaitApproval: 'r3', onAllow: [{ hang: true }], onDeny: [done('blocked', 'denied')] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const r = await b.post('/api/direct-dispatch', { projectId: 'demo', title: '发布', brief: 'publish', employeeId: 'dev' });
    const taskId = r.json.task.id as string;
    await b.waitFor('审批挂起', taskIs(b, taskId, 'APPROVAL_PENDING'));

    const detail = await b.get(`/api/tasks/${taskId}`);
    assert.equal(detail.pendingApproval.toolName, 'Bash');
    assert.equal(detail.pendingApproval.status, 'pending');
    assert.deepEqual(
      b.dev.approvalResponses.map((x) => [x.approvalId, x.decision.behavior]),
      [
        ['r1', 'allow'],
        ['r2', 'deny'],
      ],
    );
    // 墙钟 400ms：审批等待期间暂停，等 600ms 仍不应超时
    await new Promise((res) => setTimeout(res, 600));
    assert.equal((await b.task(taskId)).state, 'APPROVAL_PENDING');

    const allowedAt = Date.now();
    await b.post(`/api/tasks/${taskId}/events`, { type: 'APPROVAL_ALLOWED' });
    assert.deepEqual(b.dev.approvalResponses[2], { approvalId: 'r3', decision: { behavior: 'allow' } });
    assert.equal((await b.get(`/api/tasks/${taskId}`)).pendingApproval, null);
    await b.waitFor('批准后剩余墙钟耗尽超时', taskIs(b, taskId, 'TIMED_OUT'), 3_000);
    // 审批前只跑了几毫秒，剩余墙钟应接近 400ms：既不能立刻超时（审批等待被计入），也不能远超剩余时间；
    // Windows CI 高并发下 SQLite/HTTP 与 15.6ms 定时器粒度存在较大调度抖动，给予合理余量但仍严格限制在短窗口内。
    const elapsed = Date.now() - allowedAt;
    const maxJitterMs = process.platform === 'win32' ? 1_200 : 300;
    assert.ok(elapsed >= 250, `审批等待不应计入墙钟（批准后 ${elapsed}ms 就超时了）`);
    assert.ok(elapsed < 400 + maxJitterMs, `超时只计剩余时间（实际 ${elapsed}ms）`);
  });

  it('审批等待超时自动拒绝并提示员工', async () => {
    const b = await boot({
      limits: { approvalWaitMs: 100 },
      dev: [
        {
          steps: [
            { emit: { type: 'approval_required', request: { approvalId: 'p', toolName: 'Bash', input: { command: 'npm publish' } } } },
            { awaitApproval: 'p', onAllow: [done()], onDeny: [done('needs_input', '没拿到批准')] },
          ],
        },
      ],
    });
    const r = await b.post('/api/direct-dispatch', { projectId: 'demo', title: '发布', brief: 'publish', employeeId: 'dev' });
    const taskId = r.json.task.id as string;
    await b.waitFor('超时拒绝后员工请求澄清', taskIs(b, taskId, 'NEEDS_INPUT'));
    const resp = b.dev.approvalResponses[0];
    assert.equal(resp?.decision.behavior, 'deny');
    assert.match(resp?.decision.behavior === 'deny' ? resp.decision.message : '', /未在时限内批准/);
  });
});

describe('并发槽、打断、墙钟超时与重试', () => {
  it('全局并发 1：第二个任务排队；取消第一个后补位；超时后老板重试 resume', async () => {
    let markT1Started!: () => void;
    const t1Started = new Promise<void>((resolve) => {
      markT1Started = resolve;
    });
    const b = await boot({
      global: 1,
      limits: { turnTimeoutMs: 30_000 },
      dev: [
        {
          steps: [
            {
              run: async () => {
                markT1Started();
              },
            },
            { hang: true },
          ],
        },
        { steps: [session('s-two'), { hang: true }] },
        { steps: [{ run: async (spec) => assert.equal(spec.sessionId, 's-two') }, writeFiles({ 'r.txt': 'r\n' }, true, (spec) => assert.match(spec.prompt, /老板：换个思路/)), done()] },
      ],
    });
    // 全局 turnTimeoutMs=30s 保证慢速 VM 上 t1 绝不会在排队断言前提前超时释放槽位；
    // t2 单独传 wallClockMs=800（受 <= turnTimeoutMs 钳位）验证取消补位后的墙钟超时与重试 resume。
    const t1 = (await b.post('/api/direct-dispatch', { projectId: 'demo', title: '一', brief: '1', employeeId: 'dev' })).json.task.id;
    await t1Started;
    await b.waitFor('t1 运行', taskIs(b, t1, 'RUNNING'));
    const t2 = (
      await b.d.orchestrator.directDispatch({
        projectId: 'demo',
        title: '二',
        brief: '2',
        employeeId: 'dev',
        wallClockMs: 800,
      })
    ).task.id;
    await new Promise((res) => setTimeout(res, 100));
    assert.equal((await b.task(t1)).state, 'RUNNING', '第一个任务仍在占用唯一并发槽');
    assert.equal((await b.task(t2)).state, 'QUEUED', '全局并发 1，第二个任务必须排队');

    await b.post(`/api/tasks/${t1}/events`, { type: 'BOSS_CANCEL' });
    assert.equal((await b.task(t1)).state, 'CANCELLED');
    assert.equal(b.dev.cancelledTurns.length, 1, '取消即 kill 员工轮次');

    await b.waitFor('t2 补位并超时', taskIs(b, t2, 'TIMED_OUT'));
    assert.equal(b.dev.cancelledTurns.length, 2);
    await b.post(`/api/tasks/${t2}/events`, { type: 'RETRY', note: '换个思路' });
    await b.waitFor('重试后交卷', taskIs(b, t2, 'REVIEWING'));
  });

  it('适配器连续失败熔断，老板恢复后继续派发', async () => {
    const fail: StubScript = { steps: [{ emit: { type: 'failed', error: 'boom' } }] };
    const b = await boot({ limits: { adapterFailureThreshold: 2 }, dev: [fail, fail, { steps: [done()] }] });
    const ids: string[] = [];
    for (const n of ['1', '2']) {
      ids.push((await b.post('/api/direct-dispatch', { projectId: 'demo', title: n, brief: n, employeeId: 'dev' })).json.task.id);
      await b.waitFor(`任务 ${n} 失败`, taskIs(b, ids.at(-1) as string, 'FAILED'));
    }
    const company = await b.get('/api/company');
    assert.deepEqual(company.adapters.find((a: { type: string }) => a.type === 'stub-dev'), { type: 'stub-dev', online: false, consecutiveFailures: 2 });

    const t3 = (await b.post('/api/direct-dispatch', { projectId: 'demo', title: '3', brief: '3', employeeId: 'dev' })).json.task.id;
    await new Promise((res) => setTimeout(res, 100));
    assert.equal((await b.task(t3)).state, 'QUEUED', '熔断期间不派单');

    await b.post('/api/adapters/stub-dev/reset', {});
    await b.waitFor('恢复后派发', taskIs(b, t3, 'REVIEWING'));
  });
});

describe('主管原语的边界与护栏', () => {
  it('plan_propose 校验、跨计划越权拒绝、ask_boss 非阻塞挂起、老板答复后再唤醒、打回重规划、空转判失败', async () => {
    let foreignTask = '';
    const b = await boot({
      mgr: [
        {
          steps: [
            {
              run: async (spec) => {
                const many = Array.from({ length: 11 }, (_, i) => ({ key: `t${i}`, title: 't', brief: 'b', employee: 'dev' }));
                assert.match((await mcp(spec, 'plan_propose', { summary: 's', tasks: many })).text, /10|too_big|最多|<=10/i);
                const cyc = await mcp(spec, 'plan_propose', {
                  summary: 's',
                  tasks: [
                    { key: 'a', title: 'a', brief: 'a', employee: 'dev', depends_on: ['b'] },
                    { key: 'b', title: 'b', brief: 'b', employee: 'dev', depends_on: ['a'] },
                  ],
                });
                assert.equal(cyc.isError, true);
                assert.match(cyc.text, /环/);
                const ghost = await mcp(spec, 'plan_propose', { summary: 's', tasks: [{ key: 'a', title: 'a', brief: 'a', employee: 'ghost' }] });
                assert.match(ghost.text, /不在花名册/);
                const cross = await mcp(spec, 'task_inspect', { task_id: foreignTask });
                assert.equal(cross.isError, true);
                assert.match(cross.text, /本计划/);
                const cross2 = await mcp(spec, 'task_review_decision', { task_id: foreignTask, decision: 'approve' });
                assert.match(cross2.text, /本计划/);
                const q = await mcp(spec, 'ask_boss', { question: '用 MySQL 还是 SQLite？', options: ['MySQL', 'SQLite'] });
                assert.equal(q.data.plan_state, 'AWAITING_BOSS');
              },
            },
            done(),
          ],
        },
        {
          steps: [
            {
              run: async (spec) => {
                assert.match(spec.prompt, /老板指示[\s\S]*用 SQLite/, '老板答复以 boss_overrides 注入');
                const r = await mcp(spec, 'plan_propose', { summary: 's', tasks: [{ key: 'a', title: '建表', brief: '用 SQLite 建表', employee: 'dev' }] });
                assert.equal(r.data.plan_state, 'PLAN_PENDING', r.text);
              },
            },
            done(),
          ],
        },
        { steps: [done()] }, // 打回重规划后，主管空转结束本轮 → 判定失败
      ],
      dev: [{ steps: [{ hang: true }] }],
    });
    foreignTask = (await b.post('/api/direct-dispatch', { projectId: 'demo', title: '别人的', brief: 'x', employeeId: 'dev' })).json.task.id;

    const planId = (await b.post('/api/plans', { projectId: 'demo', title: '选型', goal: '存储层' })).json.plan.id;
    await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    await b.waitFor('主管提问', planIs(b, planId, 'AWAITING_BOSS'));
    assert.deepEqual((await b.plan(planId)).bossQuestion, { question: '用 MySQL 还是 SQLite？', options: ['MySQL', 'SQLite'] });

    await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_ANSWERED', note: '用 SQLite' });
    await b.waitFor('重新提交计划', planIs(b, planId, 'PLAN_PENDING'));
    const proposed = (await b.get(`/api/plans/${planId}`)).tasks;
    assert.equal(proposed.length, 1);

    await b.post(`/api/plans/${planId}/events`, { type: 'REPLAN_REQUESTED', note: '拆细一点' });
    await b.waitFor('空转判失败', planIs(b, planId, 'FAILED'));
    const after = (await b.get(`/api/plans/${planId}`)).tasks;
    assert.ok(after.every((t: { state: string }) => t.state === 'CANCELLED'), '被打回的提案任务全部作废');
  });

  it('计划挂起等老板期间暂停自动派发，老板答复后恢复', async () => {
    const ids: Record<string, string> = {};
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-orch-'));
    roots.push(root);
    // dev 所在适配器并发 1：a 占着槽位时 b 排队；c 由另一个适配器的员工完成，用来唤醒主管
    const fixture = makeCompany(root, {
      perAdapterDefault: 1,
      employees: [
        { id: 'dev', adapter: 'stub-dev' },
        { id: 'dev2', adapter: 'stub-mgr' },
      ],
    });
    const b = await boot({
      reuse: { root, fixture },
      mgr: [
        {
          steps: [
            {
              run: async (spec) => {
                const r = await mcp(spec, 'plan_propose', {
                  summary: 's',
                  tasks: [
                    { key: 'a', title: 'a', brief: 'a', employee: 'dev' },
                    { key: 'b', title: 'b', brief: 'b', employee: 'dev' },
                    { key: 'c', title: 'c', brief: 'c', employee: 'dev2' },
                  ],
                });
                for (const t of r.data.tasks) ids[t.title] = t.id;
              },
            },
            done(),
          ],
        },
        { steps: [done()] }, // c 的员工轮次（与主管共用 stub-mgr 适配器）
        { steps: [{ run: async (spec) => void (await mcp(spec, 'ask_boss', { question: '要不要继续？' })) }, done()] },
        { steps: [{ hang: true }] }, // 老板答复后的主管轮次
      ],
      dev: [{ steps: [{ hang: true }] }, { steps: [{ hang: true }] }],
    });
    const planId = (await b.post('/api/plans', { projectId: 'demo', title: 'p', goal: 'g' })).json.plan.id;
    await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    await b.waitFor('Plan Gate', planIs(b, planId, 'PLAN_PENDING'));
    await b.post(`/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' });
    await b.waitFor('主管提问挂起', planIs(b, planId, 'AWAITING_BOSS'));
    assert.equal((await b.task(ids.a as string)).state, 'RUNNING');
    assert.equal((await b.task(ids.b as string)).state, 'QUEUED');

    // 释放 a 的槽位：计划挂起中，b 不得被派发
    await b.post(`/api/tasks/${ids.a}/events`, { type: 'BOSS_CANCEL' });
    await new Promise((res) => setTimeout(res, 150));
    assert.equal((await b.task(ids.b as string)).state, 'QUEUED', 'AWAITING_BOSS 期间暂停自动派发');

    await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_ANSWERED', note: '继续' });
    await b.waitFor('答复后恢复派发', taskIs(b, ids.b as string, 'RUNNING'));
  });

  it('主管唤醒达到上限后挂起等老板，不再自动唤醒', async () => {
    let taskId = '';
    const b = await boot({
      limits: { maxManagerWakes: 1 },
      mgr: [
        {
          steps: [
            {
              run: async (spec) => {
                const r = await mcp(spec, 'plan_propose', { summary: 's', tasks: [{ key: 'a', title: 'a', brief: 'a', employee: 'dev' }] });
                taskId = r.data.tasks[0].id;
              },
            },
            done(),
          ],
        },
      ],
      dev: [{ steps: [writeFiles({ 'a.txt': 'a\n' }), done()] }],
    });
    const planId = (await b.post('/api/plans', { projectId: 'demo', title: 'p', goal: 'g' })).json.plan.id;
    await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    await b.waitFor('Plan Gate', planIs(b, planId, 'PLAN_PENDING'));
    await b.post(`/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' });
    await b.waitFor('唤醒上限挂起', planIs(b, planId, 'AWAITING_BOSS'));
    assert.equal((await b.task(taskId)).state, 'REVIEWING');
    assert.match((await b.plan(planId)).bossQuestion.question, /唤醒次数已达上限/);
    assert.equal(b.mgr.startedTurns.length, 1);
  });
});

describe('Daemon 重启对账', () => {
  it('运行中的任务标记为 INTERRUPTED，落库 sessionAdapter，老板重试后继续', async () => {
    const first = await boot({ dev: [{ steps: [session('before-crash'), { hang: true }] }] });
    const taskId = (await first.post('/api/direct-dispatch', { projectId: 'demo', title: '长任务', brief: 'x', employeeId: 'dev' })).json.task.id;
    await first.waitFor('运行中', taskIs(first, taskId, 'RUNNING'));
    await first.waitFor('sessionAdapter 落库', async () => first.d.store.getTask(taskId)?.sessionAdapter === 'stub-dev');
    await first.d.close();
    daemons.splice(daemons.indexOf(first.d), 1);

    const second = await boot({
      reuse: { root: first.root, fixture: first.fixture },
      dev: [{ steps: [{ run: async (spec) => assert.equal(spec.sessionId, 'before-crash') }, done()] }],
    });
    assert.equal((await second.task(taskId)).state, 'INTERRUPTED');
    assert.equal(second.d.store.getTask(taskId)?.sessionAdapter, 'stub-dev');
    await second.post(`/api/tasks/${taskId}/events`, { type: 'RETRY' });
    await second.waitFor('续跑完成', taskIs(second, taskId, 'REVIEWING'));
  });

  it('无沙箱任务崩溃期间主仓被篡改钩子，重启对账自动补做主仓核对并冻结计划', async () => {
    const { createUnsandboxedGrant } = await import('../src/runtime/trust-grants.ts');
    const first = await boot({ dev: [{ steps: [{ hang: true }] }] });
    const grant = await createUnsandboxedGrant('demo', first.fixture.repo);
    first.d.store.upsertProjectTrustGrant(grant);

    const dispatched = await first.post('/api/direct-dispatch', { projectId: 'demo', title: '无沙箱崩溃核对', brief: 'x', employeeId: 'dev' });
    const planId = dispatched.json.plan.id as string;
    const taskId = dispatched.json.task.id as string;
    await first.waitFor('运行中并落库快照', async () => {
      const t = first.d.store.getTask(taskId);
      return t?.state === 'RUNNING' && Boolean(t.preRunGitSnapshotJson);
    });

    // 模拟崩溃前主仓 .git/hooks 被注入恶意钩子，随后 Daemon 异常退出（close 时保留 preRunGitSnapshotJson 给重启核对）
    const hookFile = path.join(first.fixture.repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hookFile, '#!/bin/sh\necho tampered\n');
    await first.d.close();
    daemons.splice(daemons.indexOf(first.d), 1);

    const second = await boot({
      reuse: { root: first.root, fixture: first.fixture },
      dev: [{ steps: [done('completed', '冻结计划不得再被派发')] }],
    });
    const frozen = second.d.store.getPlan(planId);
    assert.ok(frozen?.frozenReason, '重启对账必须补核无沙箱主仓快照并冻结计划');
    assert.ok(second.d.store.listEntityEvents('plan', planId).some((e) => e.type === 'plan.security_frozen'));
    rmSync(hookFile, { force: true });
  });

  it('非过夜限流轮次保留 pendingNote，老板手动 RETRY 后重新注入并消费', async () => {
    const prompts: string[] = [];
    const b = await boot({
      limits: { minRetryAfterMs: 10 },
      dev: [
        {
          steps: [
            { run: async (spec) => void prompts.push(spec.prompt) },
            { emit: { type: 'rate_limited', retryAfterMs: 10 } },
          ],
        },
        {
          steps: [
            { run: async (spec) => void prompts.push(spec.prompt) },
            done('completed', '重试后完工'),
          ],
        },
      ],
    });
    const taskId = (await b.post('/api/direct-dispatch', { projectId: 'demo', title: '限流保note', brief: 'x', employeeId: 'dev' })).json.task.id as string;
    b.d.store.patchTask(taskId, { pendingNote: '关键说明：不可在限流中丢失' });
    await b.waitFor('进入 RATE_LIMITED', taskIs(b, taskId, 'RATE_LIMITED'));
    assert.match(b.d.store.getTask(taskId)?.pendingNote ?? '', /不可在限流中丢失/);

    await new Promise((r) => setTimeout(r, 30));
    await b.post(`/api/tasks/${taskId}/events`, { type: 'RETRY' });
    await b.waitFor('手动重试完工', taskIs(b, taskId, 'REVIEWING'));
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /不可在限流中丢失/);
    assert.equal(b.d.store.getTask(taskId)?.pendingNote, null, '真正完工后应清空 pendingNote');
  });
});

describe('用量台账 usage_stats（第 7 批）', () => {
  const usage = (inputTokens: number, outputTokens: number, costUsd?: number): StubStep => ({
    emit: { type: 'usage', inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) },
  });

  it('员工轮次按结局记账（取消 / 超时 / 失败 / 完成）；主管轮次挂在计划上；接口汇总与金额不完整标记', async () => {
    const b = await boot({
      global: 1,
      limits: { turnTimeoutMs: 800 },
      dev: [
        { steps: [usage(100, 10, 0.01), { hang: true }] },
        { steps: [usage(50, 5), { hang: true }] },
        { steps: [usage(20, 2, 0.02), { emit: { type: 'failed', error: 'boom' } }] },
        { steps: [usage(1, 1), done()] },
      ],
      mgr: [{ steps: [usage(7, 3, 0.5), done()] }],
    });
    const dispatch = async (n: string) => (await b.post('/api/direct-dispatch', { projectId: 'demo', title: n, brief: n, employeeId: 'dev' })).json.task.id as string;
    const t1 = await dispatch('取消');
    await b.waitFor('t1 运行', taskIs(b, t1, 'RUNNING'));
    await b.post(`/api/tasks/${t1}/events`, { type: 'BOSS_CANCEL' });
    const t2 = await dispatch('超时');
    await b.waitFor('t2 超时', taskIs(b, t2, 'TIMED_OUT'));
    const t3 = await dispatch('失败');
    await b.waitFor('t3 失败', taskIs(b, t3, 'FAILED'));
    const t4 = await dispatch('完成');
    await b.waitFor('t4 交卷', taskIs(b, t4, 'REVIEWING'));
    const planId = (await b.post('/api/plans', { projectId: 'demo', title: '计划', goal: 'g' })).json.plan.id as string;
    const rows = () => b.d.store.db.prepare('SELECT * FROM usage_stats ORDER BY started_at').all() as any[];
    await b.post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    await b.waitFor('主管轮次收尾', async () => rows().some((r) => r.kind === 'manager' && r.outcome !== 'running'));

    const byTask = (id: string) => rows().find((r) => r.task_id === id);
    const expectRow = (id: string, outcome: string, input: number, output: number, cost: number | null) => {
      const r = byTask(id);
      assert.ok(r, `任务 ${id} 应有台账`);
      assert.equal(r.outcome, outcome);
      assert.equal(r.kind, 'employee');
      assert.equal(r.adapter, 'stub-dev');
      assert.equal(r.employee_id, 'dev');
      assert.equal(r.project_id, 'demo');
      assert.ok(r.plan_id);
      assert.equal(r.input_tokens, input);
      assert.equal(r.output_tokens, output);
      assert.equal(r.cost_usd, cost);
      assert.ok(r.ended_at && r.duration_ms >= 0, '收尾时写入结束时间与耗时');
    };
    // 轮次结束是异步的：等所有员工行收尾
    await b.waitFor('员工台账收尾', async () => rows().filter((r) => r.kind === 'employee').every((r) => r.outcome !== 'running'));
    expectRow(t1, 'cancelled', 100, 10, 0.01);
    expectRow(t2, 'timeout', 50, 5, null);
    expectRow(t3, 'failed', 20, 2, 0.02);
    expectRow(t4, 'completed', 1, 1, null);
    const m = rows().find((r) => r.kind === 'manager');
    assert.equal(m.plan_id, planId);
    assert.equal(m.employee_id, 'mgr');
    assert.equal(m.adapter, 'stub-mgr');
    assert.equal(m.task_id, null);
    assert.equal(m.input_tokens, 7);

    const all = await b.get('/api/usage?range=all&groupBy=adapter');
    assert.deepEqual(
      all.groups.map((g: any) => [g.key, g.turns, g.inputTokens, g.outputTokens, g.costedTurns]),
      [
        ['stub-dev', 4, 171, 18, 2],
        ['stub-mgr', 1, 7, 3, 1],
      ],
    );
    assert.equal(all.totals.turns, 5);
    assert.equal(all.totals.costedTurns, 3, '只有 3 个轮次带金额：页面据此注明金额不完整');
    assert.ok(Math.abs(all.totals.costUsd - 0.53) < 1e-9);
    const kinds = await b.get('/api/usage?range=today&groupBy=kind');
    assert.deepEqual(kinds.groups.map((g: any) => g.key).sort(), ['employee', 'manager']);
    const days = await b.get('/api/usage?range=7d&groupBy=day');
    assert.equal(days.groups.length, 1);
    assert.match(days.groups[0].key, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal((await b.get('/api/overview')).usageToday.turns, 5);
    assert.equal((await b.get(`/api/plans/${planId}`)).usage.inputTokens, 7);
    const bad = await fetch(`http://127.0.0.1:${b.d.port}/api/usage?groupBy=secret`, { headers: { cookie: '' } });
    assert.equal(bad.status, 401, '未登录不可读');
    assert.equal((await fetch(`http://127.0.0.1:${b.d.port}/api/usage?groupBy=secret`, { headers: { cookie: b.cookie } })).status, 400, 'groupBy 白名单');
    assert.equal((await fetch(`http://127.0.0.1:${b.d.port}/api/usage?range=1y`, { headers: { cookie: b.cookie } })).status, 400, 'range 白名单');
  });

  it('原始事件日志：启动时清理过期目录；轮次开始事件附上本轮日志路径', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-orch-'));
    roots.push(root);
    mkdirSync(path.join(root, 'data', 'runs', '20200101'), { recursive: true });
    const b = await boot({ reuse: { root, fixture: makeCompany(root) }, rawLog: (dataDir) => new RawLog({ dataDir }), enableRawLogAudit: true, dev: [{ steps: [done()] }] });
    assert.equal(existsSync(path.join(root, 'data', 'runs', '20200101')), false, '超过 14 天的目录在启动时清掉');
    const t = (await b.post('/api/direct-dispatch', { projectId: 'demo', title: 'x', brief: 'x', employeeId: 'dev' })).json.task.id as string;
    await b.waitFor('交卷', taskIs(b, t, 'REVIEWING'));
    const started = b.d.store.listEntityEvents('task', t).find((e) => e.type === 'task.turn_started');
    const p = (started?.payload as { turnId: string; rawLog?: string }) ?? null;
    assert.equal(p?.rawLog, path.join(root, 'data', 'runs', path.basename(path.dirname(p?.rawLog ?? '')), `${p?.turnId}.jsonl`));
  });
});
