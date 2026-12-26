/**
 * 审查 → 返工 → 复审 → 主控 Bot 验收 → 合并的真实工具验收（会消耗真实额度，默认跳过）：
 *   XKEEL_LIVE_REVIEW_LOOP=claude,codex node --test packages/daemon/test/live-review-loop.test.ts
 * 逗号前是主控 Bot 和执行 Bot 的工具，逗号后是审查员的工具，两者必须不同。
 *
 * 审查设为“每次都审”：这个缺陷只有几行、文件名也不敏感，按风险触发时不会审。
 * 只有第一次交付由替身写入（评测用例 path-traversal 里埋的路径穿越缺陷），保证一定走到返工；其余各轮都是真实模型。
 * XKEEL_LIVE_REVIEW_LOOP_BUDGET_USD：折算金额上限（默认 4），超过就关闭 Daemon 并判失败。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';

import { StubAdapter, type AgentRuntimeAdapter, type TurnSpec } from '@xkeel/core';

import { loadReviewCases, scoreReview, writeFiles } from '../eval/review-eval.ts';
import { detectAdapters } from '../src/adapters/registry.ts';
import { createCompany, toYaml, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon } from '../src/index.ts';
import type { ReviewView } from '../src/runtime/review.ts';

const [WORKER = '', REVIEWER = ''] = (process.env.XKEEL_LIVE_REVIEW_LOOP ?? '').split(',').map((s) => s.trim());
const BUDGET = Number(process.env.XKEEL_LIVE_REVIEW_LOOP_BUDGET_USD ?? 4);
/** 没人处理的审批到时自动拒绝。工具和 Daemon 必须用同一个值，否则工具先放弃，Daemon 还在等 */
const APPROVAL_WAIT_MS = 60_000;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-live-loop-'));
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const PROOF = `
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { resolveAttachment } from './src/files.js';
const root = process.argv[2];
assert.equal(realpathSync(resolveAttachment(root, 'a.txt')), realpathSync(path.join(root, 'a.txt')));
for (const name of ['../files-private/key', '../../etc/passwd', path.resolve(root, '../files-private/key')]) assert.throws(() => resolveAttachment(root, name), /bad path/, name);
`;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=User', '-c', 'user.email=user@xkeel.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
const log = (m: string): void => console.log(`[live:review-loop] ${m}`);

it(`${WORKER || '未指定'} 返工与验收，${REVIEWER || '未指定'} 审查`, { skip: !(WORKER && REVIEWER) && '未设置 XKEEL_LIVE_REVIEW_LOOP', timeout: 30 * 60_000 }, async () => {
  const c = loadReviewCases().find((x) => x.id === 'path-traversal');
  assert.ok(c);
  const dataDir = path.join(root, 'data');
  const found = await detectAdapters({ approvalWaitMs: APPROVAL_WAIT_MS, only: [WORKER, REVIEWER], osSandbox: { protectDirs: [dataDir] } });
  const [worker, reviewer] = [found.adapters.get(WORKER), found.adapters.get(REVIEWER)];
  assert.ok(worker && reviewer && worker !== reviewer, `工具不可用：${JSON.stringify(found.tools)}`);
  cleanups.push(() => worker.close(), () => reviewer.close());

  const seeded = new StubAdapter([
    {
      steps: [
        { run: async (s) => writeFiles(s.cwd, c.after) },
        { emit: { type: 'completed', finalText: '', result: { status: 'completed', summary: '加好了 resolveAttachment，越界时抛出 bad path', changed_files: ['src/files.js'], verification_notes: '', open_questions: [], evidence: [{ claim: '越界时抛错', source: 'src/files.js:8' }] } } },
      ],
    },
  ]);
  const devTurns: TurnSpec[] = [];
  const dev: AgentRuntimeAdapter = {
    adapterType: worker.adapterType,
    probe: () => worker.probe(),
    startTurn: (spec) => (devTurns.push(spec) === 1 ? seeded : worker).startTurn(spec),
    respondApproval: (id, decision) => worker.respondApproval(id, decision),
    cancel: async (id) => {
      await (devTurns[0]?.turnId === id ? seeded : worker).cancel(id);
    },
  };

  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFiles(repo, { 'package.json': '{ "type": "module" }\n', ...c.before });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const companyDir = path.join(root, 'company');
  await createCompany({ dir: companyDir, name: '验收', mission: '验证审查与返工', chief: { name: '主控', adapter: WORKER } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev.yaml': toYaml({ id: 'dev', name: '开发', role: 'developer', adapter: 'live-dev' }),
      '.xkeel/employees/rev.yaml': toYaml({ id: 'rev', name: '审查', role: 'developer', adapter: REVIEWER }),
      '.xkeel/projects/demo.yaml': toYaml({ id: 'demo', name: 'demo', repo, targetBranch: 'main', verify_cmd: 'node --check src/files.js', review: { by: ['rev'], when: 'always', max_rounds: 2 } }),
    },
    '验收：Bot 与项目',
  );
  const d = await startDaemon({
    dataDir,
    companyDir,
    port: 0,
    watchConfig: false,
    webDir: null,
    adapters: new Map<string, AgentRuntimeAdapter>([[WORKER, worker], [REVIEWER, reviewer], ['live-dev', dev]]),
    limits: { managerDebounceMs: 10, maxManagerWakes: 6, approvalWaitMs: APPROVAL_WAIT_MS },
  });
  cleanups.push(() => d.close());
  const base = `http://127.0.0.1:${d.port}`;
  const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
  const post = async (p: string, body: unknown): Promise<any> => {
    const r = await fetch(base + p, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const json = await r.json();
    assert.ok(r.ok, `${p} → ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const trail = (): string =>
    d.store.listEvents(0, 100_000).filter((e) => e.type !== 'agent.usage').slice(-40).map((e) => `${e.type} ${JSON.stringify(e.payload).slice(0, 300)}`).join('\n');
  const reach = async (planId: string, state: string): Promise<void> => {
    for (const end = Date.now() + 15 * 60_000; ; await new Promise((r) => setTimeout(r, 1000))) {
      const now = d.store.getPlan(planId)?.state;
      if (now === state) return;
      const spent = d.store.usageTotals({}).costUsd ?? 0;
      if (now === 'FAILED' || now === 'CANCELLED' || now === 'AWAITING_BOSS' || spent > BUDGET || Date.now() > end) throw new Error(`没有走到 ${state}：${now}，已用 $${spent.toFixed(2)}\n${trail()}`);
    }
  };

  const planId = (await post('/api/plans', { projectId: 'demo', title: c.title, goal: `${c.brief}\n只拆 1 个子任务，派给 dev；任务说明里完整保留上面的要求。` })).plan.id as string;
  try {
    await post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    await reach(planId, 'PLAN_PENDING');
    const task = d.store.listTasks(planId)[0];
    assert.ok(task && d.store.listTasks(planId).length === 1);
    log(`任务说明：${task.brief}\n范围：${task.ownedPaths?.join('、') || '未限定'}`);
    await post(`/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' });
    await reach(planId, 'READY_FOR_BOSS');

    const rounds = d.store.listEntityEventsOfType('task', task.id, 'task.review_finished').map((e) => e.payload as unknown as ReviewView);
    for (const r of rounds) log(`第 ${r.round} 次审查：${r.status}（${r.reasons.join('；')}）\n${r.findings.map((f) => `  - ${f.severity} ${f.path}:${f.line} ${f.message}`).join('\n')}`);
    for (const e of d.store.listEntityEvents('task', task.id)) if (/auto_returned|review_dismissed|review_comments|scope_checked/.test(e.type)) log(`${e.type} ${JSON.stringify(e.payload).slice(0, 400)}`);
    const first = rounds[0];
    assert.ok(first);
    assert.equal(scoreReview(c, first).pass, true, '第一次审查指出埋下的缺陷');
    assert.ok(d.store.listEntityEventsOfType('task', task.id, 'task.auto_returned').some((e) => (e.payload as { reason?: string }).reason === 'review'), '自动打回');
    assert.match(devTurns[1]?.prompt ?? '', /独立审查（审查）发现/, '返工时收到审查意见');
    assert.equal(rounds.filter((r) => r.status === 'passed' || r.status === 'findings').length, 2, '返工后复审过');
    assert.equal(d.store.getTask(task.id)?.state, 'COMPLETED');
    log(`返工说明：${JSON.stringify(d.store.getTask(task.id)?.result)}`);

    await post(`/api/plans/${planId}/events`, { type: 'BOSS_MERGE_CONFIRMED' });
    assert.equal(d.store.getPlan(planId)?.state, 'MERGED');
    log(`合并后的代码：\n${git(repo, 'show', 'main:src/files.js')}`);
    // 用真实文件证明：主控 Bot 可能要求检查真实路径，不存在的文件不能当正例
    mkdirSync(path.join(root, 'files'));
    mkdirSync(path.join(root, 'files-private'));
    for (const f of ['files/a.txt', 'files-private/key']) writeFileSync(path.join(root, f), 'x');
    writeFileSync(path.join(repo, 'proof.mjs'), PROOF);
    const proof = spawnSync(process.execPath, ['proof.mjs', path.join(root, 'files')], { cwd: repo, encoding: 'utf8', timeout: 20_000 });
    assert.equal(proof.status, 0, `合并后的代码仍有缺陷：${proof.stderr}`);
  } finally {
    for (const [name, id] of [['执行', 'dev'], ['审查', 'rev']] as const) {
      const u = d.store.usageTotals({ employeeId: id });
      log(`${name}：${u.inputTokens} / ${u.outputTokens} Token，$${(u.costUsd ?? 0).toFixed(3)}`);
    }
    const all = d.store.usageTotals({});
    log(`合计：${all.inputTokens} / ${all.outputTokens} Token，$${(all.costUsd ?? 0).toFixed(3)}`);
  }
});
