/**
 * 独立审查（规格 20261226-trusted-handoff-review，AC-6 ~ AC-11、AC-17）：真实 Daemon + 真实 MCP + 真实 Git，工具用替身。
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter, type StubScript, type StubStep, type TurnSpec } from '@xkeel/core';

import { startDaemon, type RunningDaemon } from '../src/index.ts';
import type { DiffFileEntry } from '../src/runtime/diff-review.ts';
import type { OrchestratorLimits } from '../src/runtime/orchestrator.ts';
import { reviewReasons, type ReviewView } from '../src/runtime/review.ts';
import { git, makeCompany } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** 关闭后从清理名单移除，避免重复关闭 */
const stop = async (d: RunningDaemon) => {
  daemons.splice(daemons.indexOf(d), 1);
  await d.close();
};

type Tool = (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string; data: any }>;
const withTools = (run: (tool: Tool, spec: TurnSpec) => Promise<void>): StubStep => ({
  run: async (spec) => {
    const server = spec.mcpServers?.[0];
    assert.ok(server);
    const client = new Client({ name: 'stub', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
    try {
      await run(async (name, args = {}) => {
        const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
        const text = r.content[0]?.text ?? '';
        let data: any = null;
        try {
          data = JSON.parse(text);
        } catch {
          /* 错误是纯文本 */
        }
        return { isError: Boolean(r.isError), text, data };
      }, spec);
    } finally {
      await client.close();
    }
  },
});
const end: StubStep = { emit: { type: 'completed', finalText: '好', result: { status: 'completed', summary: '好', changed_files: [], verification_notes: '', open_questions: [], evidence: [{ claim: 'x', source: 'git status' }] } } };
const work = (text = 'x'): StubScript => ({ steps: [{ run: async (s) => appendFileSync(path.join(s.cwd, 'a.txt'), `${text}\n`) }, end] });
const review = (findings: unknown[]): StubScript => ({
  steps: [withTools(async (tool) => void assert.equal((await tool('review_submit', { findings })).isError, false)), end],
});
const bug = { severity: 'blocking', path: 'a.txt', line: 1, message: '写错了', failure: '打开就报错' };

interface Opts {
  dev: StubScript[];
  rev?: StubScript[];
  mgr?: StubScript[];
  review?: string | null;
  verifyCmd?: string;
  limits?: Partial<OrchestratorLimits>;
}
async function boot(o: Opts) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-review-'));
  roots.push(root);
  const { companyDir, repo } = makeCompany(root, {
    employees: [{ id: 'dev', adapter: 'stub-dev' }, { id: 'same', adapter: 'stub-dev' }, { id: 'rev', adapter: 'stub-rev' }, { id: 'old', adapter: 'stub-rev', archived: true }, { id: 'ide', adapter: 'mcp-cursor' }],
    ...(o.verifyCmd ? { verifyCmd: o.verifyCmd } : {}),
  });
  if (o.review !== null) appendFileSync(path.join(companyDir, '.xkeel/projects/demo.yaml'), `review:\n${o.review ?? '  by: [same, rev]\n'}`);
  const dev = new StubAdapter(o.dev);
  const rev = new StubAdapter(o.rev ?? []);
  const mgr = new StubAdapter(o.mgr ?? []);
  const start = async (revAdapter = rev) => {
    const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters: new Map([['stub-mgr', mgr], ['stub-dev', dev], ['stub-rev', revAdapter]]), limits: { managerDebounceMs: o.mgr ? 1 : 60_000, ...o.limits } });
    daemons.push(d);
    const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
    const base = `http://127.0.0.1:${d.port}`;
    const call = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie, origin: base }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: r.status, json: (await r.json()) as any };
    };
    return { d, call };
  };
  const first = await start();
  const until = async (what: string, ok: () => boolean) => {
    for (const stop = Date.now() + 15_000; !ok(); ) {
      if (Date.now() > stop) throw new Error(`等待超时：${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const dispatch = async (wait = true, brief = '写文件') => {
    const r = await first.call('POST', '/api/direct-dispatch', { projectId: 'demo', title: '任务', brief, employeeId: 'dev' });
    const id = r.json.task.id as string;
    if (wait) await until('待验收', () => first.d.store.getTask(id)?.state === 'REVIEWING');
    return id;
  };
  const view = async (id: string, c = first.call) => (await c('GET', `/api/tasks/${id}`)).json as { review: ReviewView | null; suspicions: string[] };
  return { ...first, repo, companyDir, dev, rev, mgr, start, until, dispatch, view };
}

describe('是否需要审查（AC-8）', () => {
  const file = (p: string, added = 1, deleted = 0): DiffFileEntry => ({ path: p, added, deleted, binary: false, tooLarge: false });
  const reasons = (files: DiffFileEntry[], o: Partial<Parameters<typeof reviewReasons>[0]> = {}) => reviewReasons({ files, deleted: [], verifyConfigured: true, suspicions: 0, brief: '', ...o }).join('；');
  it('普通小改动不触发', () => {
    for (const p of ['src/view.ts', 'docs/author.md', 'src/tokenizer.ts', 'test/a.test.ts']) assert.equal(reasons([file(p)]), '', p);
  });
  it('逐项触发', () => {
    const cases: Array<[string, RegExp]> = [
      ['package-lock.json', /依赖/],
      ['api/requirements-dev.txt', /依赖/],
      ['.github/workflows/ci.yml', /CI/],
      ['Dockerfile', /构建/],
      ['scripts/build.sh', /构建/],
      ['scripts/ci/deploy.sh', /构建/],
      ['db/migrations/001.ts', /迁移/],
      ['src/auth/login.ts', /登录/],
      ['src/user-permissions.ts', /登录/],
    ];
    for (const [p, re] of cases) assert.match(reasons([file(p)]), re, p);
    assert.match(reasons([file('a.ts', 150, 51)]), /201 行/);
    assert.equal(reasons([file('a.ts', 150, 50)]), '');
    assert.match(reasons(Array.from({ length: 11 }, (_, i) => file(`${i}.ts`))), /11 个/);
    assert.match(reasons([file('a.ts')], { deleted: ['test/a.test.ts'] }), /删减了测试/);
    assert.match(reasons([file('test/a.test.ts', 1, 5)]), /删减了测试/);
    assert.match(reasons([file('a.ts')], { verifyConfigured: false }), /没有配置测试/);
    assert.match(reasons([file('a.ts')], { suspicions: 2 }), /2 条疑点/);
  });
  const small = (brief: string) => reasons([file('src/files.js', 9)], { brief });
  it('任务说明提到安全要求：改动再小、文件名再普通也审查，并写明是哪个词', () => {
    for (const [brief, word] of [
      ['name 来自网址参数，不可信；不能读到 root 以外的文件', '不可信'],
      ['路径越界时抛出 bad path', '越界'],
      ['防止路径穿越', '路径穿越'],
      ['删除前检查当前用户的权限', '检查当前用户的权限'],
      ['加上权限校验', '权限校验'],
      ['修复越权读取', '越权'],
      ['拼接查询时防 SQL 注入', 'SQL 注入'],
      ['转义评论内容，避免 XSS', 'XSS'],
      ['重置密码的链接 10 分钟后失效', '密码'],
      ['日志里不能出现访问令牌', '访问令牌'],
      ['修复一个安全漏洞', '安全漏洞'],
      ['普通用户不能越权查看', '越权'],
      ['不要在日志里输出密码', '密码'],
      ['不做分页。提交前校验登录状态', '登录'],
      ['Reject untrusted input', 'untrusted'],
      ['Require authentication for this endpoint', 'authentication'],
    ] as const) assert.match(small(brief), new RegExp(`任务说明提到安全要求（“${word}”）`), brief);
  });
  it('套话和无关用法不触发', () => {
    for (const brief of [
      '缺信息或需要取舍时交 needs_input，缺权限等无法继续时交 blocked，并写清原因。',
      '只改授权的两个文件，不要越界修改其他文件。',
      '修复数组越界导致的崩溃',
      '保证类型安全和线程安全',
      '统计每轮消耗的 Token，更新 tokenizer',
      '把依赖注入改成构造函数传参',
      'Update the author name in the footer',
      '不加鉴权、持久化、请求体大小限制等额外功能',
      '不要写实现中不存在的分页、鉴权、查询参数或错误码',
    ]) assert.equal(small(brief), '', brief);
  });
});

describe('独立审查', () => {
  it('AC-6：没开启时不发起审查，也没有任何审查记录', async () => {
    const b = await boot({ dev: [work()], review: null });
    const id = await b.dispatch();
    assert.equal(b.rev.startedTurns.length, 0);
    assert.equal((await b.view(id)).review, null);
    assert.equal(b.d.store.listReviewEvents(id).length, 0);
  });

  it('AC-8：任务标题或说明提到安全要求时，小改动也会审查', async () => {
    const b = await boot({ dev: [work()], rev: [review([])], verifyCmd: 'node -e 0' });
    const id = await b.dispatch(true, 'name 来自网址，不可信');
    const v = await b.view(id);
    assert.equal(v.review?.status, 'passed');
    assert.deepEqual(v.review?.reasons, ['任务说明提到安全要求（“不可信”）']);
  });

  it('AC-7：由不同工具的 Bot 用新会话只读检查；看不到执行者的自述；只有两个工具，凭据用完作废', async () => {
    let token = '';
    let url = '';
    const b = await boot({
      dev: [work()],
      rev: [
        {
          steps: [
            { emit: { type: 'approval_required', request: { approvalId: 'w', toolName: 'Write', input: { file_path: 'a.txt', content: '改掉' } } } },
            { awaitApproval: 'w', onAllow: [{ run: async (s) => writeFileSync(path.join(s.cwd, 'a.txt'), '改掉') }], onDeny: [
            withTools(async (tool, spec) => {
              token = spec.mcpServers?.[0]?.bearer ?? '';
              url = spec.mcpServers?.[0]?.url ?? '';
              assert.deepEqual([spec.mode, spec.executionMode, spec.sessionId], ['manager', 'guarded', undefined]);
              assert.match(spec.prompt, /写文件[\s\S]*项目没有配置测试/);
              assert.match((await tool('task_diff', { path: 'a.txt' })).data.content, /\+x/);
              for (const t of ['task_review_decision', 'plan_propose']) assert.equal((await tool(t, {})).isError, true);
              await tool('review_submit', { findings: [] });
            }),
            end,
            ] },
          ],
        } as StubScript,
      ],
    });
    const id = await b.dispatch();
    const { review: r, suspicions } = await b.view(id);
    assert.deepEqual([r?.status, r?.note, r?.reviewer?.id, r?.round], ['passed', null, 'rev', 1], '跳过同款工具的 same');
    assert.deepEqual(suspicions, []);
    assert.equal(git(b.d.store.getTask(id)?.worktreePath as string, 'status', '--porcelain'), '');
    const again = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(again.status, 401);
  });

  it('AC-7：只有同款工具时不审查，写明原因并列为疑点', async () => {
    const b = await boot({ dev: [work()], review: '  by: [same]\n' });
    const v = await b.view(await b.dispatch());
    assert.equal(v.review?.status, 'skipped');
    assert.match(v.suspicions.join(), /没有独立审查.*同一款工具/);
  });

  it('AC-8：没有风险不审；设为每次都审就审', async () => {
    const quiet = await boot({ dev: [work()], verifyCmd: 'node -e 0' });
    const v = await quiet.view(await quiet.dispatch());
    assert.deepEqual([v.review?.status, v.suspicions.length, quiet.rev.startedTurns.length], ['not_needed', 0, 0]);
    const all = await boot({ dev: [work()], rev: [review([])], verifyCmd: 'node -e 0', review: '  by: [rev]\n  when: always\n' });
    assert.equal((await all.view(await all.dispatch())).review?.status, 'passed');
  });

  it('AC-9 / AC-10：必须修的问题自动打回一次；第二轮仍有就停下，用户通过前要确认', async () => {
    const b = await boot({ dev: [work(), work()], rev: [review([bug, { severity: 'blocking', path: 'a.txt', line: 999, message: '没有这一行', failure: 'x' }, { severity: 'blocking', path: 'a.txt', line: 1, message: '没写后果' }]), review([bug])] });
    const id = await b.dispatch();
    const note = b.dev.startedTurns[1]?.prompt ?? '';
    assert.match(note, /1 个必须修的问题[\s\S]*a\.txt:1[\s\S]*写错了[\s\S]*打开就报错[\s\S]*另有 2 条建议/, '位置不对或没写后果的降为建议');
    assert.match(b.rev.startedTurns[1]?.prompt ?? '', /上一轮指出[\s\S]*写错了/);
    const task = b.d.store.getTask(id);
    assert.deepEqual([b.dev.startedTurns.length, b.rev.startedTurns.length, task?.ctx.reworkCount], [2, 2, 1]);
    const v = await b.view(id);
    assert.deepEqual([v.review?.status, v.review?.round], ['findings', 2]);
    const head = (await b.call('GET', `/api/tasks/${id}/diff`)).json.head;
    assert.equal((await b.call('POST', `/api/tasks/${id}/accept-and-merge`, { head })).json.code, 'risks_unacknowledged');
    assert.equal((await b.call('POST', `/api/tasks/${id}/accept-and-merge`, { head, acknowledgeRisks: true })).json.status, 'merged');
  });

  it('AC-9：超过审查次数的版本写明没有审查', async () => {
    const b = await boot({ dev: [work(), work(), work(), work()], rev: [review([]), review([bug])] });
    const id = await b.dispatch();
    const back = async (turns: number) => {
      await b.call('POST', `/api/tasks/${id}/review`, { decision: 'request_changes', feedback: '改' });
      await b.until('重新交付', () => b.dev.startedTurns.length === turns && b.d.store.getTask(id)?.state === 'REVIEWING');
    };
    await back(2);
    assert.equal((await b.view(id)).review?.status, 'findings');
    await back(3);
    const v = await b.view(id);
    assert.equal(v.review?.status, 'skipped');
    assert.match(v.suspicions.join(), /达到上限/);
    assert.equal(b.rev.startedTurns.length, 2);
  });

  it('上一轮有必须修的问题时，改动变小也要复核，不会变成不需要审查', async () => {
    const many = Array.from({ length: 210 }, (_, i) => `行 ${i}`).join('\n');
    const shrink: StubScript = { steps: [{ run: async (s) => writeFileSync(path.join(s.cwd, 'a.txt'), '还是错的\n') }, end] };
    const b = await boot({ dev: [work(many), shrink, shrink], rev: [review([bug]), review([bug])], verifyCmd: 'node -e 0' });
    const id = await b.dispatch();
    const v = await b.view(id);
    assert.deepEqual([v.review?.status, v.review?.round, b.rev.startedTurns.length], ['findings', 2, 2]);
    assert.match(v.review?.reasons.join() ?? '', /上一轮.*没有确认修好/);
    // 次数用完：不再审，但要说清楚有问题没复核
    await b.call('POST', `/api/tasks/${id}/review`, { decision: 'request_changes', feedback: '改' });
    await b.until('重新交付', () => b.dev.startedTurns.length === 3 && b.d.store.getTask(id)?.state === 'REVIEWING');
    const last = await b.view(id);
    assert.equal(last.review?.status, 'skipped');
    assert.match(last.suspicions.join(), /1 个必须修的问题没有复核/);
  });

  it('中途关闭审查，或改动全部撤回：旧版本的结论不再拦人', async () => {
    const undo: StubScript = { steps: [{ run: async (s) => rmSync(path.join(s.cwd, 'a.txt')) }, end] };
    const b = await boot({ dev: [work(), undo], rev: [review([bug])] });
    const v = await b.view(await b.dispatch());
    assert.deepEqual([v.review?.status, v.suspicions], ['not_needed', []]);
    const c = await boot({ dev: [work(), work()], rev: [review([bug])], review: '  by: [rev]\n  max_rounds: 1\n' });
    const id = await c.dispatch();
    assert.equal((await c.view(id)).review?.status, 'findings');
    assert.equal((await c.call('PATCH', '/api/projects/demo', { review: null })).status, 200);
    await c.call('POST', `/api/tasks/${id}/review`, { decision: 'request_changes', feedback: '改' });
    await c.until('重新交付', () => c.dev.startedTurns.length === 2 && c.d.store.getTask(id)?.state === 'REVIEWING');
    const after = await c.view(id);
    assert.deepEqual([after.review?.status, after.suspicions], ['not_needed', []]);
  });

  it('AC-9：返工次数到上限时不再自动打回，任务也不会失败', async () => {
    const quiet = { verifyCmd: 'node -e 0' };
    const lots: StubScript = { steps: [{ run: async (s) => writeFileSync(path.join(s.cwd, 'b.txt'), Array.from({ length: 210 }, (_, i) => `${i}`).join('\n')) }, end] };
    // 前三次交付改动小、不触发审查；用户打回三次后第四次才审
    const b = await boot({ dev: [work(), work(), work(), lots], rev: [review([{ ...bug, path: 'b.txt' }])], ...quiet });
    const id = await b.dispatch();
    for (const n of [2, 3, 4]) {
      await b.call('POST', `/api/tasks/${id}/review`, { decision: 'request_changes', feedback: '改' });
      await b.until('重新交付', () => b.dev.startedTurns.length === n && b.d.store.getTask(id)?.state === 'REVIEWING');
    }
    const v = await b.view(id);
    assert.deepEqual([v.review?.status, v.review?.round, b.d.store.getTask(id)?.ctx.reworkCount], ['findings', 1, 3]);
  });

  it('审计开启时，审查轮次写入用途与被拒的工具调用', async () => {
    const b = await boot({
      dev: [work()],
      rev: [{ steps: [{ emit: { type: 'approval_required', request: { approvalId: 'w', toolName: 'Write', input: { file_path: 'a.txt', content: 'x' } } } }, { awaitApproval: 'w', onAllow: [], onDeny: review([]).steps }] }],
    });
    await b.call('PATCH', '/api/projects/demo', { auditLevel: 'metrics' });
    await b.dispatch();
    const row = b.d.store.getUsage(b.rev.startedTurns[0]?.turnId as string);
    assert.equal(row?.turn_purpose, 'independent_review');
    assert.equal(row?.kind, 'reviewer');
    assert.equal(JSON.parse(String(row?.tool_summary_json)).toolErrors, 1);
  });

  it('AC-10：主控 Bot 不写理由不能通过，写了会留给用户看', async () => {
    let taskId = '';
    const b = await boot({
      dev: [work(), work()],
      rev: [review([bug]), review([bug])],
      mgr: [
        { steps: [withTools(async (tool) => void (taskId = (await tool('plan_propose', { summary: 's', tasks: [{ key: 'a', title: '甲', brief: 'x', employee: 'dev' }] })).data.tasks[0].id)), end] },
        {
          steps: [
            withTools(async (tool) => {
              const seen = await tool('task_inspect', { task_id: taskId });
              assert.match(seen.data.review, /r2-1[\s\S]*写错了/);
              const { head } = (await tool('task_diff', { task_id: taskId })).data;
              const approve = (dismissals: unknown[]) => tool('task_review_decision', { task_id: taskId, decision: 'approve', head, dismissals });
              assert.match((await approve([])).text, /r2-1/);
              const ok = await approve([{ finding_id: 'r2-1', reason: '这是示例文件，不会被打开' }]);
              assert.equal(ok.isError, false, ok.text);
            }),
            end,
          ],
        },
        { steps: [end] },
      ],
    });
    const plan = (await b.call('POST', '/api/plans', { projectId: 'demo', title: 'p', goal: 'g' })).json.plan.id;
    await b.call('POST', `/api/plans/${plan}/events`, { type: 'BOSS_REQUEST' });
    await b.until('待批准', () => b.d.store.getPlan(plan)?.state === 'PLAN_PENDING');
    await b.call('POST', `/api/plans/${plan}/events`, { type: 'PLAN_APPROVED' });
    await b.until('通过', () => b.d.store.getTask(taskId)?.state === 'COMPLETED');
    assert.equal((await b.view(taskId)).review?.findings[0]?.dismissed, '这是示例文件，不会被打开');
    const preview = (await b.call('GET', `/api/plans/${plan}/merge-preview`)).json;
    assert.match(JSON.stringify(preview), /主控 Bot 判断可以接受/);
  });

  it('AC-11：超时、限流、两次出错、没交结论都不算通过', async () => {
    const fail: StubScript = { steps: [{ emit: { type: 'failed', error: '崩了' } }] };
    const cases: Array<[string, StubScript[], RegExp, number]> = [
      ['超时', [{ steps: [{ hang: true }] }], /没有完成/, 1],
      ['限流', [{ steps: [{ emit: { type: 'rate_limited', retryAfterMs: 60_000 } }] }], /限流/, 1],
      ['出错', [fail, fail], /崩了/, 2],
      ['没交结论', [{ steps: [end] }, { steps: [end] }], /没有提交结论/, 2],
    ];
    await Promise.all(
      cases.map(async ([name, rev, why, turns]) => {
        const b = await boot({ dev: [work()], rev, limits: { reviewTimeoutMs: name === '超时' ? 300 : 20_000 } });
        const v = await b.view(await b.dispatch());
        assert.equal(v.review?.status, 'incomplete', name);
        assert.match(v.suspicions.join(), /独立审查未完成/, name);
        assert.match(v.review?.note ?? '', why, name);
        assert.equal(b.rev.startedTurns.length, turns, name);
        assert.equal(b.d.orchestrator.concurrency().used, 0, `${name}：并发槽已释放`);
      }),
    );
  });

  it('AC-11：出错一次后重试成功', async () => {
    const b = await boot({ dev: [work()], rev: [{ steps: [{ emit: { type: 'failed', error: '崩了' } }] }, review([])] });
    assert.equal((await b.view(await b.dispatch())).review?.status, 'passed');
  });

  it('AC-17：审查中取消 → 进程结束，不会再变成待验收', async () => {
    const b = await boot({ dev: [work()], rev: [{ steps: [{ hang: true }] }] });
    const id = await b.dispatch(false);
    await b.until('审查开始', () => b.rev.startedTurns.length === 1);
    await b.call('POST', `/api/tasks/${id}/events`, { type: 'BOSS_CANCEL' });
    assert.equal(b.rev.cancelledTurns.length, 1);
    assert.equal(b.d.store.getTask(id)?.state, 'CANCELLED');
    assert.equal((await b.view(id)).review?.status, 'incomplete');
  });

  it('AC-17：审查中重启 → 只补跑审查，不让执行 Bot 重做；再次重启不再补跑', async () => {
    const b = await boot({ dev: [work()], rev: [{ steps: [{ hang: true }] }] });
    const id = await b.dispatch(false);
    await b.until('审查开始', () => b.rev.startedTurns.length === 1);
    await stop(b.d);
    const hang = new StubAdapter([{ steps: [{ hang: true }] }]);
    const two = await b.start(hang);
    await b.until('补跑审查', () => hang.startedTurns.length === 1);
    assert.equal(two.d.store.getTask(id)?.state, 'VERIFYING');
    await stop(two.d);
    const three = await b.start(new StubAdapter([]));
    await b.until('待验收', () => three.d.store.getTask(id)?.state === 'REVIEWING');
    const v = await b.view(id, three.call);
    assert.equal(v.review?.status, 'incomplete');
    assert.equal(b.dev.startedTurns.length, 1);
  });

  it('项目设置：开启、关闭；不存在或已归档的审查员被拒', async () => {
    const b = await boot({ dev: [], review: null });
    const patch = (review: unknown) => b.call('PATCH', '/api/projects/demo', { review });
    for (const id of ['ghost', 'old', 'ide']) assert.equal((await patch({ by: [id] })).status, 400, id);
    const on = await patch({ by: ['rev'] });
    assert.deepEqual(on.json.project.review, { by: ['rev'], when: 'risk', max_rounds: 2 });
    assert.equal((await b.call('PATCH', '/api/projects/demo', { name: '改名' })).json.project.review.by[0], 'rev', '改别的设置不会丢');
    assert.equal((await patch(null)).json.project.review, undefined);
  });
});
