/**
 * 多 Bot 聊天工作台浏览器端到端（docs/20261203-多Bot聊天工作台与桌面端演进设计.md §6.4 的 5 个场景）：
 * 真实 Daemon + 真实 Git + 构建好的控制台，Chromium 驱动；员工用 StubAdapter（零 Token）。
 *
 * 1. 三档主题切换；2. 员工自由咨询 + 折叠步骤条 + 存入知识库；3. 专题会话管理；
 * 4. 自由咨询一键转正式任务 + 直派 + 任务卡 + 右栏 4 Tab；5. ⌘K 命令面板。
 *
 * 运行：npm run build && npm run e2e。XKEEL_E2E_SHOTS=<目录> 时另存浅色 / 深色截图。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from '@playwright/test';
import { StubAdapter, type StubScript } from '@xkeel/core';

import { createCompany, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';
import { makeRepo } from '../../daemon/test/helpers.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-wb-'));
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

const REPLY = '## 结论\n\nREADME 只有一个标题 `README.md:1`，建议补充：\n\n- **安装步骤**\n- 使用示例\n\n```bash\nnpm install\n```\n\n<img src=x onerror="window.__xss=1"> [危险](javascript:alert(1))';

const devScripts: StubScript[] = [
  // 自由咨询：读一个文件，带用量，回复 Markdown（含 XSS 载荷，必须按文本展示）
  {
    steps: [
      { run: async (spec) => [{ type: 'tool_call', toolName: 'Read', input: { file_path: path.join(spec.cwd, 'README.md') } }, { type: 'tool_call', toolName: 'mcp__xkeel__kb_search', input: { query: 'README' } }] },
      { emit: { type: 'usage', inputTokens: 1200, outputTokens: 80 } },
      { emit: { type: 'completed', result: null, finalText: REPLY } },
    ],
  },
  // 直派任务：写文件并交付
  {
    steps: [
      // 第 4 行是 XSS 载荷：审阅视图必须按纯文本显示员工写的代码
      { run: async (spec) => void writeFileSync(path.join(spec.cwd, 'INSTALL.md'), '# 安装\n\nnpm install\n<img src=x onerror="window.__xss=2">\n') },
      { emit: { type: 'completed', result: { status: 'completed', summary: '补好了安装说明', changed_files: ['INSTALL.md'], verification_notes: '', open_questions: [] }, finalText: '' } },
    ],
  },
  // 老板逐行批注后返工：收到确定性清单，改第 3 行
  {
    steps: [
      {
        run: async (spec) => {
          assert.match(spec.prompt, /老板审核反馈（第 1 轮）：\n总体：再完善一下\n\n逐行批注（共 2 条，行号对应你上次提交 [0-9a-f]{7}）：\n1\. INSTALL\.md 第 1 行：\n   代码：# 安装\n   批注：标题保留\n2\. INSTALL\.md 第 3~4 行：\n   代码：\n     \| npm install\n     \| <img src=x onerror="window\.__xss=2">\n   批注：用 npm ci，删掉这段 HTML/);
          writeFileSync(path.join(spec.cwd, 'INSTALL.md'), '# 安装\n\nnpm ci\n');
        },
      },
      { emit: { type: 'completed', result: { status: 'completed', summary: '改成 npm ci', changed_files: ['INSTALL.md'], verification_notes: '', open_questions: [] }, finalText: '' } },
    ],
  },
];

async function dumpOnFailure(e: unknown): Promise<never> {
  if (page) {
    const dir = process.env.XKEEL_E2E_ARTIFACTS ?? path.join(tmpdir(), 'xkeel-e2e-artifacts');
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'workbench-failure.png'), fullPage: true }).catch(() => undefined);
    const text = await page.locator('body').innerText().catch(() => '');
    console.error(`[e2e] 失败时页面 ${page.url()}：\n${text.slice(0, 3000)}\n[e2e] 浏览器错误：\n${consoleErrors.join('\n').slice(0, 3000)}`);
  }
  throw e;
}

async function shot(name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

describe('多 Bot 聊天工作台（Chromium + 真实 Daemon）', () => {
  it('主题三档 · Bot 自由咨询与存入知识库 · 专题会话管理 · 转为正式任务与 4 Tab · ⌘K', { timeout: 120_000 }, () => run().catch(dumpOnFailure));
});

async function run(): Promise<void> {
  const repo = makeRepo(path.join(root, 'repo'));
  await createCompany({ dir: companyDir, name: '工作台工作区', mission: '验证多 Bot 工作台', chief: { name: '小总', adapter: 'stub-chief' } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\ncapability_tags: [typescript]\n',
      '.xkeel/projects/demo.yaml': `id: demo\nname: 演示项目\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
    },
    '准备 Bot 与项目',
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
  page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(e.stack ?? String(e)));
  await page.goto(d.loginUrl);
  await page.getByTestId('harbor-home-view').waitFor();
  await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();

  // ── 1. 四档主题：默认跟随系统 system → 浅色 light → 深色 dark → Clay 奶油 clay → 跟随系统；<html data-theme> 与 localStorage 同步 ──
  const theme = () => page.evaluate(() => [document.documentElement.dataset.theme, localStorage.getItem('xkeel_theme')]);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  assert.deepEqual(await theme(), ['light', null]);
  const toggle = page.getByTestId('theme-toggle');
  await toggle.filter({ hasText: '跟随系统' }).waitFor();
  // 跟随系统时随系统配色实时联动
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  // 完整 4 档循环切换：system → light → dark → clay → system
  await toggle.click();
  await toggle.filter({ hasText: '浅色' }).waitFor();
  assert.deepEqual(await theme(), ['light', 'light']);
  await toggle.click();
  await toggle.filter({ hasText: '深色' }).waitFor();
  assert.deepEqual(await theme(), ['dark', 'dark']);
  await toggle.click();
  await toggle.filter({ hasText: 'Clay 奶油' }).waitFor();
  assert.deepEqual(await theme(), ['clay', 'clay']);
  await toggle.click();
  await toggle.filter({ hasText: '跟随系统' }).waitFor();
  assert.deepEqual(await theme(), ['light', 'system']);
  // 切回 Clay 供截图与后续对照
  await toggle.click(); // system → light
  await toggle.click(); // light → dark
  await toggle.click(); // dark → clay
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'clay');

  // ── 2. Bot 对话：回复 + 「工作了」折叠条 + 存入知识库 ──
  await page.getByTestId('bot-dev').click();
  await page.getByText('还没有对话：可以直接让开发看代码').waitFor();
  await page.getByLabel('发给开发').fill('看看 README 还缺什么？');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const answer = page.locator('.msg-employee').first();
  await answer.getByRole('heading', { name: '结论' }).waitFor({ timeout: 15_000 });
  // 安全 Markdown：列表 / 代码块渲染为元素；HTML 与 javascript: 链接只按文本展示
  await answer.locator('code.file-ref', { hasText: 'README.md:1' }).waitFor();
  await answer.locator('.codeblock', { hasText: 'npm install' }).waitFor();
  assert.equal(await answer.locator('img').count(), 0);
  assert.equal(await answer.locator('a').count(), 0, 'javascript: 链接不渲染为 <a>');
  await answer.getByText('<img src=x onerror="window.__xss=1">', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss), undefined);
  const steps = answer.getByTestId('step-bar');
  await steps.getByText(/工作了 .+ · 2 步/).click();
  await steps.locator('ol').getByText('README.md', { exact: true }).waitFor();
  await steps.locator('code.file-ref', { hasText: 'README.md' }).waitFor();
  await steps.getByText('输入 1200 / 输出 80 Token · 工具未提供金额').waitFor();
  const kbBefore = readdirSync(path.join(companyDir, 'knowledge')).filter((f) => f.endsWith('.md') && f !== 'README.md').length;
  await answer.getByRole('button', { name: '存入知识库' }).click();
  assert.equal(await answer.getByLabel('知识问题').inputValue(), '看看 README 还缺什么？', '问题预填为用户的提问');
  await answer.getByRole('button', { name: '确认存入' }).click();
  await answer.getByTestId('kb-saved').waitFor();
  const kbFiles = readdirSync(path.join(companyDir, 'knowledge')).filter((f) => f.endsWith('.md') && f !== 'README.md');
  assert.equal(kbFiles.length, kbBefore + 1, '知识库新增一条');
  assert.ok(kbFiles.some((f) => /安装步骤/.test(readFileSync(path.join(companyDir, 'knowledge', f), 'utf8'))));
  // 右栏「文件」页能看到这条知识
  await page.getByTestId('inspector-tab-files').click();
  await page.getByTestId('inspector-panel-files').getByText('看看 README 还缺什么？').waitFor();
  await shot('bot-clay');
  await toggle.click(); // clay → system (light)
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await toggle.click(); // system → light
  await toggle.click(); // light → dark
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  if (SHOTS) await page.waitForTimeout(400); // 等按钮背景过渡结束
  await shot('bot-dark');
  await toggle.click(); // dark → clay
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'clay');

  // ── 3. 专题会话：＋ 新建 → 切关联项目 → 重命名 → 删除（主聊天没有删除键） ──
  await page.getByRole('button', { name: '新建专题会话' }).first().click();
  const topicTab = page.getByTestId('tab-topic');
  await topicTab.waitFor();
  assert.equal(await topicTab.getAttribute('aria-selected'), 'true');
  await page.getByLabel('关联项目').selectOption('demo');
  await page.getByTestId('inspector-tab-threads').click();
  const topicItem = page.getByTestId('thread-topic');
  await topicItem.getByText('关联项目 demo').waitFor();
  await topicItem.getByRole('button', { name: '重命名' }).click();
  await topicItem.getByLabel('会话标题').fill('README 改进');
  await topicItem.getByRole('button', { name: '保存' }).click();
  await topicTab.filter({ hasText: 'README 改进' }).waitFor();
  assert.equal(await page.getByTestId('thread-primary').getByRole('button', { name: '删除' }).count(), 0, '主聊天没有删除键');
  await topicItem.getByRole('button', { name: '删除' }).click();
  await topicTab.waitFor({ state: 'detached' });
  await page.getByTestId('tab-primary').filter({ hasText: '主聊天' }).waitFor();
  assert.equal(await page.getByTestId('tab-primary').getAttribute('aria-selected'), 'true', '删除当前会话后回到主聊天');

  // ── 4. 转为正式任务 → 派发 → 任务卡 → 右栏 4 Tab ──
  await answer.getByRole('button', { name: '转为正式任务' }).click();
  await page.getByRole('button', { name: '放到后台跑', pressed: true }).waitFor();
  assert.match(await page.getByLabel('任务说明').inputValue(), /安装步骤/, '回复内容填入任务说明');
  assert.equal(await page.getByLabel('任务标题').inputValue(), '看看 README 还缺什么？');
  await page.getByLabel('任务标题').fill('补充 README 安装步骤');
  await page.getByLabel('派活项目').selectOption('demo');
  await page.locator('.composer').getByRole('button', { name: '派活', exact: true }).click();
  // 任务详情模态框直接打开；交付后进入待验收
  const modal = page.getByTestId('task-modal');
  const detail = page.getByTestId('task-drawer');
  await modal.getByRole('heading', { name: /补充 README 安装步骤/ }).waitFor();
  await detail.getByText('Bot 自述（未经核实）').waitFor({ timeout: 15_000 });
  await detail.getByText('补好了安装说明', { exact: true }).waitFor();
  // Daemon 用 git --numstat 实测的逐文件改动行数（INSTALL.md 新增 4 行）
  const diffFiles = detail.getByTestId('diff-files');
  await diffFiles.waitFor({ timeout: 15_000 });
  await diffFiles.locator('li', { hasText: 'INSTALL.md' }).getByText('+4').waitFor();
  await diffFiles.getByTestId('diff-summary').filter({ hasText: '1 个文件' }).waitFor();
  // 浏览器模式（没有桌面壳）：工作区只有「复制路径」，没有 Finder / IDE 按钮
  await detail.getByRole('button', { name: '复制路径' }).waitFor();
  assert.equal(await detail.getByRole('button', { name: '在 Finder 显示' }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.host ?? null), null);
  // 关闭任务详情弹窗后，聊天流与右栏员工检查器 4 Tab 均可操作
  await modal.getByRole('button', { name: '关闭任务详情' }).click();
  await modal.waitFor({ state: 'hidden' });
  // 聊天流里出现任务卡（新建 + 待验收）
  await page.getByTestId('task-card').first().waitFor();
  await page.locator('.msg-system', { hasText: '任务「补充 README 安装步骤」：已交付，等待验收' }).waitFor({ timeout: 15_000 });
  await page.getByTestId('inspector-tab-overview').click();
  await page.getByTestId('inspector-panel-overview').getByText('待你验收：补充 README 安装步骤').waitFor();
  await shot('overview-light');
  await page.getByTestId('inspector-panel-overview').getByText('typescript').waitFor();
  await page.getByTestId('inspector-tab-capability').click();
  await page.getByTestId('inspector-panel-capability').locator('code', { hasText: 'kb_search' }).waitFor();
  await page.getByTestId('inspector-panel-capability').getByText('对话和直接使用这个工具一样').waitFor();
  await page.getByTestId('inspector-tab-threads').click();
  await page.getByTestId('thread-primary').waitFor();
  await page.getByTestId('inspector-tab-files').click();
  await page.getByTestId('inspector-panel-files').getByText('INSTALL.md').waitFor();
  // 左栏：员工有 1 件待处理提示
  await page.getByTestId('bot-dev').locator('.hb-dotcount[title="1 项待处理"]').waitFor();

  // ── 左栏「最近项目 / 常用对话」双态切换：切换偏好刷新保留，点项目可查看任务并打开 ?task= 模态框 ──
  await page.getByTestId('sidebar-rail-toggle').click();
  assert.equal(await page.getByTestId('bot-dev').count(), 0, '最近项目视图不显示 Bot 对话列表');
  await page.getByTestId('sidebar-project-demo').waitFor();
  await shot('sidebar-projects');
  await page.getByTestId('sidebar-project-demo').click();
  const row = page.locator('[data-testid^="project-task-row-"]', { hasText: '补充 README 安装步骤' });
  await row.waitFor();
  await row.getByText('开发').waitFor();
  await row.getByText('验收中').waitFor();
  await row.getByRole('button', { name: '详情' }).click();
  await page.getByTestId('task-modal').getByRole('heading', { name: /补充 README 安装步骤/ }).waitFor();
  await page.waitForFunction(() => /[?&]task=/.test(location.hash));
  await page.reload();
  await page.getByTestId('sidebar-project-demo').waitFor();
  await page.getByTestId('task-modal').getByRole('button', { name: '关闭任务详情' }).click();
  await page.getByTestId('task-modal').waitFor({ state: 'hidden' });
  await page.getByTestId('sidebar-rail-toggle').click();
  await page.getByTestId('bot-dev').waitFor();

  // ── Diff 行级批注：任务详情 → 审阅改动 → 点行号写批注、Shift 选多行 → 草稿刷新后仍在 → 要求修改 → 员工返工 → 历史标出已过时 ──
  await page.getByTestId('bot-dev').click();
  await page.getByTestId('card-review').first().click();
  await page.waitForFunction(() => location.hash.startsWith('#/review/'));
  const review = page.getByTestId('review-page');
  await review.getByRole('heading', { name: '补充 README 安装步骤' }).waitFor();
  await review.getByTestId('review-file').filter({ hasText: 'INSTALL.md' }).waitFor();
  const table = review.getByTestId('diff-table');
  await table.getByText('<img src=x onerror="window.__xss=2">').waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null), null, 'Bot 代码按纯文本显示');
  // 单行批注
  await table.getByRole('button', { name: '批注第 1 行' }).click();
  await review.getByLabel('批注内容').fill('标题保留');
  await review.getByRole('button', { name: '保存批注' }).click();
  // Shift 选第 3~4 行
  await table.getByRole('button', { name: '批注第 3 行' }).click();
  await table.getByRole('button', { name: '批注第 4 行' }).click({ modifiers: ['Shift'] });
  await review.locator('.diff-comment.editing').getByText('第 3~4 行').waitFor();
  await review.getByLabel('批注内容').fill('用 npm ci，删掉这段 HTML');
  await review.getByRole('button', { name: '保存批注' }).click();
  await review.getByTestId('draft-comment').nth(1).waitFor();
  await review.getByLabel('总体意见').fill('再完善一下');
  await shot('review');
  // 草稿存在浏览器：刷新后仍在
  await page.reload();
  await review.getByTestId('draft-comment').nth(1).waitFor();
  assert.equal(await review.getByLabel('总体意见').inputValue(), '再完善一下');
  await review.getByTestId('review-bar').getByText('批注 2 条').waitFor();
  await review.getByRole('button', { name: '要求修改' }).click();
  await review.getByTestId('review-flash').filter({ hasText: '修改要求已发出' }).waitFor({ timeout: 15_000 });
  // 返工后再次交付：打开任务详情验证批注历史标出已过时（第 3~4 行被改了，第 1 行没动）
  await review.getByRole('button', { name: '任务详情' }).click();
  const drawer = page.getByTestId('task-drawer');
  const hist = drawer.getByTestId('review-history');
  await hist.getByText('第 1 轮', { exact: false }).waitFor({ timeout: 15_000 });
  await drawer.getByText('改成 npm ci', { exact: true }).waitFor({ timeout: 15_000 });
  await hist.getByTestId('review-history-comment').nth(1).getByText('已过时').waitFor({ timeout: 15_000 });
  assert.equal(await hist.getByTestId('review-history-comment').first().getByText('已过时').count(), 0);
  // 草稿已清空（新 HEAD 下没有草稿；旧键也已删除）
  assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('xkeel_review_draft:')).length), 0);

  // ── 5. ⌘K 命令面板：跳转收件箱；Esc 关闭后焦点归位 ──
  await page.getByTestId('task-modal').getByRole('button', { name: '关闭任务详情' }).click();
  await page.getByTestId('task-modal').waitFor({ state: 'hidden' });
  const palette = page.getByTestId('command-palette');
  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByLabel('搜索命令').fill('收件箱');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#/inbox');
  assert.equal(await palette.isVisible(), false);
  await page.getByTestId('open-palette').focus();
  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByLabel('搜索命令').waitFor();
  await palette.getByLabel('搜索命令').fill('开发');
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'open-palette', 'Esc 后焦点回到触发处');
  await page.keyboard.press('ControlOrMeta+k');
  await palette.getByLabel('搜索命令').fill('开发');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#/bot/dev');

  assert.deepEqual(
    consoleErrors.filter((e) => !/Failed to load resource|ERR_FAILED|net::/.test(e)),
    [],
    '页面无脚本错误',
  );
  await ctx.close();
}
