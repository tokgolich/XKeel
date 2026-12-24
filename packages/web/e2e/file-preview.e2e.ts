/** 成品预览：真实 Daemon + 真实 Git + Chromium，工具用替身（零 Token） */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';
import { StubAdapter, type StubScript } from '@xkeel/core';

import { startDaemon } from '../../daemon/src/index.ts';
import { makeCompany } from '../../daemon/test/helpers.ts';

const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-files-'));
const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of closers.reverse()) await c();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100" fill="#cfe8ff"/><circle cx="50" cy="60" r="20" fill="#e4572e"><animate attributeName="cx" values="50;150;50" dur="2s" repeatCount="indefinite"/></circle></svg>';
// 网页脚本能跑，但读不到 XKeel 的接口和登录状态
const HTML = `<h1 id="t">等待</h1><script>
const ok = (s) => (document.getElementById('t').textContent = s);
let own; try { own = String(parent.document.title); } catch { own = '隔离'; }
fetch('/api/overview').then((r) => ok(own + '|' + r.status), () => ok(own + '|连不上'));
</script>`;

it('对话里点开本机文件；网页隔离运行；任务成品在弹窗和审阅页都能看', { timeout: 60_000 }, async () => {
  const { companyDir, repo } = makeCompany(root);
  const link = path.join(repo, 'pelican.svg');
  const chat = {
    steps: [
      { run: async () => { writeFileSync(link, SVG); writeFileSync(path.join(repo, 'demo.html'), HTML); writeFileSync(path.join(repo, '说明.md'), '# 使用说明\n\n- 打开即可\n\n| 变量 | 说明 |\n| :-- | :-- |\n| `A` | 第一个 |\n'); } },
      { emit: { type: 'completed', result: null, finalText: `画好了，打开 [pelican.svg](file://${link}) 看看，网页是 \`demo.html\`。旧稿：[old.svg](./old.svg)` } },
    ],
  } as StubScript;
  const work = {
    steps: [
      { run: async (spec) => writeFileSync(path.join(spec.cwd, 'logo.svg'), SVG) },
      { emit: { type: 'completed', finalText: '', result: { status: 'completed', summary: '好了', changed_files: ['logo.svg'], verification_notes: '', open_questions: [] } } },
    ],
  } as StubScript;
  const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, webDir: fileURLToPath(new URL('../dist', import.meta.url)), watchConfig: false, adapters: new Map([['stub-mgr', new StubAdapter([])], ['stub-dev', new StubAdapter([chat, work])]]) });
  closers.push(() => d.close());
  const browser = await chromium.launch();
  closers.push(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const shot = async (n: string) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `files-${n}.png`) });
  };
  await page.goto(d.loginUrl);
  const base = `http://127.0.0.1:${d.port}`;
  const post = async (p: string, data: unknown) => (await page.request.post(base + p, { data, headers: { origin: base } })).json();
  const { thread } = (await post('/api/employees/dev/threads', { projectId: 'demo' })) as { thread: { id: string } };
  await post(`/api/threads/${thread.id}/messages`, { text: '画一张' });
  await page.goto(`${base}/#/bot/dev?thread=${thread.id}`);

  const preview = page.getByTestId('file-preview');
  const loaded = async () => {
    const img = preview.locator('img');
    await img.waitFor();
    await page.waitForFunction(() => { const i = document.querySelector<HTMLImageElement>('[data-testid="file-preview"] img'); return i?.complete && i.naturalWidth > 0; });
    const box = await img.boundingBox();
    assert.ok(box && box.width > 330, '图片铺开显示');
  };
  const messages = page.getByTestId('chat-messages');
  await messages.getByRole('button', { name: 'pelican.svg', exact: true }).first().click();
  await loaded();
  assert.equal(await page.locator('dialog[open]').count(), 0, '不弹窗');
  const [left, right] = [await messages.boundingBox(), await preview.boundingBox()];
  assert.ok(left && right && left.x + left.width <= right.x + 1 && right.x + right.width >= 1439, '预览在右侧，和对话并排');
  assert.equal(await page.getByTestId('harbor-chat-aside').count(), 0, '信息栏先让位');
  await page.getByLabel('发给员工 dev').fill('边看边写');
  // 文件改了，刷新就能看到新内容
  await shot('svg');
  await preview.getByLabel('刷新预览').click();
  await loaded();
  await preview.getByLabel('关闭预览').press('Escape');
  await preview.waitFor({ state: 'detached' });
  await page.getByTestId('harbor-chat-aside').waitFor();

  // 用命令生成的文件也列在回复下面，图片有缩略图
  const strip = messages.getByTestId('file-strip');
  assert.equal(await strip.locator('.file-chip').count(), 3);
  await page.waitForFunction(() => { const i = document.querySelector<HTMLImageElement>('[data-testid="file-strip"] img'); return i?.complete && i.naturalWidth > 0; });
  await strip.scrollIntoViewIfNeeded();
  await shot('chat');
  await strip.getByText('说明.md').click();
  await preview.getByRole('heading', { name: '使用说明' }).waitFor();
  assert.equal(await preview.getByRole('cell', { name: '第一个' }).count(), 1, '表格渲染成表格');
  await preview.getByLabel('关闭预览').click();

  await messages.getByRole('button', { name: 'demo.html', exact: true }).first().click();
  await preview.frameLocator('iframe').getByText('隔离|连不上').waitFor();
  // 拖动左边缘调宽度：拖过网页也不断，有上下限，换文件和刷新页面后还在，双击恢复默认
  const width = async () => Math.round((await preview.boundingBox())?.width ?? 0);
  const drag = async (dx: number) => {
    const h = await page.getByTestId('preview-resize').boundingBox();
    assert.ok(h);
    await page.mouse.move(h.x + 5, 450);
    await page.mouse.down();
    await page.mouse.move(h.x + 5 + dx / 2, 450, { steps: 4 });
    await page.mouse.move(h.x + 5 + dx, 450, { steps: 4 });
    await page.mouse.up();
  };
  const initial = await width();
  await drag(-120);
  assert.ok(Math.abs((await width()) - initial - 120) <= 6, `变宽 ${initial} → ${await width()}`);
  await drag(200);
  const narrower = await width();
  assert.ok(Math.abs(narrower - initial + 80) <= 6, `变窄 ${initial} → ${narrower}`);
  await messages.getByRole('button', { name: 'pelican.svg', exact: true }).first().click();
  await loaded();
  assert.equal(await width(), narrower);
  await page.reload();
  await messages.getByRole('button', { name: 'demo.html', exact: true }).first().click();
  await preview.locator('iframe').waitFor();
  assert.equal(await width(), narrower);
  await drag(-2000);
  assert.ok(((await page.locator('.hb-main').boundingBox())?.width ?? 0) >= 418, '左边内容留得住');
  await page.getByTestId('preview-resize').press('ArrowRight');
  await drag(2000);
  assert.equal(await width(), 320);
  await page.getByTestId('preview-resize').dblclick();
  assert.equal(await width(), initial);

  // 点信息栏按钮：收起预览，换回信息栏
  await page.getByTestId('inspector-toggle').click();
  await preview.waitFor({ state: 'detached' });
  await page.getByTestId('harbor-chat-aside').waitFor();
  await messages.getByRole('button', { name: 'old.svg' }).click();
  await preview.getByText('文件不在了').waitFor();
  await preview.getByLabel('关闭预览').click();

  const { task } = (await post('/api/direct-dispatch', { projectId: 'demo', title: '画标志', brief: '画', employeeId: 'dev' })) as { task: { id: string } };
  for (let i = 0; i < 300 && d.store.getTask(task.id)?.state !== 'REVIEWING'; i++) await new Promise((r) => setTimeout(r, 30));
  await page.goto(`${base}/#/review/${task.id}`);
  await page.getByTestId('file-strip').getByText('logo.svg').click();
  await loaded();
  const over0 = await page.locator('.hb-main').evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(over0 <= 1, `审阅页横向溢出 ${over0}px`);
  await page.getByRole('button', { name: /^(验收并合并到|通过这一项)/ }).scrollIntoViewIfNeeded();
  await shot('review');
  await page.goto(`${base}/#/inbox?task=${task.id}`);
  await page.getByTestId('task-drawer').getByTestId('file-strip').getByText('logo.svg').click();
  await loaded();
  await page.getByTestId('task-modal').waitFor({ state: 'hidden' });
  await preview.getByRole('button', { name: '返回任务' }).click();
  await page.getByTestId('task-drawer').waitFor();
  await preview.waitFor({ state: 'detached' });

  // 窄屏：盖在内容上，不溢出
  await page.setViewportSize({ width: 375, height: 700 });
  await page.getByTestId('task-drawer').getByTestId('file-strip').getByText('logo.svg').click();
  await preview.locator('img').waitFor();
  const over = await preview.evaluate((el) => Math.max(el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - innerWidth));
  assert.ok(over <= 1, `预览横向溢出 ${over}px`);
  await shot('narrow');
  // 换页面就收起
  await page.goto(`${base}/#/home`);
  await preview.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});
