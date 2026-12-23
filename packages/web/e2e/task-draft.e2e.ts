/**
 * 任务卡（规格 20261223-bot-first-workspace AC-10 ~ AC-14）：真实 Daemon + 真实 MCP + 真实 Git + Chromium，Bot 用替身（零 Token）。
 * 1. Bot 起草 → 全文可见 → 改内容、手填路径选仓库 → 项目中途变化时要求重新确认 → 开始 → 状态回到对话 → 进入验收；
 * 2. 没选项目：卡上写明个人工作区，开始时才创建；忽略后不能再开始；手机宽度不横向溢出。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium, type Browser, type Page } from '@playwright/test';
import { StubAdapter, type StubScript, type TurnSpec } from '@xkeel/core';

import { createWorkspace, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';
import { makeRepo } from '../../daemon/test/helpers.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-draft-'));
let browser: Browser;
let page: Page | null = null;
let d: RunningDaemon | null = null;

const done = (text: string) => ({ emit: { type: 'completed', result: null, finalText: text } }) as const;
async function draft(spec: TurnSpec, title: string, brief: string): Promise<void> {
  const server = spec.mcpServers?.[0];
  assert.ok(server);
  const client = new Client({ name: 'stub', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
  await client.callTool({ name: 'task_draft', arguments: { title, brief } });
  await client.close();
}
const drafts = (title: string, brief: string): StubScript => ({ steps: [{ run: (spec) => draft(spec, title, brief) }, done('任务卡准备好了，看看对不对。')] });
let received = '';
const works = (file: string): StubScript => ({
  steps: [
    {
      run: async (spec) => {
        received = spec.prompt;
        writeFileSync(path.join(spec.cwd, file), 'ok\n');
      },
    },
    done('写好了'),
  ],
});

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

async function open(name: string, scripts: StubScript[], width = 1440) {
  const companyDir = path.join(root, name, 'company');
  await createWorkspace({ dir: companyDir, firstBot: { name: '小助手', adapter: 'claude' } });
  await writeCompanyFiles(companyDir, { '.xkeel/employees/codex.yaml': 'id: codex\nname: 另一个\nrole: assistant\nadapter: codex\n' }, '准备');
  const stub = new StubAdapter(scripts);
  d = await startDaemon({ dataDir: path.join(root, name, 'data'), companyDir, port: 0, webDir: WEB_DIST, watchConfig: false, adapters: new Map([['claude', stub], ['codex', stub]]) });
  page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(d.loginUrl);
  return { page, d, errors, companyDir };
}

async function say(p: Page, text: string): Promise<void> {
  await p.getByLabel('发给小助手').fill(text);
  await p.getByRole('button', { name: '发送', exact: true }).click();
}
const shot = async (p: Page, name: string): Promise<void> => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
async function checked(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.error(`[e2e] 失败时页面 ${page?.url()}：\n${(await page?.locator('body').innerText().catch(() => ''))?.slice(0, 2500)}`);
    throw e;
  }
}

describe('任务卡（Chromium + 真实 Daemon）', () => {
  it('改内容、选仓库、项目变化后重新确认、开始、在对话里看到状态并进入验收', { timeout: 90_000 }, () =>
    checked(async () => {
      const repo = makeRepo(path.join(root, 'my-app'));
      const long = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 步：检查并修改`).join('\n');
      const { page, d, errors } = await open('start', [drafts('修登录', long), works('FIX.md')]);
      await say(page, '帮我修一下登录');
      const card = page.getByTestId('task-draft');
      const brief = card.getByLabel('任务卡说明');
      await brief.waitFor();
      assert.equal(await brief.inputValue(), long);
      assert.equal(await brief.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), true, '说明全文可见，不用在框里滚动');
      await card.getByText(/在 XKeel 自己的个人工作区里执行/).waitFor();
      assert.equal(d.store.listPlans().length, 0, '没点开始就没有任务');
      await shot(page, 'draft-long');

      // 不能用的目录说明原因，不改变选择
      const project = card.getByLabel('任务卡项目');
      await project.selectOption({ label: '＋ 选择本机仓库…' });
      await card.getByLabel('本机仓库路径').fill(path.join(root, 'nope'));
      await card.getByLabel('本机仓库路径').press('Enter');
      await card.getByRole('alert').filter({ hasText: '不存在' }).waitFor();
      assert.equal(await project.inputValue(), '');
      await card.getByLabel('本机仓库路径').fill(repo);
      await card.getByRole('button', { name: '使用这个仓库' }).click();
      await card.getByTestId('draft-where').filter({ hasText: d.config.snapshot.projects.get('my-app')?.repo ?? 'my-app' }).waitFor();
      assert.equal(await project.inputValue(), 'my-app');

      await card.getByLabel('任务卡标题').fill('修好登录');
      await brief.fill('只改登录页');

      // 点击和到达之间项目设置变了：不执行，刷新后重新确认；用户改过的内容还在
      await page.route('**/api/task-drafts/*/start', async (route) => {
        const r = await page.request.patch(new URL('/api/projects/my-app', page.url()).href, {
          data: { executionMode: 'auto_in_sandbox' },
          headers: { origin: new URL(page.url()).origin },
        });
        assert.equal(r.status(), 200);
        await route.continue();
      }, { times: 1 });
      const begin = card.getByRole('button', { name: '开始', exact: true });
      await begin.click();
      await card.getByRole('alert').filter({ hasText: '有变化' }).waitFor();
      assert.equal(d.store.listPlans().length, 0);
      await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[aria-label="任务卡执行模式"]')?.value === 'auto_in_sandbox');
      assert.equal(await brief.inputValue(), '只改登录页');
      await card.getByLabel('任务卡执行模式').selectOption('guarded');
      await shot(page, 'draft-stale');
      await begin.click();

      await card.getByText('已开始', { exact: true }).waitFor();
      const messages = page.getByTestId('chat-messages');
      await messages.getByText(/任务「修好登录」：已交付，等你验收/).waitFor();
      const plans = d.store.listPlans();
      assert.equal(plans.length, 1);
      const task = d.store.listTasks(plans[0]?.id as string)[0];
      assert.deepEqual([task?.title, task?.requestedMode, plans[0]?.projectId], ['修好登录', 'guarded', 'my-app']);
      assert.match(received, /只改登录页/, '按改过的内容执行');
      assert.equal(await page.getByLabel('关联项目').inputValue(), 'my-app', '对话关联到任务所在的项目');
      assert.equal(existsSync(path.join(repo, 'FIX.md')), false, '验收前不动用户的仓库');
      await shot(page, 'draft-started');
      await messages.getByTestId('card-review').click();
      await page.waitForURL(/#\/review\//);
      assert.deepEqual(errors, []);
    }),
  );

  it('没选项目时写明个人工作区，开始才创建；忽略后不能再开始；手机宽度不溢出', { timeout: 90_000 }, () =>
    checked(async () => {
      const { page, d, errors, companyDir } = await open('personal', [drafts('先不做', '算了'), drafts('写首诗', '写进 POEM.md'), works('POEM.md'), drafts('再写一首', '写进 POEM2.md')], 375);
      await page.goto(`${new URL(page.url()).origin}/#/bot/claude`);
      await say(page, '写点东西');
      const cards = page.getByTestId('task-draft');
      await cards.getByLabel('任务卡标题').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      assert.equal(await cards.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
      await shot(page, 'draft-mobile');
      await cards.getByRole('button', { name: '忽略' }).click();
      await cards.getByText('已忽略').waitFor();
      assert.equal(await cards.getByRole('button', { name: '开始', exact: true }).count(), 0);
      assert.equal(d.store.listPlans().length, 0);
      assert.equal(d.config.snapshot.projects.size, 0, '还没有创建个人工作区');

      await say(page, '写首诗吧');
      const second = cards.nth(1);
      await second.getByText(/个人工作区里执行/).waitFor();
      await second.getByRole('button', { name: '开始', exact: true }).click();
      await page.getByText(/任务「写首诗」：已交付，等你验收/).waitFor();
      const personal = d.config.snapshot.projects.get('personal');
      assert.ok(personal);
      assert.match(personal.repo, /workspaces\/personal$/);
      assert.ok(existsSync(path.join(companyDir, 'workspaces', 'personal')));

      // 对话已关联个人工作区，下一张卡里它只出现一次
      await say(page, '再来一首');
      const third = cards.nth(2);
      await third.getByLabel('任务卡项目').waitFor();
      assert.deepEqual(await third.getByLabel('任务卡项目').locator('option').allInnerTexts(), ['个人工作区', '＋ 选择本机仓库…']);
      assert.equal(await third.getByLabel('任务卡项目').inputValue(), '');
      assert.deepEqual(errors, []);
    }),
  );
});
