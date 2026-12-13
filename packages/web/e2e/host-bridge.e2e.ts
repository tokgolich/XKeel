/**
 * 桌面壳 HostBridge 的网页分支（Phase 3 桌面壳设计 §7、§11）：用 addInitScript 注入一个**假的** window.__MINKGO_HOST__ 记录调用，
 * 验证按钮出现、只把 taskId / http(s) URL 交给壳、壳报错时如实显示。不冒充桌面实测（真实壳的命令由 Rust 单测与实机验证）。
 *
 * 运行：npm run build && npm run e2e。员工用 StubAdapter（零 Token）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser } from '@playwright/test';
import { StubAdapter, type StubScript } from '@minkgo/core';

import { createCompany, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';
import { makeRepo } from '../../daemon/test/helpers.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'minkgo-web-host-'));
let d: RunningDaemon;
let browser: Browser;

before(async () => {
  assert.ok(existsSync(path.join(WEB_DIST, 'index.html')), '先运行 npm run build');
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await d?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

const devScripts: StubScript[] = [
  { steps: [{ emit: { type: 'completed', result: null, finalText: '参考 [安装文档](https://example.com/install) 和 [坏链接](javascript:alert(1))。' } }] },
  {
    steps: [
      { run: async (spec) => void writeFileSync(path.join(spec.cwd, 'INSTALL.md'), '# 安装\n') },
      { emit: { type: 'completed', result: { status: 'completed', summary: '写好了', changed_files: ['INSTALL.md'], verification_notes: '', open_questions: [] }, finalText: '' } },
    ],
  },
];

describe('桌面壳 HostBridge 网页分支（假宿主）', () => {
  it('外链交给壳 · 工作区「在 Finder 显示 / 在 IDE 打开」只传 taskId · 壳报错如实显示 · 标题栏留白', { timeout: 90_000 }, async () => {
    const repo = makeRepo(path.join(root, 'repo'));
    const companyDir = path.join(root, 'company');
    await createCompany({ dir: companyDir, name: '宿主公司', mission: '验证 HostBridge', chief: { name: '小总', adapter: 'stub-chief' } });
    await writeCompanyFiles(
      companyDir,
      {
        '.minkgo/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
        '.minkgo/projects/demo.yaml': `id: demo\nname: 演示项目\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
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
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // 假宿主：记录调用；openTaskInIde 模拟壳拒绝
    await ctx.addInitScript(() => {
      const calls: unknown[] = [];
      Object.assign(window, { __hostCalls: calls });
      // 与壳的注入脚本同序：先定义宿主，再标记 <html>（Chromium 在 document start 时还没有 documentElement）
      Object.defineProperty(window, '__MINKGO_HOST__', {
        value: Object.freeze({
          kind: 'desktop',
          version: 'test',
          ide: 'VS Code',
          revealTask: (taskId: string) => (calls.push(['reveal', taskId]), Promise.resolve()),
          openTaskInIde: (taskId: string) => (calls.push(['ide', taskId]), Promise.reject('工作区目录已不存在（任务可能已清理）')),
          openExternal: (url: string) => (calls.push(['external', url]), Promise.resolve()),
        }),
      });
      const mark = () => (document.documentElement ? ((document.documentElement.dataset.host = 'desktop'), true) : false);
      if (!mark()) document.addEventListener('DOMContentLoaded', mark, { once: true });
    });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const calls = () => page.evaluate(() => (window as unknown as { __hostCalls: unknown[] }).__hostCalls);
    await page.goto(d.loginUrl);
    await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

    // 标题栏留白：data-host 下 --titlebar-inset = 28px
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--titlebar-inset').trim()), '28px');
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
    await page.locator('.composer').getByRole('button', { name: '派发任务' }).last().click();
    const detail = page.getByTestId('task-drawer');
    await detail.getByText('员工自述（未经核实）').waitFor({ timeout: 15_000 });
    const taskId = new URLSearchParams(page.url().split('?')[1]).get('task');
    assert.match(taskId ?? '', /^[0-9a-f-]{36}$/);
    await detail.getByRole('button', { name: '复制路径' }).waitFor();
    await detail.getByRole('button', { name: '在 Finder 显示' }).click();
    await detail.getByRole('button', { name: '在 VS Code 打开' }).click();
    await detail.getByRole('alert').filter({ hasText: '工作区目录已不存在（任务可能已清理）' }).waitFor();
    const all = (await calls()) as Array<[string, string]>;
    assert.deepEqual(all.slice(1), [['reveal', taskId], ['ide', taskId]], '只传 taskId，不传路径');

    // 右栏「文件」页同样有这一行
    await detail.getByRole('button', { name: '← 返回员工' }).click();
    await page.getByTestId('inspector-tab-files').click();
    await page.getByTestId('inspector-panel-files').getByRole('button', { name: '在 Finder 显示' }).click();
    assert.deepEqual(((await calls()) as unknown[]).at(-1), ['reveal', taskId]);

    assert.deepEqual(errors, []);
    await ctx.close();
  });
});
