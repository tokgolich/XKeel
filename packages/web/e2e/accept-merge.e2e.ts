/**
 * 看完改动一步验收并合并（规格 20261224-accept-and-merge）：真实 Daemon + 真实 Git + Chromium，工具用替身（零 Token）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Locator, type Page } from '@playwright/test';
import { initialTask, StubAdapter, type StubScript } from '@xkeel/core';

import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';
import { git, makeCompany } from '../../daemon/test/helpers.ts';

const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-accept-'));
const closers: Array<() => Promise<void>> = [];
let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(async () => {
  for (const c of closers.reverse()) await c();
  await browser?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const delivers = (file: string, text: string): StubScript => ({
  steps: [
    { run: async (spec) => void writeFileSync(path.join(spec.cwd, file), text) },
    { emit: { type: 'completed', result: { status: 'completed', summary: '写好了', changed_files: [file], verification_notes: '', open_questions: [], evidence: [{ claim: '写好了', source: file }] }, finalText: '' } },
  ],
});

async function boot(name: string, scripts: StubScript[], verifyCmd?: string) {
  const dir = path.join(root, name);
  mkdirSync(dir);
  const { companyDir, repo } = makeCompany(dir, verifyCmd ? { verifyCmd } : {});
  const d: RunningDaemon = await startDaemon({
    dataDir: path.join(dir, 'data'),
    companyDir,
    port: 0,
    webDir: fileURLToPath(new URL('../dist', import.meta.url)),
    watchConfig: false,
    adapters: new Map([['stub-mgr', new StubAdapter([])], ['stub-dev', new StubAdapter(scripts)]]),
    limits: { managerDebounceMs: 60_000 },
  });
  closers.push(() => d.close());
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  closers.push(() => ctx.close()); // 先关页面再关 Daemon
  const page: Page = await ctx.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(d.loginUrl);
  const base = `http://127.0.0.1:${d.port}`;
  const post = async (p: string, data: unknown) => {
    const r = await page.request.post(base + p, { data, headers: { origin: base } });
    assert.ok(r.ok(), `${p} ${r.status()} ${await r.text()}`);
    return r.json();
  };
  const until = async (what: string, ok: () => boolean) => {
    for (const end = Date.now() + 15_000; !ok(); await new Promise((r) => setTimeout(r, 30))) if (Date.now() > end) throw new Error(`等待超时：${what}`);
  };
  return {
    d,
    repo,
    page,
    errors,
    post,
    until,
    put: (f: string, s: string) => writeFileSync(path.join(repo, f), s),
    read: (f: string) => readFileSync(path.join(repo, f), 'utf8'),
    commit: (f: string, s: string) => {
      writeFileSync(path.join(repo, f), s);
      git(repo, 'add', f);
      git(repo, 'commit', '-q', '-m', `改 ${f}`);
    },
    dispatch: async (title: string) => {
      const { task } = (await post('/api/direct-dispatch', { projectId: 'demo', title, brief: '写文件', employeeId: 'dev' })) as { task: { id: string } };
      await until('待验收', () => d.store.getTask(task.id)?.state === 'REVIEWING');
      return task.id;
    },
    review: async (id: string) => {
      await page.goto(`${base}/#/review/${id}`);
      await page.getByTestId('diff-table').first().waitFor();
    },
    shot: async (n: string) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, `accept-${n}.png`) });
    },
  };
}

/** 按钮完整露在外面，没有被容器裁掉 */
async function reachable(l: Locator): Promise<void> {
  await l.scrollIntoViewIfNeeded();
  const ok = await l.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [r.top + 2, r.bottom - 2].every((y) => el.contains(document.elementFromPoint(r.left + r.width / 2, y)));
  });
  assert.ok(ok, '按钮被裁掉了');
}

it('放到后台前提醒未提交的改动；弹窗先看改动；没配置测试直接验收并合并', { timeout: 60_000 }, async () => {
  const w = await boot('happy', [delivers('HELLO.md', '你好\n')]);
  const { page } = w;
  w.put('README.md', '我还没写完\n');
  w.put('草稿.txt', '草稿\n');

  await page.goto(`${new URL(page.url()).origin}/#/projects`);
  await page.getByRole('button', { name: /直派/ }).first().click();
  const form = page.getByTestId('quick-dispatch-modal');
  const notice = form.getByTestId('uncommitted-notice');
  await notice.getByText('有 2 个文件的改动还没提交').click();
  await notice.getByText('草稿.txt').waitFor();
  await w.shot('uncommitted');
  // 没有改动就不打扰：提交干净后切回来，提醒消失
  git(w.repo, 'stash', '-u', '-q');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await notice.waitFor({ state: 'detached' });
  git(w.repo, 'stash', 'pop', '-q');

  await form.getByLabel('任务标题').fill('写问候');
  await form.getByLabel('任务说明').fill('写 HELLO.md');
  await form.getByRole('button', { name: '确认直派' }).click();
  await w.until('待验收', () => w.d.store.listPlans().some((p) => w.d.store.listTasks(p.id)[0]?.state === 'REVIEWING'));
  const taskId = w.d.store.listTasks(w.d.store.listPlans()[0]?.id as string)[0]?.id as string;

  // 任务弹窗：主按钮是「审阅改动」，不能不看就通过
  await page.goto(`${new URL(page.url()).origin}/#/inbox`);
  await page.getByRole('button', { name: '查看任务详情' }).click();
  const drawer = page.getByTestId('task-drawer');
  await drawer.getByText('未运行测试').waitFor();
  assert.equal(await page.getByRole('button', { name: '验收通过' }).count(), 0);
  assert.equal(await drawer.getByText('"skipped"').count(), 0, '不显示原始 JSON');
  await reachable(drawer.getByTestId('open-review'));
  await w.shot('task-modal');
  await drawer.getByTestId('open-review').click();

  await page.getByTestId('diff-table').first().waitFor();
  assert.ok(page.url().includes(taskId));
  assert.ok(await page.getByText('未运行测试').first().isVisible());
  await w.shot('review');
  await page.getByRole('button', { name: '验收并合并到 main' }).click();
  await page.getByText(/已合并到 main（[0-9a-f]{7} → [0-9a-f]{7}）/).waitFor();
  assert.equal(await page.getByTestId('review-consent-confirm').count(), 0, '没配置测试不要求勾选');
  await w.shot('merged');
  assert.equal(w.read('HELLO.md'), '你好\n');
  assert.equal(w.read('README.md'), '我还没写完\n', '用户没提交的改动原样保留');
  assert.equal(existsSync(path.join(w.repo, '草稿.txt')), true);
  assert.deepEqual(w.errors, []);
});

it('改动重叠不合并并列出文件，处理后重试；已验收未合并可以只重试合并；交付变了提示刷新', { timeout: 60_000 }, async () => {
  const w = await boot('blocked', [delivers('README.md', '交付一\n'), delivers('b.md', '二\n'), delivers('c.md', '三\n')]);
  const { page } = w;
  const accept = page.getByRole('button', { name: '验收并合并到 main' });

  const one = await w.dispatch('任务一');
  w.put('README.md', '我在改\n');
  await w.review(one);
  await accept.click();
  await page.getByTestId('merge-issue').getByText('README.md', { exact: true }).waitFor();
  await w.shot('blocked');
  assert.equal(w.read('README.md'), '我在改\n');
  assert.equal(w.d.store.getTask(one)?.state, 'REVIEWING');
  git(w.repo, 'checkout', '-q', '--', 'README.md');
  await accept.click();
  await page.getByText(/已合并到 main/).waitFor();
  assert.equal(w.read('README.md'), '交付一\n');

  // 验收成功但还没合并：只重试合并，不用重新验收
  const two = await w.dispatch('任务二');
  await w.post(`/api/tasks/${two}/review`, { decision: 'approve', feedback: '' });
  await w.until('已验收', () => w.d.store.getTask(two)?.state === 'COMPLETED');
  w.put('b.md', '我的草稿\n');
  await w.review(two);
  const waiting = page.getByTestId('accepted-not-merged');
  await waiting.getByText('已验收，尚未合并到 main').waitFor();
  await waiting.getByRole('button', { name: '合并到 main' }).click();
  await page.getByTestId('merge-issue').getByText('b.md', { exact: true }).waitFor();
  await w.shot('accepted-not-merged');
  assert.equal(w.read('b.md'), '我的草稿\n');
  rmSync(path.join(w.repo, 'b.md'));
  await waiting.getByRole('button', { name: '合并到 main' }).click();
  await page.getByText(/已合并到 main（/).waitFor();
  assert.equal(w.read('b.md'), '二\n');

  const three = await w.dispatch('任务三');
  await w.review(three);
  const wt = w.d.store.getTask(three)?.worktreePath as string;
  writeFileSync(path.join(wt, 'c.md'), '后来又改了\n');
  git(wt, 'commit', '-qam', '又改');
  await accept.click();
  await page.getByTestId('review-head-conflict').waitFor();
  assert.equal(existsSync(path.join(w.repo, 'c.md')), false);
  assert.deepEqual(w.errors, []);
});

it('main 有新提交：合好并重跑测试再合并；测试没通过时不合并，确认一次后才能继续', { timeout: 60_000 }, async () => {
  const check = `node -e "process.exit(require('node:fs').existsSync('break.md')?1:0)"`;
  const w = await boot('risks', [delivers('ok.md', '好\n'), delivers('a.md', '一\n')], check);
  const { page } = w;
  const accept = page.getByRole('button', { name: '验收并合并到 main' });
  const good = await w.dispatch('测试会通过');
  w.commit('mine.md', '我的新提交\n');
  await w.review(good);
  await accept.click();
  await page.getByText(/已合并到 main（/).waitFor();
  assert.equal(w.read('ok.md'), '好\n');
  assert.equal(w.read('mine.md'), '我的新提交\n');

  const bad = await w.dispatch('合好后测试失败');
  w.commit('break.md', 'x\n');
  const before = git(w.repo, 'rev-parse', 'HEAD');
  await w.review(bad);
  await accept.click();
  await page.getByTestId('merge-issue').waitFor();
  await page.getByTestId('review-proofstrip').getByText('测试没有通过').waitFor();
  assert.equal(git(w.repo, 'rev-parse', 'HEAD'), before, 'main 不变');
  await w.shot('verify-failed');
  await accept.click();
  const consent = page.getByTestId('review-consent-modal');
  await consent.getByText(/测试没有通过/).first().waitFor();
  assert.equal(await consent.getByTestId('review-consent-confirm').isDisabled(), true);
  await w.shot('consent');
  await consent.getByTestId('review-consent-checkbox').locator('input').check();
  await consent.getByTestId('review-consent-confirm').click();
  await page.getByText(/已合并到 main（/).waitFor();
  assert.equal(w.read('a.md'), '一\n');
  assert.deepEqual(w.errors, []);
});

it('多任务计划：逐个「通过这一项」，不提前合并', { timeout: 60_000 }, async () => {
  const w = await boot('multi', [delivers('a.md', '一\n')]);
  const { page } = w;
  const id = await w.dispatch('第一项');
  const planId = w.d.store.getTask(id)?.planId as string;
  // 同一计划里还有另一项没做完
  w.d.store.insertTask({ id: 'other', planId, title: '第二项', brief: '还没做', employeeId: 'dev', dependsOn: [], state: 'PENDING', ctx: initialTask('boss').ctx });
  await w.review(id);
  await page.getByRole('button', { name: '通过这一项' }).click();
  await page.getByText('全部任务完成后，再到计划里一次合并').waitFor();
  await w.shot('multi');
  assert.equal(existsSync(path.join(w.repo, 'a.md')), false, '只通过这一项，还没合并');
  assert.equal(await page.getByTestId('accepted-not-merged').count(), 0);
  assert.deepEqual(w.errors, []);
});
