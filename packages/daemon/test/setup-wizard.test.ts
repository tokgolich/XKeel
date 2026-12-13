/**
 * 向导模式（公司模型修订 §3）：还没有公司时只开放向导接口；建公司后原地切换到正常模式，重启后记得公司目录。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import type { AdapterCapabilities } from '@minkgo/core';

import type { DetectedTool } from '../src/adapters/registry.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { git } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'minkgo-setup-'));
const dataDir = path.join(root, 'data');
const companyDir = path.join(root, 'company');
const running: RunningDaemon[] = [];
after(async () => {
  for (const d of running) await d.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

const caps = (mcp: boolean): AdapterCapabilities => ({
  streamEvents: true,
  resume: true,
  structuredOutput: true,
  midTurnInput: false,
  approvalCallback: true,
  mcp,
  sandbox: true,
});
const tools: DetectedTool[] = [
  { key: 'claude', probe: { installed: true, version: '9.9.9', loggedIn: true, capabilities: caps(true) } },
  { key: 'agy', probe: { installed: true, version: '1.0.0', loggedIn: false, capabilities: caps(true) } },
  { key: 'nomcp', probe: { installed: true, version: '1.0.0', loggedIn: true, capabilities: caps(false) } },
];

async function login(d: RunningDaemon): Promise<string> {
  const res = await fetch(d.loginUrl, { redirect: 'manual' });
  assert.equal(res.status, 303);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] as string;
}

describe('向导模式', () => {
  it('无公司 → 只开放向导；校验总控资格与目录约束；建公司后切换到正常模式；重启后从记录的目录启动', async () => {
    const d = await startDaemon({ dataDir, port: 0, companyDir, watchConfig: false, tools });
    running.push(d);
    assert.equal(d.mode, 'setup');
    assert.throws(() => d.orchestrator, /向导模式/);
    const base = `http://127.0.0.1:${d.port}`;

    assert.equal((await fetch(`${base}/api/setup`)).status, 401, '向导接口同样要求老板会话');
    const cookie = await login(d);
    const get = (p: string) => fetch(base + p, { headers: { cookie } });
    const post = (p: string, body: unknown, origin: string | null = base) =>
      fetch(base + p, { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });

    const info = (await (await get('/api/setup')).json()) as any;
    assert.equal(info.mode, 'setup');
    assert.equal(info.defaultDir, companyDir);
    assert.deepEqual(
      info.tools.map((t: any) => [t.key, t.canBeChief]),
      [['claude', true], ['agy', false], ['nomcp', false]],
    );
    assert.ok(info.tools[1].hint.login, '未登录的工具给出登录命令');
    assert.equal(JSON.stringify(info).includes('token'), false);

    const plans = await get('/api/plans');
    assert.equal(plans.status, 409);
    assert.equal(((await plans.json()) as any).error, 'setup_required');

    const body = { name: '一人公司', mission: '把 MinkGo 做好用', chief: { adapter: 'claude', name: '小总' } };
    assert.equal((await post('/api/setup', body, null)).status, 403, '写操作必须同源');
    assert.equal((await post('/api/setup', { ...body, chief: { adapter: 'agy' } })).status, 400, '未登录的工具不能当总控');
    assert.equal((await post('/api/setup', { ...body, chief: { adapter: 'nomcp' } })).status, 400, '不支持 MCP 的工具不能当总控');
    const bad = await post('/api/setup', { ...body, dir: root });
    assert.equal(bad.status, 400, '公司目录不能包含运行态目录');
    assert.match(((await bad.json()) as any).message, /不能互相包含/);
    assert.equal(existsSync(path.join(root, '.minkgo')), false);

    const ok = await post('/api/setup', body);
    assert.equal(ok.status, 201, await ok.clone().text());
    assert.equal(d.mode, 'running');
    assert.equal(d.config.snapshot.company.chief, 'chief');
    assert.equal(d.config.snapshot.employees.get('chief')?.name, '小总');
    assert.equal(git(companyDir, 'log', '--format=%s'), '创建公司「一人公司」');
    assert.equal((await post('/api/setup', body)).status, 404, '正常模式下向导写接口不存在');
    const company = (await (await get('/api/company')).json()) as any;
    assert.equal(company.company.name, '一人公司');
    assert.equal(((await (await get('/api/setup')).json()) as any).mode, 'running');
    assert.equal(readFileSync(path.join(dataDir, 'company-dir'), 'utf8'), companyDir);

    await d.close();
    running.pop();
    const prevEnv = process.env.MINKGO_COMPANY_DIR;
    delete process.env.MINKGO_COMPANY_DIR;
    try {
      const d2 = await startDaemon({ dataDir, port: 0, watchConfig: false, tools });
      running.push(d2);
      assert.equal(d2.mode, 'running');
      assert.equal(d2.companyDir, companyDir);
    } finally {
      if (prevEnv !== undefined) process.env.MINKGO_COMPANY_DIR = prevEnv;
    }
  });

  it('运行态目录在公司目录里面：启动即拒绝', async () => {
    await assert.rejects(startDaemon({ dataDir: path.join(root, 'company', '.data'), port: 0, companyDir, watchConfig: false }), /不能互相包含/);
  });
});
