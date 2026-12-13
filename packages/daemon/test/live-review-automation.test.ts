/**
 * Diff 行级批注与定时自动化的真实工具验收：**会消耗真实额度，默认跳过**。
 * （docs/20261203-Diff行级批注设计.md §10、docs/20261203-定时自动化设计.md §13 的 `[待验证]` 项）
 *
 *   MINKGO_LIVE_REVIEW=claude node --test packages/daemon/test/live-review-automation.test.ts
 *   MINKGO_LIVE_REVIEW_ONLY=R|A 只跑其中一项
 *
 *   R. 行级批注返工：老板直派写一个小函数 → 交付后看 diff → 对 return 那一行批注要求修改 → 员工按批注返工 →
 *      再次交付后代码符合批注；批注历史里这一行标「已过时」。
 *   A. 定时自动化试跑：HTTP 新建（停用）→ 试跑 → 员工按模板变量写当天日报 → 任务带自动化墙钟 → 老板验收 → 运行记为成功。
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

const KEY = process.env.MINKGO_LIVE_REVIEW ?? '';
const ONLY = (process.env.MINKGO_LIVE_REVIEW_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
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

describe('行级批注与定时自动化真实验收（MINKGO_LIVE_REVIEW）', () => {
  it(`${KEY || '未指定'}：批注返工 + 自动化试跑`, { skip: !KEY && '未设置 MINKGO_LIVE_REVIEW', timeout: 30 * 60_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'minkgo-live-review-'));
    roots.push(root);
    const dataDir = path.join(root, 'data');
    const { adapters, tools } = await detectAdapters({ approvalWaitMs: 60_000, only: [KEY], osSandbox: { protectDirs: [dataDir] } });
    const adapter = adapters.get(KEY);
    assert.ok(adapter, `${KEY} 不可用：${JSON.stringify(tools)}`);
    cleanups.push(() => adapter.close());

    const repo = path.join(root, 'svc');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, 'README.md'), '# svc 服务\n\n一个 TypeScript 小服务。\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');

    const companyDir = path.join(root, 'company');
    await createCompany({ dir: companyDir, name: '验收公司', mission: '验证行级批注与定时自动化', chief: { name: '总控', adapter: KEY } });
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
    const post = (p: string, body: unknown) => send('POST', p, body);
    const get = async (p: string): Promise<any> => (await fetch(base + p, { headers: { cookie } })).json();
    const log = (m: string): void => console.log(`[live:review] ${m}`);
    const printUsage = async () => log(`累计消耗：${JSON.stringify((await get('/api/usage?range=all&groupBy=adapter')).totals)}`);
    const until = async (taskId: string, ok: (t: any) => boolean, what: string, ms = 10 * 60_000): Promise<any> => {
      const deadline = Date.now() + ms;
      for (;;) {
        const t = (await get(`/api/tasks/${taskId}`)).task;
        if (ok(t)) return t;
        assert.ok(!['FAILED', 'CANCELLED', 'BLOCKED', 'NEEDS_INPUT', 'TIMED_OUT'].includes(t.state), `${what}：任务进入 ${t.state}：${JSON.stringify(t.result)}`);
        assert.ok(Date.now() < deadline, `${what} 超时，当前 ${t.state}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    };

    if (runs('R')) {
      const brief = [
        '新建文件 src/greet.ts，内容逐字如下（不要加别的文件、不要改 README）：',
        '```ts',
        'export function greet(name: string): string {',
        "  return 'Hello, ' + name;",
        '}',
        '```',
      ].join('\n');
      const taskId = (await post('/api/direct-dispatch', { projectId: 'svc', employeeId: 'dev1', title: '问候函数', brief })).task.id as string;
      await until(taskId, (t) => t.state === 'REVIEWING', '首次交付');
      await printUsage();
      const diff = await get(`/api/tasks/${taskId}/diff`);
      log(`首次交付文件：${JSON.stringify(diff.files.map((f: any) => [f.path, f.added, f.deleted]))}`);
      assert.ok(diff.files.some((f: any) => f.path === 'src/greet.ts'), '应新建 src/greet.ts');
      const file = await get(`/api/tasks/${taskId}/diff?path=${encodeURIComponent('src/greet.ts')}`);
      const ret = file.hunks.flatMap((h: any) => h.lines).find((l: any) => l.kind === 'add' && /return/.test(l.text));
      assert.ok(ret, `找不到 return 行：${JSON.stringify(file.hunks)}`);
      await post(`/api/tasks/${taskId}/review`, {
        decision: 'request_changes',
        feedback: '只改这一处，别的保持不变',
        head: diff.head,
        comments: [{ path: 'src/greet.ts', side: 'new', line: ret.new, body: "改用模板字符串；name 为空字符串时返回 'Hello, stranger'" }],
      });
      log(`已对 src/greet.ts 第 ${ret.new} 行批注并要求修改`);
      const t2 = await until(taskId, (t) => t.state === 'REVIEWING' && t.ctx.reworkCount === 1, '返工后交付');
      await printUsage();
      const code = readFileSync(path.join(t2.worktreePath, 'src', 'greet.ts'), 'utf8');
      log(`返工后 src/greet.ts：\n${code}`);
      // 首轮实测（claude）：员工写成 `Hello, ${name === '' ? 'stranger' : name}`，同样符合批注，所以只要求用了模板字符串
      assert.match(code, /`Hello, \$\{/, '应改用模板字符串');
      assert.match(code, /stranger/, "应处理空名字返回 'Hello, stranger'");
      const hist = (await get(`/api/tasks/${taskId}/review-comments`)).rounds;
      assert.equal(hist.length, 1);
      assert.equal(hist[0].comments[0].outdated, true, '被批注的行已改，应标已过时');
      log(`批注历史：第 ${hist[0].round} 轮，引用 ${JSON.stringify(hist[0].comments[0].quote)}，已过时 = ${hist[0].comments[0].outdated}`);
      await post(`/api/tasks/${taskId}/review`, { decision: 'approve' });
    }

    if (runs('A')) {
      const def = {
        name: '验收日报',
        schedule: { preset: 'weekdays', at: '09:00', timezone: 'Asia/Shanghai' },
        action: {
          kind: 'dispatch',
          project: 'svc',
          employee: 'dev1',
          title: '日报 {{date}}',
          brief: '新建 reports/{{date}}.md，写一份三行以内的简短日报：第一行是「# {{date}} {{weekday}}」，然后用一句话说明 README.md 的标题是什么。不要改其他文件。',
        },
        limits: { timeoutMinutes: 10, dailyTokens: 2_000_000 },
      };
      const saved = (await send('PUT', '/api/automations/daily', def)).automation;
      assert.equal(saved.config.enabled, false, '新建一律停用');
      const run = (await post('/api/automations/daily/run', {})).run;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(run.scheduledFor));
      const t = await until(run.taskId, (x) => x.state === 'REVIEWING', '自动化试跑交付');
      await printUsage();
      assert.equal(t.title, `日报 ${today}`);
      assert.equal(t.wallClockMs, 10 * 60_000, '任务带自动化的单次墙钟');
      const report = path.join(t.worktreePath, 'reports', `${today}.md`);
      assert.ok(existsSync(report), `应写出 reports/${today}.md：${JSON.stringify(t.diffFiles)}`);
      const text = readFileSync(report, 'utf8');
      log(`日报内容：\n${text}`);
      assert.match(text, new RegExp(`# ${today}`));
      assert.match(text, /svc 服务/, '应读到 README 标题');
      await post(`/api/tasks/${run.taskId}/review`, { decision: 'approve' });
      const deadline = Date.now() + 60_000;
      let status = '';
      while (Date.now() < deadline) {
        status = (await get('/api/automations/daily/runs')).runs[0]?.status;
        if (status === 'succeeded') break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(status, 'succeeded', '验收后运行记为成功');
      log('自动化试跑：交付 → 验收 → 运行记为成功');
    }
    await printUsage();
  });
});
