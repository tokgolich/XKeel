/**
 * 原生对话（规格 20261224-native-chat）：真实 Daemon + 真实 Claude 适配器（假进程，零 Token）+ Chromium。
 * 授权（允许一次 / 本会话 / 拒绝）、全部允许、提问、停止、同目录排队、进展与改动的文件、手机宽度。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from '@playwright/test';
import { StubAdapter, type AgentRuntimeAdapter } from '@xkeel/core';

import { ClaudeAdapter } from '../../daemon/src/adapters/claude-adapter.ts';
import { createWorkspace, writeCompanyFiles } from '../../daemon/src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';
import { makeRepo } from '../../daemon/test/helpers.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-native-'));
let browser: Browser;
let page: Page;
let d: RunningDaemon;
let release!: () => void;
const gate = new Promise<void>((r) => (release = r));

before(async () => {
  assert.ok(existsSync(path.join(WEB_DIST, 'index.html')), '先运行 npm run build');
  const bin = path.join(root, 'fake');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${fileURLToPath(new URL('../../daemon/test/fixtures/fake-native.ts', import.meta.url))}' "$@"\n`);
  chmodSync(bin, 0o755);
  const companyDir = path.join(root, 'company');
  const repo = makeRepo(path.join(root, 'repo'));
  await createWorkspace({ dir: companyDir, firstBot: { name: '小助手', adapter: 'claude' } });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/codex.yaml': 'id: codex\nname: 小改\nrole: assistant\nadapter: codex\n',
      '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\n`,
    },
    '准备',
  );
  const codex = new StubAdapter([
    {
      steps: [
        { emit: { type: 'tool_call', toolName: 'Edit', input: { file_path: 'src/login.ts' } } },
        { emit: { type: 'tool_call', toolName: 'Bash', input: { command: 'npm test' } } },
        { run: async () => void (await gate) },
        { emit: { type: 'completed', result: null, finalText: '登录修好了' } },
      ],
    },
  ]);
  d = await startDaemon({
    dataDir: path.join(root, 'data'),
    companyDir,
    port: 0,
    webDir: WEB_DIST,
    watchConfig: false,
    adapters: new Map<string, AgentRuntimeAdapter>([['claude', new ClaudeAdapter({ bin, hookTimeoutSec: 30 })], ['codex', codex]]),
  });
  browser = await chromium.launch();
  page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  page.setDefaultTimeout(15_000);
});
after(async () => {
  release();
  await browser?.close();
  await d?.close();
  rmSync(root, { recursive: true, force: true });
});

const shot = async (name: string): Promise<void> => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

it('原生对话：授权、提问、停止、排队与进展', { timeout: 120_000 }, async () => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(d.loginUrl);
  const say = async (text: string, bot = '小助手'): Promise<void> => {
    await page.getByLabel(`发给${bot}`).fill(text);
    await page.getByRole('button', { name: '发送', exact: true }).click();
  };
  const cards = page.getByTestId('chat-request');
  const waiting = page.locator('[data-testid="chat-request"][data-status="pending"]');
  const replies = page.locator('.msg-employee');
  const button = (name: string) => waiting.getByRole('button', { name, exact: true });
  try {
    await page.getByTestId('bot-claude').click();
    await page.getByText('和平时用这个工具一样').waitFor();
    const permission = page.getByLabel('权限', { exact: true });
    assert.equal(await permission.inputValue(), 'ask');
    await page.getByLabel('关联项目').selectOption('demo');

    // 允许一次
    await say('RUN');
    await waiting.getByText('小助手想执行命令').waitFor();
    assert.equal(await waiting.locator('pre').first().innerText(), 'npm test');
    await page.getByText('正在等你处理上面的请求').waitFor();
    await shot('native-permission');
    await button('允许一次').click();
    await replies.nth(0).getByText('"behavior":"allow"').waitFor();
    assert.match(await cards.nth(0).innerText(), /已允许/);

    // 拒绝后还能继续；本会话都允许
    await say('RUN');
    await button('拒绝').click();
    await replies.nth(1).getByText('"behavior":"deny"').waitFor();
    await say('RUN');
    await button('本会话都允许').click();
    await replies.nth(2).getByText('updatedPermissions').waitFor();
    assert.match(await cards.nth(2).innerText(), /已允许（本会话）/);

    // 提问：选一个再改成自己填
    await say('ASK');
    await waiting.getByText('用哪种格式？').waitFor();
    const reply = button('回答');
    assert.equal(await reply.isDisabled(), true);
    await waiting.getByRole('button', { name: /YAML/ }).click();
    await shot('native-question');
    await waiting.getByLabel('自己填写：用哪种格式？').fill('TOML');
    await reply.click();
    await replies.nth(3).getByText('"用哪种格式？":"TOML"').waitFor();

    // 停止
    await say('HANG');
    await page.getByTestId('chat-stop').click();
    await page.getByText('已停止，已经完成的改动都保留着。').waitFor();
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' });

    // 全部允许：第一次说明，取消不生效；之后不再询问
    await permission.selectOption('full');
    await page.getByTestId('full-confirm').getByRole('button', { name: '取消' }).click();
    assert.equal(await permission.inputValue(), 'ask');
    await permission.selectOption('full');
    await shot('native-full-confirm');
    await page.getByRole('button', { name: '切换到全部允许' }).click();
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[aria-label="权限"]')?.value === 'full');
    await say('RUN');
    await replies.nth(4).getByText('bypassPermissions').waitFor();
    assert.equal(await waiting.count(), 0);

    // 另一个 Bot 在同一目录干活：看得到进展；这边排队，可以直接开始
    await page.getByTestId('bot-codex').click();
    await page.getByLabel('发给小改').waitFor();
    await page.getByLabel('关联项目').selectOption('demo');
    await page.getByTestId('codex-permission-note').waitFor();
    await say('修登录', '小改');
    await page.getByTestId('bot-busy').getByText('src/login.ts').waitFor();
    await page.getByTestId('bot-busy').getByText('npm test').waitFor();
    await shot('native-live');
    await page.getByTestId('bot-claude').click();
    await say('hi');
    const queue = page.getByTestId('chat-waiting');
    await queue.getByText(/小改正在同一个目录里工作/).waitFor();
    await shot('native-queue');
    await queue.getByRole('button', { name: '不等了，直接开始' }).click();
    await replies.nth(5).waitFor();
    release();
    await page.getByTestId('bot-codex').click();
    const bar = page.getByTestId('step-bar');
    await bar.getByText(/2 步 · 改了 1 个文件/).click();
    await bar.getByTestId('changed-files').getByText('src/login.ts').waitFor();

    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, '手机宽度不横向溢出');
    await shot('native-mobile');
    assert.deepEqual(errors, []);
  } catch (e) {
    await shot('native-failed').catch(() => {});
    console.error(`[e2e] 失败时页面 ${page.url()}：\n${(await page.locator('body').innerText().catch(() => '')).slice(0, 3000)}`);
    throw e;
  }
});
