/**
 * 「新建」菜单的弹窗要能看到完整表单（零 Token）。
 * 桌面端用 WebKit：弹窗高度由内容撑开时，正文若是 flex: 1（基准 0），WebKit 会按 0 算高度，只剩标题栏。
 * Chromium 不会压扁，所以除了量高度，还要检查正文的 flex-basis。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';
import { StubAdapter } from '@xkeel/core';

import { createWorkspace } from '../../daemon/src/config/company-repo.ts';
import { startDaemon } from '../../daemon/src/index.ts';

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-modals-'));
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
  rmSync(root, { recursive: true, force: true });
});

it('新建计划、直派任务、新建项目、添加 Bot 的弹窗正文不会被压扁', { timeout: 60_000 }, async () => {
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
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  page.setDefaultTimeout(15_000);
  await page.goto(d.loginUrl);

  for (const [item, testId] of [
    ['新建计划', 'global-plan-modal'],
    ['直派任务', 'global-dispatch-modal'],
    ['新建项目', 'global-create-project-modal'],
    ['添加 Bot', 'hire-employee-modal'],
  ] as const) {
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page.locator('strong', { hasText: item }).last().click();
    const dialog = page.getByTestId(testId);
    await dialog.waitFor();
    const parts = await dialog.locator('.hb-modal-form, .hb-modal-body, .hire-modal-body').evaluateAll((els) =>
      els.map((e) => ({ cls: e.className, basis: getComputedStyle(e).flexBasis, height: e.clientHeight })),
    );
    assert.ok(parts.length > 0, `${item}：没有找到正文`);
    for (const p of parts) {
      assert.equal(p.basis, 'auto', `${item}：${p.cls} 的 flex-basis 为 ${p.basis}，WebKit 下会被压扁`);
      assert.ok(p.height > 60, `${item}：${p.cls} 只有 ${p.height}px 高`);
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
});
