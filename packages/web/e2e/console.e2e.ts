/**
 * 浏览器端到端（Web 控制台设计 §5）：真实 Daemon + 真实 Git + 真实 MCP + 构建好的控制台，Chromium 驱动；
 * 总控 / 主管 / 员工用 StubAdapter（零 Token）。
 *
 * 路径：未登录提示 → 登录（工作区与首个 Bot 自动就绪）→ 启用主控 Bot → 空态 → 和总控对话 → 收件箱批准招聘与立项 → 计划卡 → Plan Gate 批准
 * → 员工提问升级 → 老板在收件箱回答并存入知识库 → 高危审批先拒后允 → 主管验收 → 老板确认合并
 * → 加载态 / 报错态 / SSE 断线重连 / 已处理提议的 409 原因。
 *
 * 运行：npm run build && npm run e2e（首次需 npx playwright install chromium）
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium, type Browser, type Page } from '@playwright/test';
import { StubAdapter, type AdapterCapabilities, type AgentEvent, type StubScript, type StubStep, type TurnSpec } from '@xkeel/core';

import { startDaemon, type RunningDaemon } from '../../daemon/src/index.ts';

const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-e2e-'));
const companyDir = path.join(root, 'company');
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

async function mcp<T>(spec: TurnSpec, fn: (c: Client) => Promise<T>): Promise<T> {
  const server = spec.mcpServers?.[0];
  assert.ok(server, '轮次必须挂载 xkeel MCP');
  const client = new Client({ name: 'stub', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  const text = r.content[0]?.text ?? '';
  if (r.isError) throw new Error(`${name} 失败：${text}`);
  return JSON.parse(text);
}

const reply = (text: string): StubStep => ({ emit: { type: 'completed', result: null, finalText: text } });
const done = (status: 'completed' | 'needs_input' | 'blocked', summary: string, extra: Record<string, unknown> = {}): AgentEvent => ({
  type: 'completed',
  result: { status, summary, changed_files: [], verification_notes: '', open_questions: [], ...extra },
  finalText: '',
});

/**
 * 总控替身：按挂载的工具判断轮次类型。对话轮次（公司 MCP）提交招聘 + 立项提议；
 * 主管轮次（主管 MCP）按计划状态拆解或验收；员工问题一律答不了（交给老板）。
 */
let chatProposals = 0;
const chiefTurn = (): StubScript => ({
  steps: [
    {
      run: async (spec) => {
        await mcp(spec, async (c) => {
          const tools = new Set((await c.listTools()).tools.map((t) => t.name));
          if (tools.has('propose_hire')) {
            if (!/建个官网/.test(spec.prompt)) return;
            const n = ++chatProposals;
            const sfx = n === 1 ? '' : String(n);
            await call(c, 'propose_hire', { employee_id: `dev${sfx}`, name: n === 1 ? '小开' : `小开${n}`, role: 'developer', adapter: 'stub-dev', reason: '需要一名开发写官网' });
            await call(c, 'propose_project', {
              project_id: `site${sfx}`,
              name: '官网',
              verify_cmd: 'true',
              plan: { title: '官网首页', goal: '写一个 index.html' },
              reason: '你要做官网：先做首页',
            });
            return;
          }
          const plan = d.store.listPlans().find((p) => p.projectId === 'site');
          if (!plan) return;
          const tasks = d.store.listTasks(plan.id);
          if (plan.state === 'PLANNING' && tasks.length === 0) {
            await call(c, 'plan_propose', { summary: '一个任务', tasks: [{ key: 'home', title: '写首页', brief: '写 index.html', employee: 'dev' }] });
          }
          for (const t of tasks.filter((x) => x.state === 'REVIEWING' && x.ctx.reviewer === 'manager')) {
            const { head } = await call(c, 'task_diff', { task_id: t.id });
            await call(c, 'task_review_decision', { task_id: t.id, decision: 'approve', head });
          }
        });
      },
    },
    // 用量台账：总控 / 主管轮次带金额（模拟 Claude），员工不带（模拟 Codex / agy）
    { emit: { type: 'usage', inputTokens: 1000, outputTokens: 100, costUsd: 0.01 } },
    reply('收到。我已提交添加 Bot 和立项提议，等你在收件箱批准。'),
  ],
});

const devScripts: StubScript[] = [
  { steps: [{ emit: { type: 'usage', inputTokens: 20_000, outputTokens: 500 } }, {
    emit: done('needs_input', '需要澄清', {
      // 结构化提问：带选项 + 员工推荐的问题，加一个开放式问题（旧格式字符串）
      open_questions: [
        { question: '首页用什么主色？', options: [{ label: '蓝色', detail: '沉稳，和 Logo 一致' }, { label: '橙色', detail: '醒目' }], recommended: 0, why_recommended: '品牌色' },
        '页脚要放备案号吗？',
      ],
    }),
  }] },
  {
    steps: [
      // 注入员工的答复由服务端确定性生成
      { run: async (spec) => void assert.match(spec.prompt, /老板：问题 1：首页用什么主色？\n老板选择：蓝色（员工推荐）\n补充：深一点\n\n问题 2：页脚要放备案号吗？\n老板答复：要/) },
      { emit: { type: 'approval_required', request: { approvalId: 'p1', toolName: 'Bash', input: { command: 'npm publish' } } } },
      {
        awaitApproval: 'p1',
        onAllow: [{ emit: done('blocked', '第一次审批不应被允许') }],
        onDeny: [
          { emit: { type: 'approval_required', request: { approvalId: 'p2', toolName: 'Bash', input: { command: 'npm publish --dry-run' } } } },
          {
            awaitApproval: 'p2',
            onDeny: [{ emit: done('blocked', '第二次审批不应被拒绝') }],
            onAllow: [
              { run: async (spec) => void writeFileSync(path.join(spec.cwd, 'index.html'), '<h1 style="color:blue">官网</h1>\n') },
              { emit: done('completed', '首页写好了', { changed_files: ['index.html'], evidence: [{ claim: '首页', source: 'index.html:1' }] }) },
            ],
          },
        ],
      },
    ],
  },
];

const caps: AdapterCapabilities = { streamEvents: true, resume: true, structuredOutput: true, midTurnInput: false, approvalCallback: true, mcp: true, sandbox: false };

async function visible(text: string | RegExp, timeout = 15_000): Promise<void> {
  await page.getByText(text).first().waitFor({ state: 'visible', timeout });
}

/** 失败时把页面文本与截图留到 XKEEL_E2E_ARTIFACTS（默认系统临时目录）便于排查 */
async function dumpOnFailure(e: unknown): Promise<never> {
  if (page) {
    const dir = process.env.XKEEL_E2E_ARTIFACTS ?? path.join(tmpdir(), 'xkeel-e2e-artifacts');
    await page.screenshot({ path: path.join(dir, 'failure.png'), fullPage: true }).catch(() => undefined);
    const text = await page.locator('body').innerText().catch(() => '');
    console.error(`[e2e] 失败时页面 ${page.url()}：\n${text.slice(0, 3000)}\n[e2e] 浏览器错误：\n${consoleErrors.join('\n').slice(0, 3000)}\n[e2e] 截图：${path.join(dir, 'failure.png')}`);
  }
  throw e;
}

describe('Web 控制台（Chromium + 真实 Daemon）', () => {
  it('启用主控 Bot → 对话 → 提议 → 计划审批 → 问题升级与答复 → 高危审批 → 验收合并；加载 / 空 / 报错 / 重连', { timeout: 120_000 }, () => run().catch(dumpOnFailure));
});

async function run(): Promise<void> {
  {
    d = await startDaemon({
      dataDir: path.join(root, 'data'),
      port: 0,
      companyDir,
      webDir: WEB_DIST,
      watchConfig: false,
      tools: [{ key: 'stub-chief', probe: { installed: true, version: '1.0.0', loggedIn: true, capabilities: caps } }],
      adapters: new Map([
        ['stub-chief', new StubAdapter(Array.from({ length: 30 }, chiefTurn))],
        ['stub-dev', new StubAdapter(devScripts)],
      ]),
      limits: { managerDebounceMs: 10, maxManagerWakes: 30 },
    });
    const base = `http://127.0.0.1:${d.port}`;
    const ctx = await browser.newContext();
    page = await ctx.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => consoleErrors.push(e.stack ?? String(e)));

    // 未登录：只显示登录提示；响应带严格 CSP
    const first = await page.goto(base);
    assert.match(first?.headers()['content-security-policy'] ?? '', /script-src 'self'/);
    const hint = page.getByTestId('login-hint');
    await hint.getByText('还没有登录').waitFor();
    assert.equal(await hint.getByRole('link').count(), 0);
    if (process.env.XKEEL_E2E_SHOTS) await page.screenshot({ path: path.join(process.env.XKEEL_E2E_SHOTS, 'login-hint.png') });
    // localhost 与 127.0.0.1 的登录不通用：给出可点的正确地址
    await page.goto(base.replace('127.0.0.1', 'localhost'));
    assert.equal(await hint.getByRole('link').getAttribute('href'), `${base}/`);

    assert.equal(await hint.getByRole('button', { name: '我已登录，刷新' }).count(), 1);
    // 登录 → 直接进首个 Bot 的对话；本流程要拆解计划，先在团队页启用主控 Bot
    await page.goto(d.loginUrl);
    await visible(/还没有对话：可以直接让/);

    // 在其他浏览器登录：设置里复制链接，换一个全新的浏览器环境打开即已登录；剪贴板不可用时显示链接
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
    await page.keyboard.press('ControlOrMeta+,');
    const loginLink = page.getByTestId('settings-login-link');
    await loginLink.getByRole('button', { name: '复制登录链接' }).click();
    await loginLink.getByText('已复制').waitFor();
    assert.equal(await loginLink.getByLabel('登录链接').count(), 0, '复制成功时不把链接显示在页面上');
    if (process.env.XKEEL_E2E_SHOTS) await page.screenshot({ path: path.join(process.env.XKEEL_E2E_SHOTS, 'login-link.png') });
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const otherCtx = await browser.newContext();
    const other = await otherCtx.newPage();
    await other.goto(copied);
    await other.getByText(/还没有对话：可以直接让/).waitFor();
    await otherCtx.close();
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
    });
    await loginLink.getByRole('button', { name: '复制登录链接' }).click();
    assert.match(await loginLink.getByLabel('登录链接', { exact: true }).inputValue(), /\/auth\/login\?nonce=/);
    await page.getByTestId('settings-close-btn').click();
    await page.getByTestId('nav-team').click();
    await page.getByTestId('coordinator-toggle').click();
    await page.getByLabel('主控 Bot 使用的工具').selectOption('stub-chief');
    await page.getByTestId('coordinator-enable').click();
    await page.getByTestId('coordinator-toggle').filter({ hasText: '停用' }).waitFor();
    await page.getByTestId('bot-chief').click();

    // 空态
    await visible('还没有对话：告诉主控 Bot 你想做什么。');
    await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor();
    await page.getByTestId('inbox-count').click();
    await visible('没有需要你拍板的事。');
    // 还没有项目和任务：工作台只有两个开始入口，今日用量等有了任务再显示；用量页空态
    await page.getByTestId('nav-home').click();
    await page.getByTestId('home-start').waitFor();
    assert.equal(await page.getByTestId('home-usage-today').count(), 0);
    await page.getByTestId('open-settings').click();
    await page.getByTestId('settings-tab-concurrency').click();
    await visible('这个时间范围内还没有 Agent 轮次');
    await page.getByTestId('settings-close-btn').click();

    // 对话 → 总控提交两个提议（SSE 推送刷新对话）
    await page.getByTestId('bot-chief').click();
    await page.getByLabel('发给主控 Bot').fill('我想建个官网');
    await page.getByRole('button', { name: '发送' }).click();
    await visible('收到。我已提交添加 Bot 和立项提议，等你在收件箱批准。');
    // 侧栏收件箱计数随新提议实时刷新
    await page.getByTestId('inbox-count').filter({ hasText: /收件箱\s*2/ }).waitFor();
    await page.getByRole('button', { name: '去收件箱审批 →' }).first().click();

    // 收件箱：先批招聘，再批立项
    const hire = page.locator('[data-testid="inbox-proposal"][data-proposal-kind="hire"]');
    await hire.getByRole('button', { name: '批准' }).click();
    await hire.waitFor({ state: 'detached' });
    assert.ok(existsSync(path.join(companyDir, '.xkeel', 'employees', 'dev.yaml')), '批准添加 Bot 后写入 Bot 配置');
    const project = page.locator('[data-testid="inbox-proposal"][data-proposal-kind="project"]');
    await project.getByRole('button', { name: '批准' }).click();

    // Plan Gate：任务列表 + 批准
    const gate = page.getByTestId('inbox-plan_gate');
    await gate.getByText('写首页').waitFor({ timeout: 15_000 });
    await gate.getByRole('button', { name: '批准计划' }).click();

    // 员工提问 → 主管答不了 → 升级到老板 → 回答并存入知识库（全公司范围）
    const question = page.getByTestId('inbox-question');
    await question.getByText('首页用什么主色？').waitFor({ timeout: 15_000 });
    const form = question.getByTestId('question-form');
    // 选项按钮 + 员工推荐标记 + 推荐理由；没选择前不能提交
    const blue = form.getByRole('button', { name: /^蓝色/ });
    await blue.getByText('Bot 推荐').waitFor();
    await form.getByText('推荐理由：品牌色').waitFor();
    assert.equal(await form.getByRole('button', { name: '提交答复' }).isDisabled(), true, '没选择前不能提交');
    await blue.click();
    assert.equal(await blue.getAttribute('aria-pressed'), 'true');
    await form.getByLabel('问题 1 的补充说明').fill('深一点');
    // 「自己写」却没写内容时不能提交
    await form.getByRole('button', { name: '自己写…' }).click();
    await form.getByLabel('问题 1 的答复').waitFor();
    assert.equal(await form.getByRole('button', { name: '提交答复' }).isDisabled(), true);
    await blue.click();
    await form.getByLabel('问题 1 的补充说明').fill('深一点');
    // 开放式问题直接写
    await form.getByLabel('问题 2 的答复').fill('要');
    await form.getByText('已答 2 / 2').waitFor();
    await form.getByLabel('知识范围').selectOption('company');
    await form.getByRole('button', { name: '提交答复' }).click();
    await question.waitFor({ state: 'detached' });
    const kb = readdirSync(path.join(companyDir, 'knowledge')).filter((f) => f.endsWith('.md') && f !== 'README.md');
    assert.equal(kb.length, 2, '每个问题各沉淀一条知识');
    const entries = kb.map((f) => readFileSync(path.join(companyDir, 'knowledge', f), 'utf8')).join('\n=====\n');
    assert.match(entries, /question: 首页用什么主色？[\s\S]*1\. 蓝色：沉稳，和 Logo 一致（Bot 推荐）[\s\S]*用户选择：蓝色，与 Bot 推荐一致\n理由 \/ 补充：深一点/);
    assert.match(entries, /question: 页脚要放备案号吗？[\s\S]*用户答复：要/);
    assert.equal((entries.match(/scope: company/g) ?? []).length, 2);

    // 高危审批：先拒绝（附说明）再允许
    const approval = page.getByTestId('inbox-approval');
    await approval.getByText('npm publish').first().waitFor({ timeout: 15_000 });
    await approval.getByRole('button', { name: '拒绝' }).click();
    await approval.getByLabel('拒绝说明').fill('先别发布');
    await approval.getByRole('button', { name: '确认拒绝' }).click();
    await approval.getByText('npm publish --dry-run').waitFor({ timeout: 15_000 });
    await approval.getByRole('button', { name: '允许' }).click();

    // 主管验收后计划待老板确认合并（通过 Harbor MergeConfirmModal 核对合并预览并确认本地合并）
    const acceptance = page.getByTestId('inbox-acceptance');
    await acceptance.getByTestId('inbox-open-merge-btn').waitFor({ timeout: 20_000 });
    const planId = d.store.listPlans().find((p) => p.projectId === 'site')?.id as string;
    // 托管工作区干净且可快进：Daemon 直接快进（RFC §3.4 判定 23），不用老板去终端
    await acceptance.getByTestId('inbox-open-merge-btn').click();
    const mergeModal = page.getByTestId('merge-confirm-modal');
    await mergeModal.waitFor({ state: 'visible' });
    await mergeModal.getByTestId('merge-can-ff').waitFor();
    await mergeModal.getByTestId('merge-total-files').getByText('index.html').waitFor();
    await mergeModal.getByTestId('merge-confirm-submit').click();
    await mergeModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await acceptance.waitFor({ state: 'detached' });
    await visible('没有需要你拍板的事。');
    assert.equal(d.store.getPlan(planId)?.state, 'MERGED');
    const site = path.join(companyDir, 'workspaces', 'site');
    assert.match(readFileSync(path.join(site, 'index.html'), 'utf8'), /官网/, '合并进托管工作区');

    // 总控主聊天：主管统筹的任务有「已派出 → 汇报」卡片；汇报卡带 Daemon 实测的改动规模，可跳到任务详情
    await page.goto(`${base}/#/chat`);
    await page.locator('.msg-system', { hasText: '已派给 小开：「写首页」' }).waitFor({ timeout: 15_000 });
    const done = page.locator('.msg-system', { hasText: '小开 汇报「写首页」：已验收完成' }).getByTestId('dispatch-card');
    await done.getByTestId('diff-summary').filter({ hasText: /1 个文件 \+\d+ −0/ }).waitFor({ timeout: 15_000 });
    await done.getByRole('button', { name: '查看交付 ↗' }).click();
    await page.getByTestId('task-drawer').getByTestId('diff-files').locator('li', { hasText: 'index.html' }).waitFor();
    // 主管验收、已完成的任务：审阅页只读（看得到改动，没有批注按钮和操作栏）
    await page.getByTestId('task-drawer').getByTestId('open-review').click();
    const ro = page.getByTestId('review-page');
    await ro.getByTestId('review-readonly').filter({ hasText: '由主控 Bot 验收' }).waitFor();
    await ro.getByTestId('diff-table').waitFor();
    assert.equal(await ro.locator('.ln-btn').count(), 0);
    assert.equal(await ro.getByTestId('review-bar').count(), 0);

    // 用量：工作台今日合计随 SSE 刷新；金额只来自总控，员工工具不提供金额 → 注明不完整
    await page.getByTestId('nav-home').click();
    await page
      .getByTestId('home-usage-today')
      .filter({ hasText: /\d+\.\d 万 tokens[\s\S]*\$0\.\d\d（部分工具不提供金额）/ })
      .waitFor({ timeout: 15_000 });
    await page.getByTestId('home-usage-today').getByRole('button', { name: '查看用量台账' }).click();
    const table = page.getByTestId('usage-table');
    await table.getByRole('row', { name: /stub-dev.*2\.0 万.*不提供金额/ }).waitFor();
    await table.getByRole('row', { name: /stub-chief/ }).waitFor();
    await page.getByRole('button', { name: '按 Bot' }).click();
    await table.getByRole('row', { name: /小开/ }).waitFor();
    await page.getByRole('button', { name: '按项目' }).click();
    await table.getByRole('row', { name: /主控 Bot 对话（不属于项目）/ }).waitFor();
    await table.getByRole('button', { name: '官网' }).waitFor();
    const ledger = d.store.usageTotals({});
    await page.getByTestId('usage-totals').filter({ hasText: `合计 ${ledger.turns} 个轮次` }).waitFor();

    // 计划视图 → 任务抽屉：员工自述与 Daemon 实测分开展示，事件流可见
    await page.goto(`${base}/#/plan/${planId}`);
    await page.getByRole('heading', { name: /官网首页/ }).waitFor();
    const planUsage = d.store.usageTotals({ planId });
    assert.ok(planUsage.turns >= 3, '计划下至少有主控 Bot 拆解、Bot 两轮');
    await page.getByTestId('plan-usage').filter({ hasText: `本计划用量：${planUsage.turns} 个轮次` }).waitFor();
    await page.getByTestId('plan-tasks').getByText('写首页').click();
    const drawer = page.getByTestId('task-drawer');
    await drawer.getByText('Bot 自述（未经核实）').waitFor();
    await drawer.getByText('首页写好了', { exact: true }).waitFor();
    await drawer.getByText('实际改动').waitFor();
    // 拒绝说明作为拒绝理由回给员工（不记为老板指示）；事件流里能看到这次拒绝
    await drawer.getByText(/APPROVAL_PENDING → RUNNING（APPROVAL_DENIED）/).waitFor();
    assert.equal(d.store.listEvents(0).some((e) => e.type === 'task.transition' && JSON.stringify(e.payload).includes('APPROVAL_DENIED')), true);
    // 员工写的 HTML 只按文本展示（style 属性不会生效 / 不会插入元素）
    assert.equal(await page.locator('h1[style]').count(), 0);

    // 报错态：不存在的计划显示服务端原因
    await page.goto(`${base}/#/plan/00000000-0000-4000-8000-000000000000`);
    await visible(/计划加载失败：.*不存在|计划加载失败/);

    // 加载态：真实接口延迟返回
    await page.route('**/api/inbox', async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    // 同一文档内改 hash 不会重新加载页面：显式刷新，缓存清空后才能看到加载态
    await page.goto(`${base}/#/inbox`);
    await page.reload();
    await visible('正在加载收件箱…');
    await visible('没有需要你拍板的事。');
    await page.unroute('**/api/inbox');

    // 已处理提议的 409 原因 + SSE 断线锁写与重连自动刷新
    await page.goto(`${base}/#/chat`);
    await page.getByLabel('发给主控 Bot').fill('再建个官网');
    await page.getByRole('button', { name: '发送' }).click();
    for (let i = 0; i < 100 && d.store.listProposals('pending').length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(d.store.listProposals('pending').length, 2);
    await page.getByTestId('inbox-count').click();
    const stale = page.locator('[data-testid="inbox-proposal"][data-proposal-kind="hire"]');
    await stale.waitFor();
    const staleId = d.store.listProposals('pending').find((p) => p.kind === 'hire')?.id as string;
    // 在别处已处理后，挂起 /api/inbox 刷新以保留当前旧卡片，验证点击批准时如实展示真实 409 原因
    let releaseInbox = (): void => undefined;
    const inboxGate = new Promise<void>((resolve) => {
      releaseInbox = resolve;
    });
    const holdInbox = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
      await inboxGate;
      await route.continue().catch(() => undefined);
    };
    await page.route('**/api/inbox', holdInbox);
    await d.chief.proposalDesk.decide(staleId, { decision: 'reject', note: '别处已处理' });
    await stale.getByRole('button', { name: '批准' }).click();
    await stale.getByRole('alert').waitFor();
    assert.match((await stale.getByRole('alert').textContent()) ?? '', /已|处理|pending|状态/);
    await page.unroute('**/api/inbox', holdInbox);
    releaseInbox();

    // SSE 断线：顶部显示断线横幅且锁定所有写按钮；重连恢复后自动拉取最新数据并解锁
    await page.route('**/api/events*', (route) => route.abort());
    await page.goto(`${base}/#/inbox`);
    await page.reload();
    await page.getByTestId('sse-status').filter({ hasText: '正在重连' }).waitFor({ timeout: 15_000 });
    await page.getByTestId('disconnect-banner').waitFor({ timeout: 15_000 });
    const remainingProposal = page.locator('[data-testid="inbox-proposal"][data-proposal-kind="project"]');
    await remainingProposal.waitFor();
    assert.equal(await remainingProposal.getByRole('button', { name: '批准' }).isDisabled(), true, 'SSE 断线时必须锁定所有写操作');
    const projPropId = d.store.listProposals('pending').find((p) => p.kind === 'project')?.id as string;
    await d.chief.proposalDesk.decide(projPropId, { decision: 'reject', note: '断线期间别处已处理' });
    await page.unroute('**/api/events*');
    await page.getByTestId('sse-status').filter({ hasText: '实时' }).waitFor({ timeout: 20_000 });
    await page.getByTestId('disconnect-banner').waitFor({ state: 'detached', timeout: 15_000 });
    await remainingProposal.waitFor({ state: 'detached', timeout: 15_000 });

    assert.deepEqual(
      consoleErrors.filter((e) => !/Failed to load resource|ERR_FAILED|net::/.test(e)),
      [],
      '页面无脚本错误（不含主动制造的网络失败）',
    );
    await ctx.close();
  }
}
