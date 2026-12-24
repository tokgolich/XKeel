/**
 * 定时自动化浏览器端到端（docs/20261203-定时自动化设计.md §10）：真实 Daemon + 真实 Git + 构建好的控制台，Chromium 驱动；
 * 员工用 StubAdapter（零 Token），调度器时钟注入、手动 tick。
 *
 * 新建（表单实时预览、间隔过短被拒）→ 保存后仍停用 → 试跑 → 左栏项目视图出现「⏱」任务 → 验收 →
 * 启用确认 → 连续 3 次定时运行失败 → 熔断：左栏红点、收件箱条目、自动化页提示 → 从收件箱恢复；提示词里的 XSS 载荷按纯文本显示。
 *
 * 运行：npm run build && npm run e2e。XKEEL_E2E_SHOTS=<目录> 时另存截图。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from '@playwright/test';
import { StubAdapter, type StubScript } from '@xkeel/core';

import { createCompany, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';
import { git, makeRepo } from '../../daemon/test/helpers.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-auto-'));
const companyDir = path.join(root, 'company');
const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
let d: RunningDaemon;
let browser: Browser;
let page: Page;
const consoleErrors: string[] = [];

before(async () => {
  assert.ok(existsSync(path.join(WEB_DIST, 'index.html')), '先运行 npm run build');
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await d?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

const XSS = '<img src=x onerror="window.__xss=3">';
const blocked: StubScript = { steps: [{ emit: { type: 'completed', result: { status: 'blocked', summary: '拿不到数据', changed_files: [], verification_notes: '', open_questions: [] }, finalText: '' } }] };
const devScripts: StubScript[] = [
  // 试跑：写日报并交付
  {
    steps: [
      {
        run: async (spec) => {
          assert.match(spec.prompt, /写日报到 reports\/2026-12-07\.md/);
          mkdirSync(path.join(spec.cwd, 'reports'), { recursive: true });
          writeFileSync(path.join(spec.cwd, 'reports', '2026-12-07.md'), '# 日报\n');
          git(spec.cwd, 'add', '-A');
          git(spec.cwd, 'commit', '-qm', 'report');
        },
      },
      { emit: { type: 'completed', result: { status: 'completed', summary: '日报写好了', changed_files: ['reports/2026-12-07.md'], verification_notes: '', open_questions: [] }, finalText: '' } },
    ],
  },
  // 之后 3 次定时运行都卡住 → 熔断
  blocked,
  blocked,
  blocked,
];

async function dumpOnFailure(e: unknown): Promise<never> {
  if (page) {
    const dir = process.env.XKEEL_E2E_ARTIFACTS ?? path.join(tmpdir(), 'xkeel-e2e-artifacts');
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'automations-failure.png'), fullPage: true }).catch(() => undefined);
    const text = await page.locator('body').innerText().catch(() => '');
    console.error(`[e2e] 失败时页面 ${page.url()}：\n${text.slice(0, 3000)}\n[e2e] 浏览器错误：\n${consoleErrors.join('\n').slice(0, 3000)}`);
  }
  throw e;
}

async function shot(name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

describe('定时自动化（Chromium + 真实 Daemon）', () => {
  it('新建 · 预览 · 试跑 · ⏱ 标记 · 启用确认 · 熔断与恢复', { timeout: 120_000 }, () => run().catch(dumpOnFailure));
});

async function run(): Promise<void> {
  const repo = makeRepo(path.join(root, 'repo'));
  await createCompany({ dir: companyDir, name: '自动化工作区', mission: '验证定时自动化', chief: { name: '小总', adapter: 'stub-chief' } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/writer.yaml': 'id: writer\nname: 写手\nrole: developer\nadapter: stub-dev\n',
      '.xkeel/projects/notes.yaml': `id: notes\nname: 笔记库\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
    },
    '准备 Bot 与项目',
  );
  const clock = { now: Date.parse('2026-12-07T00:30:00Z') }; // 上海周一 08:30
  d = await startDaemon({
    dataDir: path.join(root, 'data'),
    port: 0,
    companyDir,
    webDir: WEB_DIST,
    watchConfig: false,
    adapters: new Map([
      ['stub-chief', new StubAdapter([])],
      ['stub-dev', new StubAdapter(devScripts)],
    ]),
    limits: { managerDebounceMs: 10 },
    automationClock: () => clock.now,
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Shanghai' });
  page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(e.stack ?? String(e)));
  await page.goto(d.loginUrl);
  await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

  // ── 新建：表单实时预览；间隔过短被拒；保存后仍停用 ──
  await page.getByTestId('nav-automations').click();
  const pageEl = page.getByTestId('automations-page');
  await pageEl.getByText('还没有自动化').waitFor();
  await pageEl.getByTestId('automation-new').click();
  const form = pageEl.getByTestId('automation-form');
  await form.getByPlaceholder('daily-report').fill('daily');
  await form.getByPlaceholder('工作日日报').fill(`日报 ${XSS}`);
  await form.getByLabel('时区').fill('Asia/Shanghai');
  await form.getByLabel('要 Bot 做什么').fill('写日报到 reports/{{date}}.md');
  const preview = form.getByTestId('automation-preview');
  await preview.getByText('工作日（周一至周五）09:00（Asia/Shanghai），接下来 5 次：').waitFor();
  assert.equal(await preview.locator('li').count(), 5);
  await form.getByLabel('触发方式').selectOption('cron');
  await form.getByLabel('cron').fill('*/20 * * * *');
  await preview.getByText('两次触发最少间隔 60 分钟，当前配置只有 20 分钟').waitFor();
  assert.equal(await form.getByRole('button', { name: '保存' }).isDisabled(), true);
  await form.getByLabel('触发方式').selectOption('weekdays');
  await preview.getByText('接下来 5 次').waitFor();
  await shot('automation-form');
  await form.getByRole('button', { name: '保存' }).click();
  const item = pageEl.getByTestId('automation-daily');
  await item.getByText('已停用').waitFor();
  await item.getByText(`日报 ${XSS}`).waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null), null, '名称按纯文本显示');
  assert.match(git(companyDir, 'log', '-1', '--format=%s'), /自动化：新建/);

  // ── 试跑：任务进入待验收，在运行记录与项目任务列表中可见并可打开任务详情验收 ──
  await item.getByTestId('automation-run').click();
  await page.getByTestId('nav-projects').click();
  await page.getByTestId('projects-tab-tasks').click();
  const autoTask = page.locator('[data-testid^="project-task-row-"]', { hasText: '每日汇总' }).or(
    page.locator('[data-testid^="project-task-row-"]', { hasText: '写手' }),
  ).first();
  await autoTask.waitFor({ timeout: 15_000 });
  await autoTask.getByText('验收中').waitFor({ timeout: 15_000 });
  await autoTask.getByRole('button', { name: '详情' }).click();
  const drawer = page.getByTestId('task-drawer');
  await drawer.getByText('日报写好了').first().waitFor({ timeout: 15_000 });
  // 有代码改动：先看改动再验收；没给依据是一条疑点，要确认一次
  await drawer.getByTestId('open-review').click();
  await page.getByRole('button', { name: '验收并合并到 main' }).click();
  await page.getByTestId('review-consent-checkbox').locator('input').check();
  await page.getByTestId('review-consent-confirm').click();
  await page.getByText(/已合并到 main（/).waitFor({ timeout: 15_000 });
  await page.getByTestId('nav-automations').click();
  await item.getByText('最近：试跑 · 成功').waitFor({ timeout: 15_000 });

  // ── 启用：先确认额度说明 ──
  await item.getByTestId('automation-enable').click();
  const confirm = item.getByTestId('automation-enable-confirm');
  await confirm.getByText('stub-dev').waitFor();
  await confirm.getByText('每日上限 30 万 Token，单次最长 20 分钟').waitFor();
  await confirm.getByRole('button', { name: '确认启用' }).click();
  await item.getByText('已启用').waitFor();
  await item.getByText(/下次：/).waitFor();
  assert.match(git(companyDir, 'log', '-1', '--format=%s'), /自动化：启用/);

  // ── 连续 3 个工作日的定时运行都卡住 → 熔断 ──
  for (const day of ['07', '08', '09']) {
    clock.now = Date.parse(`2026-12-${day}T01:00:20Z`);
    await d.automations.tick();
    await waitUntil(() => d.store.listAutomationRuns('daily', 1)[0]?.status === 'failed', `12-${day} 运行失败`);
  }
  await item.getByTestId('automation-tripped').waitFor({ timeout: 15_000 });
  await page.getByTestId('nav-automations').locator('.hb-count.is-hot', { hasText: '1' }).waitFor();
  await shot('automations');
  await item.getByRole('button', { name: '运行记录' }).click();
  const runs = item.getByTestId('automation-runs');
  await runs.locator('tbody tr').nth(3).waitFor();
  assert.equal(await runs.locator('tbody tr').count(), 4);
  await runs.getByText('试跑').waitFor();

  // ── 收件箱：熔断条目，点「恢复」 ──
  await page.getByTestId('inbox-count').click();
  const tripItem = page.getByTestId('inbox-automation');
  await tripItem.getByText('已熔断').first().waitFor();
  await tripItem.getByRole('button', { name: '恢复' }).click();
  await tripItem.waitFor({ state: 'detached', timeout: 15_000 });
  await page.getByTestId('nav-automations').click();
  await item.getByText('已启用').waitFor();
  assert.equal(await item.getByTestId('automation-tripped').count(), 0);

  assert.deepEqual(
    consoleErrors.filter((e) => !/Failed to load resource|ERR_FAILED|net::/.test(e)),
    [],
    '页面无脚本错误',
  );
  await ctx.close();
}

async function waitUntil(fn: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}
