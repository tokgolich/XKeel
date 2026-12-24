/**
 * 看完改动一步验收并合并（规格 20261224-accept-and-merge）：真实 Daemon + 真实 Git，工具用替身。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { StubAdapter, type StubScript } from '@xkeel/core';

import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { planBranch } from '../src/runtime/git-ops.ts';
import { git, makeCompany } from './helpers.ts';
import { requestUnixSocket } from '../src/cli/client.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const fileCheck = (expr: string): string => `node -e "const f=require('node:fs');process.exit(${expr}?0:1)"`;

/** 交付若干文件；evidence=false 时留下一条疑点 */
const delivers = (files: Record<string, string>, evidence = true): StubScript =>
  ({
    steps: [
      { run: async (spec) => Object.entries(files).forEach(([f, c]) => writeFileSync(path.join(spec.cwd, f), c)) },
      {
        emit: {
          type: 'completed',
          finalText: '完成',
          result: { status: 'completed', summary: '完成', changed_files: Object.keys(files), verification_notes: '', open_questions: [], ...(evidence ? { evidence: [{ claim: '写好了', source: Object.keys(files)[0] as string }] } : {}) },
        },
      },
    ],
  }) as StubScript;

async function boot(scripts: StubScript[], verifyCmd?: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-accept-'));
  roots.push(root);
  const { companyDir, repo } = makeCompany(root, verifyCmd ? { verifyCmd } : {});
  const dev = new StubAdapter(scripts);
  const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters: new Map([['stub-mgr', new StubAdapter([])], ['stub-dev', dev]]), limits: { managerDebounceMs: 60_000 } });
  daemons.push(d);
  const base = `http://127.0.0.1:${d.port}`;
  const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
  const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = { cookie, origin: base }) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const until = async (what: string, ok: () => boolean) => {
    for (const end = Date.now() + 15_000; !ok(); ) {
      if (Date.now() > end) throw new Error(`等待超时：${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const dispatch = async (title = '任务') => {
    const r = await call('POST', '/api/direct-dispatch', { projectId: 'demo', title, brief: '写文件', employeeId: 'dev' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const [taskId, planId] = [r.json.task.id as string, r.json.plan.id as string];
    await until('待验收', () => d.store.getTask(taskId)?.state === 'REVIEWING');
    const head = async () => (await call('GET', `/api/tasks/${taskId}/diff`)).json.head as string;
    return {
      taskId,
      planId,
      head,
      accept: async (o: { head?: string; acknowledgeRisks?: boolean } = {}) => call('POST', `/api/tasks/${taskId}/accept-and-merge`, { head: o.head ?? (await head()), acknowledgeRisks: o.acknowledgeRisks ?? false }),
      state: () => [d.store.getTask(taskId)?.state, d.store.getPlan(planId)?.state],
    };
  };
  const put = (f: string, s: string) => writeFileSync(path.join(repo, f), s);
  const commit = (f: string, s: string) => {
    put(f, s);
    git(repo, 'add', f);
    git(repo, 'commit', '-q', '-m', `boss ${f}`);
  };
  return { root, d, dev, repo, base, cookie, call, until, dispatch, put, commit, main: () => git(repo, 'rev-parse', 'main') };
}

const SETTLED = ['REVIEWING', 'EXECUTING'];

describe('一步验收并合并', () => {
  it('AC-1 / AC-3 / AC-11：仓库停在 main、有无关改动、没配置测试 → 一次完成，不要求勾选', async () => {
    const b = await boot([delivers({ 'a.txt': 'a\n' })]);
    const t = await b.dispatch();
    const detail = (await b.call('GET', `/api/tasks/${t.taskId}`)).json;
    assert.deepEqual(detail.acceptAndMerge, { single: true, targetBranch: 'main' });
    b.put('README.md', '我还没提交\n');
    const before = b.main();
    const r = await t.accept();
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([r.json.status, r.json.targetBranch, r.json.before, r.json.after], ['merged', 'main', before, b.main()]);
    assert.notEqual(b.main(), before);
    assert.equal(readFileSync(path.join(b.repo, 'a.txt'), 'utf8'), 'a\n');
    assert.equal(readFileSync(path.join(b.repo, 'README.md'), 'utf8'), '我还没提交\n');
    assert.deepEqual(t.state(), ['COMPLETED', 'MERGED']);
    // AC-8：重复请求不重复验收，直接返回结果
    assert.equal((await t.accept({ head: before })).json.status, 'merged');
  });

  it('AC-4：和本地文件重叠 → 什么都不变，列出文件；处理后同一个按钮重试成功', async () => {
    const b = await boot([delivers({ 'a.txt': 'a\n' })]);
    const t = await b.dispatch();
    b.put('a.txt', '我的\n');
    const before = b.main();
    const r = await t.accept();
    assert.equal(r.status, 409);
    assert.deepEqual([r.json.error, r.json.code, r.json.files], ['merge_blocked', 'local_changes_overlap', ['a.txt']]);
    assert.equal(b.main(), before);
    assert.equal(readFileSync(path.join(b.repo, 'a.txt'), 'utf8'), '我的\n');
    assert.deepEqual(t.state(), SETTLED);
    rmSync(path.join(b.repo, 'a.txt'));
    assert.equal((await t.accept()).json.status, 'merged');
  });

  it('AC-5：main 有新提交 → 先合好、重跑测试，再进入 main；两边内容都在', async () => {
    const b = await boot([delivers({ 'a.txt': 'a\n' })], fileCheck("f.existsSync('a.txt')"));
    const t = await b.dispatch();
    b.commit('mine.txt', '我的提交\n');
    const mine = b.main();
    const r = await t.accept();
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.status, 'merged');
    assert.ok(git(b.repo, 'merge-base', mine, 'main') === mine);
    assert.deepEqual([existsSync(path.join(b.repo, 'a.txt')), existsSync(path.join(b.repo, 'mine.txt'))], [true, true]);
    assert.equal(git(b.repo, 'status', '--porcelain'), '');
    assert.equal(b.d.store.listEntityEventsOfType('task', t.taskId, 'task.target_verified').length, 1, '确实重跑过测试');
  });

  it('AC-6：合好后测试失败 → 不合并、仍待验收并能看到输出；要求修改后 Bot 能看到新的 main', async () => {
    const again = delivers({ 'a.txt': 'a2\n' });
    const fixes = { steps: [{ run: async (s) => rmSync(path.join(s.cwd, 'break.txt')) }, ...again.steps] } as StubScript;
    const b = await boot(
      [delivers({ 'a.txt': 'a\n' }), fixes],
      fileCheck("!f.existsSync('break.txt')"),
    );
    const t = await b.dispatch();
    b.commit('break.txt', 'x\n');
    const before = b.main();
    const r = await t.accept();
    assert.deepEqual([r.status, r.json.code], [409, 'verify_failed']);
    assert.equal(b.main(), before);
    assert.deepEqual(t.state(), SETTLED);
    assert.equal((b.d.store.getTask(t.taskId)?.verify as any).passed, false);
    // 测试失败后必须先确认风险，不能直接再点一次就过
    assert.equal((await t.accept()).json.code, 'risks_unacknowledged');
    await b.call('POST', `/api/tasks/${t.taskId}/review`, { decision: 'request_changes', feedback: '修好测试' });
    await b.until('返工后待验收', () => b.d.store.getTask(t.taskId)?.state === 'REVIEWING');
    const done = await t.accept();
    assert.equal(done.json.status, 'merged', JSON.stringify([done.json, b.d.store.getTask(t.taskId)?.verify, (await b.call('GET', `/api/tasks/${t.taskId}`)).json.suspicions]));
  });

  it('AC-6：有冲突 → main 与用户目录不变，进入现有的合并冲突流程', async () => {
    const b = await boot([delivers({ 'README.md': 'Bot 写的\n' })]);
    const t = await b.dispatch();
    b.commit('README.md', '我写的\n');
    const before = b.main();
    const r = await t.accept();
    assert.equal(r.json.status, 'conflict', JSON.stringify(r.json));
    assert.deepEqual(t.state(), ['MERGE_CONFLICT', 'EXECUTING']);
    assert.equal(b.main(), before);
    assert.equal(readFileSync(path.join(b.repo, 'README.md'), 'utf8'), '我写的\n');
    assert.equal(git(b.repo, 'status', '--porcelain'), '');
  });

  it('AC-7：打开后交付又变了 → 拒绝；AC-11：有疑点必须确认', async () => {
    const b = await boot([delivers({ 'a.txt': 'a\n' }, false)]);
    const t = await b.dispatch();
    assert.equal((await t.accept({ head: b.main() })).json.code, 'delivery_changed');
    assert.equal((await t.accept()).json.code, 'risks_unacknowledged');
    assert.deepEqual(t.state(), SETTLED);
    assert.equal((await t.accept({ acknowledgeRisks: true })).json.status, 'merged');
  });

  it('AC-8：连点两次只合一次；已验收未合并、已合并未记账、测试没跑完就退出，都能接着完成', async () => {
    const b = await boot([delivers({ 'a.txt': '1\n' }), delivers({ 'b.txt': '1\n' }), delivers({ 'c.txt': '1\n' }), delivers({ 'd.txt': '1\n' })], fileCheck("!f.existsSync('bad.txt')"));
    const t1 = await b.dispatch();
    const both = await Promise.all([t1.accept(), t1.accept()]);
    assert.deepEqual(both.map((r) => r.json.status), ['merged', 'merged']);
    assert.equal(b.d.store.listEntityEventsOfType('plan', t1.planId, 'plan.final_merge').length, 1);

    const t2 = await b.dispatch();
    await b.call('POST', `/api/tasks/${t2.taskId}/review`, { decision: 'approve' });
    await b.until('待合并', () => b.d.store.getPlan(t2.planId)?.state === 'READY_FOR_BOSS');
    assert.equal((await t2.accept()).json.status, 'merged');

    const t3 = await b.dispatch();
    await b.call('POST', `/api/tasks/${t3.taskId}/review`, { decision: 'approve' });
    await b.until('待合并', () => b.d.store.getPlan(t3.planId)?.state === 'READY_FOR_BOSS');
    git(b.repo, 'merge', '-q', '--ff-only', planBranch(t3.planId));
    assert.equal((await t3.accept()).json.status, 'merged');

    const t4 = await b.dispatch();
    b.d.store.patchTask(t4.taskId, { verify: { passed: false, pending: true } });
    assert.equal((await t4.accept()).json.status, 'merged', '接着重跑测试');
    assert.equal((b.d.store.getTask(t4.taskId)?.verify as any).passed, true);
  });

  it('AC-9：多个任务逐个验收，最后统一合并；main 有新提交时同样先合好并重跑测试，失败不放行', async () => {
    const b = await boot([delivers({ 'a.txt': '1\n' }), delivers({ 'b.txt': '1\n' })], fileCheck("!f.existsSync('bad.txt')"));
    const t = await b.dispatch();
    const second = await b.call('POST', `/api/plans/${t.planId}/tasks`, { title: '第二个', brief: '写 b', employeeId: 'dev' });
    assert.equal(second.status, 201, JSON.stringify(second.json));
    const id2 = second.json.task.id as string;
    await b.until('第二个待验收', () => b.d.store.getTask(id2)?.state === 'REVIEWING');
    assert.equal((await b.call('GET', `/api/tasks/${t.taskId}`)).json.acceptAndMerge.single, false);
    assert.equal((await t.accept()).status, 409);
    for (const id of [t.taskId, id2]) assert.equal((await b.call('POST', `/api/tasks/${id}/review`, { decision: 'approve' })).status, 200);
    await b.until('待合并', () => b.d.store.getPlan(t.planId)?.state === 'READY_FOR_BOSS');

    b.commit('bad.txt', 'x\n');
    const preview = (await b.call('GET', `/api/plans/${t.planId}/merge-preview`)).json;
    assert.deepEqual([preview.canFastForward, preview.targetMoved, preview.block, preview.testsNotRun], [true, true, null, false]);
    const before = b.main();
    const merge = () => b.call('POST', `/api/plans/${t.planId}/events`, { type: 'BOSS_MERGE_CONFIRMED' });
    for (let i = 0; i < 2; i++) {
      const r = await merge();
      assert.deepEqual([r.status, r.json.code], [409, 'verify_failed'], '没修好之前，再点也不能绕过');
      assert.equal(b.main(), before);
    }
    git(b.repo, 'rm', '-q', 'bad.txt');
    git(b.repo, 'commit', '-q', '-m', 'fix');
    const ok = await merge();
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual([existsSync(path.join(b.repo, 'a.txt')), existsSync(path.join(b.repo, 'b.txt')), existsSync(path.join(b.repo, 'bad.txt'))], [true, true, false]);
  });

  it('AC-10：列出未提交的改动和当前分支', async () => {
    const b = await boot([]);
    assert.deepEqual((await b.call('GET', '/api/projects/demo/uncommitted')).json, { branch: 'main', files: [], total: 0, targetBranch: 'main' });
    b.put('README.md', 'x\n');
    git(b.repo, 'checkout', '-q', '-b', 'mine');
    assert.deepEqual((await b.call('GET', '/api/projects/demo/uncommitted')).json, { branch: 'mine', files: ['README.md'], total: 1, targetBranch: 'main' });
    assert.equal((await b.call('GET', '/api/projects/nope/uncommitted')).status, 404);
  });

  it('AC-12：只读密钥、命令行通道、外部 MCP 令牌和跨站请求都不能合并', async () => {
    const b = await boot([delivers({ 'a.txt': 'a\n' })]);
    const t = await b.dispatch();
    const before = b.main();
    const p = `/api/tasks/${t.taskId}/accept-and-merge`;
    const body = { head: await t.head(), acknowledgeRisks: true };
    const bearer = (k: string) => ({ authorization: `Bearer ${k}`, origin: b.base });
    const mcp = JSON.stringify((await b.call('GET', '/api/mcp-client')).json);
    const token = /"token":"([^"]+)"/.exec(mcp)?.[1] ?? 'none';
    assert.equal((await b.call('POST', p, body, bearer(readFileSync(b.d.readKeyFile, 'utf8').trim()))).status, 403);
    assert.ok([401, 403].includes((await b.call('POST', p, body, bearer(token))).status));
    assert.ok([401, 403].includes((await b.call('POST', p, body, { cookie: b.cookie, origin: 'http://evil.invalid' })).status));
    if (b.d.cliSocketPath) assert.equal((await requestUnixSocket(b.d.cliSocketPath, p, { method: 'POST', body, headers: { cookie: b.cookie } })).status, 403);
    assert.equal(b.main(), before);
    assert.deepEqual(t.state(), SETTLED);
  });

  it('AC-13：有 Bot 正在同一目录对话 → 不合并，结束后可以', async () => {
    let release = () => undefined as void;
    const gate = new Promise<void>((r) => (release = r));
    const b = await boot([delivers({ 'a.txt': 'a\n' }), { steps: [{ run: () => gate }, { emit: { type: 'completed', finalText: '好了', result: null } }] } as StubScript]);
    const t = await b.dispatch();
    const thread = (await b.call('POST', '/api/employees/dev/threads', { projectId: 'demo' })).json;
    const threadId = (thread.thread ?? thread).id as string;
    const said = await b.call('POST', `/api/threads/${threadId}/messages`, { text: '改一下' });
    assert.ok(said.status < 300, JSON.stringify(said.json));
    await b.until('对话开始', () => b.dev.startedTurns.length === 2);
    const r = await t.accept();
    assert.deepEqual([r.status, r.json.code], [409, 'repo_busy']);
    assert.match(r.json.message, /员工 dev/);
    release();
    for (let i = 0; i < 100 && (await b.call('GET', `/api/threads/${threadId}`)).json.busy; i++) await new Promise((x) => setTimeout(x, 30));
    assert.equal((await t.accept()).json.status, 'merged');
  });

  it('安全冻结的计划不能合并', async () => {
    const b = await boot([delivers({ 'a.txt': 'a\n' })]);
    const t = await b.dispatch();
    b.d.store.freezePlan(t.planId, '主仓异常');
    const before = b.main();
    assert.equal((await t.accept({ acknowledgeRisks: true })).status, 409);
    assert.equal(b.main(), before);
  });
});
