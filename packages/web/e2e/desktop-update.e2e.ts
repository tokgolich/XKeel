/** 桌面端应用内更新的界面（假桌面壳，零 Token）：下载进度、取消、重启、失败重试、不能更新时的说明。真实下载与替换由桌面壳验证。 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from '@playwright/test';
import { StubAdapter } from '@xkeel/core';

import { createWorkspace } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';

const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-update-'));
let d: RunningDaemon;
let browser: Browser;

before(async () => {
  const companyDir = path.join(root, 'company');
  await createWorkspace({ dir: companyDir, firstBot: { name: '小助手', adapter: 'agy' } });
  d = await startDaemon({
    dataDir: path.join(root, 'data'),
    companyDir,
    port: 0,
    webDir: fileURLToPath(new URL('../dist', import.meta.url)),
    watchConfig: false,
    adapters: new Map([['agy', new StubAdapter([])]]),
  });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await d?.close();
  rmSync(root, { recursive: true, force: true });
});

type Install = Record<string, unknown>;
const MB = 1024 * 1024;

async function open(initial: Install): Promise<{ page: Page; set: (i: Install) => Promise<void>; calls: () => Promise<unknown[]> }> {
  const page = await (await browser.newContext({ viewport: { width: 1360, height: 860 } })).newPage();
  page.setDefaultTimeout(15_000);
  await page.addInitScript((first: Install) => {
    const calls: unknown[] = [];
    let install: Install = { phase: 'idle', downloaded: 0, total: null, blocked: null, error: null, ...first };
    const state = () => ({
      status: 'available', currentVersion: '0.4.0', latestVersion: '0.5.0', releaseUrl: 'https://github.com/tokgolich/XKeel/releases/tag/v0.5.0',
      publishedDate: '2026-12-28', checkedAt: '2026-12-28T00:00:00Z', error: null, install,
    });
    const act = (name: string) => (...args: unknown[]) => (calls.push([name, args.length]), Promise.resolve());
    const ok = () => Promise.resolve();
    Object.assign(window, {
      __calls: calls,
      __set: (next: Install) => {
        install = { phase: 'idle', downloaded: 0, total: null, blocked: null, error: null, ...next };
        window.dispatchEvent(new CustomEvent('xkeel:update-state'));
      },
    });
    Object.defineProperty(window, '__XKEEL_HOST__', {
      value: Object.freeze({
        kind: 'desktop', version: '0.4.0', platform: 'macos', arch: 'arm64', ide: null, revealTask: ok, openTaskInIde: ok, openExternal: ok,
        getUpdateState: () => Promise.resolve(state()), checkForUpdates: () => Promise.resolve(state()),
        openUpdatePage: act('open'), startUpdateDownload: act('start'), cancelUpdateDownload: act('cancel'), installUpdateAndRestart: act('install'),
      }),
    });
  }, initial);
  await page.goto(d.newLoginUrl());
  return {
    page,
    set: (i) => page.evaluate((x) => (window as unknown as { __set: (v: Install) => void }).__set(x), i),
    calls: () => page.evaluate(() => (window as unknown as { __calls: unknown[] }).__calls),
  };
}

it('下载 → 取消 → 重新下载 → 重启更新，动作都不带参数', { timeout: 60_000 }, async () => {
  const { page, set, calls } = await open({});
  const shot = async (name: string): Promise<void> => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  const pill = page.getByTestId('desktop-update-btn');
  await pill.filter({ hasText: '新版本 v0.5.0 · 更新' }).click();
  const modal = page.getByTestId('desktop-update-modal');
  await modal.waitFor();
  assert.equal((await modal.innerText()).includes('拖入应用程序覆盖'), false, '能在应用内更新时不显示手动步骤');
  await shot('update-idle');
  await modal.getByRole('button', { name: '下载并更新' }).click();
  assert.deepEqual((await calls()).at(-1), ['start', 0]);

  await set({ phase: 'downloading', downloaded: 21 * MB, total: 50 * MB });
  await modal.getByText('正在下载 42%（21.0 MB / 50.0 MB）').waitFor();
  assert.equal(await modal.getByRole('progressbar', { name: '下载进度' }).getAttribute('value'), '42');
  await pill.filter({ hasText: '下载更新中 42%' }).waitFor();
  await shot('update-downloading');
  await modal.getByRole('button', { name: '取消下载' }).click();
  assert.deepEqual((await calls()).at(-1), ['cancel', 0]);
  await set({});
  await modal.getByRole('button', { name: '下载并更新' }).waitFor();

  await set({ phase: 'ready', downloaded: 50 * MB, total: 50 * MB });
  await modal.getByText('已下载并通过校验').waitFor();
  await shot('update-ready');
  await modal.getByRole('button', { name: '关闭', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  await pill.filter({ hasText: 'v0.5.0 已下载 · 重启更新' }).click();
  await modal.getByRole('button', { name: '重启完成更新' }).click();
  assert.deepEqual((await calls()).at(-1), ['install', 0]);
  await set({ phase: 'installing' });
  await modal.getByText('正在安装，马上重新打开…').waitFor();
  assert.equal(await modal.getByRole('button', { name: '重启完成更新' }).isDisabled(), true);
  await page.context().close();
});

it('安装失败后重新载入页面会说明原因，可重试或手动下载；托盘入口能打开弹窗', { timeout: 60_000 }, async () => {
  const { page, set, calls } = await open({ phase: 'failed', error: '安装失败，仍在使用原来的版本' });
  const modal = page.getByTestId('desktop-update-modal');
  await modal.getByText('安装失败，仍在使用原来的版本').waitFor();
  await modal.getByRole('button', { name: '前往 GitHub 下载' }).click();
  assert.deepEqual((await calls()).at(-1), ['open', 0]);
  await modal.getByRole('button', { name: '重试' }).click();
  assert.deepEqual((await calls()).at(-1), ['start', 0]);
  await modal.getByRole('button', { name: '关闭', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  await set({});
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('xkeel:open-update')));
  await modal.waitFor();
  await page.context().close();
});

it('不能在应用内更新时说明原因并保留手动步骤', { timeout: 60_000 }, async () => {
  const { page, set } = await open({ blocked: 'translocated' });
  await page.getByTestId('desktop-update-btn').click();
  const modal = page.getByTestId('desktop-update-modal');
  await modal.getByTestId('update-blocked').filter({ hasText: '临时位置' }).waitFor();
  assert.equal(await modal.getByRole('button', { name: '下载并更新' }).count(), 0);
  await modal.getByText('拖入应用程序覆盖').waitFor();
  await modal.getByRole('button', { name: '前往 GitHub 下载' }).waitFor();
  await set({ blocked: 'package_manager' });
  await modal.getByTestId('update-blocked').filter({ hasText: '.deb' }).waitFor();
  await page.context().close();
});
