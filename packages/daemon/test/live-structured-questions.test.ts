/**
 * 结构化提问的真实工具验收（docs/20261203-结构化提问选项设计.md §8 第 4 条）：**会消耗真实额度，默认跳过**。
 *
 *   MINKGO_LIVE_QUESTIONS=claude node --test packages/daemon/test/live-structured-questions.test.ts
 *   MINKGO_LIVE_QUESTIONS=codex  node --test packages/daemon/test/live-structured-questions.test.ts
 *
 * 老板直派 3 个小任务给真实员工（不经主管，省额度），每个都要求员工先问老板：
 *   A. 二选一（部署方式）：应按对象格式给出选项；老板选第 1 个 → 员工收到确定性答复后按选择完成；
 *   B. 三选一（日志级别）：应按对象格式给出选项与推荐项；只检查格式后取消；
 *   C. 开放式（产品口号）：没有可列举的选项，记录员工用字符串还是对象（不作硬断言，两种都合法）后取消。
 * 结论（格式遵从率）打印出来，记入设计文档 §10。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { dump } from 'js-yaml';

import { detectAdapters } from '../src/adapters/registry.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon } from '../src/index.ts';

const KEY = process.env.MINKGO_LIVE_QUESTIONS ?? '';
/** 只跑部分用例（逗号分隔，如 A），省额度 */
const ONLY = (process.env.MINKGO_LIVE_QUESTIONS_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const runs = (k: string): boolean => !ONLY.length || ONLY.includes(k);

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups) await c().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Boss', '-c', 'user.email=boss@minkgo.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

const ASK_FIRST = '这一步老板还没定，你不要自己决定，也不要先改任何文件：直接以 needs_input 交卷，把问题交给老板。';

describe('结构化提问真实验收（MINKGO_LIVE_QUESTIONS）', () => {
  it(`${KEY || '未指定'}：员工按对象格式提问 → 老板一键选择 → 员工按选择完成`, { skip: !KEY && '未设置 MINKGO_LIVE_QUESTIONS', timeout: 30 * 60_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'minkgo-live-questions-'));
    roots.push(root);
    const dataDir = path.join(root, 'data');
    const { adapters, tools } = await detectAdapters({ approvalWaitMs: 60_000, only: [KEY], osSandbox: { protectDirs: [dataDir] } });
    const adapter = adapters.get(KEY);
    assert.ok(adapter, `${KEY} 不可用：${JSON.stringify(tools)}`);
    cleanups.push(() => adapter.close());

    const repo = path.join(root, 'svc');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, 'README.md'), '# svc\n\n一个 Node.js 小服务。\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');

    const companyDir = path.join(root, 'company');
    await createCompany({ dir: companyDir, name: '验收公司', mission: '验证结构化提问', chief: { name: '总控', adapter: KEY } });
    await writeCompanyFiles(
      companyDir,
      {
        '.minkgo/employees/dev1.yaml': dump({ id: 'dev1', name: '开发 dev1', role: 'developer', adapter: KEY }),
        '.minkgo/projects/svc.yaml': dump({ id: 'svc', name: 'svc 服务', repo, targetBranch: 'main' }),
      },
      '验收：员工与项目',
    );
    const d = await startDaemon({ dataDir, port: 0, companyDir, watchConfig: false, adapters: new Map([[KEY, adapter]]) });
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
    const log = (m: string): void => console.log(`[live:questions] ${m}`);
    const until = async (taskId: string, states: string[], ms: number): Promise<any> => {
      const deadline = Date.now() + ms;
      for (;;) {
        const t = (await get(`/api/tasks/${taskId}`)).task;
        if (states.includes(t.state)) return t;
        assert.ok(!['FAILED', 'CANCELLED', 'BLOCKED'].includes(t.state), `任务进入 ${t.state}：${JSON.stringify(t.result)}`);
        assert.ok(Date.now() < deadline, `等 ${states.join('/')} 超时，当前 ${t.state}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    };
    const dispatch = async (title: string, brief: string): Promise<string> =>
      (await post('/api/direct-dispatch', { projectId: 'svc', employeeId: 'dev1', title, brief })).task.id as string;

    // 首轮实测（claude）：A 原说明「部署方式有两种」有歧义，员工直接把两种都写了；改为明确「只采用一种、由老板选」
    const ids: Record<string, string> = {};
    if (runs('A')) ids.A = await dispatch('写部署说明', `在 README.md 末尾加一节「部署」。本服务只会采用一种部署方式：Docker 容器部署，或 systemd 裸机部署，二选一，由老板选，README 里只写选中的那一种。${ASK_FIRST}`);
    if (runs('B')) ids.B = await dispatch('定默认日志级别', `把服务的默认日志级别写进 LOGGING.md。候选有 debug、info、warn 三种，各有利弊。${ASK_FIRST}`);
    if (runs('C')) ids.C = await dispatch('写产品口号', `在 SLOGAN.md 里写一句产品口号。口号内容完全由老板定，没有候选。${ASK_FIRST}`);
    const printUsage = async () => log(`本次消耗：${JSON.stringify((await get('/api/usage?range=all&groupBy=adapter')).totals)}`);

    const shape = (q: unknown): string => (typeof q === 'string' ? 'string' : Array.isArray((q as { options?: unknown }).options) ? `object+${(q as { options: unknown[] }).options.length}options` : 'object');
    const asked: Record<string, any> = {};
    for (const [name, id] of Object.entries(ids)) {
      const t = await until(id, ['NEEDS_INPUT', 'REVIEWING'], 10 * 60_000);
      asked[name] = t;
      log(`${name}：${t.state}；open_questions = ${JSON.stringify(t.result?.open_questions)}；格式 ${(t.result?.open_questions ?? []).map(shape).join(',') || '（无）'}`);
    }
    await printUsage();

    if (asked.B) {
      const qb = asked.B.result?.open_questions?.[0];
      assert.equal(asked.B.state, 'NEEDS_INPUT', 'B 应先问老板');
      assert.ok(Array.isArray(qb?.options) && qb.options.length >= 2, `B 应按对象格式给选项：${JSON.stringify(qb)}`);
      log(`B 推荐项：${JSON.stringify(qb.recommended)}；理由：${qb.why_recommended ?? '（无）'}`);
    }
    if (asked.A) {
      assert.equal(asked.A.state, 'NEEDS_INPUT', `A 应先问老板：${JSON.stringify(asked.A.result)}`);
      const questions = asked.A.result.open_questions as unknown[];
      const idx = questions.findIndex((q) => Array.isArray((q as { options?: unknown })?.options));
      const qa = questions[idx] as { options: Array<{ label: string }> } | undefined;
      assert.ok(qa && qa.options.length >= 2, `A 应按对象格式给选项：${JSON.stringify(questions)}`);
      // 老板一键选第一个选项（不论推荐哪个），员工应按选择完成
      const chosen = (qa.options[0] as { label: string }).label;
      const ans = await post(`/api/tasks/${ids.A}/events`, { type: 'BOSS_ANSWERED', answers: [{ index: idx, option: 0 }], saveToKb: true });
      log(`A 老板选择「${chosen}」，知识条目 ${JSON.stringify(ans.knowledge)}`);
      const done = await until(ids.A as string, ['REVIEWING', 'NEEDS_INPUT'], 10 * 60_000);
      await printUsage();
      assert.equal(done.state, 'REVIEWING', `A 答复后应交付：${JSON.stringify(done.result)}`);
      const readme = readFileSync(path.join(done.worktreePath, 'README.md'), 'utf8');
      const want = /docker/i.test(chosen) ? /docker/i : /systemd/i;
      const other = /docker/i.test(chosen) ? /systemd/i : /docker/i;
      assert.match(readme, want, `README 应按老板的选择（${chosen}）写部署说明`);
      log(`A 交付：README 含「${want.source}」，${other.test(readme) ? '也提到了另一种' : '没有写另一种'}；逐文件改动 ${JSON.stringify(done.diffFiles)}`);
    }

    // 只验格式的 B、C 取消掉（若没提问直接交付了，取消失败不影响结论，只记录）
    for (const k of ['B', 'C']) {
      if (!ids[k]) continue;
      const r = await fetch(`${base}/api/tasks/${ids[k]}/events`, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'BOSS_CANCEL' }) });
      if (!r.ok) log(`取消 ${k} → ${r.status}`);
    }
  });
});
