/**
 * 首次启动（规格 20261223-bot-first-workspace AC-1 ~ AC-4）：自动准备工作区与首个 Bot、没有工具也能进、
 * 目录冲突绝不动用户文件、失败与并发不留半成品。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { StubAdapter, type AdapterCapabilities, type AgentRuntimeAdapter } from '@xkeel/core';

import type { DetectedTool } from '../src/adapters/registry.ts';
import { pickFirstBot } from '../src/adapters/tool-catalog.ts';
import { ConfigError } from '../src/config/company-config.ts';
import { createWorkspace, WorkspaceInitError } from '../src/config/company-repo.ts';
import { startDaemon, type DaemonOptions, type RunningDaemon } from '../src/index.ts';
import { git } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-first-run-'));
const running: RunningDaemon[] = [];
let n = 0;
after(async () => {
  for (const d of running) await d.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

const caps = (mcp: boolean): AdapterCapabilities => ({ streamEvents: true, resume: true, structuredOutput: true, midTurnInput: false, approvalCallback: true, mcp, sandbox: true });
const tool = (key: string, o: { installed?: boolean; loggedIn?: boolean; mcp?: boolean } = {}): DetectedTool => ({
  key,
  probe: { installed: o.installed ?? true, version: '9.9.9', loggedIn: o.loggedIn ?? true, capabilities: caps(o.mcp ?? true) },
});
const adaptersOf = (...keys: string[]) => new Map<string, AgentRuntimeAdapter>(keys.map((k) => [k, new StubAdapter([])]));

function sandbox() {
  const base = path.join(root, `case-${n++}`);
  mkdirSync(base);
  return { base, dataDir: path.join(base, 'data'), companyDir: path.join(base, 'home', 'company') };
}

async function start(o: DaemonOptions) {
  const d = await startDaemon({ port: 0, watchConfig: false, webDir: null, ...o });
  running.push(d);
  const base = `http://127.0.0.1:${d.port}`;
  const res = await fetch(d.loginUrl, { redirect: 'manual' });
  assert.equal(res.status, 303);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] as string;
  const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = { cookie, origin: base }) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, json: r.headers.get('content-type')?.includes('json') ? ((await r.json()) as any) : null };
  };
  return { d, base, cookie, call };
}

const stop = async (d: RunningDaemon) => {
  running.splice(running.indexOf(d), 1);
  await d.close();
};

const snapshotOf = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath, e.name))
      .sort()
      .map((f) => [path.relative(dir, f), readFileSync(f, 'base64')]),
  );

describe('AC-1 首次打开', () => {
  it('首个 Bot 的工具顺序：Claude → Codex → Antigravity → 其余可用工具', () => {
    assert.equal(pickFirstBot(['kimi', 'agy', 'codex', 'claude'])?.adapter, 'claude');
    assert.equal(pickFirstBot(['kimi', 'agy', 'codex'])?.adapter, 'codex');
    assert.equal(pickFirstBot(['kimi', 'agy'])?.adapter, 'agy');
    assert.equal(pickFirstBot(['qwen', 'kimi'])?.adapter, 'qwen');
    assert.equal(pickFirstBot([]), null);
  });

  it('没有工作区 → 自动准备好并直接进入正常模式；只有一个普通 Bot，没有协调 Agent；重启后沿用', async () => {
    const s = sandbox();
    // claude 未登录、nomcp 不支持 MCP：都要跳过
    const tools = [tool('claude', { loggedIn: false }), tool('nomcp', { mcp: false }), tool('agy'), tool('codex')];
    const { d, call } = await start({ ...s, tools, adapters: adaptersOf('codex', 'agy', 'nomcp') });
    assert.equal(d.mode, 'running');
    const snap = d.config.snapshot;
    assert.equal(snap.company.name, '我的工作区');
    assert.equal(snap.company.chief, undefined);
    assert.equal(snap.roles.has('chief'), false);
    assert.deepEqual([...snap.employees.values()].map((e) => [e.id, e.name, e.role, e.adapter]), [['codex', 'Codex', 'assistant', 'codex']]);
    assert.deepEqual(snap.roles.get('assistant')?.permissions, []);
    assert.equal(git(s.companyDir, 'log', '--format=%s'), '初始化工作区');
    assert.equal(git(s.companyDir, 'status', '--porcelain'), '');
    assert.deepEqual(readdirSync(path.dirname(s.companyDir)), ['company'], '不留临时目录');

    const setup = await call('GET', '/api/setup');
    assert.deepEqual([setup.json.mode, setup.json.initialized], ['running', true]);
    const thread = d.chief.primaryThread('codex').id;
    const sent = await call('POST', `/api/threads/${thread}/messages`, { text: '你好' });
    assert.ok(sent.status < 300, JSON.stringify(sent));
    assert.equal(readFileSync(path.join(s.dataDir, 'company-dir'), 'utf8'), s.companyDir);

    await stop(d);
    const again = await start({ ...s, tools: [tool('claude'), tool('codex')], adapters: adaptersOf('claude', 'codex') });
    assert.equal(again.d.initialized, false);
    assert.deepEqual([...again.d.config.snapshot.employees.keys()], ['codex'], '重启后不会再多建 Bot');
  });
});

describe('AC-2 没有可用工具', () => {
  it('仍能进入并看到安装 / 登录方法；装好后「重新检测」无需重启即可得到首个 Bot', async () => {
    const s = sandbox();
    let detected = { adapters: adaptersOf(), tools: [tool('claude', { installed: false, loggedIn: false }), tool('codex', { loggedIn: false })] };
    let probes = 0;
    const adapters = adaptersOf();
    const { d, base, call } = await start({
      ...s,
      tools: detected.tools,
      adapters,
      redetect: async () => {
        probes++;
        await new Promise((r) => setTimeout(r, 20));
        return detected;
      },
    });
    assert.equal(d.mode, 'running');
    assert.equal(d.config.snapshot.employees.size, 0);
    const tools = (await call('GET', '/api/tools')).json.tools;
    assert.deepEqual(tools.map((t: any) => [t.key, t.installed, t.loggedIn, t.available]), [['claude', false, false, false], ['codex', true, false, false]]);
    assert.ok(tools[0].hint.install && tools[1].hint.login);

    assert.equal((await call('POST', '/api/tools/redetect', {}, { origin: base })).status, 401);
    assert.equal((await call('POST', '/api/tools/redetect', {}, { authorization: `Bearer ${readFileSync(d.readKeyFile, 'utf8').trim()}`, origin: base })).status, 403, '只读密钥不能触发');
    const none = await call('POST', '/api/tools/redetect', {});
    assert.deepEqual([none.status, none.json.added, none.json.createdBotId], [200, [], null]);

    detected = { adapters: adaptersOf('claude'), tools: [tool('claude'), tool('codex', { loggedIn: false })] };
    probes = 0;
    const both = await Promise.all([call('POST', '/api/tools/redetect', {}), call('POST', '/api/tools/redetect', {})]);
    assert.equal(probes, 1, '并发点击只探测一次');
    assert.deepEqual(both.map((r) => r.json.createdBotId).filter(Boolean), ['claude'], '只建一个 Bot');
    assert.deepEqual([...d.config.snapshot.employees.keys()], ['claude']);
    assert.ok(d.orchestrator.usableAdapter('claude'));

    // 工具随后退出登录：已在使用的适配器不会被移除
    const inUse = adapters.get('claude');
    detected = { adapters: adaptersOf(), tools: [tool('claude', { loggedIn: false })] };
    await call('POST', '/api/tools/redetect', {});
    assert.equal(adapters.get('claude'), inUse);
  });

  it('用户归档全部 Bot 后，重新检测和重启都不会擅自再建', async () => {
    const s = sandbox();
    const { d, call } = await start({ ...s, adapters: adaptersOf('claude') });
    assert.equal((await call('PATCH', '/api/employees/claude', { archived: true })).status, 200);
    assert.equal((await call('POST', '/api/tools/redetect', {})).json.createdBotId, null);
    await stop(d);
    const again = await start({ ...s, adapters: adaptersOf('claude') });
    assert.deepEqual([...again.d.config.snapshot.employees.values()].map((e) => e.archived), [true]);
  });

  it('首次启动时没有工具、之后装好再重启：补上第一个 Bot', async () => {
    const s = sandbox();
    const { d } = await start({ ...s, adapters: adaptersOf() });
    await stop(d);
    const again = await start({ ...s, adapters: adaptersOf('agy') });
    assert.deepEqual([...again.d.config.snapshot.employees.values()].map((e) => [e.id, e.name]), [['agy', 'Antigravity']]);
  });
});

describe('AC-3 目录冲突与异常', () => {
  it('目录里有别的文件：一个字节都不动，只开放换目录接口；换目录后继续', async () => {
    const s = sandbox();
    mkdirSync(path.join(s.companyDir, 'sub'), { recursive: true });
    writeFileSync(path.join(s.companyDir, 'notes.txt'), '我的笔记');
    writeFileSync(path.join(s.companyDir, 'sub', 'a.bin'), Buffer.from([0, 1, 2]));
    const before = snapshotOf(s.companyDir);
    const { d, base, cookie, call } = await start({ ...s, adapters: adaptersOf('claude') });
    assert.equal(d.mode, 'setup');
    assert.throws(() => d.orchestrator, /还没有选好/);

    assert.equal((await fetch(`${base}/api/setup`)).status, 401, '同样要求登录');
    const info = (await call('GET', '/api/setup')).json;
    assert.deepEqual([info.mode, info.reason, info.defaultDir], ['setup', 'dir_not_empty', s.companyDir]);
    assert.equal(JSON.stringify(info).includes('token'), false);
    const plans = await call('GET', '/api/plans');
    assert.deepEqual([plans.status, plans.json.error], [409, 'setup_required']);

    const target = path.join(s.base, 'other');
    assert.equal((await call('POST', '/api/setup', { dir: target }, { cookie })).status, 403, '写操作必须同源');
    assert.equal((await call('POST', '/api/setup', { dir: 'relative' })).status, 400);
    assert.equal((await call('POST', '/api/setup', { dir: target, name: '旧字段' })).status, 400);
    const overlap = await call('POST', '/api/setup', { dir: s.base });
    assert.equal(overlap.status, 400);
    assert.match(overlap.json.message, /不能互相包含/);
    const same = await call('POST', '/api/setup', { dir: s.companyDir });
    assert.deepEqual([same.status, same.json.error], [409, 'dir_not_empty']);
    assert.equal(d.mode, 'setup');

    assert.equal((await call('POST', '/api/setup', { dir: target })).status, 201);
    assert.equal(d.mode, 'running');
    assert.equal(d.companyDir, target);
    assert.deepEqual([...d.config.snapshot.employees.keys()], ['claude']);
    assert.equal((await call('POST', '/api/setup', { dir: target })).status, 404, '正常模式下没有写接口');
    assert.deepEqual(snapshotOf(s.companyDir), before);

    await stop(d);
    const prev = process.env.XKEEL_COMPANY_DIR;
    delete process.env.XKEEL_COMPANY_DIR;
    try {
      const again = await start({ dataDir: s.dataDir, adapters: adaptersOf('claude') });
      assert.equal(again.d.companyDir, target, '记住换过的目录');
    } finally {
      if (prev !== undefined) process.env.XKEEL_COMPANY_DIR = prev;
    }
  });

  it('只有 .DS_Store 视为空目录', async () => {
    const s = sandbox();
    mkdirSync(s.companyDir, { recursive: true });
    writeFileSync(path.join(s.companyDir, '.DS_Store'), 'x');
    assert.deepEqual(await createWorkspace({ dir: s.companyDir, firstBot: null }), { created: true });
  });

  it('上级目录不可写 → 进入换目录模式', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const s = sandbox();
    const locked = path.join(s.base, 'home');
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      const { d, call } = await start({ ...s, adapters: adaptersOf('claude') });
      assert.equal(d.mode, 'setup');
      assert.equal((await call('GET', '/api/setup')).json.reason, 'dir_unwritable');
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it('已有工作区但配置无效：照旧报错，文件原样保留', async () => {
    const s = sandbox();
    mkdirSync(path.join(s.companyDir, '.xkeel'), { recursive: true });
    writeFileSync(path.join(s.companyDir, '.xkeel', 'company.yaml'), 'name: x\nchief: ghost\n');
    const before = snapshotOf(s.companyDir);
    await assert.rejects(start({ ...s, adapters: adaptersOf('claude') }), (e: unknown) => e instanceof ConfigError && /ghost/.test(e.message));
    assert.deepEqual(snapshotOf(s.companyDir), before);
  });

  it('运行态目录与工作区互相包含：启动即拒绝', async () => {
    const s = sandbox();
    await assert.rejects(startDaemon({ dataDir: path.join(s.companyDir, '.data'), port: 0, companyDir: s.companyDir, watchConfig: false }), /不能互相包含/);
  });
});

describe('AC-4 重复启动安全', () => {
  it('Git 提交阶段失败：不留半成品，修好后再次初始化成功', async () => {
    const s = sandbox();
    const prev = process.env.PATH;
    process.env.PATH = path.join(s.base, 'no-such-bin');
    try {
      await assert.rejects(createWorkspace({ dir: s.companyDir, firstBot: { name: 'Claude', adapter: 'claude' } }), (e: unknown) => e instanceof WorkspaceInitError);
    } finally {
      process.env.PATH = prev;
    }
    assert.equal(existsSync(s.companyDir), false);
    assert.deepEqual(readdirSync(path.dirname(s.companyDir)), [], '临时目录已清理');
    assert.deepEqual(await createWorkspace({ dir: s.companyDir, firstBot: { name: 'Claude', adapter: 'claude' } }), { created: true });
  });

  it('配置校验阶段失败：同样不留半成品', async () => {
    const s = sandbox();
    await assert.rejects(createWorkspace({ dir: s.companyDir, firstBot: { name: '', adapter: 'claude' } }), WorkspaceInitError);
    assert.deepEqual(readdirSync(path.dirname(s.companyDir)), []);
  });

  it('同时初始化：只有一方创建，另一方直接使用，最终一个 Bot、一次提交', async () => {
    const s = sandbox();
    const results = await Promise.all(Array.from({ length: 4 }, () => createWorkspace({ dir: s.companyDir, firstBot: { name: 'Claude', adapter: 'claude' } })));
    assert.equal(results.filter((r) => r.created).length, 1);
    assert.deepEqual(readdirSync(path.dirname(s.companyDir)), ['company']);
    assert.equal(git(s.companyDir, 'log', '--format=%s'), '初始化工作区');
    const { d } = await start({ ...s, adapters: adaptersOf('claude') });
    assert.deepEqual([...d.config.snapshot.employees.keys()], ['claude']);
  });
});
