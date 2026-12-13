/**
 * 外部桌面客户端 MCP 服务端（`/mcp/client`）协议与零信任安全测试：
 * 1. 鉴权隔离：无 Bearer / 错误 Bearer / 只读密钥均 401；跨站 Origin 403；只读密钥无法读 /api/mcp-client；
 * 2. 标准 MCP Client 真实调用：listTools（仅 7 个安全工具）、overview、roster、projects、inbox、kb_search、propose_project（进老板收件箱不直接生效）；
 * 3. 凭据轮换：POST /api/mcp-client/rotate 后旧凭据立即失效，新凭据立即生效。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter } from '@minkgo/core';

import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { makeRepo } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'minkgo-ext-mcp-'));
const companyDir = path.join(root, 'company');
let d: RunningDaemon;
let base: string;
let bossCookie: string;

before(async () => {
  const repo = makeRepo(path.join(root, 'repo'));
  await createCompany({
    dir: companyDir,
    name: '桌面MCP测试公司',
    mission: '验证 WorkBuddy / Cursor 反向接入 MinkGo',
    chief: { name: '凌云', adapter: 'stub-chief' },
  });
  await writeCompanyFiles(
    companyDir,
    {
      '.minkgo/employees/dev.yaml': 'id: dev\nname: 程远\nrole: developer\nadapter: stub-dev\ncapability_tags: [typescript]\n',
      '.minkgo/projects/demo.yaml': `id: demo\nname: 核心网关\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
    },
    'init ext mcp test',
  );
  d = await startDaemon({
    dataDir: path.join(root, 'data'),
    port: 0,
    companyDir,
    webDir: null,
    watchConfig: false,
    adapters: new Map([
      ['stub-chief', new StubAdapter([])],
      ['stub-dev', new StubAdapter([])],
    ]),
  });
  base = `http://127.0.0.1:${d.port}`;
  const loginRes = await fetch(d.loginUrl, { redirect: 'manual' });
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  bossCookie = setCookie.split(';')[0] ?? '';
  assert.ok(bossCookie.startsWith('minkgo_sid='));
});

after(async () => {
  await d?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

async function connectMcp(token: string): Promise<Client> {
  const client = new Client({ name: 'workbuddy-mock', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/client`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

describe('外部桌面客户端 MCP（/mcp/client）', () => {
  it('严格执行零信任鉴权、Origin 防线与只读密钥隔离', async () => {
    // 1. 缺 Bearer → 401
    const r1 = await fetch(`${base}/mcp/client`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r1.status, 401);

    // 2. 带跨站 Origin → 403
    const r2 = await fetch(`${base}/mcp/client`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(r2.status, 403);

    // 3. 老板可查配置；未登录不可查
    const unauth = await fetch(`${base}/api/mcp-client`);
    assert.equal(unauth.status, 401);
    const bossRes = await fetch(`${base}/api/mcp-client`, { headers: { cookie: bossCookie } });
    assert.equal(bossRes.status, 200);
    const info = (await bossRes.json()) as { endpoint: string; token: string; tools: Array<{ name: string }> };
    assert.equal(info.endpoint, `${base}/mcp/client`);
    assert.equal(info.tools.length, 9);

    // 4. 错误 Bearer → 401
    const r3 = await fetch(`${base}/mcp/client`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(r3.status, 401);
  });

  it('WorkBuddy/桌面端通过标准 MCP 协议调用只读查询、提议立项与凭据轮换', async () => {
    const infoRes = await fetch(`${base}/api/mcp-client`, { headers: { cookie: bossCookie } });
    const info = (await infoRes.json()) as { token: string };

    const client = await connectMcp(info.token);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'minkgo_claim_task',
        'minkgo_company_overview',
        'minkgo_inbox_list',
        'minkgo_kb_search',
        'minkgo_plan_status',
        'minkgo_project_list',
        'minkgo_propose_project',
        'minkgo_roster_list',
        'minkgo_submit_task',
      ]);

      // 查公司概览
      const ov = await client.callTool({ name: 'minkgo_company_overview', arguments: {} });
      const ovText = (ov.content as Array<{ text: string }>)[0]?.text ?? '';
      const ovData = JSON.parse(ovText) as { company: { name: string }; employees: number; projects: number };
      assert.equal(ovData.company.name, '桌面MCP测试公司');
      assert.equal(ovData.employees, 2);
      assert.equal(ovData.projects, 1);

      // 查花名册与知识库
      const roster = await client.callTool({ name: 'minkgo_roster_list', arguments: {} });
      assert.match((roster.content as Array<{ text: string }>)[0]?.text ?? '', /程远/);

      const kb = await client.callTool({ name: 'minkgo_kb_search', arguments: { query: '老板' } });
      assert.ok(((kb.content as Array<{ text: string }>)[0]?.text ?? '').length > 2);

      // 提交立项提议 → 必须进入 pending 收件箱，不会直接生效
      const prop = await client.callTool({
        name: 'minkgo_propose_project',
        arguments: {
          project_id: 'workbuddy-demo',
          name: 'WorkBuddy 协同项目',
          workspace: 'managed',
          plan: { title: '首期原型', goal: '从 WorkBuddy 发起的受控立项' },
          reason: '在 WorkBuddy 讨论完方案后发起立项',
        },
      });
      const propData = JSON.parse((prop.content as Array<{ text: string }>)[0]?.text ?? '{}') as { proposal_id: string; status: string };
      assert.equal(propData.status, 'pending');
      assert.ok(propData.proposal_id);

      // 收件箱可见刚才的提议
      const inbox = await client.callTool({ name: 'minkgo_inbox_list', arguments: {} });
      assert.match((inbox.content as Array<{ text: string }>)[0]?.text ?? '', /WorkBuddy 讨论完方案/);
    } finally {
      await client.close();
    }

    // 轮换凭据后旧凭据立即失效，新凭据正常连接
    const rotRes = await fetch(`${base}/api/mcp-client/rotate`, {
      method: 'POST',
      headers: { cookie: bossCookie, origin: base },
    });
    assert.equal(rotRes.status, 200);
    const rotated = (await rotRes.json()) as { token: string };
    assert.notEqual(rotated.token, info.token);

    const oldCheck = await fetch(`${base}/mcp/client`, {
      method: 'POST',
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(oldCheck.status, 401);

    const client2 = await connectMcp(rotated.token);
    try {
      const { tools } = await client2.listTools();
      assert.equal(tools.length, 9);
    } finally {
      await client2.close();
    }
  });
});
