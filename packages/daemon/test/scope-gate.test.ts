/**
 * 越界强制拦截（规格 20261226-trusted-handoff-review，AC-12 ~ AC-16）：真实 Daemon + 真实 Git，工具用替身。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter, type StubScript, type TurnSpec } from '@xkeel/core';

import { requestUnixSocket } from '../src/cli/client.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { planBranch, taskBranch } from '../src/runtime/git-ops.ts';
import { matchesOwnedPath } from '../src/runtime/scope-gate.ts';
import { git, makeCompany } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const turn = (run: (cwd: string) => void): StubScript =>
  ({
    steps: [
      { run: async (spec) => run(spec.cwd) },
      { emit: { type: 'completed', finalText: '完成', result: { status: 'completed', summary: '完成', changed_files: [], verification_notes: '', open_questions: [], evidence: [{ claim: '写好了', source: 'git status' }] } } },
    ],
  }) as StubScript;
const write = (files: Record<string, string>) =>
  turn((cwd) => {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
      writeFileSync(path.join(cwd, f), c);
    }
  });

async function mcp(spec: TurnSpec, name: string, args: Record<string, unknown> = {}) {
  const server = spec.mcpServers?.[0];
  assert.ok(server);
  const client = new Client({ name: 'stub-manager', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
  try {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: Boolean(r.isError), text: r.content[0]?.text ?? '' };
  } finally {
    await client.close();
  }
}
/** 先看改动再通过 */
const approve = async (spec: TurnSpec, taskId: string) => {
  const head = JSON.parse((await mcp(spec, 'task_diff', { task_id: taskId })).text).head as string;
  return mcp(spec, 'task_review_decision', { task_id: taskId, decision: 'approve', head });
};
const manager = (run: (spec: TurnSpec) => Promise<void>): StubScript =>
  ({ steps: [{ run }, { emit: { type: 'completed', finalText: '好', result: { status: 'completed', summary: '好', changed_files: [], verification_notes: '', open_questions: [] } } }] }) as StubScript;

async function boot(scripts: StubScript[], seed: Record<string, string> = {}, mgrScripts: StubScript[] = []) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-scope-'));
  roots.push(root);
  const { companyDir, repo } = makeCompany(root);
  for (const [f, c] of Object.entries(seed)) {
    mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    writeFileSync(path.join(repo, f), c);
    git(repo, 'add', f);
  }
  if (Object.keys(seed).length) git(repo, 'commit', '-q', '-m', 'seed');
  const dev = new StubAdapter(scripts);
  const mgr = new StubAdapter(mgrScripts);
  const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters: new Map([['stub-mgr', mgr], ['stub-dev', dev]]), limits: { managerDebounceMs: mgrScripts.length ? 1 : 60_000 } });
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
  const dispatch = async (ownedPaths?: string[]) => {
    const r = await call('POST', '/api/direct-dispatch', { projectId: 'demo', title: '任务', brief: '写文件', employeeId: 'dev', ...(ownedPaths ? { ownedPaths } : {}) });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const [taskId, planId] = [r.json.task.id as string, r.json.plan.id as string];
    await until('待验收', () => d.store.getTask(taskId)?.state === 'REVIEWING');
    const scope = async () => (await call('GET', `/api/tasks/${taskId}`)).json.scope;
    const head = () => git(repo, 'rev-parse', taskBranch(taskId));
    return {
      taskId,
      planId,
      scope,
      head,
      plan: () => git(repo, 'rev-parse', planBranch(planId)),
      accept: () => call('POST', `/api/tasks/${taskId}/accept-and-merge`, { head: head(), acknowledgeRisks: true }),
      review: () => call('POST', `/api/tasks/${taskId}/review`, { decision: 'approve', feedback: '' }),
      decide: (body: object, headers?: Record<string, string>) => call('POST', `/api/tasks/${taskId}/scope-exception`, body, headers),
      returned: () => d.store.listEntityEventsOfType('task', taskId, 'task.auto_returned').length,
      task: () => d.store.getTask(taskId)!,
    };
  };
  return { root, d, dev, mgr, repo, base, cookie, call, until, dispatch, main: () => git(repo, 'rev-parse', 'main') };
}

describe('范围匹配（AC-15）', () => {
  const cases: Array<[string, string, boolean]> = [
    ['src/a.ts', 'src/*.ts', true],
    ['src/deep/a.ts', 'src/*.ts', false],
    ['src/deep/x.json', 'src/*.ts', false],
    ['README.md', '**/*.ts', false],
    ['a.ts', '**/*.ts', true],
    ['x/y/a.ts', '**/*.ts', true],
    ['src/auth/login.ts', 'src/auth', true],
    ['src/auth.ts', 'src/auth', false],
    ['src/auth/a/b.ts', 'src/auth/**', true],
    ['src/auth.ts', 'src/auth/**', false],
    ['src/auth/a/b.ts', 'src/auth/*', false],
    ['packages/web/src/a.ts', 'packages/*/src', true],
    ['packages/web/test/a.ts', 'packages/*/src', false],
    ['app/[id]/page.tsx', 'app/[id]/page.tsx', true],
    ['app/i/page.tsx', 'app/[id]/page.tsx', false],
    ['src/.env', 'src/**', true],
    ['SRC/a.ts', 'src/**', false],
    ['中文/a b.ts', '中文/**', true],
    ['any/file', '**', true],
    ['any/file', '.', true],
    ['any/file', '../any', false],
    ['aXbXc', 'a*b*c', true],
    ['aXbX', 'a*b*c', false],
  ];
  for (const [file, pattern, want] of cases) it(`${pattern} ${want ? '包含' : '不含'} ${file}`, () => assert.equal(matchesOwnedPath(file, pattern), want));

  it('大量通配符不会卡住', () => {
    const t = Date.now();
    assert.equal(matchesOwnedPath(`${'a'.repeat(190)}/${'a/'.repeat(150)}b`, `${'*a'.repeat(60)}/${'**/'.repeat(25)}c`), false);
    assert.ok(Date.now() - t < 500);
  });
});

describe('越界强制拦截', () => {
  it('AC-12 / AC-13：越界自动退回一次；仍越界时单独验收和一步合并都不能合入', async () => {
    const b = await boot([write({ 'src/a.ts': '1', 'other/b.txt': '1' }), write({ 'src/a.ts': '2' })]);
    const t = await b.dispatch(['src/**']);
    assert.equal(t.returned(), 1);
    assert.equal(t.task().ctx.reworkCount, 1);
    assert.match(b.dev.startedTurns[1]?.prompt ?? '', /other\/b\.txt/, '退回说明列出越界文件');
    const [main, plan] = [b.main(), t.plan()];
    for (const r of [await t.accept(), await t.review()]) {
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.deepEqual([r.json.code, r.json.files], ['out_of_scope', ['other/b.txt']]);
    }
    assert.deepEqual([b.main(), t.plan(), t.task().state], [main, plan, 'REVIEWING']);
    const s = await t.scope();
    assert.deepEqual([s.status, s.files, s.head], ['outside', ['other/b.txt'], t.head()]);
  });

  it('AC-12：撤回越界文件后正常合并', async () => {
    const b = await boot([write({ 'src/a.ts': '1', 'b.txt': '1' }), turn((cwd) => rmSync(path.join(cwd, 'b.txt')))]);
    const t = await b.dispatch(['src/**']);
    assert.equal((await t.scope()).status, 'inside');
    assert.equal((await t.accept()).json.status, 'merged');
  });

  it('AC-14：允许后才能合并；版本或文件不一致、只读密钥和未登录都不行', async () => {
    const b = await boot([write({ 'b.txt': '1' }), write({ 'c.txt': '1' })]);
    const t = await b.dispatch(['src/**']);
    const files = ['b.txt', 'c.txt'];
    for (const stale of [{ head: t.head(), files: ['b.txt'] }, { head: b.main(), files }]) {
      const no = await t.decide({ decision: 'allow', ...stale });
      assert.deepEqual([no.status, no.json.code], [409, 'delivery_changed'], JSON.stringify(no.json));
    }
    const body = { decision: 'allow', head: t.head(), files };
    assert.equal((await t.decide(body, { origin: b.base })).status, 401);
    const key = readFileSync(b.d.readKeyFile, 'utf8').trim();
    assert.ok([401, 403].includes((await t.decide(body, { authorization: `Bearer ${key}`, origin: b.base })).status));
    const token = /"token":"([^"]+)"/.exec(JSON.stringify((await b.call('GET', '/api/mcp-client')).json))?.[1] ?? 'none';
    assert.ok([401, 403].includes((await t.decide(body, { authorization: `Bearer ${token}`, origin: b.base })).status));
    assert.ok(b.d.cliSocketPath);
    assert.equal((await requestUnixSocket(b.d.cliSocketPath, `/api/tasks/${t.taskId}/scope-exception`, { method: 'POST', body, headers: { cookie: b.cookie } })).status, 403);
    assert.equal((await t.scope()).status, 'outside');
    assert.equal((await t.decide(body)).status, 200);
    assert.equal((await t.scope()).status, 'allowed');
    assert.equal((await t.accept()).json.status, 'merged');
  });

  it('AC-14：允许之后交付又变，要重新确认', async () => {
    const b = await boot([write({ 'b.txt': '1' }), write({ 'b.txt': '2' }), write({ 'b.txt': '3' })]);
    const t = await b.dispatch(['src/**']);
    assert.equal((await t.decide({ decision: 'allow', head: t.head(), files: ['b.txt'] })).status, 200);
    await b.call('POST', `/api/tasks/${t.taskId}/review`, { decision: 'request_changes', feedback: '再改改' });
    await b.until('重新交付', () => b.dev.startedTurns.length === 3 && t.task().state === 'REVIEWING');
    assert.equal((await t.scope()).status, 'outside');
    assert.equal((await t.accept()).json.code, 'out_of_scope');
  });

  it('允许后 main 有新提交：任务自己的改动没变，不用再确认', async () => {
    const b = await boot([write({ 'b.txt': '1' }), write({ 'b.txt': '2' })]);
    const t = await b.dispatch(['src/**']);
    await t.decide({ decision: 'allow', head: t.head(), files: ['b.txt'] });
    writeFileSync(path.join(b.repo, 'mine.txt'), 'x');
    git(b.repo, 'add', 'mine.txt');
    git(b.repo, 'commit', '-q', '-m', 'mine');
    const r = await t.accept();
    assert.equal(r.json.status, 'merged', JSON.stringify(r.json));
  });

  it('可以在越界处选择退回', async () => {
    const b = await boot([write({ 'b.txt': '1' }), write({ 'b.txt': '2' }), turn((cwd) => rmSync(path.join(cwd, 'b.txt')))]);
    const t = await b.dispatch(['src/**']);
    assert.equal((await t.decide({ decision: 'return', head: t.head(), files: ['b.txt'] })).status, 200);
    await b.until('重新交付', () => b.dev.startedTurns.length === 3 && t.task().state === 'REVIEWING');
    assert.equal((await t.scope()).status, 'inside');
  });

  it('AC-15：改名看新旧两个路径，删除和第 301 个文件也算', async () => {
    const many = Object.fromEntries(Array.from({ length: 301 }, (_, i) => [`src/f${String(i).padStart(3, '0')}.txt`, `${i}\n`]));
    const same = '同样的内容\n'.repeat(20);
    const b = await boot(
      [
        turn((cwd) => {
          mkdirSync(path.join(cwd, 'src'), { recursive: true });
          for (const [f, c] of Object.entries(many)) writeFileSync(path.join(cwd, f), c);
          renameSync(path.join(cwd, 'old/move.txt'), path.join(cwd, 'src/move.txt'));
          rmSync(path.join(cwd, 'old/gone.txt'));
          writeFileSync(path.join(cwd, 'zzz.txt'), 'last');
        }),
        turn(() => undefined),
      ],
      { 'old/move.txt': same, 'old/gone.txt': 'x' },
    );
    const t = await b.dispatch(['src/**']);
    assert.deepEqual((await t.scope()).files, ['old/gone.txt', 'old/move.txt', 'zzz.txt']);
  });

  it('AC-13：冲突由用户自己解决后，仍要先允许越界文件', async () => {
    const b = await boot([write({ 'README.md': 'bot\n' }), turn(() => undefined)]);
    const t = await b.dispatch(['src/**']);
    const wt = b.d.store.getPlan(t.planId)!.integrationPath as string;
    // 直接造出「等用户解决冲突」：集成目录里已经合好
    git(wt, 'merge', '-q', '--no-ff', '-m', 'm', taskBranch(t.taskId));
    const db = new DatabaseSync(path.join(b.root, 'data', 'xkeel.db'));
    db.prepare("UPDATE tasks SET state = 'MERGE_CONFLICT' WHERE id = ?").run(t.taskId);
    db.close();
    const r = await b.call('POST', `/api/tasks/${t.taskId}/events`, { type: 'CONFLICT_RESOLVED_BY_BOSS' });
    assert.deepEqual([r.status, r.json.code], [409, 'out_of_scope'], JSON.stringify(r.json));
  });

  it('AC-13：用户用快进方式自己合好（没有合并提交）也绕不过检查；允许后可以确认', async () => {
    const b = await boot([write({ 'README.md': 'bot\n', 'src/a.ts': '1' }), turn(() => undefined)]);
    const t = await b.dispatch(['src/**']);
    git(b.d.store.getPlan(t.planId)!.integrationPath as string, 'merge', '-q', '--ff-only', taskBranch(t.taskId));
    const db = new DatabaseSync(path.join(b.root, 'data', 'xkeel.db'));
    db.prepare("UPDATE tasks SET state = 'MERGE_CONFLICT' WHERE id = ?").run(t.taskId);
    db.close();
    const confirm = () => b.call('POST', `/api/tasks/${t.taskId}/events`, { type: 'CONFLICT_RESOLVED_BY_BOSS' });
    const r = await confirm();
    assert.deepEqual([r.status, r.json.code], [409, 'out_of_scope'], JSON.stringify(r.json));
    const scope = await t.scope();
    assert.deepEqual([scope.status, scope.files], ['outside', ['README.md']]);
    assert.equal((await t.decide({ decision: 'allow', head: scope.head, files: scope.files })).status, 200);
    assert.equal((await confirm()).status, 200);
    assert.equal(t.task().state, 'COMPLETED');
  });

  it('没有任何改动的任务不算越界，也不算读不到', async () => {
    const b = await boot([turn(() => undefined)]);
    const t = await b.dispatch(['src/**']);
    assert.equal((await t.scope()).status, 'inside');
  });

  it('允许之后，同一批文件不再算疑点，不要求再确认一次风险', async () => {
    const out = write({ 'README.md': 'bot\n' });
    const b = await boot([out, out]);
    const t = await b.dispatch(['src/**']);
    const detail = async () => (await b.call('GET', `/api/tasks/${t.taskId}`)).json;
    assert.equal((await detail()).suspicions.length, 1);
    const scope = await t.scope();
    await t.decide({ decision: 'allow', head: scope.head, files: scope.files });
    assert.deepEqual((await detail()).suspicions, []);
    const r = await b.call('POST', `/api/tasks/${t.taskId}/accept-and-merge`, { head: t.head(), acknowledgeRisks: false });
    assert.equal(r.json.status, 'merged', JSON.stringify(r.json));
  });

  it('允许只对当时那版有效：返工后测试没过，新的越界文件仍列为疑点', async () => {
    const more = write({ 'README.md': 'bot2\n', 'other.md': 'x' });
    const b = await boot([write({ 'README.md': 'bot\n' }), turn(() => undefined), more, more, more, more]);
    const t = await b.dispatch(['src/**']);
    const scope = await t.scope();
    await t.decide({ decision: 'allow', head: scope.head, files: scope.files });
    assert.equal((await b.call('PATCH', '/api/projects/demo', { verifyCmd: 'node -e process.exit(1)' })).status, 200);
    await b.call('POST', `/api/tasks/${t.taskId}/review`, { decision: 'request_changes', feedback: '改' });
    await b.until('失败', () => t.task().state === 'FAILED');
    assert.match((await b.call('GET', `/api/tasks/${t.taskId}`)).json.suspicions.join(), /越出声明.*other\.md/);
  });

  it('AC-15：读不到改动时不能合并', async () => {
    const b = await boot([write({ 'src/a.ts': '1' })]);
    const t = await b.dispatch(['src/**']);
    // 记录的版本与现在不同，又读不到集成分支
    writeFileSync(path.join(t.task().worktreePath as string, 'src/a.ts'), '2');
    git(t.task().worktreePath as string, 'commit', '-qam', 'more');
    git(b.repo, 'update-ref', '-d', `refs/heads/${planBranch(t.planId)}`);
    assert.equal((await t.scope()).status, 'unknown');
    assert.equal((await t.review()).json.code, 'out_of_scope');
    const no = await t.decide({ decision: 'allow', head: t.head(), files: [] });
    assert.deepEqual([no.status, t.task().state], [409, 'REVIEWING'], '读不到就不能允许');
  });

  it('AC-16：没声明范围不拦截；声明全部无效则拒绝派活', async () => {
    const b = await boot([write({ 'any.txt': '1' })]);
    const t = await b.dispatch();
    const scope = await t.scope();
    assert.deepEqual([scope.status, scope.head], ['unrestricted', t.head()]);
    assert.equal((await t.accept()).json.status, 'merged');
    const bad = await b.call('POST', '/api/direct-dispatch', { projectId: 'demo', title: 'x', brief: 'x', employeeId: 'dev', ownedPaths: ['../x'] });
    assert.equal(bad.status, 400);
  });

  it('AC-13 / AC-14：主控 Bot 验收的任务等用户决定，期间不反复叫醒它；允许后继续并能通过', async () => {
    let taskId = '';
    let early = { isError: false, text: '' };
    // 甲（越界，会退回一次）和乙（范围内）并行，按任务内容决定写什么，不依赖先后
    const work = {
      steps: [
        {
          run: async (spec: TurnSpec) => {
            mkdirSync(path.join(spec.cwd, 'src'), { recursive: true });
            writeFileSync(path.join(spec.cwd, spec.prompt.includes('做甲') || existsSync(path.join(spec.cwd, 'b.txt')) ? 'b.txt' : 'src/ok.txt'), spec.turnId);
          },
        },
        { emit: { type: 'completed', finalText: '完成', result: null } },
      ],
    } as unknown as StubScript;
    const b = await boot([work, work, work], {}, [
      manager(async (spec) => {
        const r = await mcp(spec, 'plan_propose', { summary: 's', tasks: [{ key: 'a', title: '甲', brief: '做甲', employee: 'dev', owned_paths: ['src/**'] }, { key: 'b', title: '乙', brief: '做乙', employee: 'dev', owned_paths: ['src/**'] }] });
        assert.equal(r.isError, false, r.text);
      }),
      // 另一个任务正常交付会叫醒它：越界任务这时也通过不了
      manager(async (spec) => {
        const tasks = b.d.store.listTasks(planId);
        const bad = tasks.find((t) => b.d.store.scopeWaiting(t));
        const good = tasks.find((t) => t.state === 'REVIEWING' && !b.d.store.scopeWaiting(t));
        if (bad) early = await approve(spec, bad.id);
        if (good) await approve(spec, good.id);
      }),
      manager(async (spec) => {
        const r = await approve(spec, taskId);
        assert.equal(r.isError, false, r.text);
      }),
      manager(async () => undefined),
    ]);
    const created = await b.call('POST', '/api/plans', { projectId: 'demo', title: 'p', goal: 'g' });
    const planId = created.json.plan.id as string;
    await b.call('POST', `/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    await b.until('待批准', () => b.d.store.getPlan(planId)?.state === 'PLAN_PENDING');
    await b.call('POST', `/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' });
    await b.until('甲在等用户', () => b.d.store.listTasks(planId).some((t) => b.d.store.scopeWaiting(t)));
    taskId = b.d.store.listTasks(planId).find((t) => b.d.store.scopeWaiting(t))!.id;
    await b.until('另一个任务处理完', () => b.d.store.listTasks(planId).some((t) => t.state === 'COMPLETED'));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(b.mgr.startedTurns.length, 2, '等用户期间没有再叫醒主控 Bot');
    if (early.text) assert.match(early.text, /超出了任务声明的范围/);
    const inbox = (await b.call('GET', '/api/inbox')).json;
    assert.ok(inbox.tasks.some((t: { id: string }) => t.id === taskId), '进了用户的待处理列表');
    assert.equal(inbox.items.find((i: { taskId?: string }) => i.taskId === taskId)?.kind, 'acceptance');
    const scope = (await b.call('GET', `/api/tasks/${taskId}`)).json.scope;
    assert.equal((await b.call('POST', `/api/tasks/${taskId}/scope-exception`, { decision: 'allow', head: scope.head, files: scope.files })).status, 200);
    await b.until('通过', () => b.d.store.getTask(taskId)?.state === 'COMPLETED');
  });
});
