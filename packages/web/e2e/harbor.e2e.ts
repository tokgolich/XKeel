/**
 * Harbor 新版控制台全量真实链路与 5 档响应式 E2E（T020 / AC-3..AC-8）：
 * 真实 Daemon + StubAdapter + 真实 Git + 构建好的控制台，Chromium 驱动，零 Token。
 *
 * 覆盖：
 * 1. 工作台待办卡片与协作图双向联动、协作编排缩放/全屏/Esc 退出与真实 /timeline 回放（零假剧本 #128）；
 * 2. 运行调度真实引擎槽位、活动记录、知识库新增与阅读（含 XSS 纯文本防注入）、过夜派发真实预检；
 * 3. 交付中心与审阅工作区右栏真实 Daemon 证据 + 知悉风险勾选验收；
 * 4. 合并确认弹窗精确展示「已排除取消项」且总交付文件清单与交付中心均不含取消任务文件；
 * 5. ⌘, 打开设置大弹窗，修改公司配置（PATCH /api/company）刷新持久化，关闭后焦点自动还原到原页面输入框；
 * 6. 320 / 375 / 736 / 1024 / 1440px 5 档宽度遍历核心页面与设置弹窗，零横向溢出、零 pageerror，375px 窄屏正确显示汉堡菜单与 phoneStrip；
 * 7. 生产界面零「演练」「假剧本 #128」「64 passed」等假壳文案；
 * 8. 可通过 XKEEL_HARBOR_SHOTS_DIR 在 1440×900 下保存 harbor-home.png 与 harbor-settings.png。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from '@playwright/test';
import { initialPlan, initialTask, StubAdapter, type StubScript } from '@xkeel/core';

import { createCompany, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';
import { createIntegrationWorktree, createTaskWorktree, mergeTaskIntoIntegration } from '../../daemon/src/runtime/git-ops.ts';
import { git, makeRepo } from '../../daemon/test/helpers.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const SHOTS_DIR = process.env.XKEEL_HARBOR_SHOTS_DIR ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-harbor-'));
const companyDir = path.join(root, 'company');
const dataDir = path.join(root, 'data');

let d: RunningDaemon;
let browser: Browser;
let page: Page;
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

const FAKE_SHELL_PATTERNS: readonly RegExp[] = [/演练模式/, /昨夜回放\s*#128/, /假剧本\s*#128/, /64\s+passed/i];

before(async () => {
  assert.ok(existsSync(path.join(WEB_DIST, 'index.html')), '先运行 npm run build');
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await d?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

async function dumpOnFailure(e: unknown): Promise<never> {
  if (page) {
    const dir = process.env.XKEEL_E2E_ARTIFACTS ?? path.join(tmpdir(), 'xkeel-e2e-artifacts');
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'harbor-failure.png'), fullPage: true }).catch(() => undefined);
    const text = await page.locator('body').innerText().catch(() => '');
    console.error(
      `[e2e-harbor] 失败时页面 ${page.url()}：\n${text.slice(0, 2500)}\n[e2e-harbor] pageErrors:\n${pageErrors.join('\n')}\n[e2e-harbor] consoleErrors:\n${consoleErrors.join('\n')}`,
    );
  }
  throw e;
}

function assertNoFakeCopy(text: string, where: string): void {
  for (const re of FAKE_SHELL_PATTERNS) {
    assert.equal(re.test(text), false, `${where} 命中禁止假壳文案 ${re}`);
  }
}

async function assertNoHorizontalOverflow(p: Page, label: string): Promise<void> {
  const metrics = await p.evaluate(() => {
    const doc = document.documentElement;
    const hbPage = document.querySelector<HTMLElement>('.hb-page');
    const hbRoot = document.querySelector<HTMLElement>('[data-testid="harbor-root"]');
    return {
      docScroll: doc.scrollWidth,
      docClient: doc.clientWidth,
      rootScroll: hbRoot?.scrollWidth ?? 0,
      rootClient: hbRoot?.clientWidth ?? 0,
      pageScroll: hbPage?.scrollWidth ?? 0,
      pageClient: hbPage?.clientWidth ?? 0,
    };
  });
  assert.ok(
    metrics.docScroll <= metrics.docClient + 1,
    `${label} 文档发生横向溢出：scrollWidth=${metrics.docScroll} > clientWidth=${metrics.docClient}`,
  );
  if (metrics.rootClient > 0) {
    assert.ok(
      metrics.rootScroll <= metrics.rootClient + 1,
      `${label} harbor-root 发生横向溢出：scrollWidth=${metrics.rootScroll} > clientWidth=${metrics.rootClient}`,
    );
  }
  if (metrics.pageClient > 0) {
    assert.ok(
      metrics.pageScroll <= metrics.pageClient + 1,
      `${label} .hb-page 发生横向溢出：scrollWidth=${metrics.pageScroll} > clientWidth=${metrics.pageClient}`,
    );
  }
}

async function saveShot(filename: string): Promise<void> {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, filename) });
}

describe('Harbor 新版控制台全量真数据与 5 档响应式验收（Chromium + 真实 Daemon）', () => {
  it(
    '工作台联动 · 协作图/时间线回放 · 调度/活动/知识库/预检 · 审阅风险确认 · 排除取消项合并 · 设置焦点还原 · 5 档宽度零溢出',
    { timeout: 180_000 },
    () => run().catch(dumpOnFailure),
  );
});

async function run(): Promise<void> {
  const repo = makeRepo(path.join(root, 'repo'));
  await createCompany({
    dir: companyDir,
    name: '屿光工作室',
    mission: '真实数据驱动协作',
    chief: { name: '小总', adapter: 'stub-chief' },
  });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev.yaml': 'id: dev\nname: 小开\nrole: developer\nadapter: stub-dev\ncapability_tags: [typescript, react]\n',
      '.xkeel/employees/qa.yaml': 'id: qa\nname: 小测\nrole: developer\nadapter: stub-qa\ncapability_tags: [testing]\n',
      '.xkeel/projects/demo.yaml': `id: demo\nname: 核心平台\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
    },
    '初始化 Harbor E2E Bot 与项目',
  );

  // StubAdapter：为直派任务产出真实 Git 改动文件（src/profile.ts）
  const devScripts: StubScript[] = [
    {
      steps: [
        {
          run: async (spec) => {
            mkdirSync(path.join(spec.cwd, 'src'), { recursive: true });
            writeFileSync(
              path.join(spec.cwd, 'src', 'profile.ts'),
              'export interface UserProfile {\n  readonly id: string;\n  readonly displayName: string;\n}\n',
            );
            git(spec.cwd, 'add', '-A');
            git(spec.cwd, 'commit', '-qm', 'feat: add user profile model');
          },
        },
        {
          emit: { type: 'usage', inputTokens: 3200, outputTokens: 480, costUsd: 0.04 },
        },
        {
          emit: {
            type: 'completed',
            result: {
              status: 'completed',
              summary: '已完成用户档案数据模型定义，等待核对审阅。',
              changed_files: ['src/profile.ts'],
              verification_notes: '已自查类型导出。',
              open_questions: [],
              evidence: [{ claim: '导出 UserProfile 接口', source: 'src/profile.ts:1' }],
            },
            finalText: '',
          },
        },
      ],
    },
  ];

  d = await startDaemon({
    dataDir,
    port: 0,
    companyDir,
    webDir: WEB_DIST,
    watchConfig: false,
    adapters: new Map([
      ['stub-chief', new StubAdapter([])],
      ['stub-dev', new StubAdapter(devScripts)],
      ['stub-qa', new StubAdapter([])],
    ]),
    limits: { managerDebounceMs: 10 },
  });

  const base = `http://127.0.0.1:${d.port}`;
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.stack ?? String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });

  // 登录进入控制台
  await page.goto(d.loginUrl);
  await page.getByTestId('harbor-home-view').waitFor();
  await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

  // ── 场景准备 A：通过真实 POST /api/direct-dispatch 跑出 Plan A + 待老板审阅任务 t2（真实 Git Diff + 真实 timeline 事件） ──
  const dispatchRes = await page.evaluate(async () => {
    const r = await fetch('/api/direct-dispatch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: 'demo',
        employeeId: 'dev',
        title: '实现用户档案模型',
        brief: '在 src/profile.ts 定义 UserProfile 接口。',
      }),
    });
    return (await r.json()) as { plan: { id: string }; task: { id: string } };
  });
  const planAId = dispatchRes.plan.id;
  const taskReviewId = dispatchRes.task.id;

  // 等真实 Daemon + StubAdapter 执行完毕并进入 REVIEWING（reviewer: boss）
  await page.waitForFunction(
    async (id) => {
      const r = await fetch(`/api/tasks/${id}`);
      const body = (await r.json()) as { task?: { state?: string } };
      return body.task?.state === 'REVIEWING';
    },
    taskReviewId,
    { polling: 200, timeout: 20_000 },
  );

  // 为 Plan A 补一个真实已完成的前置任务与限流等待任务，使协作图多列连线和调度等待队列均可真实验证
  const doneUpstreamId = '11111111-1111-4111-8111-111111111101';
  const doneTaskInit = initialTask('boss');
  d.store.insertTask({
    id: doneUpstreamId,
    planId: planAId,
    title: '整理用户字段规范',
    brief: '梳理档案字段清单',
    employeeId: 'qa',
    dependsOn: [],
    state: 'COMPLETED',
    ctx: doneTaskInit.ctx,
  });
  d.store.appendEvent({
    entityType: 'task',
    entityId: doneUpstreamId,
    type: 'task.transition',
    payload: { planId: planAId, from: 'RUNNING', to: 'COMPLETED', event: 'BOSS_APPROVE' },
  });

  // ── 场景准备 B：构造含已完成任务 + 已取消任务的真实 Git 合并计划 Plan B（用于验证 merge-preview 排除取消项） ──
  const planBId = '22222222-2222-4222-8222-222222222200';
  const taskIncludedId = '22222222-2222-4222-8222-222222222201';
  const taskCancelledId = '22222222-2222-4222-8222-222222222202';
  const intPath = path.join(dataDir, 'worktrees', planBId, 'integration');
  const wtIncluded = path.join(dataDir, 'worktrees', planBId, taskIncludedId);
  const wtCancelled = path.join(dataDir, 'worktrees', planBId, taskCancelledId);

  await createIntegrationWorktree(repo, 'main', planBId, intPath);
  await createTaskWorktree(repo, planBId, taskIncludedId, wtIncluded, []);
  await createTaskWorktree(repo, planBId, taskCancelledId, wtCancelled, []);

  mkdirSync(path.join(wtIncluded, 'src'), { recursive: true });
  writeFileSync(path.join(wtIncluded, 'src', 'included.ts'), 'export const releaseReady = true;\nexport const version = "1.0.0";\n');
  git(wtIncluded, 'add', '-A');
  git(wtIncluded, 'commit', '-qm', 'feat: included release change');
  const intMerge = await mergeTaskIntoIntegration(intPath, taskIncludedId, '核心发布改动');
  assert.equal(intMerge.ok, true);

  mkdirSync(path.join(wtCancelled, 'src'), { recursive: true });
  writeFileSync(path.join(wtCancelled, 'src', 'cancelled-only.ts'), 'export const shouldNotMerge = true;\n');
  git(wtCancelled, 'add', '-A');
  git(wtCancelled, 'commit', '-qm', 'wip: cancelled experiment');

  const planB = d.store.insertPlan({
    id: planBId,
    projectId: 'demo',
    title: '版本发布合并计划',
    goal: '验证合并预览精确排除已取消任务',
    state: 'READY_FOR_BOSS',
    ctx: initialPlan().ctx,
  });
  d.store.patchPlan(planB.id, { integrationPath: intPath });

  d.store.insertTask({
    id: taskIncludedId,
    planId: planB.id,
    title: '核心发布改动',
    brief: '提交发布所需代码',
    employeeId: 'dev',
    dependsOn: [],
    state: 'COMPLETED',
    ctx: initialTask('manager').ctx,
  });
  d.store.patchTask(taskIncludedId, {
    worktreePath: wtIncluded,
    diffFiles: [{ path: 'src/included.ts', added: 2, deleted: 0 }],
    verify: { skipped: true, note: '未配置 verify_cmd' },
  });

  d.store.insertTask({
    id: taskCancelledId,
    planId: planB.id,
    title: '废弃实验分支',
    brief: '该任务已取消，文件不得进入合并范围',
    employeeId: 'qa',
    dependsOn: [],
    state: 'CANCELLED',
    ctx: initialTask('manager').ctx,
  });
  d.store.patchTask(taskCancelledId, {
    worktreePath: wtCancelled,
    diffFiles: [{ path: 'src/cancelled-only.ts', added: 1, deleted: 0 }],
  });

  // 刷新工作台以加载全部真数据
  await page.goto(`${base}/#/home`);
  await page.reload();
  await page.getByTestId('harbor-home-view').waitFor();
  await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

  // ── 1. 工作台待办卡片与协作图双向联动 + 1440×900 首页截图 ──
  const decisionCard = page.locator(`[data-testid^="home-decision-"][data-task-id="${taskReviewId}"]`);
  const graphNode = page.getByTestId(`orchestra-node-${taskReviewId}`);
  await decisionCard.waitFor({ timeout: 15_000 });
  await graphNode.waitFor({ timeout: 15_000 });

  // 在干净的 1440×900 默认主题状态下拍工作台首页全窗口截图
  await saveShot('harbor-home.png');

  // 悬停待办卡片 → 下方协作图节点高亮
  await decisionCard.hover();
  await page.waitForFunction(
    (tid) => {
      const n = document.querySelector(`[data-testid="orchestra-node-${tid}"]`);
      return Boolean(n && n.classList.contains('is-linked'));
    },
    taskReviewId,
  );
  // 悬停协作图节点 → 上方待办卡片高亮
  await graphNode.hover();
  await page.waitForFunction(
    (tid) => {
      const c = document.querySelector(`[data-testid^="home-decision-"][data-task-id="${tid}"]`);
      return Boolean(c && c.classList.contains('is-linked'));
    },
    taskReviewId,
  );
  assertNoFakeCopy(await page.locator('body').innerText(), '#/home');

  // ── 1b. 协作编排（#/flow）：缩放、全屏、Esc 退出与真实 /timeline 回放 ──
  await page.goto(`${base}/#/flow/${planAId}`);
  const canvas = page.getByTestId('orchestra-canvas');
  await canvas.waitFor();
  await page.getByTestId('orchestra-zoom-in').click();
  await page.getByTestId('orchestra-zoom-reset').filter({ hasText: /^(?!100%$)\d+%$/ }).waitFor();
  await page.getByTestId('orchestra-zoom-reset').click();
  await page.getByTestId('orchestra-zoom-reset').filter({ hasText: '100%' }).waitFor();

  // 全屏与 Esc 退出
  await page.getByTestId('orchestra-fullscreen-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="orchestra-canvas"]')?.classList.contains('is-immersive'));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-testid="orchestra-canvas"]')?.classList.contains('is-immersive'));

  // 切换真实时间线视角并拖动回放滑块
  await page.getByTestId('orchestra-tab-timeline').click();
  await page.getByTestId('orchestra-timesheet').waitFor();
  await page.getByTestId(`timeline-row-${taskReviewId}`).waitFor();
  const scrubber = page.getByTestId('timeline-scrubber');
  await scrubber.waitFor();
  const rangeInput = scrubber.locator('input[type="range"]');
  if ((await rangeInput.count()) > 0 && !(await rangeInput.isDisabled())) {
    await rangeInput.fill('0');
  }
  assertNoFakeCopy(await page.locator('body').innerText(), '#/flow timeline');

  // ── 2. 运行调度真实引擎槽位 + 活动记录 + 知识库新增与阅读 + 过夜派发预检 ──
  await page.getByTestId('nav-schedule').click();
  await page.getByTestId('harbor-schedule-view').waitFor();
  await page.getByTestId('stat-concurrency').waitFor();
  await page.getByTestId('schedule-engine-stub-dev').waitFor();
  await page.getByTestId('schedule-engine-stub-chief').waitFor();
  assertNoFakeCopy(await page.locator('body').innerText(), '#/schedule');

  await page.getByTestId('nav-activity').click();
  await page.getByTestId('harbor-activity-view').waitFor();
  await page.getByTestId('activity-list').locator('[data-testid^="activity-event-"]').first().waitFor();
  assertNoFakeCopy(await page.locator('body').innerText(), '#/activity');

  // 知识库新增（含 XSS 载荷纯文本校验）与全文阅读
  const kbXss = '<script>window.__xss=77</script>';
  await page.getByTestId('nav-kb').click();
  await page.getByTestId('harbor-kb-view').waitFor();
  await page.getByTestId('kb-new-btn').click();
  const kbCreate = page.getByTestId('kb-create-modal');
  await kbCreate.waitFor({ state: 'visible' });
  await kbCreate.getByLabel('知识标题').fill(`发布前核对清单 ${kbXss}`);
  await kbCreate.getByLabel('知识正文').fill('所有功能上线前必须运行全量检查与真实回归验证。');
  await kbCreate.getByTestId('kb-create-submit').click();
  await kbCreate.waitFor({ state: 'hidden' });
  const kbItem = page.getByTestId('kb-list').locator('[data-testid^="kb-entry-"]', { hasText: '发布前核对清单' });
  await kbItem.waitFor();
  await kbItem.click();
  const kbReader = page.getByTestId('kb-reader-modal');
  await kbReader.waitFor({ state: 'visible' });
  await kbReader.getByText('所有功能上线前必须运行全量检查与真实回归验证。').waitFor();
  await kbReader.getByText(kbXss, { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null), null, '知识库标题必须防 XSS');
  await page.keyboard.press('Escape');
  await kbReader.waitFor({ state: 'hidden' });

  // 过夜派发预检（真实 POST /api/projects/demo/readiness）
  await page.goto(`${base}/#/night`);
  await page.getByTestId('harbor-night-view').waitFor();
  await page.getByTestId('night-readiness-btn').click();
  await page.getByTestId('night-readiness-status').waitFor({ timeout: 15_000 });
  assertNoFakeCopy(await page.locator('body').innerText(), '#/night');

  // ── 3. 交付中心（按待验收筛选不含取消任务）+ 审阅工作区右栏真实 Daemon 证据 + 知悉风险勾选验收 ──
  await page.getByTestId('nav-files').click();
  const delivPage = page.getByTestId('deliverables-page');
  await delivPage.waitFor();
  await delivPage.getByRole('tab', { name: /待验收/ }).click();
  await delivPage.getByTestId('deliverables-list').getByText('实现用户档案模型', { exact: true }).waitFor();
  assert.equal(await delivPage.getByTestId('deliverables-list').getByText('废弃实验分支').count(), 0, '待验收交付列表不得包含已取消任务');
  await delivPage.getByRole('tab', { name: /已验收/ }).click();
  await delivPage.getByTestId('deliverables-list').getByText('核心发布改动', { exact: true }).waitFor();
  assert.equal(await delivPage.getByTestId('deliverables-list').getByText('废弃实验分支').count(), 0, '已验收交付列表不得包含已取消任务');

  await page.goto(`${base}/#/review/${taskReviewId}`);
  const reviewPage = page.getByTestId('review-page');
  await reviewPage.waitFor();
  await reviewPage.getByTestId('diff-table').getByText('UserProfile').waitFor();
  const evidenceAside = reviewPage.getByTestId('review-evidence-aside');
  await evidenceAside.getByTestId('evidence-verify').waitFor();
  await evidenceAside.getByTestId('evidence-scope').getByText('src/profile.ts').waitFor();
  await evidenceAside.getByTestId('evidence-suspicions').waitFor();
  await evidenceAside.getByTestId('evidence-self-report').getByText('已完成用户档案数据模型定义').waitFor();
  assertNoFakeCopy(await reviewPage.innerText(), '#/review');

  // 项目未配置 verify_cmd：点击「核对并验收」必须弹出知悉风险确认框，勾选后解锁提交
  await reviewPage.getByTestId('review-bar').getByRole('button', { name: '核对并验收' }).click();
  const consentModal = page.getByTestId('review-consent-modal');
  await consentModal.waitFor({ state: 'visible' });
  await consentModal.getByTestId('review-consent-reasons').waitFor();
  assert.equal(await consentModal.getByTestId('review-consent-confirm').isDisabled(), true, '未勾选知悉风险前验收按钮必须禁用');
  await consentModal.getByTestId('review-consent-checkbox').locator('input[type="checkbox"]').check();
  assert.equal(await consentModal.getByTestId('review-consent-confirm').isDisabled(), false, '勾选知悉风险后验收按钮应解锁');
  await consentModal.getByTestId('review-consent-confirm').click();
  await consentModal.waitFor({ state: 'hidden', timeout: 15_000 });
  await page.waitForFunction(
    async (id) => {
      const r = await fetch(`/api/tasks/${id}`);
      const body = (await r.json()) as { task?: { state?: string } };
      return body.task?.state === 'COMPLETED';
    },
    taskReviewId,
    { polling: 200, timeout: 15_000 },
  );

  // ── 4. 合并确认弹窗精确展示「已排除取消项」且交付列表不含取消任务文件 ──
  await page.goto(`${base}/#/inbox`);
  const acceptanceB = page.getByTestId('inbox-acceptance').filter({ hasText: '版本发布合并计划' });
  await acceptanceB.waitFor();
  await acceptanceB.getByTestId('inbox-open-merge-btn').click();
  const mergeModal = page.getByTestId('merge-confirm-modal');
  await mergeModal.waitFor({ state: 'visible' });
  const excludedNotice = mergeModal.getByTestId('merge-excluded-cancelled');
  await excludedNotice.waitFor();
  await excludedNotice.filter({ hasText: '已排除取消项' }).waitFor();
  await excludedNotice.filter({ hasText: '废弃实验分支' }).waitFor();
  const totalFilesBox = mergeModal.getByTestId('merge-total-files');
  await totalFilesBox.getByText('src/included.ts').waitFor();
  assert.equal(await totalFilesBox.getByText('cancelled-only.ts').count(), 0, '总交付文件清单绝不能包含已取消任务文件');
  assert.equal(
    await mergeModal.getByTestId(`merge-included-task-${taskIncludedId}`).count(),
    1,
    '合并范围应包含已完成任务',
  );
  await mergeModal.getByRole('button', { name: '关闭合并确认弹窗' }).click();
  await mergeModal.waitFor({ state: 'hidden' });

  // ── 5. ⌘, 打开设置大弹窗 + 1440×900 截图 + 修改公司配置（PATCH /api/company）持久化 + 关闭焦点自动还原 ──
  await page.goto(`${base}/#/home`);
  await page.getByTestId('harbor-home-view').waitFor();
  const quickInput = page.getByTestId('home-quick-chat').locator('textarea');
  await quickInput.focus();
  await quickInput.fill('待还原焦点草稿');
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    '快速向协调 Agent 发消息',
    '打开设置前焦点应在工作台快速对话输入框',
  );

  await page.keyboard.press('ControlOrMeta+,');
  const settingsModal = page.getByTestId('settings-modal');
  await settingsModal.waitFor({ state: 'visible' });
  await saveShot('harbor-settings.png');

  await settingsModal.getByTestId('settings-tab-company').click();
  const companyForm = settingsModal.getByTestId('settings-company-form');
  await companyForm.waitFor();
  await companyForm.getByLabel('工作区名称').fill('屿光 Harbor 工作室');
  await companyForm.getByLabel('工作区说明').fill('Harbor 真实联调验证通过');
  await companyForm.getByTestId('settings-company-save').click();
  await companyForm.getByTestId('settings-company-saved').waitFor({ timeout: 15_000 });

  // 关闭设置弹窗并验证焦点自动还原到原页面输入框
  await page.keyboard.press('Escape');
  await settingsModal.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '快速向协调 Agent 发消息');
  assert.equal(await quickInput.inputValue(), '待还原焦点草稿', '关闭设置后输入框草稿应保留');

  // 刷新页面验证 PATCH /api/company 真正落盘并持久化生效
  await page.reload();
  await page.getByTestId('company-card').filter({ hasText: '屿光 Harbor 工作室' }).waitFor();
  assert.match(readFileSync(path.join(companyDir, '.xkeel', 'company.yaml'), 'utf8'), /屿光 Harbor 工作室/);

  // ── 6. 5 档宽度响应式验收（320 / 375 / 736 / 1024 / 1440px）与零假壳文案、零横向溢出、零 pageerror ──
  const widths = [320, 375, 736, 1024, 1440] as const;
  const routesToSweep = [
    '#/home',
    '#/inbox',
    '#/projects',
    `#/flow/${planAId}`,
    '#/schedule',
    '#/files',
    '#/chat',
    '#/team',
    '#/kb',
    '#/trust',
    '#/activity',
  ] as const;

  for (const width of widths) {
    await page.setViewportSize({ width, height: 840 });
    for (const hash of routesToSweep) {
      await page.goto(`${base}/${hash}`);
      await page.getByTestId('harbor-root').waitFor();
      await page.waitForTimeout(80);
      await assertNoHorizontalOverflow(page, `${width}px ${hash}`);
      assertNoFakeCopy(await page.locator('body').innerText(), `${width}px ${hash}`);
    }

    // 在每档宽度打开设置弹窗，校验弹窗无横向溢出
    await page.goto(`${base}/#/home`);
    await page.keyboard.press('ControlOrMeta+,');
    await settingsModal.waitFor({ state: 'visible' });
    await page.waitForTimeout(60);
    const modalOverflow = await settingsModal.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    assert.ok(
      modalOverflow.scrollWidth <= modalOverflow.clientWidth + 1,
      `${width}px settings-modal 发生横向溢出：scrollWidth=${modalOverflow.scrollWidth} > clientWidth=${modalOverflow.clientWidth}`,
    );
    await page.keyboard.press('Escape');
    await settingsModal.waitFor({ state: 'hidden' });

    // 375px（及 320px）窄屏专项校验汉堡菜单与顶栏状态/收件箱条
    if (width === 375) {
      await page.getByTestId('mobile-menu-btn').waitFor({ state: 'visible' });
      await page.getByTestId('phone-strip').waitFor({ state: 'visible' });
      await page.getByTestId('mobile-menu-btn').click();
      await page.getByTestId('harbor-sidebar-drawer').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.getByTestId('harbor-sidebar-drawer').waitFor({ state: 'hidden' });
    }
  }

  assert.deepEqual(pageErrors, [], '全流程与 5 档响应式遍历不得产生任何 pageerror');
  assert.deepEqual(
    consoleErrors.filter((e) => !/Failed to load resource|ERR_FAILED|net::/.test(e)),
    [],
    '全流程不得产生未预期 console error',
  );
  await ctx.close();

  // ── 7. 三端宿主 data-platform="macos"|"linux"|"windows" 顶部留白与防休眠文案切换验证（AC-6） ──
  const platformCases: ReadonlyArray<{
    readonly platform: 'macos' | 'linux' | 'windows';
    readonly expectedInset: string;
    readonly expectedHeadPaddingTop: string;
    readonly expectedNightGuard: string;
  }> = [
    { platform: 'macos', expectedInset: '28px', expectedHeadPaddingTop: '32px', expectedNightGuard: 'caffeinate' },
    { platform: 'linux', expectedInset: '0px', expectedHeadPaddingTop: '4px', expectedNightGuard: 'systemd-inhibit' },
    { platform: 'windows', expectedInset: '0px', expectedHeadPaddingTop: '4px', expectedNightGuard: 'Windows 电源防休眠' },
  ];
  for (const pc of platformCases) {
    const pCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await pCtx.addInitScript((plat: 'macos' | 'linux' | 'windows') => {
      Object.defineProperty(window, '__XKEEL_HOST__', {
        value: Object.freeze({
          kind: 'desktop',
          version: '0.1.1',
          platform: plat,
          arch: plat === 'macos' ? 'arm64' : 'x64',
          ide: null,
          revealTask: () => Promise.resolve(),
          openTaskInIde: () => Promise.resolve(),
          openExternal: () => Promise.resolve(),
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
    }, pc.platform);
    const pPage = await pCtx.newPage();
    const pErrors: string[] = [];
    pPage.on('pageerror', (e) => pErrors.push(e.stack ?? String(e)));

    await pPage.goto(d.newLoginUrl());
    await pPage.getByTestId('harbor-home-view').waitFor();
    const layout = await pPage.evaluate(() => {
      const rootEl = document.querySelector<HTMLElement>('.xkharbor');
      const headEl = document.querySelector<HTMLElement>('.hb-side-head');
      return {
        inset: rootEl ? getComputedStyle(rootEl).getPropertyValue('--hb-titlebar-inset').trim() : '',
        headPaddingTop: headEl ? getComputedStyle(headEl).paddingTop : '',
      };
    });
    assert.equal(layout.inset, pc.expectedInset, `${pc.platform} --hb-titlebar-inset 应为 ${pc.expectedInset}`);
    assert.equal(layout.headPaddingTop, pc.expectedHeadPaddingTop, `${pc.platform} .hb-side-head paddingTop 应为 ${pc.expectedHeadPaddingTop}`);
    await assertNoHorizontalOverflow(pPage, `desktop-${pc.platform} #/home`);

    // 过夜派发页与运行调度页防休眠文案按平台切换
    await pPage.goto(`${base}/#/night`);
    await pPage.getByTestId('harbor-night-view').waitFor();
    const nightText = await pPage.getByTestId('harbor-night-view').innerText();
    assert.ok(nightText.includes(pc.expectedNightGuard), `${pc.platform} 过夜派发页应显示 ${pc.expectedNightGuard}`);
    await assertNoHorizontalOverflow(pPage, `desktop-${pc.platform} #/night`);

    await pPage.goto(`${base}/#/schedule`);
    await pPage.getByTestId('harbor-schedule-view').waitFor();
    const schedText = await pPage.getByTestId('harbor-schedule-view').innerText();
    assert.equal(schedText.includes('macOS 防休眠'), false, '运行调度页不应硬编码 macOS 防休眠');

    assert.deepEqual(pErrors, [], `${pc.platform} 宿主模式不得产生 pageerror`);
    await pCtx.close();
  }
}
