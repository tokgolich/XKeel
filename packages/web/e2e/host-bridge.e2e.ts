/**
 * 桌面壳 HostBridge 的网页分支（Phase 3 桌面壳设计 §7、§11）：用 addInitScript 注入一个**假的** window.__XKEEL_HOST__ 记录调用，
 * 验证按钮出现、只把 taskId / http(s) URL 交给壳、壳报错时如实显示。不冒充桌面实测（真实壳的命令由 Rust 单测与实机验证）。
 *
 * 运行：npm run build && npm run e2e。员工用 StubAdapter（零 Token）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser } from '@playwright/test';
import { StubAdapter, type StubScript } from '@xkeel/core';

import { createCompany, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';
import { makeRepo } from '../../daemon/test/helpers.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-host-'));
let d: RunningDaemon;
let browser: Browser;

const devScripts: StubScript[] = [
  { steps: [{ emit: { type: 'completed', result: null, finalText: '参考 [安装文档](https://example.com/install) 和 [坏链接](javascript:alert(1))。' } }] },
  {
    steps: [
      { run: async (spec) => void writeFileSync(path.join(spec.cwd, 'INSTALL.md'), '# 安装\n') },
      { emit: { type: 'completed', result: { status: 'completed', summary: '写好了', changed_files: ['INSTALL.md'], verification_notes: '', open_questions: [] }, finalText: '' } },
    ],
  },
];

before(async () => {
  assert.ok(existsSync(path.join(WEB_DIST, 'index.html')), '先运行 npm run build');
  const repo = makeRepo(path.join(root, 'repo'));
  const companyDir = path.join(root, 'company');
  await createCompany({ dir: companyDir, name: '宿主工作区', mission: '验证 HostBridge', chief: { name: '小总', adapter: 'stub-chief' } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
      '.xkeel/projects/demo.yaml': `id: demo\nname: 演示项目\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
    },
    '准备',
  );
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
  });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await d?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

describe('桌面壳 HostBridge 网页分支（假宿主）', () => {
  it('外链交给壳 · 工作区「在 Finder 显示 / 在 IDE 打开」只传 taskId · 壳报错如实显示 · 标题栏留白', { timeout: 90_000 }, async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // 假宿主：记录调用；openTaskInIde 模拟壳拒绝（刻意不带更新方法，兼测向后兼容）
    await ctx.addInitScript(() => {
      const calls: unknown[] = [];
      Object.assign(window, { __hostCalls: calls });
      // 与壳的注入脚本同序：先定义宿主，再标记 <html>（Chromium 在 document start 时还没有 documentElement）
      Object.defineProperty(window, '__XKEEL_HOST__', {
        value: Object.freeze({
          kind: 'desktop',
          version: 'test',
          platform: 'macos',
          arch: 'arm64',
          ide: 'VS Code',
          revealTask: (taskId: string) => (calls.push(['reveal', taskId]), Promise.resolve()),
          openTaskInIde: (taskId: string) => (calls.push(['ide', taskId]), Promise.reject('工作区目录已不存在（任务可能已清理）')),
          openExternal: (url: string) => (calls.push(['external', url]), Promise.resolve()),
        }),
      });
      const mark = () => {
        const el = document.documentElement;
        if (el) {
          el.dataset.host = 'desktop';
          el.dataset.platform = 'macos';
        }
        return !!el;
      };
      if (!mark()) document.addEventListener('DOMContentLoaded', mark, { once: true });
    });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const calls = () => page.evaluate(() => (window as unknown as { __hostCalls: unknown[] }).__hostCalls);
    await page.goto(d.loginUrl);
    await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

    // 旧假宿主无更新方法时不渲染更新控件
    assert.equal(await page.getByTestId('desktop-update-btn').count(), 0);

    // 标题栏留白：仅 macOS 桌面壳预留 28px 交通灯留白（含 --titlebar-inset 与 Harbor --hb-titlebar-inset）
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--titlebar-inset').trim()), '28px');
    assert.equal(
      await page.evaluate(() => {
        const rootEl = document.querySelector<HTMLElement>('.xkharbor');
        return rootEl ? getComputedStyle(rootEl).getPropertyValue('--hb-titlebar-inset').trim() : '';
      }),
      '28px',
    );
    assert.equal(await page.locator('.sidebar-head[data-tauri-drag-region]').count(), 1);

    // 外链：交给壳，不在 Webview 里开新页面；javascript: 链接不渲染为 <a>
    await page.getByTestId('bot-dev').click();
    await page.getByLabel('发给开发').fill('怎么安装？');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const link = page.locator('.msg-employee a', { hasText: '安装文档' });
    await link.waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('.msg-employee a').count(), 1);
    const pagesBefore = ctx.pages().length;
    await link.click();
    assert.deepEqual(await calls(), [['external', 'https://example.com/install']]);
    assert.equal(ctx.pages().length, pagesBefore, '没有打开新页面');

    // 派活 → 任务详情的工作区行
    await page.locator('.msg-employee').getByRole('button', { name: '转为正式任务' }).click();
    await page.getByLabel('任务标题').fill('写安装说明');
    await page.getByLabel('派活项目').selectOption('demo');
    await page.locator('.composer').getByRole('button', { name: '派活', exact: true }).click();
    const detail = page.getByTestId('task-drawer');
    await detail.getByText('Bot 自述（未经核实）').waitFor({ timeout: 15_000 });
    const taskId = new URLSearchParams(page.url().split('?')[1]).get('task');
    assert.match(taskId ?? '', /^[0-9a-f-]{36}$/);
    await detail.getByRole('button', { name: '复制路径' }).waitFor();
    await detail.getByRole('button', { name: '在 Finder 显示' }).click();
    await detail.getByRole('button', { name: '在 VS Code 打开' }).click();
    await detail.getByRole('alert').filter({ hasText: '工作区目录已不存在（任务可能已清理）' }).waitFor();
    const all = (await calls()) as Array<[string, string]>;
    assert.deepEqual(all.slice(1), [['reveal', taskId], ['ide', taskId]], '只传 taskId，不传路径');

    // 关闭任务详情弹窗后，右栏「文件」页同样有这一行
    await page.getByTestId('task-modal').getByRole('button', { name: '关闭任务详情' }).click();
    await page.getByTestId('task-modal').waitFor({ state: 'hidden' });
    await page.getByTestId('inspector-tab-files').click();
    await page.getByTestId('inspector-panel-files').getByRole('button', { name: '在 Finder 显示' }).click();
    assert.deepEqual(((await calls()) as unknown[]).at(-1), ['reveal', taskId]);

    assert.deepEqual(errors, []);
    await ctx.close();
  });

  it('选择仓库用系统目录框：取消不变 · 选中后登记并关联 · 不可用的目录如实说明 · 目录框打不开时改为手填', { timeout: 60_000 }, async () => {
    const picked = makeRepo(path.join(root, 'picked-repo'));
    const plain = path.join(root, 'plain');
    mkdirSync(plain);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const answers: Array<string | null | Error> = [null, plain, picked, new Error('x')];
    await ctx.exposeFunction('__pick', () => {
      const a = answers.shift();
      return a instanceof Error ? { fail: '目录选择框已经打开' } : { dir: a ?? null };
    });
    await ctx.addInitScript(() => {
      const ok = () => Promise.resolve();
      const pick = (window as unknown as { __pick: () => Promise<{ dir?: string | null; fail?: string }> }).__pick;
      Object.defineProperty(window, '__XKEEL_HOST__', {
        value: Object.freeze({
          kind: 'desktop', version: 'test', platform: 'macos', arch: 'arm64', ide: null, revealTask: ok, openTaskInIde: ok, openExternal: ok,
          pickDirectory: async () => {
            const r = await pick();
            if (r.fail) throw r.fail;
            return r.dir ?? null;
          },
        }),
      });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(d.newLoginUrl());
    await page.getByTestId('bot-dev').click();
    const select = page.getByLabel('关联项目');
    const pick = () => select.selectOption({ label: '＋ 选择本机仓库…' });
    const before = d.config.snapshot.projects.size;
    await pick();
    for (let i = 0; i < 100 && answers.length > 3; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(answers.length, 3);
    assert.equal(await page.getByTestId('repo-picker').count(), 0, '取消后什么都不变');
    await pick();
    await page.getByTestId('repo-picker').getByRole('alert').waitFor();
    assert.equal(await page.getByLabel('本机仓库路径').count(), 0, '桌面端不需要手填');
    assert.equal(d.config.snapshot.projects.size, before, '不是 Git 仓库的目录没有登记');
    await pick();
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[aria-label="关联项目"]')?.value === 'picked-repo');
    assert.equal(d.chief.primaryThread('dev').projectId, 'picked-repo');
    await pick();
    await page.getByTestId('repo-picker').getByText('目录选择框已经打开').waitFor();
    await page.getByLabel('本机仓库路径').waitFor();
    await ctx.close();
  });

  it('状态条更新检查 · 监听 xkeel:update-state 高亮胶囊 · 升级指引弹窗与无参 openUpdatePage · 浏览器模式隐藏', { timeout: 60_000 }, async () => {
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await desktopCtx.addInitScript(() => {
      const calls: unknown[] = [];
      let updateState = {
        status: 'idle',
        currentVersion: '0.1.0',
        latestVersion: null as string | null,
        releaseUrl: null as string | null,
        publishedDate: null as string | null,
        checkedAt: null as string | null,
        error: null as string | null,
      };
      Object.assign(window, {
        __updateCalls: calls,
        __setUpdateState: (next: typeof updateState) => {
          updateState = next;
          window.dispatchEvent(new CustomEvent('xkeel:update-state'));
        },
      });
      Object.defineProperty(window, '__XKEEL_HOST__', {
        value: Object.freeze({
          kind: 'desktop',
          version: '0.1.0',
          platform: 'macos',
          arch: 'arm64',
          ide: null,
          revealTask: () => Promise.resolve(),
          openTaskInIde: () => Promise.resolve(),
          openExternal: () => Promise.resolve(),
          getUpdateState: () => {
            calls.push(['getUpdateState']);
            return Promise.resolve({ ...updateState });
          },
          checkForUpdates: () => {
            calls.push(['checkForUpdates']);
            updateState = {
              ...updateState,
              status: 'up_to_date',
              checkedAt: '2026-12-21T14:00:00Z',
              error: null,
            };
            return Promise.resolve({ ...updateState });
          },
          openUpdatePage: (...args: unknown[]) => {
            calls.push(['openUpdatePage', args.length]);
            return Promise.resolve();
          },
        }),
      });
      const mark = () => {
        const el = document.documentElement;
        if (el) {
          el.dataset.host = 'desktop';
          el.dataset.platform = 'macos';
        }
        return !!el;
      };
      if (!mark()) document.addEventListener('DOMContentLoaded', mark, { once: true });
    });

    const page = await desktopCtx.newPage();
    const desktopErrors: string[] = [];
    page.on('pageerror', (e) => desktopErrors.push(String(e)));
    await page.goto(d.newLoginUrl());
    await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

    // 1. 桌面模式展示当前版本号，点击手动检查并显示「已是最新」
    const btn = page.getByTestId('desktop-update-btn');
    await btn.waitFor();
    assert.equal((await btn.innerText()).trim(), 'v0.1.0');
    await btn.click();
    await page.getByTestId('desktop-update-feedback').filter({ hasText: '已是最新' }).waitFor();

    // 2. 壳派发 xkeel:update-state 推送新版本 → 状态条高亮胶囊
    await page.evaluate(() => {
      const fn = (window as unknown as { __setUpdateState: (s: Record<string, unknown>) => void }).__setUpdateState;
      fn({
        status: 'available',
        currentVersion: '0.1.0',
        latestVersion: '0.2.0',
        releaseUrl: 'https://github.com/tokgolich/XKeel/releases/tag/v0.2.0',
        publishedDate: '2026-12-21',
        checkedAt: '2026-12-21T14:05:00Z',
        error: null,
      });
    });
    await btn.filter({ hasText: '新版本 v0.2.0 · 更新' }).waitFor();

    // 3. 点击高亮胶囊弹出简洁升级指引弹窗
    await btn.click();
    const modal = page.getByTestId('desktop-update-modal');
    await modal.waitFor({ state: 'visible' });
    const modalText = await modal.innerText();
    for (const expected of [
      'v0.1.0',
      'v0.2.0',
      '2026-12-21',
      '下载 DMG',
      '退出 XKeel',
      '拖入应用程序覆盖',
      '自动备份',
      '隐私与安全性',
      '仍要打开',
    ]) {
      assert.ok(modalText.includes(expected), `升级指引弹窗缺少内容：${expected}`);
    }

    if (process.env.XKEEL_E2E_UPDATE_MODAL_SCREENSHOT) {
      await page.screenshot({ path: process.env.XKEEL_E2E_UPDATE_MODAL_SCREENSHOT });
    }

    // 4. 点击「前往 GitHub 下载」调用无参 openUpdatePage()，再点「稍后」关闭弹窗
    await modal.getByRole('button', { name: '前往 GitHub 下载' }).click();
    const updateCalls = await page.evaluate(() => (window as unknown as { __updateCalls: unknown[] }).__updateCalls);
    assert.ok(
      updateCalls.some((c) => Array.isArray(c) && c[0] === 'checkForUpdates'),
      '手动点击应调用 checkForUpdates',
    );
    assert.deepEqual(updateCalls.at(-1), ['openUpdatePage', 0], 'openUpdatePage 必须无参调用');
    await modal.getByRole('button', { name: '稍后' }).click();
    await modal.waitFor({ state: 'hidden' });

    // 4b. 设置弹窗「连接与诊断」页同样展示桌面端更新入口并可打开升级指引弹窗及无参调用 openUpdatePage()
    await page.keyboard.press('ControlOrMeta+,');
    const settingsDialog = page.getByTestId('settings-modal');
    await settingsDialog.waitFor({ state: 'visible' });
    await settingsDialog.getByTestId('settings-tab-diagnostics').click();
    const settingsUpdate = settingsDialog.getByTestId('settings-desktop-update');
    await settingsUpdate.waitFor();
    await settingsUpdate.getByTestId('settings-desktop-update-btn').filter({ hasText: '新版本 v0.2.0' }).click();
    const settingsGuideModal = settingsUpdate.getByTestId('desktop-update-modal');
    await settingsGuideModal.waitFor({ state: 'visible' });
    await settingsGuideModal.getByRole('button', { name: '前往 GitHub 下载' }).click();
    const callsAfterSettings = await page.evaluate(() => (window as unknown as { __updateCalls: unknown[] }).__updateCalls);
    assert.deepEqual(callsAfterSettings.at(-1), ['openUpdatePage', 0], '设置页升级指引弹窗同样必须无参调用 openUpdatePage');
    await settingsGuideModal.getByRole('button', { name: '稍后' }).click();
    await settingsGuideModal.waitFor({ state: 'hidden' });
    await settingsDialog.getByRole('button', { name: '关闭设置' }).click();
    await settingsDialog.waitFor({ state: 'hidden' });

    assert.deepEqual(desktopErrors, []);
    await desktopCtx.close();

    // 5. 浏览器直连模式：不注入 __XKEEL_HOST__，侧栏底脚与设置「连接与诊断」页完全不渲染更新控件且零报错
    const browserCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const browserPage = await browserCtx.newPage();
    const browserErrors: string[] = [];
    browserPage.on('pageerror', (e) => browserErrors.push(String(e)));
    await browserPage.goto(d.newLoginUrl());
    await browserPage.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();
    assert.equal(await browserPage.getByTestId('desktop-update-btn').count(), 0);
    assert.equal(await browserPage.getByTestId('desktop-update').count(), 0);
    await browserPage.keyboard.press('ControlOrMeta+,');
    const browserSettings = browserPage.getByTestId('settings-modal');
    await browserSettings.waitFor({ state: 'visible' });
    await browserSettings.getByTestId('settings-tab-diagnostics').click();
    assert.equal(await browserSettings.getByTestId('settings-desktop-update').count(), 0);
    await browserSettings.getByRole('button', { name: '关闭设置' }).click();
    assert.deepEqual(browserErrors, []);
    await browserCtx.close();
  });

  it('Linux 与 Windows 宿主平台：无 28px 红绿灯留白 · 工作区定位按钮与更新/防休眠文案按平台切换', { timeout: 90_000 }, async () => {
    const cases: ReadonlyArray<{
      readonly platform: 'linux' | 'windows';
      readonly revealBtn: string;
      readonly guardHeading: string;
      readonly guideIncludes: readonly string[];
      readonly guideExcludes: readonly string[];
    }> = [
      {
        platform: 'linux',
        revealBtn: '在文件管理器显示',
        guardHeading: '系统防休眠守卫（systemd-inhibit）',
        guideIncludes: ['.AppImage', '.deb', 'sha256sum', '退出 XKeel', '自动备份'],
        guideExcludes: ['下载 DMG', '拖入应用程序覆盖', 'SmartScreen'],
      },
      {
        platform: 'windows',
        revealBtn: '在资源管理器显示',
        guardHeading: '系统防休眠守卫（Windows 电源防休眠）',
        guideIncludes: ['-setup.exe', 'SmartScreen', '仍要运行', '退出 XKeel', '自动备份'],
        guideExcludes: ['下载 DMG', '拖入应用程序覆盖', '.AppImage'],
      },
    ];

    for (const c of cases) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await ctx.addInitScript((plat: 'linux' | 'windows') => {
        const calls: unknown[] = [];
        Object.assign(window, { __platCalls: calls });
        const availState = {
          status: 'available',
          currentVersion: '0.1.1',
          latestVersion: '0.2.0',
          releaseUrl: 'https://github.com/tokgolich/XKeel/releases/tag/v0.2.0',
          publishedDate: '2026-12-22',
          checkedAt: '2026-12-22T01:00:00Z',
          error: null,
        };
        Object.defineProperty(window, '__XKEEL_HOST__', {
          value: Object.freeze({
            kind: 'desktop',
            version: '0.1.1',
            platform: plat,
            arch: 'x64',
            ide: 'VS Code',
            revealTask: (taskId: string) => (calls.push(['reveal', taskId]), Promise.resolve()),
            openTaskInIde: (taskId: string) => (calls.push(['ide', taskId]), Promise.resolve()),
            openExternal: (url: string) => (calls.push(['external', url]), Promise.resolve()),
            getUpdateState: () => Promise.resolve(availState),
            checkForUpdates: () => Promise.resolve(availState),
            openUpdatePage: (...args: unknown[]) => (calls.push(['openUpdatePage', args.length]), Promise.resolve()),
          }),
        });
        const mark = () => {
          const el = document.documentElement;
          if (el) {
            el.dataset.host = 'desktop';
            el.dataset.platform = plat;
          }
          return !!el;
        };
        if (!mark()) document.addEventListener('DOMContentLoaded', mark, { once: true });
      }, c.platform);

      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(d.newLoginUrl());
      await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

      // 1. Linux / Windows 原生标题栏无 28px 红绿灯留白
      const insets = await page.evaluate(() => {
        const rootEl = document.querySelector<HTMLElement>('.xkharbor');
        const headEl = document.querySelector<HTMLElement>('.hb-side-head');
        return {
          rootTitlebar: getComputedStyle(document.documentElement).getPropertyValue('--titlebar-inset').trim(),
          hbTitlebar: rootEl ? getComputedStyle(rootEl).getPropertyValue('--hb-titlebar-inset').trim() : '',
          headPaddingTop: headEl ? getComputedStyle(headEl).paddingTop : '',
        };
      });
      assert.equal(insets.rootTitlebar, '0px', `${c.platform} 不应保留旧 --titlebar-inset 28px`);
      assert.equal(insets.hbTitlebar, '0px', `${c.platform} 不应保留 Harbor 28px 留白`);
      assert.equal(insets.headPaddingTop, '4px', `${c.platform} 侧栏顶部内边距应回到 4px`);

      // 2. 工作区定位按钮按平台切换文案且只传 taskId
      await page.getByTestId('bot-dev').click();
      await page.getByTestId('inspector-tab-files').click();
      const filesPanel = page.getByTestId('inspector-panel-files');
      const revealBtn = filesPanel.getByRole('button', { name: c.revealBtn });
      await revealBtn.waitFor({ timeout: 15_000 });
      assert.equal(await filesPanel.getByRole('button', { name: '在 Finder 显示' }).count(), 0);
      await revealBtn.click();
      const callsAfterReveal = await page.evaluate(() => (window as unknown as { __platCalls: unknown[] }).__platCalls);
      assert.equal((callsAfterReveal.at(-1) as [string, string])[0], 'reveal');
      assert.match((callsAfterReveal.at(-1) as [string, string])[1], /^[0-9a-f-]{36}$/);

      // 3. 升级指引弹窗按平台展示对应安装包与安全提示，且无参调用 openUpdatePage()
      const updateBtn = page.getByTestId('desktop-update-btn');
      await updateBtn.filter({ hasText: '新版本 v0.2.0' }).click();
      const modal = page.getByTestId('desktop-update-modal');
      await modal.waitFor({ state: 'visible' });
      const modalText = await modal.innerText();
      for (const kw of c.guideIncludes) {
        assert.ok(modalText.includes(kw), `${c.platform} 升级弹窗缺少：${kw}`);
      }
      for (const bad of c.guideExcludes) {
        assert.equal(modalText.includes(bad), false, `${c.platform} 升级弹窗不应包含：${bad}`);
      }
      await modal.getByRole('button', { name: '前往 GitHub 下载' }).click();
      const callsAfterOpen = await page.evaluate(() => (window as unknown as { __platCalls: unknown[] }).__platCalls);
      assert.deepEqual(callsAfterOpen.at(-1), ['openUpdatePage', 0]);
      await modal.getByRole('button', { name: '稍后' }).click();
      await modal.waitFor({ state: 'hidden' });

      // 4. 设置「连接与诊断」页按平台显示防休眠守卫名称
      await page.keyboard.press('ControlOrMeta+,');
      const settingsDialog = page.getByTestId('settings-modal');
      await settingsDialog.waitFor({ state: 'visible' });
      await settingsDialog.getByTestId('settings-tab-diagnostics').click();
      await settingsDialog.getByText(c.guardHeading, { exact: true }).waitFor();
      await settingsDialog.getByRole('button', { name: '关闭设置' }).click();
      await settingsDialog.waitFor({ state: 'hidden' });

      assert.deepEqual(errors, []);
      await ctx.close();
    }
  });
});
