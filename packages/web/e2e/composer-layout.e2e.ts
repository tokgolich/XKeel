/** 对话输入框布局：底栏在常用宽度下只占一行、「添加内容」菜单不被压窄、手机宽度不溢出（零 Token）。 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';
import { StubAdapter } from '@xkeel/core';

import { createWorkspace } from '../../daemon/src/config/company-repo.ts';
import { startDaemon } from '../../daemon/src/index.ts';

const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-composer-'));
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
  rmSync(root, { recursive: true, force: true });
});

it('底栏一行放下，添加菜单正常展开，手机宽度不溢出', { timeout: 60_000 }, async () => {
  const companyDir = path.join(root, 'company');
  await createWorkspace({ dir: companyDir, firstBot: { name: '小助手', adapter: 'agy' } });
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
  page.setDefaultTimeout(15_000);
  const shot = async (name: string): Promise<void> => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  await page.goto(d.loginUrl);
  await page.getByTestId('bot-agy').click();
  const plus = page.getByTestId('composer-plus-btn');
  const send = page.getByRole('button', { name: '发送', exact: true });
  const midY = async (l: typeof send): Promise<number> => {
    const b = await l.boundingBox();
    assert.ok(b);
    return b.y + b.height / 2;
  };

  await plus.click();
  const menu = await page.getByRole('menu', { name: '添加内容' }).boundingBox();
  assert.ok(menu && menu.width >= 180 && menu.height <= 80, `添加菜单尺寸异常：${JSON.stringify(menu)}`);
  await shot('composer-menu');
  await plus.click();
  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(Math.abs((await midY(plus)) - (await midY(send))) < 4, `${width}px 下底栏应只占一行`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await shot('composer-mobile');
});
