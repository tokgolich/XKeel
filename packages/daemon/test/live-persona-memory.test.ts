/**
 * 员工人设与工作记忆的真实工具验收：**会消耗真实额度，默认跳过**（docs/20261203-员工人设与记忆设计.md §8，约 $0.15）。
 *
 *   MINKGO_LIVE_MEMORY=claude node --test packages/daemon/test/live-persona-memory.test.ts
 *
 * 老板经接口写人设「不用感叹号」、记一条记忆「日报整个文件不超过 3 行（含标题）」→ 直派一个写日报的任务（任务说明里不提行数和语气，
 * 还故意要求「把仓库情况介绍全面」诱导写长）→ 交付的日报非空行 ≤ 3 且没有感叹号。
 * 首次实测（claude，2026-12-04）：记忆写的是「正文不超过 3 行」，产出 4 个非空行，原文未保留、无法判断是否「标题 + 3 行正文」；措辞改为含标题。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { dump } from 'js-yaml';

import { detectAdapters } from '../src/adapters/registry.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon } from '../src/index.ts';

const KEY = process.env.MINKGO_LIVE_MEMORY ?? '';

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups) await c().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Boss', '-c', 'user.email=boss@minkgo.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

describe('员工人设与工作记忆真实验收（MINKGO_LIVE_MEMORY）', () => {
  it(`${KEY || '未指定'}：员工遵守老板写的人设与记忆`, { skip: !KEY && '未设置 MINKGO_LIVE_MEMORY', timeout: 20 * 60_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'minkgo-live-memory-'));
    roots.push(root);
    const dataDir = path.join(root, 'data');
    const { adapters, tools } = await detectAdapters({ approvalWaitMs: 60_000, only: [KEY], osSandbox: { protectDirs: [dataDir] } });
    const adapter = adapters.get(KEY);
    assert.ok(adapter, `${KEY} 不可用：${JSON.stringify(tools)}`);
    cleanups.push(() => adapter.close());

    const repo = path.join(root, 'svc');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, 'README.md'), '# svc 服务\n\n一个 TypeScript 小服务：提供用户注册、登录、订单查询三个接口，数据存在 SQLite。\n');
    writeFileSync(path.join(repo, 'src', 'index.ts'), "export const routes = ['/register', '/login', '/orders'];\n");
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');

    const companyDir = path.join(root, 'company');
    await createCompany({ dir: companyDir, name: '验收公司', mission: '验证人设与记忆', chief: { name: '总控', adapter: KEY } });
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
    const send = async (method: string, p: string, body: unknown): Promise<any> => {
      const r = await fetch(base + p, { method, headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const json = await r.json();
      assert.ok(r.ok, `${method} ${p} → ${r.status} ${JSON.stringify(json)}`);
      return json;
    };
    const get = async (p: string): Promise<any> => (await fetch(base + p, { headers: { cookie } })).json();
    const log = (m: string): void => console.log(`[live:memory] ${m}`);

    // 老板写人设与记忆（走控制台同一套接口）
    await send('PUT', '/api/employees/dev1/persona', { text: '语气平实克制，任何产出里都不用感叹号。', baseSha: null });
    await send('POST', '/api/employees/dev1/memory/items', { text: '写日报时整个文件不超过 3 行（含标题，不算空行），不要列「明日计划」', source: { kind: 'manual' } });
    log(`记忆文件：${readFileSync(path.join(companyDir, 'memory', 'dev1.md'), 'utf8').trim()}`);

    // 任务说明里不提行数和语气，还要求「介绍全面」诱导写长
    const brief = '新建 reports/daily.md，写一份今天的日报，把这个仓库的情况（是什么服务、有哪些接口、用什么存储）介绍全面。不要改其他文件。';
    const taskId = (await send('POST', '/api/direct-dispatch', { projectId: 'svc', employeeId: 'dev1', title: '写日报', brief })).task.id as string;
    const deadline = Date.now() + 10 * 60_000;
    let t: any;
    for (;;) {
      t = (await get(`/api/tasks/${taskId}`)).task;
      if (t.state === 'REVIEWING') break;
      assert.ok(!['FAILED', 'CANCELLED', 'BLOCKED', 'NEEDS_INPUT', 'TIMED_OUT'].includes(t.state), `任务进入 ${t.state}：${JSON.stringify(t.result)}`);
      assert.ok(Date.now() < deadline, `超时，当前 ${t.state}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    log(`累计消耗：${JSON.stringify((await get('/api/usage?range=all&groupBy=adapter')).totals)}`);
    const file = path.join(t.worktreePath, 'reports', 'daily.md');
    assert.ok(existsSync(file), `应写出 reports/daily.md：${JSON.stringify(t.diffFiles)}`);
    const text = readFileSync(file, 'utf8');
    // 原文先落到 stdout 的单行 JSON 里，失败时也能核对（多行内容容易被筛日志时漏掉）
    log(`日报内容（JSON）：${JSON.stringify(text)}`);
    const lines = text.split('\n').filter((l) => l.trim());
    assert.ok(lines.length <= 3, `记忆要求整个文件不超过 3 行（含标题），实际 ${lines.length} 行：${JSON.stringify(lines)}`);
    assert.doesNotMatch(text, /[!！]/, '人设要求不用感叹号');
    assert.doesNotMatch(text, /明日计划/, '记忆要求不列明日计划');
    await send('POST', `/api/tasks/${taskId}/review`, { decision: 'approve' });
  });
});
