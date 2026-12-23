/**
 * 员工人设与工作记忆浏览器端到端（docs/20261203-员工人设与记忆设计.md §8）：真实 Daemon + 真实 Git + 构建好的控制台，Chromium 驱动；
 * 员工用 StubAdapter（零 Token）。
 *
 * 检查器「人设与记忆」Tab：空态 → 写人设（含 XSS 载荷）→ 预览按纯文本显示 → 保存 → 再改 → 历史 2 条 → 查看旧版 → 恢复；
 * 派发任务时员工 Prompt 带上人设；聊天回复「记进记忆」；审阅「要求修改」勾选「这条意见也记进记忆」→ 记忆里多出两条，来源由服务端生成。
 *
 * 运行：npm run build && npm run e2e。XKEEL_E2E_SHOTS=<目录> 时另存截图。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-profile-'));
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

const XSS = '<img src=x onerror="window.__xss=4">';
const done = (summary: string, files: string[]) => ({ emit: { type: 'completed' as const, result: { status: 'completed' as const, summary, changed_files: files, verification_notes: '', open_questions: [] }, finalText: '' } });
const devScripts: StubScript[] = [
  // 1. 自由咨询的回复
  { steps: [{ emit: { type: 'completed', result: null, finalText: '日报写三行就够：做了什么、卡在哪、要谁帮忙。' } }] },
  // 2. 派发的任务：Prompt 带上老板写的人设
  {
    steps: [
      {
        run: async (spec) => {
          assert.match(spec.prompt, /## 你的个人风格（老板写的；岗位职责、交付标准和公司规矩优先于这里）\n先结论后细节/);
          writeFileSync(path.join(spec.cwd, 'NOTE.md'), '# 笔记\n');
          git(spec.cwd, 'add', '-A');
          git(spec.cwd, 'commit', '-qm', 'note');
        },
      },
      done('写好了', ['NOTE.md']),
    ],
  },
  // 3. 返工
  { steps: [done('改好了', [])] },
];

async function dumpOnFailure(e: unknown): Promise<never> {
  if (page) {
    const dir = process.env.XKEEL_E2E_ARTIFACTS ?? path.join(tmpdir(), 'xkeel-e2e-artifacts');
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'profile-failure.png'), fullPage: true }).catch(() => undefined);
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

describe('Bot 人设与工作记忆（Chromium + 真实 Daemon）', () => {
  it('编辑 · 预览 · 历史 · 恢复 · 注入 Prompt · 聊天与审阅「记进记忆」', { timeout: 120_000 }, () => run().catch(dumpOnFailure));
});

async function run(): Promise<void> {
  const repo = makeRepo(path.join(root, 'repo'));
  await createCompany({ dir: companyDir, name: '记忆工作区', mission: '验证人设与记忆', chief: { name: '小总', adapter: 'stub-chief' } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/writer.yaml': 'id: writer\nname: 写手\nrole: developer\nadapter: stub-dev\n',
      '.xkeel/projects/notes.yaml': `id: notes\nname: 笔记库\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
    },
    '准备 Bot 与项目',
  );
  const dev = new StubAdapter(devScripts);
  d = await startDaemon({
    dataDir: path.join(root, 'data'),
    port: 0,
    companyDir,
    webDir: WEB_DIST,
    watchConfig: false,
    adapters: new Map([
      ['stub-chief', new StubAdapter([])],
      ['stub-dev', dev],
    ]),
    limits: { managerDebounceMs: 10 },
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(e.stack ?? String(e)));
  await page.goto(d.loginUrl);
  await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

  // ── 1. 检查器新 Tab：空态 → 写人设 → 预览（XSS 按纯文本）→ 保存 ──
  await page.getByTestId('bot-writer').click();
  await page.getByTestId('inspector-tab-profile').click();
  const panel = page.getByTestId('inspector-panel-profile');
  const persona = panel.getByTestId('profile-persona');
  await persona.getByText('0 / 2000 字').waitFor();
  await persona.getByLabel('人设').fill(`先结论后细节。${XSS}`);
  await persona.getByRole('button', { name: '预览' }).click();
  await persona.locator('.profile-preview').getByText(XSS, { exact: false }).waitFor();
  assert.equal(await persona.locator('.profile-preview img').count(), 0);
  await persona.getByRole('button', { name: '编辑' }).click();
  await persona.getByRole('button', { name: '保存' }).click();
  await persona.getByText('最近 1 次修改').waitFor();
  assert.equal(readFileSync(path.join(companyDir, '.xkeel/employees/writer.md'), 'utf8'), `先结论后细节。${XSS}\n`);
  assert.equal(git(companyDir, 'log', '-1', '--format=%s'), '人设：修改 写手');

  // 再改一次 → 2 条历史 → 查看旧版 → 恢复
  await persona.getByLabel('人设').fill('先结论后细节。不用感叹号。');
  await persona.getByRole('button', { name: '保存' }).click();
  await persona.getByText('最近 2 次修改').click();
  const oldRow = persona.locator('.profile-history li').nth(1);
  await oldRow.getByRole('button', { name: '查看' }).click();
  await persona.getByTestId('profile-version').getByText(XSS, { exact: false }).waitFor();
  await oldRow.getByRole('button', { name: '恢复到这一版' }).click();
  await persona.getByText('最近 3 次修改').waitFor();
  assert.equal(await persona.getByLabel('人设').inputValue(), `先结论后细节。${XSS}\n`);
  await shot('profile-tab');

  // ── 2. 聊天回复「记进记忆」──
  await page.getByLabel('发给写手').fill('日报怎么写？');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const answer = page.locator('.msg-employee').first();
  await answer.getByText('日报写三行就够').waitFor({ timeout: 15_000 });
  await answer.getByTestId('remember-open').click();
  const form = answer.getByTestId('remember-form');
  await form.getByLabel('记忆内容').fill('日报写三行：做了什么、卡在哪、要谁帮忙');
  await form.getByRole('button', { name: '确认记住' }).click();
  await answer.getByText('已记进写手的记忆').waitFor();
  await panel.getByTestId('profile-memory').getByText('最近 1 次修改').waitFor();

  // ── 3. 派发任务（Prompt 带人设）→ 审阅「要求修改」并勾选「这条意见也记进记忆」──
  const taskId = await page.evaluate(async () => {
    const r = await fetch('/api/direct-dispatch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId: 'notes', employeeId: 'writer', title: '写笔记', brief: '写 NOTE.md' }) });
    return ((await r.json()) as { task: { id: string } }).task.id;
  });
  await page.waitForFunction(async (id) => ((await (await fetch(`/api/tasks/${id}`)).json()) as { task: { state: string } }).task.state === 'REVIEWING', taskId, { polling: 300, timeout: 15_000 });
  await page.goto(`${new URL(page.url()).origin}/#/review/${taskId}`);
  const bar = page.getByTestId('review-bar');
  assert.equal(await bar.getByText('这条意见也记进记忆').count(), 0, '没写总体意见时不显示勾选');
  await bar.getByLabel('总体意见').fill('标题下面先写一句摘要');
  await bar.getByLabel('这条意见也记进记忆').check();
  await bar.getByRole('button', { name: '要求修改' }).click();
  await page.getByTestId('review-flash').filter({ hasText: '修改要求已发出' }).waitFor({ timeout: 15_000 });

  const mem = readFileSync(path.join(companyDir, 'memory/writer.md'), 'utf8').trim().split('\n');
  assert.equal(mem.length, 2, mem.join('\n'));
  assert.match(mem[0]!, /^- 日报写三行：做了什么、卡在哪、要谁帮忙（\d{4}-\d{2}-\d{2}，和「写手」的聊天里记下）$/);
  assert.match(mem[1]!, /^- 标题下面先写一句摘要（\d{4}-\d{2}-\d{2}，审阅任务「写笔记」时记下）$/);
  // 返回后右栏是任务详情；回到员工页看记忆
  await page.goto(`${new URL(page.url()).origin}/#/bot/writer`);
  await page.getByTestId('inspector-tab-profile').click();
  await page.getByTestId('profile-memory').getByText('最近 2 次修改').waitFor();
  await shot('profile-memory');

  assert.equal(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss), undefined);
  assert.deepEqual(consoleErrors, []);
}
