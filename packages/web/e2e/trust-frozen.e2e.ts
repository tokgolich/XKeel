/**
 * M1 无沙箱警示与安全冻结计划解冻浏览器端到端（Chromium + 真实 Daemon/SQLite 冻结收件箱 + Trust/Unfreeze 路由桩）：
 * - 真实 `store.freezePlan` + 真实 `GET /api/inbox` 验证收件箱高优先级区渲染安全冻结卡片、完整 frozenReason（含 XSS 纯文本校验）；
 * - 在 T007 尚未合入当前分支前，对 `/api/projects/:id/trust*`、`/api/plans/:id/unfreeze` 与 `/api/overview` 附加字段使用 Playwright `page.route` 桩验证交互（T007 合入后联调切为直连真实接口）；
 * - 覆盖后端未开启 `/trust` 优雅降级、无沙箱警示徽章与租期/续期/撤销，以及 500 报错态「权限状态未知」防假安全显示。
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
    '准备员工与实验项目',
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

  // ── 1. 后端暂未开启 /api/projects/:id/trust 时：项目页优雅降级不报错 ──
  await page.route('**/api/projects/lab/trust', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: '404 Not Found' }));
  await page.goto(`${base}/#/project/lab`);
  const trustPanel = page.getByTestId('project-trust-panel');
  await trustPanel.getByTestId('project-trust-unavailable').waitFor();
  assert.equal(await trustPanel.getByRole('alert').count(), 0, '接口未开启时优雅降级不弹红错');
  await page.unroute('**/api/projects/lab/trust');

  // ── 2. 模拟 M1 Trust API：无沙箱生效态 → 警示徽章、租期提示、收件箱安全冻结高优先级区与一键解冻 ──
  const now = Date.now();
  let trustState: 'unsandboxed' | 'guarded' | 'error' = 'unsandboxed';
  let expiresAt = new Date(now + 24 * 24 * 3600 * 1000).toISOString();
  let lastUsedAt = new Date(now - 2 * 24 * 3600 * 1000).toISOString(); // +14d = 剩 12 天
  let downgradedReason: string | null = null;

  await page.route('**/api/overview', async (route) => {
    const res = await route.fetch();
    const json = (await res.json()) as Record<string, unknown>;
    const plans = Array.isArray(json.plans) ? json.plans : [];
    const frozenCount = plans.filter((p: any) => p?.frozenReason !== null && p?.frozenReason !== undefined).length;
    const prevCount = (json.inboxCount ?? { approvals: 0, total: 0 }) as { approvals: number; total: number };
    const alreadyCounted = typeof json.frozenPlansCount === 'number';
    await route.fulfill({
      response: res,
      json: {
        ...json,
        frozenPlansCount: frozenCount,
        inboxCount: alreadyCounted ? prevCount : { ...prevCount, total: prevCount.total + frozenCount },
      },
    });
  });

  await page.route('**/api/projects/lab/trust', async (route) => {
    if (trustState === 'error') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal_error', message: '信任服务暂时不可用' }) });
      return;
    }
    const isUnsandboxed = trustState === 'unsandboxed';
    const idleExpiresAt = new Date(Date.parse(lastUsedAt) + 14 * 24 * 3600 * 1000).toISOString();
    const effectiveExpiresAt = new Date(Math.min(Date.parse(expiresAt), Date.parse(idleExpiresAt))).toISOString();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        projectId: 'lab',
        yamlMode: 'guarded',
        effectiveMode: isUnsandboxed ? 'unsandboxed' : 'guarded',
        unsandboxedGrant: isUnsandboxed
          ? {
              projectId: 'lab',
              repoRealpath: repo,
              remoteOriginSafe: 'https://github.com/example/lab.git',
              mode: 'unsandboxed',
              grantedAt: new Date(now - 6 * 24 * 3600 * 1000).toISOString(),
              expiresAt,
              lastUsedAt,
              revokedAt: null,
              revokeReason: null,
            }
          : null,
        grantStatus: isUnsandboxed ? 'active' : downgradedReason ? 'revoked' : 'none',
        downgradedReason,
        effectiveExpiresAt: isUnsandboxed ? effectiveExpiresAt : null,
      }),
    });
  });

  await page.route('**/api/projects/lab/trust/unsandboxed', async (route) => {
    if (route.request().method() === 'DELETE') {
      trustState = 'guarded';
      downgradedReason = 'revoked';
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, effectiveMode: 'guarded' }) });
      return;
    }
    if (route.request().method() === 'POST') {
      trustState = 'unsandboxed';
      downgradedReason = null;
      const renewNow = Date.now();
      expiresAt = new Date(renewNow + 30 * 24 * 3600 * 1000).toISOString();
      lastUsedAt = new Date(renewNow).toISOString();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, effectiveMode: 'unsandboxed' }) });
      return;
    }
    await route.continue();
  });

  await page.route(`**/api/plans/${frozenPlan.id}/unfreeze`, async (route) => {
    d.store.unfreezePlan(frozenPlan.id);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, plan: d.store.getPlan(frozenPlan.id) }) });
  });

  // 重新打开项目页（触发完整无沙箱警示面板，默认 Clay 主题）
  await page.goto(`${base}/#/project/lab`);
  await page.reload();
  await trustPanel.getByTestId('project-unsandboxed-alert').waitFor();
  await trustPanel.getByTestId('trust-remaining-lease').filter({ hasText: /1[12] 天/ }).waitFor();
  await page.getByTestId('statusbar-unsandboxed-badge').filter({ hasText: '无沙箱警示：实验仓库' }).waitFor();
  await page.getByTestId('sidebar-unsandboxed-lab').waitFor();
  await shot('t008-project-trust');

  // ── 3. 收件箱：高优先级区展示安全冻结卡片（排在普通计划审批之前）+ 顶部无沙箱警示条 + 一键解冻 ──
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

  // 点击「确认核查并解冻」→ 卡片消失，数据库 frozenReason 置空
  await frozenCard.getByTestId('unfreeze-plan-btn').click();
  await frozenCard.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal(d.store.getPlan(frozenPlan.id)?.frozenReason, null, '解冻后计划 frozenReason 应为 null');

  // ── 4. 续期与一键撤销，以及报错态验证 ──
  await page.goto(`${base}/#/project/lab`);
  await trustPanel.getByTestId('trust-renew-btn').click();
  await trustPanel.getByTestId('trust-remaining-lease').filter({ hasText: /1[34] 天/ }).waitFor();

  await trustPanel.getByTestId('trust-revoke-btn').click();
  await trustPanel.getByTestId('project-mode-badge').filter({ hasText: '受控沙箱' }).waitFor();
  await trustPanel.getByTestId('trust-downgraded-reason').waitFor();
  await page.getByTestId('statusbar-sandbox-pill').filter({ hasText: '零信任沙箱' }).waitFor();

  // 报错态：后端返回 500 时如实展示 ErrorBox，且底部状态条与浮层显示「权限状态未知」（防止假安全显示）
  trustState = 'error';
  await page.reload();
  await trustPanel.getByRole('alert').filter({ hasText: '信任服务暂时不可用' }).waitFor();
  const unknownBadge = page.getByTestId('statusbar-trust-unknown-badge');
  await unknownBadge.filter({ hasText: '权限状态未知' }).waitFor();
  assert.equal(await page.getByTestId('statusbar-sandbox-pill').count(), 0, '报错态绝不假显示绿色零信任沙箱');
  await unknownBadge.click();
  const popover = page.getByTestId('trust-statusbar-popover');
  await popover.getByTestId('trust-popover-unknown-lab').filter({ hasText: '权限状态未知' }).waitFor();
  await popover.getByTestId('trust-popover-retry-lab').waitFor();

  assert.deepEqual(
    consoleErrors.filter((e) => !/Failed to load resource|ERR_FAILED|net::/.test(e)),
    [],
    '页面无脚本错误',
  );
  await ctx.close();
}
