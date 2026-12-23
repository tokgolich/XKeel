/**
 * 真实工具 + 真实浏览器验收（会消耗额度，默认跳过）：XKEEL_LIVE_WEB=claude npm run e2e
 * 公司模型设计 §11 第 1~3 步，全部操作通过控制台点击完成：
 * 向导建公司（任命真实总控）→ 对话提需求 → 收件箱批准招聘与立项 → Plan Gate → 员工在隔离 Worktree 中完成
 * → 主管验收 → 老板确认合并 → 托管工作区里的文件真实可运行。
 *
 * 为控制消耗与风险：用托管工作区里的一个小代码任务（不关联 XKeel 仓库本身）；高危审批一律拒绝；
 * 计划失败 / 卡住立即停止；折算费用超过 XKEEL_LIVE_BUDGET_USD（默认 2）或 20 分钟即停止。
 * XKEEL_LIVE_HEADED=1 时弹出可见的浏览器窗口。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

import { detectAdapters } from '../../daemon/src/adapters/registry.ts';
import { startDaemon } from '../../daemon/src/index.ts';

const key = process.env.XKEEL_LIVE_WEB ?? '';
const WEB_DIST = fileURLToPath(new URL('../dist', import.meta.url));

describe('真实工具 + 真实浏览器（XKEEL_LIVE_WEB）', () => {
  it(`${key || '未指定'}：启用协调 Agent → 对话 → 提议 → 计划审批 → Bot 执行 → 协调 Agent 验收 → 确认合并`, { skip: !key && '未设置 XKEEL_LIVE_WEB', timeout: 25 * 60_000 }, async () => {
    assert.ok(existsSync(path.join(WEB_DIST, 'index.html')), '先运行 npm run build');
    const budget = Number(process.env.XKEEL_LIVE_BUDGET_USD ?? '2');
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-live-web-'));
    const dataDir = path.join(root, 'data');
    const companyDir = path.join(root, 'company');
    const shots = process.env.XKEEL_E2E_ARTIFACTS ?? path.join(root, 'shots');
    mkdirSync(shots, { recursive: true });
    const { adapters, tools } = await detectAdapters({ approvalWaitMs: 5 * 60_000, only: [key], osSandbox: { protectDirs: [dataDir] } });
    assert.ok(adapters.get(key), `${key} 不可用：${JSON.stringify(tools.map((t) => ({ key: t.key, installed: t.probe.installed, loggedIn: t.probe.loggedIn })))}`);
    const d = await startDaemon({ dataDir, port: 0, companyDir, webDir: WEB_DIST, watchConfig: false, adapters, tools, limits: { managerDebounceMs: 10 } });
    const browser = await chromium.launch({ headless: !process.env.XKEEL_LIVE_HEADED, slowMo: process.env.XKEEL_LIVE_HEADED ? 150 : 0 });
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    const log = (s: string) => console.log(`[live:web] ${s}`);
    const cost = () =>
      d.store
        .listEvents(0, 100_000)
        .filter((e) => e.type === 'agent.usage')
        .reduce((a, e) => a + (((e.payload as { costUsd?: number }).costUsd ?? 0) as number), 0);
    // 诊断：记录写请求的方法 / 路径 / 状态（不记 Cookie 与请求头）以及页面脚本错误
    page.on('response', (r) => {
      const u = new URL(r.url());
      if (r.request().method() !== 'GET' && u.pathname.startsWith('/api/')) log(`HTTP ${r.request().method()} ${u.pathname} → ${r.status()}`);
    });
    page.on('requestfailed', (r) => log(`请求失败 ${r.method()} ${new URL(r.url()).pathname}：${r.failure()?.errorText ?? ''}`));
    page.on('pageerror', (e) => log(`页面脚本错误：${e.stack ?? String(e)}`));
    let shot = 0;
    const snap = async (name: string) => page.screenshot({ path: path.join(shots, `${String(++shot).padStart(2, '0')}-${name}.png`) });
    const started = Date.now();
    const guard = () => {
      if (cost() > budget) throw new Error(`折算费用 $${cost().toFixed(3)} 超过预算 $${budget}，停止`);
      if (Date.now() - started > 20 * 60_000) throw new Error('超过 20 分钟，停止');
    };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    try {
      // 1) 首次打开直接进 Bot 对话，再启用协调 Agent（登录链接只在进程内使用，不打印）
      await page.goto(d.loginUrl);
      await page.getByText('还没有对话').waitFor({ timeout: 30_000 });
      await snap('first-chat');
      await page.getByTestId('nav-team').click();
      await page.getByTestId('coordinator-toggle').click();
      await page.getByLabel('协调 Agent 使用的工具').selectOption(key);
      await page.getByTestId('coordinator-enable').click();
      await page.getByTestId('coordinator-toggle').filter({ hasText: '停用' }).waitFor({ timeout: 30_000 });
      await page.getByTestId('bot-chief').click();
      await page.getByText('还没有对话').waitFor({ timeout: 30_000 });
      log('协调 Agent 已启用，进入对话');

      // 2) 对话：提需求，最多追问 2 次，直到收件箱里有招聘 + 立项两个提议
      const asks = [
        `我想做个很小的项目：在新的托管工作区里写一个 Node 脚本 hello.mjs，运行 node hello.mjs 输出一行 "Hello XKeel"。需要招一名开发工程师（岗位 developer，工具 ${key}，Bot id 用 dev1）。项目 id 用 hello，验证命令 node hello.mjs。请直接提交添加 Bot 的提议和立项提议（立项时附带第一个计划），不用再问我。`,
        '信息已经够了，请按你的理解直接提交添加 Bot 和立项两个提议。',
        '请现在就提交，两个提议都要。',
      ];
      for (const text of asks) {
        await page.getByLabel('发给协调 Agent').fill(text);
        await page.getByRole('button', { name: '发送' }).click();
        await page.getByTestId('chief-busy').waitFor({ timeout: 30_000 }).catch(() => undefined);
        await page.getByTestId('chief-busy').waitFor({ state: 'detached', timeout: 8 * 60_000 });
        guard();
        const pending = d.store.listProposals('pending');
        if (pending.some((p) => p.kind === 'hire') && pending.some((p) => p.kind === 'project')) break;
      }
      await snap('chat');
      const pending = d.store.listProposals('pending');
      assert.ok(pending.some((p) => p.kind === 'hire') && pending.some((p) => p.kind === 'project'), `协调 Agent 没有提交两个提议：${JSON.stringify(pending.map((p) => p.kind))}`);
      log(`协调 Agent 提交了 ${pending.length} 个提议，折算 $${cost().toFixed(3)}`);

      // 3) 收件箱：先批招聘，再批立项
      await page.getByTestId('inbox-count').click();
      await snap('inbox-proposals');
      // 按提议类型属性定位：总控写的说明里可能提到“招聘提议”等字样，不能按文本匹配
      for (const [kind, label] of [['hire', '添加 Bot 的提议'], ['project', '立项提议']] as const) {
        const card = page.locator(`[data-testid="inbox-proposal"][data-proposal-kind="${kind}"]`).first();
        await card.getByRole('button', { name: '批准' }).click();
        await card.waitFor({ state: 'detached', timeout: 30_000 });
        log(`已批准${label}`);
      }
      assert.ok(readdirSync(path.join(companyDir, '.xkeel', 'employees')).length >= 2, 'employees/ 中出现新 Bot');
      assert.match(execFileSync('git', ['log', '--format=%s'], { cwd: companyDir, encoding: 'utf8' }), /添加 Bot/, '工作区仓库有添加 Bot 提交');

      // 4) 自动驾驶：按收件箱出现的事项在页面上处理，直到计划合并
      const plan = () => d.store.listPlans().find((p) => p.projectId === 'hello') ?? d.store.listPlans().at(-1);
      let answered = 0;
      let denied = 0;
      for (;;) {
        guard();
        const p = plan();
        if (p?.state === 'MERGED') break;
        if (p && ['FAILED', 'CANCELLED'].includes(p.state)) throw new Error(`计划进入 ${p.state}`);
        const bad = p ? d.store.listTasks(p.id).find((t) => ['FAILED', 'BLOCKED', 'TIMED_OUT', 'MERGE_CONFLICT', 'STALE', 'INTERRUPTED'].includes(t.state)) : undefined;
        if (bad) throw new Error(`任务「${bad.title}」进入 ${bad.state}：${JSON.stringify(bad.result)}`);

        const gate = page.getByTestId('inbox-plan_gate').first();
        const question = page.getByTestId('inbox-question').first();
        const approval = page.getByTestId('inbox-approval').first();
        const acceptance = page.getByTestId('inbox-acceptance').first();
        if (await gate.isVisible()) {
          await gate.getByTestId('plan-tasks').waitFor();
          await snap('plan-gate');
          await gate.getByRole('button', { name: '批准计划' }).click();
          await gate.waitFor({ state: 'detached', timeout: 30_000 });
          log(`已批准计划：${d.store.listTasks((plan() as { id: string }).id).map((t) => `${t.title}→${t.employeeId}`).join('；')}`);
        } else if (await question.isVisible()) {
          if (++answered > 3) throw new Error('问题超过 3 个，停止');
          log(`Bot / 协调 Agent 提问：${(await question.innerText()).slice(0, 300).replaceAll('\n', ' ')}`);
          await snap('question');
          await question.getByRole('button', { name: /^回答|^答复协调 Agent/ }).first().click();
          await question.getByRole('textbox').first().fill('按你的理解做最简单的实现即可，不需要额外依赖。');
          await question.getByRole('button', { name: /^确认/ }).click();
          await question.waitFor({ state: 'detached', timeout: 30_000 }).catch(() => undefined);
        } else if (await approval.isVisible()) {
          if (++denied > 3) throw new Error('高危审批超过 3 次，停止');
          log(`高危审批（试跑一律拒绝）：${(await approval.innerText()).slice(0, 300).replaceAll('\n', ' ')}`);
          await snap('approval');
          await approval.getByRole('button', { name: '拒绝' }).click();
          await approval.getByLabel('拒绝说明').fill('试跑中不允许该操作，请换一种不需要它的方式完成。');
          await approval.getByRole('button', { name: '确认拒绝' }).click();
          await approval.waitFor({ state: 'detached', timeout: 30_000 }).catch(() => undefined);
        } else if (await acceptance.isVisible()) {
          await snap('acceptance');
          await acceptance.getByRole('button', { name: '确认合并' }).click();
          await page.getByText('没有需要你拍板的事。').waitFor({ timeout: 30_000 });
          log('你已确认合并');
        } else {
          await sleep(2000);
        }
      }

      // 5) 结果核对：托管工作区里的脚本真实可运行
      const p = plan() as { id: string; projectId: string };
      const ws = path.join(companyDir, 'workspaces', p.projectId);
      const out = execFileSync('node', ['hello.mjs'], { cwd: ws, encoding: 'utf8' });
      assert.match(out, /Hello XKeel/);
      log(`node hello.mjs 输出：${out.trim()}`);
      await page.goto(`http://127.0.0.1:${d.port}/#/plan/${p.id}`);
      const first = d.store.listTasks(p.id)[0];
      if (first) await page.goto(`http://127.0.0.1:${d.port}/#/plan/${p.id}?task=${first.id}`);
      await page.getByTestId('task-drawer').waitFor();
      await snap('task-drawer');

      const events = d.store.listEvents(0, 100_000);
      const usage = events.filter((e) => e.type === 'agent.usage').map((e) => e.payload as { inputTokens: number; outputTokens: number; costUsd?: number });
      const sum = usage.reduce((a, u) => ({ i: a.i + u.inputTokens, o: a.o + u.outputTokens }), { i: 0, o: 0 });
      log(
        `完成：${Math.round((Date.now() - started) / 1000)} 秒；协调 Agent 轮次 ${events.filter((e) => e.type === 'chief.turn_started').length}，协调 Agent 轮次 ${events.filter((e) => e.type === 'plan.manager_turn_started').length}，Bot 轮次 ${events.filter((e) => e.type === 'task.turn_started').length}；` +
          `用量 输入 ${sum.i} / 输出 ${sum.o} Token；折算 $${cost().toFixed(4)}；回答 ${answered} 个问题，拒绝 ${denied} 次审批；` +
          `被拒工具 ${JSON.stringify(events.filter((e) => /tool_denied/.test(e.type)).map((e) => (e.payload as { toolName?: string }).toolName))}`,
      );
      for (const m of d.store.listThreadMessages(d.chief.chiefThread()?.id ?? '', 0)) log(`对话 ${m.role}：${m.content.slice(0, 300).replaceAll('\n', ' ')}`);
      log(`截图目录：${shots}`);
    } catch (e) {
      await snap('failure').catch(() => undefined);
      log(`失败：${e instanceof Error ? e.message : String(e)}`);
      log(`失败时折算 $${cost().toFixed(4)}；截图目录：${shots}`);
      log(`页面：${(await page.locator('body').innerText().catch(() => '')).slice(0, 2000)}`);
      throw e;
    } finally {
      await browser.close();
      await d.close();
      await Promise.all([...adapters.values()].map((a) => a.close()));
      if (!process.env.XKEEL_E2E_ARTIFACTS) rmSync(root, { recursive: true, force: true });
    }
  });
});
