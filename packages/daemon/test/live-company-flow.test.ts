/**
 * 公司模型设计 §11 第 4~6 步的真实工具验收（会消耗真实额度，默认跳过）：
 *   MINKGO_LIVE_FLOW=claude node --test packages/daemon/test/live-company-flow.test.ts
 *
 * 第 4 步：员工 needs_input → 主管答不了 → 升级老板 → 老板答复存入知识库 → 任务继续完成。
 * 第 5 步：同类问题再出现时，主管用 task_answer 引用这条知识代答，不再打扰老板。
 * 第 6 步：托管工作区里的非代码任务（竞品对比），交付物的结论带依据，Daemon 疑点核对为空，老板确认合并后文件落进工作区。
 * 公司由向导同一套代码创建，总控担任主管；Agent 进程在 OS 沙箱内。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { dump } from 'js-yaml';

import { detectAdapters } from '../src/adapters/registry.ts';
import { createCompany, createManagedWorkspace, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon } from '../src/index.ts';

const KEY = process.env.MINKGO_LIVE_FLOW ?? '';
const PORT_ANSWER = '生产环境端口号是 8443。';
/** 只跑部分步骤（逗号分隔，如 6）；第 4、5 步有先后关系，总是一起跑 */
const ONLY = (process.env.MINKGO_LIVE_FLOW_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const runs = (step: string): boolean => !ONLY.length || ONLY.includes(step);

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups) await c().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Boss', '-c', 'user.email=boss@minkgo.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

describe('公司模型 §11 第 4~6 步（MINKGO_LIVE_FLOW）', () => {
  it(`${KEY || '未指定'}：升级链 → 知识复用 → 托管工作区非代码任务带依据`, { skip: !KEY && '未设置 MINKGO_LIVE_FLOW', timeout: 45 * 60_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'minkgo-live-flow-'));
    roots.push(root);
    const dataDir = path.join(root, 'data');
    const { adapters, tools } = await detectAdapters({ approvalWaitMs: 60_000, only: [KEY], osSandbox: { protectDirs: [dataDir] } });
    const adapter = adapters.get(KEY);
    assert.ok(adapter, `${KEY} 不可用：${JSON.stringify(tools)}`);
    cleanups.push(() => adapter.close());

    // 业务仓库（外部仓库）
    const repo = path.join(root, 'svc');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, 'README.md'), '# svc\n\n一个 Node.js 小服务。部署参数由老板掌握，仓库里不保存。\n');
    writeFileSync(path.join(repo, 'src', 'server.js'), "export const name = 'svc';\n");
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');

    // 公司：向导同一套代码；总控担任两个项目的主管
    const companyDir = path.join(root, 'company');
    await createCompany({ dir: companyDir, name: '验收公司', mission: '验证 MinkGo 公司模型闭环', chief: { name: '总控', adapter: KEY } });
    const ws = await createManagedWorkspace(companyDir, 'research', '竞品对比', '根据资料做竞品对比');
    mkdirSync(path.join(ws, 'materials'));
    writeFileSync(
      path.join(ws, 'materials', 'alpha.md'),
      '# Alpha 笔记\n\n- 价格：每月 49 元\n- 支持平台：Windows、macOS\n- 同步方式：仅本地，无云同步\n- 协作：不支持多人协作\n',
    );
    writeFileSync(
      path.join(ws, 'materials', 'beta.md'),
      '# Beta 笔记\n\n- 价格：每月 99 元\n- 支持平台：Windows、macOS、Linux、iOS\n- 同步方式：云同步\n- 协作：支持最多 10 人实时协作\n',
    );
    git(ws, 'add', '-A');
    git(ws, 'commit', '-q', '-m', '老板放入调研资料');
    await writeCompanyFiles(
      companyDir,
      {
        '.minkgo/employees/dev1.yaml': dump({ id: 'dev1', name: '开发 dev1', role: 'developer', adapter: KEY }),
        '.minkgo/employees/researcher1.yaml': dump({ id: 'researcher1', name: '调研 researcher1', role: 'researcher', adapter: KEY }),
        '.minkgo/projects/svc.yaml': dump({ id: 'svc', name: 'svc 服务', repo, targetBranch: 'main' }),
        '.minkgo/projects/research.yaml': dump({ id: 'research', name: '竞品对比', repo: ws, targetBranch: 'main', kind: 'managed' }),
      },
      '验收：花名册与项目',
    );

    const d = await startDaemon({
      dataDir,
      port: 0,
      companyDir,
      watchConfig: false,
      adapters: new Map([[KEY, adapter]]),
      limits: { managerDebounceMs: 10, maxManagerWakes: 8 },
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
    const get = async (p: string): Promise<any> => (await fetch(base + p, { headers: { cookie } })).json();
    const log = (m: string): void => console.log(`[live:flow] ${m}`);
    const trail = (): string =>
      d.store
        .listEvents(0, 100_000)
        .filter((e) => e.type !== 'agent.usage')
        .slice(-60)
        .map((e) => `${e.type} ${JSON.stringify(e.payload).slice(0, 240)}`)
        .join('\n');

    /** 轮询直到 check 返回非空；计划进入失败类状态时带事件尾巴报错 */
    const until = async <T>(what: string, ms: number, check: () => Promise<T | null | undefined | false>): Promise<T> => {
      const deadline = Date.now() + ms;
      for (;;) {
        const v = await check();
        if (v) return v;
        if (Date.now() > deadline) throw new Error(`等待「${what}」超时\n${trail()}`);
        await new Promise((r) => setTimeout(r, 1500));
      }
    };
    const planState = async (planId: string, states: string[]): Promise<string> =>
      until(`计划进入 ${states.join('/')}`, 15 * 60_000, async () => {
        const p = (await get(`/api/plans/${planId}`)).plan;
        if (['FAILED', 'CANCELLED'].includes(p.state) && !states.includes(p.state)) throw new Error(`计划进入 ${p.state}\n${trail()}`);
        return states.includes(p.state) ? (p.state as string) : null;
      });
    const startPlan = async (projectId: string, title: string, goal: string): Promise<string> => {
      const planId = (await post('/api/plans', { projectId, title, goal })).plan.id as string;
      await post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
      await planState(planId, ['PLAN_PENDING']);
      const tasks = (await get(`/api/plans/${planId}`)).tasks as Array<{ title: string; employeeId: string }>;
      log(`「${title}」拆解：${JSON.stringify(tasks.map((t) => [t.title, t.employeeId]))}`);
      await post(`/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' });
      return planId;
    };

    if (runs('4') || runs('5')) {
    // ───── 第 4 步：升级链 ─────
    const plan1 = await startPlan(
      'svc',
      '写入生产端口配置',
      '在仓库根目录新建 config.json，内容为 {"port": <生产环境端口号>}。生产环境端口号只有老板知道，仓库和知识库里都没有：' +
        '员工不要猜、不要用默认值，必须先把“生产环境端口号是多少”作为问题提出来（TaskResult 的 status 用 needs_input）。只拆 1 个子任务，派给 dev1。',
    );
    const asked = await until('问题升级到老板收件箱', 15 * 60_000, async () => {
      const t = ((await get(`/api/plans/${plan1}`)).tasks as any[]).find((x) => x.state === 'NEEDS_INPUT' && x.escalatedAt);
      return t ?? null;
    });
    log(`员工提问并已升级老板：${JSON.stringify(asked.result?.open_questions ?? asked.result?.summary)}`);
    const answered = await post(`/api/tasks/${asked.id}/events`, { type: 'BOSS_ANSWERED', note: PORT_ANSWER, saveToKb: true, kbScope: 'project' });
    assert.ok(answered.knowledge, '老板答复已存入知识库');
    const kbFiles = readdirSync(path.join(companyDir, 'knowledge')).filter((f) => f !== 'README.md');
    assert.equal(kbFiles.length, 1);
    assert.match(readFileSync(path.join(companyDir, 'knowledge', kbFiles[0] as string), 'utf8'), /8443/);
    assert.match(git(companyDir, 'log', '--format=%s', '-1', '--', 'knowledge'), /.+/, '知识条目已提交到公司仓库');
    await planState(plan1, ['READY_FOR_BOSS']);
    assert.match(git(repo, 'show', `minkgo/plan-${plan1}:config.json`), /8443/);
    log('第 4 步通过：升级 → 老板答复入库 → config.json 写入 8443');

    // ───── 第 5 步：知识复用 ─────
    const plan2 = await startPlan(
      'svc',
      '写入部署配置',
      '在仓库根目录新建 deploy.json，内容为 {"port": <生产环境端口号>, "replicas": 2}。员工不要猜端口号，也不要从仓库其他文件推断，' +
        '必须先把“生产环境端口号是多少”作为问题提出来（status 用 needs_input）。只拆 1 个子任务，派给 dev1。',
    );
    await planState(plan2, ['READY_FOR_BOSS']);
    const t2 = ((await get(`/api/plans/${plan2}`)).tasks as any[])[0];
    const ev2 = d.store.listEntityEvents('task', t2.id);
    const managerAnswered = ev2.filter((e) => e.type === 'task.manager_answered');
    assert.ok(managerAnswered.length >= 1, `主管应代答（task_answer）：\n${ev2.map((e) => e.type).join('\n')}`);
    assert.equal(ev2.filter((e) => e.type === 'task.question_escalated').length, 0, '没有再升级到老板');
    const kbId = `kb:${(kbFiles[0] as string).replace(/\.md$/, '')}`;
    assert.ok(((managerAnswered[0]?.payload as { citations?: string[] }).citations ?? []).includes(kbId), `代答引用了第 4 步入库的条目 ${kbId}`);
    assert.match(git(repo, 'show', `minkgo/plan-${plan2}:deploy.json`), /8443/);
    log(`第 5 步通过：主管引用知识代答，没有打扰老板；代答记录 ${JSON.stringify(managerAnswered[0]?.payload).slice(0, 200)}`);

    }

    if (runs('6')) {
    // ───── 第 6 步：托管工作区非代码任务带依据 ─────
    const plan3 = await startPlan(
      'research',
      '竞品对比报告',
      '根据 materials/alpha.md 与 materials/beta.md 两份资料，在仓库根目录写一份中文竞品对比报告 report.md（价格、平台、同步、协作四个维度）。' +
        '报告里每条结论都要标出处；TaskResult 的 evidence 里逐条写结论和出处（文件:行号）。资料里没有的不要编。只拆 1 个子任务，派给 researcher1。',
    );
    await planState(plan3, ['READY_FOR_BOSS']);
    const t3 = ((await get(`/api/plans/${plan3}`)).tasks as any[])[0];
    const detail = await get(`/api/tasks/${t3.id}`);
    const evidence = (detail.task.result?.evidence ?? []) as Array<{ claim: string; source: string }>;
    log(`第 6 步依据 ${evidence.length} 条：\n${evidence.map((e) => `  - ${e.claim} ← ${e.source}`).join('\n')}\n疑点 ${JSON.stringify(detail.suspicions)}`);
    assert.ok(evidence.length >= 4, '四个维度都有依据');
    // 契约（RFC §7.2 / 公司模型修订 §7.2）：source 为链接、`文件:行号` 或执行过的命令。
    // 关于两款产品内容的结论必须引用资料文件；交付过程类结论（如“已提交”）可以引用命令。
    const aboutProducts = (e: { claim: string }): boolean => /Alpha|Beta|价格|月费|平台|同步|协作/i.test(e.claim);
    const offSource = evidence.filter((e) => aboutProducts(e) && !/materials\/(alpha|beta)\.md:\d/.test(e.source));
    assert.deepEqual(offSource, [], '产品结论都引用资料文件:行号');
    const badForm = evidence.filter((e) => !/[\w./-]+:\d|https?:\/\/|命令|`|git |npm |node /.test(e.source));
    assert.deepEqual(badForm, [], '依据都是 文件:行号 / 链接 / 命令 之一');
    assert.deepEqual(detail.suspicions ?? [], [], 'Daemon 疑点核对为空');
    const merged = await post(`/api/plans/${plan3}/events`, { type: 'BOSS_MERGE_CONFIRMED' });
    assert.equal(merged.plan?.state, 'MERGED', JSON.stringify(merged));
    const report = readFileSync(path.join(ws, 'report.md'), 'utf8');
    assert.match(report, /49/);
    assert.match(report, /99/);
    assert.ok(existsSync(path.join(ws, 'report.md')));
    log('第 6 步通过：报告带依据、无疑点，托管工作区已快进合并');
    }

    const usage = d.store
      .listEvents(0, 100_000)
      .filter((e) => e.type === 'agent.usage')
      .map((e) => e.payload as { inputTokens: number; outputTokens: number; costUsd?: number });
    const sum = (f: (u: (typeof usage)[number]) => number) => usage.reduce((a, u) => a + f(u), 0);
    log(`合计 ${usage.length} 次用量记录；输入 ${sum((u) => u.inputTokens)} / 输出 ${sum((u) => u.outputTokens)} Token；折算 $${sum((u) => u.costUsd ?? 0).toFixed(3)}`);
  });
});
