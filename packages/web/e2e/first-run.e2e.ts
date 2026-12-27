/**
 * 首次使用（规格 20261223-bot-first-workspace AC-1 / 2 / 3 / 6 / 7 / 8 / 15 / 16 / 18）：真实 Daemon + 真实 Git + Chromium，工具用替身（零 Token）。
 * 1. 全新环境直接进 Bot 对话 → 只填名字添加 Bot → 无主控 Bot 建项目与直派 → 启用 / 停用主控 Bot；
 * 2. 全新环境 → 首页选仓库 → 对话 → 任务卡 → 执行 → 验收 → 合并，全程没有主控 Bot、没有旧词；
 * 3. 没有工具：能进控制台、不能发送，装好后「重新检测」即可开始；
 * 4. 默认目录被占用：换目录继续，原目录不动。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from '@playwright/test';
import { StubAdapter, type AdapterCapabilities, type AgentRuntimeAdapter, type StubScript } from '@xkeel/core';

import { startDaemon, type DaemonOptions, type RunningDaemon } from '../../daemon/src/index.ts';
import { makeRepo } from '../../daemon/test/helpers.ts';
import { drafts } from './draft-stub.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-first-'));
let browser: Browser;
let page: Page | null = null;
let d: RunningDaemon | null = null;
let errors: string[] = [];

const caps: AdapterCapabilities = { streamEvents: true, resume: true, structuredOutput: true, midTurnInput: false, approvalCallback: true, mcp: true, sandbox: true };
const tool = (key: string, ok = true) => ({ key, probe: { installed: ok, version: ok ? '1.0.0' : null, loggedIn: ok, capabilities: caps } });
const work: StubScript = {
  steps: [
    { run: async (spec) => void writeFileSync(path.join(spec.cwd, 'HELLO.md'), '# 你好\n') },
    { emit: { type: 'completed', result: { status: 'completed', summary: '写好了', changed_files: ['HELLO.md'], verification_notes: '', open_questions: [], evidence: [{ claim: '写好了', source: 'HELLO.md' }] }, finalText: '' } },
  ],
};
const says = (text: string): StubScript => ({ steps: [{ emit: { type: 'completed', result: null, finalText: text } }] });

before(async () => {
  assert.ok(existsSync(path.join(WEB_DIST, 'index.html')), '先运行 npm run build');
  browser = await chromium.launch();
});
afterEach(async () => {
  await page?.context().close();
  page = null;
  await d?.close();
  d = null;
});
after(async () => {
  await browser?.close();
  rmSync(root, { recursive: true, force: true });
});

async function open(name: string, o: DaemonOptions): Promise<{ page: Page; d: RunningDaemon }> {
  errors = [];
  d = await startDaemon({ dataDir: path.join(root, name, 'data'), port: 0, webDir: WEB_DIST, watchConfig: false, limits: { managerDebounceMs: 10 }, ...o });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (e) => errors.push(e.stack ?? String(e)));
  await page.goto(d.loginUrl);
  return { page, d };
}

const shot = async (p: Page, name: string): Promise<void> => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

/** 页面上看得见的文字、提示与输入框占位都不含旧词 */
async function noOldTerms(p: Page, where: string): Promise<void> {
  const found = await p.evaluate(() => {
    const texts = [document.body.innerText];
    for (const el of document.querySelectorAll('[title],[aria-label],[placeholder]')) for (const a of ['title', 'aria-label', 'placeholder']) texts.push(el.getAttribute(a) ?? '');
    return texts.flatMap((t) => t.split('\n')).filter((l) => /公司|员工|总控|老板|招募/.test(l));
  });
  assert.deepEqual(found, [], `${where} 出现旧词`);
}

async function checked(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    assert.deepEqual(errors, [], '页面无脚本错误');
  } catch (e) {
    console.error(`[e2e] 失败时页面 ${page?.url()}：\n${(await page?.locator('body').innerText().catch(() => ''))?.slice(0, 2500)}\n${errors.join('\n')}`);
    throw e;
  }
}

describe('首次使用（Chromium + 真实 Daemon）', () => {
  it('直接进入 Bot 对话；添加 Bot；无主控 Bot 建项目与直派；启用与停用主控 Bot', { timeout: 90_000 }, () =>
    checked(async () => {
      const companyDir = path.join(root, 'fresh', 'home', 'company');
      const repo = makeRepo(path.join(root, 'fresh', 'repo'));
      let finishPlanning = (): void => undefined;
      const planning = new Promise<void>((resolve) => (finishPlanning = resolve));
      const { page, d } = await open('fresh', {
        companyDir,
        tools: [tool('stub-a'), tool('stub-b')],
        adapters: new Map<string, AgentRuntimeAdapter>([
          ['stub-a', new StubAdapter([says('你好，我在。'), work, says('收到第二句。')])],
          // 主控 Bot：拆解停在半路，放行后以失败收场
          ['stub-b', new StubAdapter([{ steps: [{ run: () => planning }] }])],
        ]),
      });

      // AC-1：没有任何表单，直接能发消息
      await page.getByText(/还没有对话：可以直接让/).waitFor();
      assert.match(page.url(), /#\/chat$/);
      const first = d.config.snapshot.employees.get('stub-a');
      assert.ok(first, '首个 Bot 使用唯一可用的工具');
      assert.equal(d.config.snapshot.company.chief ?? null, null);
      await shot(page, 'first-chat');
      await page.getByLabel(`发给${first.name}`).fill('在吗');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await page.getByText('你好，我在。').first().waitFor();

      // AC-16：还没有项目和任务时，首页只有两个开始入口，没有空的协作图和统计
      await page.getByTestId('nav-home').click();
      const start = page.getByTestId('home-start');
      await start.waitFor();
      assert.deepEqual(await start.locator('button strong').allInnerTexts(), ['和 Bot 对话', '选择仓库']);
      assert.equal(await page.getByTestId('home-quick-chat').count(), 0);
      assert.equal(await page.getByRole('heading', { name: '协作现场' }).count(), 0);
      await noOldTerms(page, '空首页');
      await shot(page, 'home-empty');
      await page.setViewportSize({ width: 375, height: 800 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, '手机宽度不横向溢出');
      await shot(page, 'home-empty-mobile');
      await page.setViewportSize({ width: 1440, height: 900 });
      await start.getByRole('button', { name: /和 Bot 对话/ }).click();
      await page.getByLabel(`发给${first.name}`).waitFor();

      await noOldTerms(page, '首次对话');
      // AC-8：只填名字就能添加，ID 自动生成且不冲突，直接进入对话
      await page.getByTestId('topbar-create-btn').click();
      await page.getByTestId('create-item-hire').click();
      await page.getByLabel('名字', { exact: true }).fill('小助手');
      await noOldTerms(page, '添加 Bot');
      await shot(page, 'add-bot');
      await page.getByTestId('hire-submit').click();
      await page.getByLabel('发给小助手').waitFor();
      assert.match(page.url(), /#\/bot\/stub-a-2$/);

      // AC-6：建项目不指定主管；新建计划在提交前就提示，不留下计划；直派照常
      await page.getByTestId('topbar-create-btn').click();
      await page.getByTestId('create-item-project').click();
      const pm = page.getByTestId('global-create-project-modal');
      assert.equal(await pm.getByLabel('主控 Bot').inputValue(), '');
      await pm.getByLabel('项目 ID').fill('demo');
      await pm.getByLabel('项目名称').fill('演示');
      await pm.getByRole('button', { name: /关联/ }).or(pm.getByRole('tab', { name: /关联/ })).click();
      await pm.getByLabel('本地仓库绝对路径').fill(repo);
      await pm.locator('button[type=submit]').click();
      await page.getByText(/没有主控 Bot，直接派活/).first().waitFor();
      await page.getByTestId('topbar-create-btn').click();
      await page.getByTestId('create-item-dispatch').click();
      const direct = page.getByTestId('global-dispatch-modal');
      await direct.getByLabel('指派 Bot').selectOption('stub-a');
      await direct.getByLabel('任务标题').fill('写个文件');
      await direct.getByLabel('任务说明').fill('写 HELLO.md');
      await direct.locator('button[type=submit]').click();
      await direct.waitFor({ state: 'hidden' });
      const directPlan = d.store.listPlans()[0];
      assert.ok(directPlan);
      const taskState = () => d.store.listTasks(directPlan.id)[0]?.state;
      for (let i = 0; i < 200 && taskState() !== 'REVIEWING'; i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(taskState(), 'REVIEWING', '直派任务执行完，等用户验收');
      await page.getByTestId('task-modal').waitFor();
      await page.getByTestId('task-modal').getByText('Bot 自述（未经核实）').waitFor();
      await noOldTerms(page, '任务详情');
      await page.keyboard.press('Escape');
      await page.getByTestId('task-modal').waitFor({ state: 'hidden' });

      // AC-15：没有主控 Bot 时走一遍各页面和全部设置，不出现旧词；岗位模板与用户内容除外
      const taskId = d.store.listTasks(directPlan.id)[0]?.id as string;
      for (const hash of ['home', 'inbox', 'projects', 'project/demo', 'board', `plan/${directPlan.id}`, 'flow', 'schedule', 'night', 'files', `review/${taskId}`, 'team', 'profile/stub-a', 'kb', 'auto', 'usage', 'tools', 'trust', 'activity', 'bot/stub-a']) {
        await page.goto(`${new URL(page.url()).origin}/#/${hash}`);
        await page.waitForLoadState('networkidle', { timeout: 1_000 }).catch(() => undefined);
        await noOldTerms(page, `#/${hash}`);
      }
      await page.keyboard.press('ControlOrMeta+,');
      const settings = page.getByTestId('settings-modal');
      const tabs = await settings.locator('[data-testid^="settings-tab-"]').all();
      assert.ok(tabs.length >= 5);
      for (const tab of tabs) {
        await tab.click();
        await noOldTerms(page, `设置 · ${await tab.innerText()}`);
      }
      await page.getByTestId('settings-close-btn').click();

      // 已有任务时首页照常展示；输入框发给最近聊过的 Bot
      await page.getByTestId('nav-home').click();
      await page.getByRole('heading', { name: '协作现场' }).waitFor();
      assert.equal(await page.getByTestId('home-start').count(), 0);
      await shot(page, 'home-with-task');
      const quick = page.getByTestId('home-quick-chat');
      await quick.getByLabel('快速向 Bot 发消息').fill('第二句');
      await quick.getByRole('button', { name: /发送/ }).click();
      await page.getByText('收到第二句。').first().waitFor();
      assert.match(page.url(), /#\/bot\/stub-a/);
      await page.getByTestId('topbar-create-btn').click();
      await page.getByTestId('create-item-plan').click();
      const plan = page.getByTestId('global-plan-modal');
      await plan.getByTestId('coordinator-required').waitFor();
      await plan.getByLabel('计划标题').fill('大活');
      await plan.getByLabel('计划目标').fill('拆一下');
      assert.equal(await plan.locator('button[type=submit]').isDisabled(), true);
      assert.equal(d.store.listPlans().length, 1, '只有刚才直派的那一条');
      await shot(page, 'plan-needs-coordinator');
      await plan.getByRole('button', { name: '去启用' }).click();
      await plan.waitFor({ state: 'hidden' });

      // AC-7：启用 → 停用 → 再启用恢复原来的名字；启用后可新建计划，有未结束的计划时拒绝停用并列出它
      const toggle = page.getByTestId('coordinator-toggle');
      const card = page.getByTestId('coordinator-card');
      await toggle.click();
      await page.getByLabel('主控 Bot 使用的工具').selectOption('stub-b');
      await page.getByLabel('主控 Bot 的名字').fill('阿协');
      await page.getByTestId('coordinator-enable').click();
      await toggle.filter({ hasText: '停用' }).waitFor();
      await shot(page, 'coordinator-on');
      await toggle.click();
      await page.getByTestId('coordinator-disable').click();
      await toggle.filter({ hasText: '启用' }).waitFor();
      assert.equal(d.config.snapshot.company.chief ?? null, null);
      await toggle.click();
      await page.getByLabel('主控 Bot 使用的工具').selectOption('stub-b');
      await page.getByTestId('coordinator-enable').click();
      await card.getByText('主控 Bot · 阿协').waitFor();
      const chiefId = d.config.snapshot.company.chief as string;
      await page.getByTestId('topbar-create-btn').click();
      await page.getByTestId('create-item-plan').click();
      assert.equal(await plan.getByTestId('coordinator-required').count(), 0);
      await plan.getByLabel('计划标题').fill('大活');
      await plan.getByLabel('计划目标').fill('拆一下');
      await plan.locator('button[type=submit]').click();
      await plan.waitFor({ state: 'hidden' });
      await page.getByTestId('nav-team').click();
      await toggle.click();
      await page.getByTestId('coordinator-disable').click();
      await card.getByRole('alert').filter({ hasText: '计划「大活」' }).waitFor();
      await shot(page, 'coordinator-busy');
      assert.equal(d.config.snapshot.company.chief, chiefId);
      finishPlanning();
      for (let i = 0; i < 100 && d.store.listPlans().find((p) => p.title === '大活')?.state !== 'FAILED'; i++) await new Promise((r) => setTimeout(r, 50));
      await page.getByTestId('coordinator-disable').click();
      await toggle.filter({ hasText: '启用' }).waitFor();
      assert.deepEqual([...d.config.snapshot.employees.values()].filter((e) => !e.archived).map((e) => e.id).sort(), ['stub-a', 'stub-a-2'], '其他 Bot 不受影响');

      // 「添加 Bot」里也能添加主控 Bot：名字可不填（沿用上次的）；已有时不能再加
      await page.getByTestId('team-hire-btn').click();
      const hire = page.getByTestId('hire-employee-modal');
      await hire.getByTestId('preset-coordinator').click();
      assert.equal(await hire.getByText('更多设置（可选）').count(), 0, '用不上的设置不显示');
      await hire.getByLabel('使用的工具').selectOption('stub-b');
      // 高亮跟着选择走（等过渡动画结束）
      const bg = (id: string) => hire.getByTestId(id).evaluate(async (el) => {
        await Promise.all(el.getAnimations().map((x) => x.finished));
        return getComputedStyle(el).backgroundColor;
      });
      assert.notEqual(await bg('preset-coordinator'), await bg('preset-custom'));
      assert.match((await hire.getByTestId('preset-coordinator').getAttribute('class')) ?? '', /active/);
      assert.doesNotMatch((await hire.getByTestId('preset-custom').getAttribute('class')) ?? '', /active/);
      await shot(page, 'hire-coordinator');
      await hire.getByTestId('hire-submit').click();
      await page.getByLabel('发给主控 Bot').waitFor();
      assert.equal(d.config.snapshot.company.chief, chiefId);
      await page.getByTestId('nav-team').click();
      await card.getByText('主控 Bot · 阿协').waitFor();
      await page.getByTestId('team-hire-btn').click();
      await hire.getByTestId('preset-coordinator').filter({ hasText: '已经有了：阿协' }).waitFor();
      assert.equal(await hire.getByTestId('preset-coordinator').isDisabled(), true);
    }),
  );

  it('AC-18：首页选仓库 → 对话 → 任务卡 → 执行 → 验收 → 合并，全程没有主控 Bot', { timeout: 90_000 }, () =>
    checked(async () => {
      const repo = makeRepo(path.join(root, 'full', 'my-app'));
      const { page, d } = await open('full', {
        companyDir: path.join(root, 'full', 'home', 'company'),
        tools: [tool('stub-a')],
        adapters: new Map<string, AgentRuntimeAdapter>([['stub-a', new StubAdapter([drafts('写问候', '写 HELLO.md'), work])]]),
      });
      await page.getByText(/还没有对话：可以直接让/).waitFor();
      await page.getByTestId('nav-home').click();
      await page.getByTestId('home-start').getByRole('button', { name: /选择仓库/ }).click();
      await page.getByLabel('本机仓库路径').fill(path.join(root, 'nope'));
      await page.getByRole('button', { name: '使用这个仓库' }).click();
      await page.getByRole('alert').filter({ hasText: '不存在' }).waitFor();
      await noOldTerms(page, '仓库错误提示');
      await page.getByLabel('本机仓库路径').fill(repo);
      await page.getByRole('button', { name: '使用这个仓库' }).click();

      // 选好就进入对话，并且已经关联这个仓库
      const bot = d.config.snapshot.employees.get('stub-a');
      await page.getByLabel(`发给${bot?.name}`).fill('写个问候');
      await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[aria-label="关联项目"]')?.value === 'my-app');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      const card = page.getByTestId('task-draft');
      await card.getByLabel('任务卡标题').waitFor();
      assert.equal(await card.getByLabel('任务卡项目').inputValue(), 'my-app');
      await noOldTerms(page, '任务卡');
      await card.getByRole('button', { name: '开始', exact: true }).click();
      const messages = page.getByTestId('chat-messages');
      await messages.getByText(/任务「写问候」：已交付，等你验收/).waitFor();
      await noOldTerms(page, '交付后的对话');
      await messages.getByTestId('card-review').click();

      // 没有配置测试：不要求勾选；用户的仓库正停在目标分支上，也由这一次点击合并进去
      await noOldTerms(page, '审阅改动');
      await page.getByRole('button', { name: '验收并合并到 main' }).click();
      await page.getByText(/已合并到 main（/).waitFor();
      assert.equal(await page.getByTestId('review-consent-confirm').count(), 0);
      assert.equal(d.store.listPlans()[0]?.state, 'MERGED');
      assert.equal(existsSync(path.join(repo, 'HELLO.md')), true, '合并进用户的仓库');
      assert.equal(d.config.snapshot.company.chief ?? null, null);
    }),
  );

  it('没有工具：能进控制台、不能发送；装好后重新检测即可开始', { timeout: 60_000 }, () =>
    checked(async () => {
      let ready = false;
      const { page, d } = await open('empty', {
        companyDir: path.join(root, 'empty', 'home', 'company'),
        tools: [tool('claude', false)],
        adapters: new Map(),
        redetect: async () => ({
          tools: [tool('claude', ready)],
          adapters: new Map<string, AgentRuntimeAdapter>(ready ? [['claude', new StubAdapter([says('装好了。')])]] : []),
        }),
      });
      await page.getByTestId('tool-setup').waitFor();
      await page.getByTestId('tool-claude').getByText('未安装').waitFor();
      assert.ok((await page.getByTestId('tool-claude').locator('code').innerText()).length > 0, '给出安装方法');
      assert.equal(await page.getByLabel('发送消息').isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: '发送', exact: true }).isDisabled(), true);
      await shot(page, 'no-tools');
      await page.getByTestId('tools-redetect').click();
      await page.getByText('还是没有找到可用的工具').waitFor();
      ready = true;
      await page.getByTestId('tools-redetect').click();
      await page.getByLabel('发给Claude').fill('在吗');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await page.getByText('装好了。').first().waitFor();
      assert.deepEqual([...d.config.snapshot.employees.keys()], ['claude']);
    }),
  );

  it('默认目录被占用：换目录后继续，原目录原样保留', { timeout: 60_000 }, () =>
    checked(async () => {
      const taken = path.join(root, 'taken', 'home', 'company');
      mkdirSync(taken, { recursive: true });
      writeFileSync(path.join(taken, '笔记.txt'), '别动我');
      const { page } = await open('taken', {
        companyDir: taken,
        tools: [tool('stub-a')],
        adapters: new Map<string, AgentRuntimeAdapter>([['stub-a', new StubAdapter([])]]),
      });
      await page.getByTestId('setup-dir-conflict').waitFor();
      const input = page.getByLabel(/新目录/);
      const suggested = path.join(path.dirname(taken), 'workspace');
      assert.equal(await input.inputValue(), suggested);
      await shot(page, 'dir-conflict');
      // 仍选原目录：说明原因，不写入
      await input.fill(taken);
      await page.getByRole('button', { name: '使用这个目录' }).click();
      await page.getByRole('alert').waitFor();
      await input.fill(suggested);
      await page.getByRole('button', { name: '使用这个目录' }).click();
      await page.getByText(/还没有对话：可以直接让/).waitFor();
      assert.deepEqual(readdirSync(taken), ['笔记.txt']);
      assert.equal(readFileSync(path.join(taken, '笔记.txt'), 'utf8'), '别动我');
      assert.ok(existsSync(path.join(suggested, '.xkeel', 'company.yaml')));
    }),
  );

  it('模型菜单：旧型号收进「更多模型」；按完整 ID 保存的旧配置也显示版本名', { timeout: 60_000 }, () =>
    checked(async () => {
      const efforts = [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }];
      const models = [
        { id: 'opus', resolvedId: 'claude-opus-5-6', label: 'Opus 5.6', isDefault: true, efforts, defaultEffort: 'low' },
        { id: 'claude-opus-5-5', label: 'Opus 5.5', more: true, efforts, defaultEffort: 'low' },
      ];
      const { page, d } = await open('more-models', {
        companyDir: path.join(root, 'more-models', 'home', 'company'),
        tools: [tool('stub-a')],
        adapters: new Map<string, AgentRuntimeAdapter>([['stub-a', Object.assign(new StubAdapter([]), { listModels: async () => models })]]),
      });
      const model = () => d.config.snapshot.employees.get('stub-a')?.model ?? '';
      const until = async (want: string) => {
        for (let i = 0; i < 100 && model() !== want; i++) await new Promise((r) => setTimeout(r, 50));
        assert.equal(model(), want);
      };
      const button = page.getByTestId('composer-engine-select');
      const menu = page.getByTestId('engine-menu');
      const item = (name: string) => menu.getByRole('menuitem', { name, exact: true });
      await button.filter({ hasText: 'Opus 5.6' }).waitFor();
      await button.click();
      await item('Opus 5.6').waitFor();
      assert.equal(await item('Opus 5.5').count(), 0, '旧型号默认收起');
      await item('更多模型').click();
      await shot(page, 'engine-more');
      await item('Opus 5.5').click();
      await until('claude-opus-5-5');
      await button.filter({ hasText: 'Opus 5.5' }).waitFor();
      await button.click();
      await item('Opus 5.5').waitFor(); // 当前用的是旧型号时直接展开

      await item('手动填写模型 ID…').click();
      await menu.getByLabel('自定义模型名').fill('claude-opus-5-6');
      await menu.getByRole('button', { name: '应用' }).click();
      await until('claude-opus-5-6');
      await button.filter({ hasText: 'Opus 5.6' }).waitFor();
    }),
  );

  it('输入框级联菜单：工具 › 模型 › 推理强度一次选定；不超出屏幕；窄屏逐级进入；键盘可用', { timeout: 60_000 }, () =>
    checked(async () => {
      const efforts = [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }];
      const withModels = (prefix: string): AgentRuntimeAdapter =>
        Object.assign(new StubAdapter([]), {
          listModels: async () => Array.from({ length: 14 }, (_, i) => ({ id: `${prefix}-${i}`, label: `${prefix} 模型 ${i}`, isDefault: i === 0, efforts, defaultEffort: 'low' })),
        });
      const { page, d } = await open('engine', {
        companyDir: path.join(root, 'engine', 'home', 'company'),
        tools: [tool('stub-a'), tool('stub-b')],
        adapters: new Map<string, AgentRuntimeAdapter>([['stub-a', withModels('甲')], ['stub-b', withModels('乙')]]),
      });
      const bot = () => d.config.snapshot.employees.get('stub-a');
      const engine = () => [bot()?.adapter, bot()?.model ?? '', bot()?.effort ?? ''].join('|');
      const until = async (want: string) => {
        for (let i = 0; i < 100 && engine() !== want; i++) await new Promise((r) => setTimeout(r, 50));
        assert.equal(engine(), want);
      };
      const button = page.getByTestId('composer-engine-select');
      const menu = page.getByTestId('engine-menu');
      const inside = async () => {
        const box = await menu.boundingBox();
        const view = page.viewportSize();
        assert.ok(box && view && box.x >= 0 && box.y >= 0 && box.x + box.width <= view.width && box.y + box.height <= view.height, `菜单超出屏幕：${JSON.stringify(box)}`);
      };
      await button.filter({ hasText: '甲 模型 0' }).waitFor();

      // 宽屏：点工具只展开，不切换；选到强度才一次写入
      await button.click();
      await menu.getByRole('menuitem', { name: 'stub-b' }).click();
      assert.equal(engine(), 'stub-a||');
      await menu.getByRole('menuitem', { name: '乙 模型 3', exact: true }).hover();
      const high = menu.getByRole('menu', { name: '推理强度' }).getByRole('menuitem', { name: 'High' });
      await high.waitFor();
      await inside();
      await shot(page, 'engine-wide');
      await high.click();
      await until('stub-b|乙-3|high');
      await button.filter({ hasText: /stub-b.*乙 模型 3.*High/ }).waitFor();

      // 没装的工具收成一项，只给去处，不能选
      await button.click();
      assert.equal(await menu.getByText(/IDE|MCP/).count(), 0, '不再提供 IDE 接入');
      await menu.getByRole('menuitem', { name: '未就绪（3）' }).click();
      await menu.getByText('Claude Code').waitFor();
      await shot(page, 'engine-unavailable');
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });

      // 键盘：↓ 选工具，→ 进模型，→ 进强度，回车确定
      await button.focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Enter');
      await until('stub-b|乙-3|low');

      // 窄屏：逐级进入，可返回
      await page.setViewportSize({ width: 375, height: 700 });
      await button.click();
      await menu.getByRole('menuitem', { name: 'stub-a' }).click();
      await inside();
      await menu.getByRole('button', { name: '工具' }).click();
      await menu.getByRole('menuitem', { name: 'stub-a' }).click();
      await menu.getByRole('menuitem', { name: '甲 模型 2', exact: true }).click();
      await inside();
      await shot(page, 'engine-narrow');
      await menu.getByRole('menuitem', { name: 'High' }).click();
      await until('stub-a|甲-2|high');
    }),
  );
});
