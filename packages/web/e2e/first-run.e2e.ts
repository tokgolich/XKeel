/**
 * 首次使用（规格 20261223-bot-first-workspace AC-1 / 2 / 3 / 6 / 7 / 8）：真实 Daemon + 真实 Git + Chromium，工具用替身（零 Token）。
 * 1. 全新环境直接进 Bot 对话 → 只填名字添加 Bot → 无协调 Agent 建项目与直派 → 启用 / 停用协调 Agent；
 * 2. 没有工具：能进控制台、不能发送，装好后「重新检测」即可开始；
 * 3. 默认目录被占用：换目录继续，原目录不动。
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
    { emit: { type: 'completed', result: { status: 'completed', summary: '写好了', changed_files: ['HELLO.md'], verification_notes: '', open_questions: [] }, finalText: '' } },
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
  it('直接进入 Bot 对话；添加 Bot；无协调 Agent 建项目与直派；启用与停用协调 Agent', { timeout: 90_000 }, () =>
    checked(async () => {
      const companyDir = path.join(root, 'fresh', 'home', 'company');
      const repo = makeRepo(path.join(root, 'fresh', 'repo'));
      let finishPlanning = (): void => undefined;
      const planning = new Promise<void>((resolve) => (finishPlanning = resolve));
      const { page, d } = await open('fresh', {
        companyDir,
        tools: [tool('stub-a'), tool('stub-b')],
        adapters: new Map<string, AgentRuntimeAdapter>([
          ['stub-a', new StubAdapter([says('你好，我在。'), says('收到第二句。'), work])],
          // 协调 Agent：拆解停在半路，放行后以失败收场
          ['stub-b', new StubAdapter([{ steps: [{ run: () => planning }] }])],
        ]),
      });

      // AC-1：没有任何表单，直接能发消息
      await page.getByText(/还没有对话：可以直接问/).waitFor();
      assert.match(page.url(), /#\/chat$/);
      const first = d.config.snapshot.employees.get('stub-a');
      assert.ok(first, '首个 Bot 使用唯一可用的工具');
      assert.equal(d.config.snapshot.company.chief ?? null, null);
      await shot(page, 'first-chat');
      await page.getByLabel(`发给${first.name}`).fill('在吗');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await page.getByText('你好，我在。').first().waitFor();

      // 首页输入框发给最近聊过的 Bot
      await page.getByTestId('nav-home').click();
      const quick = page.getByTestId('home-quick-chat');
      await quick.getByLabel('快速向 Bot 发消息').fill('第二句');
      await quick.getByRole('button', { name: /发送/ }).click();
      await page.getByText('收到第二句。').first().waitFor();
      assert.match(page.url(), /#\/bot\/stub-a/);

      // AC-8：只填名字就能添加，ID 自动生成且不冲突，直接进入对话
      await page.getByTestId('topbar-create-btn').click();
      await page.getByTestId('create-item-hire').click();
      await page.getByLabel('名字', { exact: true }).fill('小助手');
      await shot(page, 'add-bot');
      await page.getByTestId('hire-submit').click();
      await page.getByLabel('发给小助手').waitFor();
      assert.match(page.url(), /#\/bot\/stub-a-2$/);

      // AC-6：建项目不指定主管；新建计划在提交前就提示，不留下计划；直派照常
      await page.getByTestId('topbar-create-btn').click();
      await page.getByTestId('create-item-project').click();
      const pm = page.getByTestId('global-create-project-modal');
      assert.equal(await pm.getByLabel('项目主管').inputValue(), '');
      await pm.getByLabel('项目 ID').fill('demo');
      await pm.getByLabel('项目名称').fill('演示');
      await pm.getByRole('button', { name: /关联/ }).or(pm.getByRole('tab', { name: /关联/ })).click();
      await pm.getByLabel('本地仓库绝对路径').fill(repo);
      await pm.locator('button[type=submit]').click();
      await page.getByText(/无主管，直接派活/).first().waitFor();
      await page.getByTestId('topbar-create-btn').click();
      await page.getByTestId('create-item-dispatch').click();
      const direct = page.getByTestId('global-dispatch-modal');
      await direct.getByLabel('指派员工').selectOption('stub-a');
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
      await page.keyboard.press('Escape');
      await page.getByTestId('task-modal').waitFor({ state: 'hidden' });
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
      await page.getByLabel('协调 Agent 使用的工具').selectOption('stub-b');
      await page.getByLabel('协调 Agent 的名字').fill('阿协');
      await page.getByTestId('coordinator-enable').click();
      await toggle.filter({ hasText: '停用' }).waitFor();
      await shot(page, 'coordinator-on');
      await toggle.click();
      await page.getByTestId('coordinator-disable').click();
      await toggle.filter({ hasText: '启用' }).waitFor();
      assert.equal(d.config.snapshot.company.chief ?? null, null);
      await toggle.click();
      await page.getByLabel('协调 Agent 使用的工具').selectOption('stub-b');
      await page.getByTestId('coordinator-enable').click();
      await card.getByText('协调 Agent · 阿协').waitFor();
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
      await page.getByText(/还没有对话：可以直接问/).waitFor();
      assert.deepEqual(readdirSync(taken), ['笔记.txt']);
      assert.equal(readFileSync(path.join(taken, '笔记.txt'), 'utf8'), '别动我');
      assert.ok(existsSync(path.join(suggested, '.xkeel', 'company.yaml')));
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
      await menu.getByRole('menuitem', { name: /未就绪/ }).click();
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
