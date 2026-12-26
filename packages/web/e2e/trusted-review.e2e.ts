/**
 * 越界处理、独立审查与项目设置（规格 20261226-trusted-handoff-review）：真实 Daemon + 真实 Git + Chromium，工具用替身（零 Token）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium, type Browser } from '@playwright/test';
import { StubAdapter, type StubScript } from '@xkeel/core';

import { startDaemon } from '../../daemon/src/index.ts';
import { makeCompany } from '../../daemon/test/helpers.ts';

const SHOTS = process.env.XKEEL_E2E_SHOTS ?? null;
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-web-trusted-'));
const closers: Array<() => Promise<void>> = [];
let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(async () => {
  for (const c of closers.reverse()) await c();
  await browser?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const done = { emit: { type: 'completed', finalText: '', result: { status: 'completed', summary: '写好了', changed_files: [], verification_notes: '', open_questions: [], evidence: [{ claim: '写好了', source: 'git status' }] } } } as const;
const writes = (files: Record<string, string>): StubScript => ({
  steps: [{ run: async (s) => Object.entries(files).forEach(([f, text]) => writeFileSync(path.join(s.cwd, f), text)) }, done],
});
const reviews = (findings: unknown[]): StubScript => ({
  steps: [
    {
      run: async (s) => {
        const server = s.mcpServers?.[0];
        assert.ok(server);
        const client = new Client({ name: 'stub', version: '0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
        const r = await client.callTool({ name: 'review_submit', arguments: { findings } });
        assert.notEqual(r.isError, true, JSON.stringify(r.content));
        await client.close();
      },
    },
    done,
  ],
});

async function boot(name: string, dev: StubScript[], rev: StubScript[] = []) {
  const dir = path.join(root, name);
  mkdirSync(dir);
  const { companyDir, repo } = makeCompany(dir, { employees: [{ id: 'dev', adapter: 'stub-dev' }, { id: 'rev', adapter: 'stub-rev' }] });
  const devAdapter = new StubAdapter(dev);
  const d = await startDaemon({
    dataDir: path.join(dir, 'data'),
    companyDir,
    port: 0,
    webDir: fileURLToPath(new URL('../dist', import.meta.url)),
    watchConfig: false,
    adapters: new Map([['stub-mgr', new StubAdapter([])], ['stub-dev', devAdapter], ['stub-rev', new StubAdapter(rev)]]),
    limits: { managerDebounceMs: 60_000 },
  });
  closers.push(() => d.close());
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  closers.push(() => ctx.close());
  const page = await ctx.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(d.loginUrl);
  const base = `http://127.0.0.1:${d.port}`;
  const until = async (what: string, ok: () => boolean) => {
    for (const end = Date.now() + 15_000; !ok(); await new Promise((r) => setTimeout(r, 30))) if (Date.now() > end) throw new Error(`等待超时：${what}`);
  };
  return {
    d,
    repo,
    companyDir,
    page,
    base,
    errors,
    until,
    prompt: (i: number) => devAdapter.startedTurns[i]?.prompt ?? '',
    /** 绕过 Daemon 直接在任务分支上提交，模拟页面打开之后交付又变了 */
    late: (id: string, file: string) => {
      const cwd = d.store.getTask(id)?.worktreePath as string;
      writeFileSync(path.join(cwd, file), 'late\n');
      for (const args of [['add', file], ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-qm', 'late']]) execFileSync('git', args, { cwd });
    },
    deliver: async (ownedPaths?: string[]) => {
      const r = await page.request.post(`${base}/api/direct-dispatch`, { headers: { origin: base }, data: { projectId: 'demo', title: '任务', brief: '写文件', employeeId: 'dev', ...(ownedPaths ? { ownedPaths } : {}) } });
      assert.ok(r.ok(), await r.text());
      const id = ((await r.json()) as { task: { id: string } }).task.id;
      await until('待验收', () => d.store.getTask(id)?.state === 'REVIEWING');
      return id;
    },
    review: async (id: string) => {
      await page.goto(`${base}/#/review/${id}`);
      await page.getByTestId('diff-table').first().waitFor();
    },
    shot: async (n: string) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, `trusted-${n}.png`), fullPage: true });
    },
  };
}

it('AC-13 / AC-14：越界文件没允许就合并不了；允许后可以合并', { timeout: 60_000 }, async () => {
  const both = writes({ 'a.md': '甲\n', 'b.md': '乙\n' });
  const w = await boot('scope', [both, both]);
  const id = await w.deliver(['a.md']);
  const { page } = w;
  await w.review(id);
  await page.getByTestId('scope-status').getByText('1 个文件超出范围').waitFor();
  assert.deepEqual(await page.getByTestId('scope-file').allTextContents(), ['b.md']);
  assert.equal(await page.getByTestId('out-of-scope-badge').count(), 1, '文件列表只标出 b.md');
  assert.equal(await page.getByTestId('evidence-review').count(), 0, '没开启审查就不显示');
  await w.shot('outside');

  const merge = page.getByRole('button', { name: '验收并合并到 main' });
  assert.equal(await merge.isDisabled(), true);
  await page.getByTestId('scope-blocked-note').waitFor();

  // 打开之后交付又变了：不能直接允许，刷新出新的文件后再决定
  w.late(id, 'late.md');
  await page.getByTestId('scope-allow').click();
  await page.getByTestId('scope-status').getByText('2 个文件超出范围').waitFor();
  assert.deepEqual(await page.getByTestId('scope-file').allTextContents(), ['b.md', 'late.md']);
  await page.getByTestId('evidence-scope').getByText(/又变了/).waitFor();
  await page.getByTestId('scope-allow').click();
  await page.getByTestId('scope-status').getByText('已允许 2 个超出范围的文件').waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-testid="out-of-scope-badge"]'));
  await merge.click();
  await page.getByTestId('review-flash').getByText('已合并到 main').waitFor();
  assert.equal(readFileSync(path.join(w.repo, 'b.md'), 'utf8'), '乙\n');
  assert.deepEqual(w.errors, []);
});

it('AC-12 / AC-16：退回说明会交给 Bot；没限定范围时显示中性状态', { timeout: 60_000 }, async () => {
  const both = writes({ 'a.md': '甲\n', 'b.md': '乙\n' });
  const w = await boot('return', [both, both, writes({ 'a.md': '改\n' }), writes({ 'c.md': '丙\n' })]);
  const { page } = w;
  const id = await w.deliver(['a.md']);
  await w.review(id);
  await page.getByLabel('退回说明').fill('别动 b.md');
  await page.getByTestId('scope-return').click();
  await w.until('改完重新交付', () => w.prompt(2) !== '' && w.d.store.getTask(id)?.state === 'REVIEWING');
  assert.match(w.prompt(2), /别动 b\.md/);
  assert.equal(w.d.store.getTask(id)?.ctx.reworkCount, 2);
  const free = await w.deliver();
  await w.review(free);
  await page.getByTestId('scope-status').getByText('未限定范围').waitFor();
  assert.match((await page.getByTestId('scope-status').getAttribute('class')) ?? '', /tone-dim/);
  assert.deepEqual(w.errors, []);
});

it('AC-7 ~ AC-10：在项目设置里开启审查；验收页显示谁审的、为什么审、哪里要修', { timeout: 60_000 }, async () => {
  const bug = { severity: 'blocking', path: 'a.md', line: 1, message: '标题写错了', failure: '读者会看错' };
  const w = await boot('review', [writes({ 'a.md': '甲\n' }), writes({ 'a.md': '甲甲\n' })], [reviews([bug]), reviews([bug, { severity: 'advice', message: '可以更短' }])]);
  const { page } = w;
  const yaml = () => readFileSync(path.join(w.companyDir, '.xkeel/projects/demo.yaml'), 'utf8');
  await page.goto(`${w.base}/#/project/demo?tab=settings`);
  const pick = page.getByTestId('project-settings-reviewer');
  assert.equal(await pick.inputValue(), '', '默认关闭');
  await pick.selectOption('rev');
  await page.getByTestId('project-settings-review-note').getByText(/代码会交给.*增加用量/).waitFor();
  await w.shot('settings');
  await page.getByTestId('project-settings-save').click();
  await page.getByTestId('project-settings-saved').waitFor();
  assert.match(yaml(), /review:\n\s+by:\n\s+- rev\n\s+when: risk/);

  const id = await w.deliver();
  await w.review(id);
  const card = page.getByTestId('evidence-review');
  await card.getByTestId('review-status').getByText('1 个必须修的问题').waitFor();
  await card.getByText(/由 员工 rev.*第 2 次/).waitFor();
  await card.getByText(/审查原因：.*没有配置测试/).waitFor();
  assert.match(await card.getByTestId('review-finding').first().innerText(), /必须修[\s\S]*a\.md:1[\s\S]*标题写错了[\s\S]*会出什么错：读者会看错/);
  assert.equal(await card.getByTestId('review-finding').count(), 2);
  await w.shot('findings');

  // 任务弹窗：同一张卡片有样式；没限定范围的任务也能看出审查的是旧版本
  w.late(id, 'late.md');
  await page.goto(`${w.base}/#/home?task=${id}`);
  await page.reload();
  const modal = page.getByTestId('task-modal').getByTestId('evidence-review');
  await modal.getByText(/审查的是旧版本/).waitFor();
  assert.equal(await modal.evaluate((el) => getComputedStyle(el).borderTopWidth), '1px');
  assert.equal(await modal.getByTestId('review-finding').first().evaluate((el) => getComputedStyle(el).whiteSpace), 'pre-wrap');
  await w.shot('modal');

  await page.goto(`${w.base}/#/project/demo?tab=settings`);
  await page.getByTestId('project-settings-reviewer').selectOption('');
  await page.getByTestId('project-settings-save').click();
  await page.getByTestId('project-settings-saved').waitFor();
  assert.doesNotMatch(yaml(), /review:/);
  assert.deepEqual(w.errors, []);
});
