/**
 * M1 无沙箱警示与安全冻结计划解冻浏览器端到端（Chromium + 真实 T006+T007 Daemon/SQLite）：
 * - 正常主链路完全直连真实 Daemon：真实 `POST/DELETE /api/projects/:id/trust/unsandboxed`、真实 `GET /api/projects/:id/trust`、真实 `GET /api/overview` / `GET /api/inbox` 与真实 `POST /api/plans/:id/unfreeze`（`Orchestrator.unfreezePlan`）；
 * - 验证收件箱高优先级区渲染安全冻结卡片、完整 frozenReason（含 XSS 纯文本校验）与一键解冻；
 * - 验证项目页开启无沙箱二次确认、30/14 天租期计算与续期、一键撤销回落受控沙箱，以及旧后端 404 优雅降级与 500 报错态「权限状态未知」防假安全显示。
 *
 * 运行：npm run build && npm run e2e。XKEEL_E2E_SHOTS=<目录> 时另存默认 Clay 主题 1440×900 截图。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from '@playwright/test';
import { StubAdapter } from '@xkeel/core';

import { createCompany, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, Workflow, type RunningDaemon } from '../../daemon/src/index.ts';
import { makeRepo } from '../../daemon/test/helpers.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-trust-'));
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

async function shot(name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function dumpOnFailure(e: unknown): Promise<never> {
  if (page) {
    const dir = process.env.XKEEL_E2E_ARTIFACTS ?? path.join(tmpdir(), 'xkeel-e2e-artifacts');
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'trust-frozen-failure.png'), fullPage: true }).catch(() => undefined);
    const text = await page.locator('body').innerText().catch(() => '');
    console.error(`[e2e] 失败时页面 ${page.url()}：\n${text.slice(0, 3000)}\n[e2e] 浏览器错误：\n${consoleErrors.join('\n').slice(0, 3000)}`);
  }
  throw e;
}

describe('M1 无沙箱警示与安全冻结计划解冻（Chromium + 真实 Daemon）', () => {
  it('优雅降级 · 冻结卡片高优先级排序与一键解冻 · 无沙箱警示徽章与续期/撤销/报错态', { timeout: 90_000 }, () => run().catch(dumpOnFailure));
});

async function run(): Promise<void> {
  const repo = makeRepo(path.join(root, 'repo'));
  await createCompany({ dir: companyDir, name: '过夜研发实验室', mission: '验证无沙箱警示与安全冻结解冻闭环', chief: { name: '小总', adapter: 'stub-chief' } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\n',
      '.xkeel/projects/lab.yaml': `id: lab\nname: 实验仓库\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
    },
    '准备 Bot 与实验项目',
  );
  d = await startDaemon({
    dataDir: path.join(root, 'data'),
    port: 0,
    companyDir,
    webDir: WEB_DIST,
    watchConfig: false,
    adapters: new Map([
      ['stub-chief', new StubAdapter([])],
      ['stub-dev', new StubAdapter([])],
    ]),
    limits: { managerDebounceMs: 10 },
  });

  // 构造两个真实计划：一个安全冻结（EXECUTING），一个常规待审批（PLAN_PENDING）
  const wf = new Workflow(d.store);
  const frozenPlan = wf.createPlan({ projectId: 'lab', title: '过夜重构支付模块', goal: '整理核心模块并跑完回归测试' });
  d.store.updatePlanState(frozenPlan.id, frozenPlan.version, 'EXECUTING', frozenPlan.ctx);
  const XSS = '<img src=x onerror="window.__xss=9">';
  const frozenReason = `检测到主仓 .git/hooks/post-checkout 与 core.fsmonitor 异常变更（${XSS}）`;
  d.store.freezePlan(frozenPlan.id, frozenReason);

  const normalPlan = wf.createPlan({ projectId: 'lab', title: '常规文档补齐计划', goal: '补充 API 说明' });
  d.store.updatePlanState(normalPlan.id, normalPlan.version, 'PLAN_PENDING', normalPlan.ctx);

  const base = `http://127.0.0.1:${d.port}`;
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(e.stack ?? String(e)));

  await page.goto(d.loginUrl);
  await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

  // ── 1. 直连真实 Daemon Trust API：默认受控沙箱 → 二次确认开启无沙箱 → 验证真实 SQLite 授权与警示徽章 ──
  await page.goto(`${base}/#/project/lab?tab=settings`);
  const trustPanel = page.getByTestId('project-trust-panel');
  await trustPanel.getByTestId('project-mode-badge').filter({ hasText: '受控沙箱' }).waitFor();
  await trustPanel.getByTestId('trust-enable-open-btn').click();
  await trustPanel.getByTestId('trust-enable-confirm').waitFor();
  await trustPanel.getByTestId('trust-enable-confirm-btn').click();
  await trustPanel.getByTestId('project-unsandboxed-alert').waitFor();
  await trustPanel.getByTestId('trust-remaining-lease').filter({ hasText: /1[34] 天/ }).waitFor();

  const granted = d.store.getProjectTrustGrant('lab');
  assert.ok(granted && granted.revokedAt === null, '真实 POST /trust/unsandboxed 应写入有效 SQLite 授权');

  // 模拟授权已使用 2 天（14 天不活跃窗口剩约 12 天），刷新验证真实租期计算
  const agedNow = Date.now();
  d.store.upsertProjectTrustGrant({
    ...granted,
    expiresAt: new Date(agedNow + 24 * 24 * 3600 * 1000).toISOString(),
    lastUsedAt: new Date(agedNow - 2 * 24 * 3600 * 1000).toISOString(),
  });
  await page.reload();
  await trustPanel.getByTestId('project-unsandboxed-alert').waitFor();
  await trustPanel.getByTestId('trust-remaining-lease').filter({ hasText: /1[12] 天/ }).waitFor();
  // 顶部全局警示横幅（此时有安全冻结或无沙箱警示）与侧栏最近项目红标
  await page.getByTestId('harbor-headwarn').waitFor();
  await page.getByTestId('sidebar-rail-toggle').click();
  await page.getByTestId('sidebar-unsandboxed-lab').waitFor();
  await shot('t008-project-trust');

  // ── 2. 收件箱（直连真实 /api/overview 与 /api/inbox）：安全冻结卡片高优先级排序 + 一键调用真实 /unfreeze ──
  await page.getByTestId('inbox-count').click();
  await page.getByTestId('unsandboxed-projects-strip').waitFor();
  const frozenCard = page.getByTestId('inbox-plan_frozen');
  await frozenCard.waitFor();
  await frozenCard.getByTestId('frozen-reason').filter({ hasText: 'core.fsmonitor' }).waitFor();
  await frozenCard.getByTestId('frozen-reason').filter({ hasText: XSS }).waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null), null, 'frozenReason 必须按纯文本渲染防 XSS');

  // 校验排序：安全冻结排在常规计划审批之前
  const firstTestId = await page.locator('.items > li').first().getAttribute('data-testid');
  assert.equal(firstTestId, 'inbox-plan_frozen', '安全冻结卡片必须排在常规审批之前');
  await shot('t008-inbox-frozen-unsandboxed');

  // 点击「确认核查并解冻」→ 真实 POST /api/plans/:id/unfreeze → 卡片消失、数据库解冻并留存安全解冻事件
  await frozenCard.getByTestId('unfreeze-plan-btn').click();
  await frozenCard.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal(d.store.getPlan(frozenPlan.id)?.frozenReason, null, '解冻后计划 frozenReason 应为 null');
  assert.ok(
    d.store.listEvents(0).some((ev) => ev.entityId === frozenPlan.id && ev.type === 'plan.security_unfrozen'),
    '真实解冻接口应写入 plan.security_unfrozen 审计事件',
  );

  // ── 3. 真实续期与真实一键撤销回落 + 执行权限页全局防线核对 ──
  await page.goto(`${base}/#/project/lab?tab=settings`);
  await page.getByTestId('harbor-headwarn').filter({ hasText: /无沙箱模式生效中.*实验仓库/ }).waitFor();
  await trustPanel.getByTestId('trust-renew-btn').click();
  await trustPanel.getByTestId('trust-remaining-lease').filter({ hasText: /1[34] 天/ }).waitFor();

  await trustPanel.getByTestId('trust-revoke-btn').click();
  await trustPanel.getByTestId('project-mode-badge').filter({ hasText: '受控沙箱' }).waitFor();
  await trustPanel.getByTestId('trust-downgraded-reason').filter({ hasText: '已由你手动撤销无沙箱授权' }).waitFor();
  assert.equal(await page.getByTestId('harbor-headwarn').count(), 0, '撤销后全局无沙箱警示横幅应消失');
  await page.getByTestId('open-settings').click();
  await page.getByTestId('settings-tab-trust').click();
  await page.getByTestId('trust-global-indicator').filter({ hasText: '全量沙箱受控' }).waitFor();
  await page.getByTestId('settings-close-btn').click();
  const revoked = d.store.getProjectTrustGrant('lab');
  assert.ok(revoked && revoked.revokedAt !== null && revoked.revokeReason === 'boss_revoked', '真实 DELETE /trust/unsandboxed 应在 SQLite 撤销授权');

  // ── 4. 兼容降级：模拟旧后端未注册 /api/projects/:id/trust（404 纯文本），项目页优雅降级不报错 ──
  await page.goto(`${base}/#/project/lab?tab=settings`);
  await page.route('**/api/projects/lab/trust', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: '404 Not Found' }));
  await page.reload();
  await trustPanel.getByTestId('project-trust-unavailable').waitFor();
  assert.equal(await trustPanel.getByRole('alert').count(), 0, '接口未开启时优雅降级不弹红错');
  await page.unroute('**/api/projects/lab/trust');

  // ── 5. 故障注入 500 报错态：如实展示 ErrorBox，全局警示条与执行权限页显示「权限状态未知」（绝不假显示安全态） ──
  await page.route('**/api/projects/lab/trust', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal_error', message: '信任服务暂时不可用' }) }),
  );
  await page.reload();
  await trustPanel.getByRole('alert').filter({ hasText: '信任服务暂时不可用' }).waitFor();
  await page.getByTestId('harbor-headwarn').filter({ hasText: '执行权限状态未知' }).waitFor();
  await page.getByTestId('open-settings').click();
  await page.getByTestId('settings-tab-trust').click();
  const indicator = page.getByTestId('trust-global-indicator');
  await indicator.filter({ hasText: '权限状态未知' }).waitFor();
  assert.equal(await indicator.getAttribute('data-indicator'), 'unknown', '报错态绝不假显示全量沙箱受控');
  await page.getByTestId('trust-page').getByRole('alert').filter({ hasText: '信任服务暂时不可用' }).waitFor();
  await page.unroute('**/api/projects/lab/trust');

  assert.deepEqual(
    consoleErrors.filter((e) => !/Failed to load resource|ERR_FAILED|net::/.test(e)),
    [],
    '页面无脚本错误',
  );
  await ctx.close();
}
