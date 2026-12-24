/** 侧栏「资源」只留团队 / 知识库 / 自动化；工具与模型、执行权限、用量在设置里直接看和操作（零 Token）。 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';
import { StubAdapter } from '@xkeel/core';

import { createWorkspace, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon } from '../../daemon/src/index.ts';
import { makeRepo } from '../../daemon/test/helpers.ts';

const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-settings-'));
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
  rmSync(root, { recursive: true, force: true });
});

it('资源菜单精简，三个页面并入设置且可操作，旧地址仍可用', { timeout: 60_000 }, async () => {
  const companyDir = path.join(root, 'company');
  const repo = makeRepo(path.join(root, 'repo'));
  await createWorkspace({ dir: companyDir, firstBot: { name: '小助手', adapter: 'agy' } });
  await writeCompanyFiles(companyDir, { '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\n` }, '准备');
  const d = await startDaemon({
    dataDir: path.join(root, 'data'),
    companyDir,
    port: 0,
    webDir: fileURLToPath(new URL('../dist', import.meta.url)),
    watchConfig: false,
    adapters: new Map([['agy', new StubAdapter([])]]),
  });
  cleanups.push(() => d.close());
  const browser = await chromium.launch();
  cleanups.push(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const shot = async (name: string): Promise<void> => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  await page.goto(d.loginUrl);
  const settings = page.getByTestId('settings-modal');
  const open = async (tab: string): Promise<void> => {
    await page.getByTestId('open-settings').click();
    await settings.getByTestId(`settings-tab-${tab}`).click();
  };
  const fits = async (name: string): Promise<void> => {
    const over = await settings.locator('.hb-prefbody').evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(over <= 1, `${name} 横向溢出 ${over}px`);
  };

  await page.getByTestId('nav-team').waitFor();
  for (const id of ['nav-kb', 'nav-automations']) assert.equal(await page.getByTestId(id).count(), 1);
  for (const id of ['nav-usage', 'nav-tools', 'nav-trust']) assert.equal(await page.getByTestId(id).count(), 0, `${id} 应已移进设置`);

  await open('tools');
  await settings.getByTestId('adapter-row-agy').waitFor();
  await fits('工具与模型');
  await shot('settings-tools');

  await settings.getByTestId('settings-tab-concurrency').click();
  await settings.getByText('这个时间范围内还没有 Agent 轮次').waitFor();
  await settings.getByText('全局并发上限（1–32）').waitFor();
  await fits('用量与并发');
  await shot('settings-usage');

  // 权限：直接在设置里改；二次确认框取消后设置仍开着
  await settings.getByTestId('settings-tab-trust').click();
  await settings.getByTestId('trust-select-auto-demo').click();
  await settings.getByTestId('trust-mode-badge-demo').filter({ hasText: '沙箱免打扰' }).waitFor();
  await fits('权限与审批');
  await shot('settings-trust');
  await settings.getByTestId('trust-select-unsandboxed-demo').click();
  await shot('settings-trust-confirm');
  await page.keyboard.press('Escape');
  await settings.getByTestId('trust-mode-badge-demo').waitFor();
  assert.equal(await settings.isVisible(), true);

  // 设置里的链接跳到别的页面时，设置自动收起
  await settings.getByTestId('trust-project-card-demo').getByRole('button', { name: '演示', exact: true }).click();
  await page.waitForURL(/#\/project\/demo/);
  await settings.waitFor({ state: 'hidden' });

  // ⌘K 打开设置对应分类；旧地址仍是单独页面，侧栏高亮「设置」
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type('工具与模型');
  await page.keyboard.press('Enter');
  await settings.getByTestId('settings-panel-tools').waitFor();
  await page.getByTestId('settings-close-btn').click();
  await page.goto(`${new URL(page.url()).origin}/#/trust/demo`);
  await page.getByTestId('trust-project-card-demo').waitFor();
  assert.match((await page.getByTestId('open-settings').getAttribute('class')) ?? '', /is-chosen/);

  // 快捷键能改：录制时不触发旧快捷键，Esc 只取消录制，冲突和常用键会拦下，改完立刻生效且刷新后还在
  await page.goto(`${new URL(page.url()).origin}/#/home`);
  await page.keyboard.press('ControlOrMeta+,');
  await settings.getByTestId('settings-tab-shortcuts').click();
  const key = settings.getByTestId('shortcut-paletteKey');
  const before = await key.innerText();
  await key.click();
  await page.keyboard.press('Escape');
  assert.equal(await settings.isVisible(), true, 'Esc 只取消录制');
  assert.equal(await key.innerText(), before);
  await key.click();
  await page.keyboard.press('ControlOrMeta+,');
  await settings.getByText('已经用在「打开或关闭设置」上了').waitFor();
  await page.keyboard.press('ControlOrMeta+c');
  await settings.getByText('是浏览器或系统常用的按键').waitFor();
  await shot('settings-shortcuts');
  await page.keyboard.press('ControlOrMeta+j');
  await key.filter({ hasText: /J$/ }).waitFor();
  await page.getByTestId('settings-close-btn').click();
  await page.reload();
  await page.getByTestId('open-palette').filter({ hasText: /J$/ }).waitFor();
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('dialog[open]').count(), 0, '旧快捷键不再起作用');
  await page.keyboard.press('ControlOrMeta+j');
  await page.locator('dialog[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+,');
  await settings.getByTestId('settings-tab-shortcuts').click();
  await settings.getByRole('button', { name: '恢复默认：全局搜索与快速跳转' }).click();
  assert.equal(await key.innerText(), before);
  await page.getByTestId('settings-close-btn').click();

  // 手机宽度
  await page.goto(`${new URL(page.url()).origin}/#/home`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press('ControlOrMeta+,');
  await settings.getByTestId('settings-mobile-select').selectOption('trust');
  await settings.getByTestId('trust-project-card-demo').waitFor();
  await fits('手机宽度 · 权限');
  await shot('settings-trust-mobile');
  await settings.getByTestId('settings-mobile-select').selectOption('concurrency');
  await fits('手机宽度 · 用量');
  assert.deepEqual(errors, []);
});
