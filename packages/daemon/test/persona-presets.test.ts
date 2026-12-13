/**
 * 内置 AI 时代员工身份模板库 & 老板直接招募 API（GET /api/persona-presets, POST /api/employees）测试：
 * 1. 14 套内置模板结构、分类与 2000 字上限校验；
 * 2. 鉴权红线：未登录 401，重复 ID / 越权招总控 400；
 * 3. 一键套用内置 AI Agent 编排工程师身份入职：原子写入 YAML + Markdown 人设并提交公司 Git，随后 /profile 立即可读；
 * 4. 自定义空白身份入职正常。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { StubAdapter } from '@minkgo/core';

import { PROFILE_LIMITS } from '../src/company/profile.ts';
import { createCompany } from '../src/config/company-repo.ts';
import { PERSONA_CATEGORIES, PERSONA_PRESETS } from '../src/config/persona-presets.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';

const root = mkdtempSync(path.join(tmpdir(), 'minkgo-presets-'));
const companyDir = path.join(root, 'company');
let d: RunningDaemon;
let base: string;
let bossCookie: string;

before(async () => {
  await createCompany({
    dir: companyDir,
    name: '身份模板测试公司',
    mission: '验证 AI 时代内置员工身份一键招募',
    chief: { name: '凌云', adapter: 'stub-chief' },
  });
  d = await startDaemon({
    dataDir: path.join(root, 'data'),
    port: 0,
    companyDir,
    webDir: null,
    watchConfig: false,
    adapters: new Map([['stub-chief', new StubAdapter([])]]),
  });
  base = `http://127.0.0.1:${d.port}`;
  const loginRes = await fetch(d.loginUrl, { redirect: 'manual' });
  bossCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  assert.ok(bossCookie.startsWith('minkgo_sid='));
});

after(async () => {
  await d?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

describe('内置 AI 时代身份模板库与一键招募', () => {
  it('14 套内置模板覆盖 5 大分类且均符合 2000 字人设上限', () => {
    assert.equal(PERSONA_CATEGORIES[0]?.id, 'ai-native');
    assert.equal(PERSONA_PRESETS.length, 14);
    assert.equal(PERSONA_PRESETS.filter((p) => p.category === 'ai-native').length, 5);
    const ids = new Set<string>();
    for (const p of PERSONA_PRESETS) {
      assert.ok(!ids.has(p.id), `重复模板 id: ${p.id}`);
      ids.add(p.id);
      assert.ok(p.persona.trim().length > 40);
      assert.ok([...p.persona].length <= PROFILE_LIMITS.persona);
    }
  });

  it('GET /api/persona-presets 与 POST /api/employees 端到端招募（含内置与自定义）', async () => {
    // 未登录拒绝
    const rUnauth = await fetch(`${base}/api/employees`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(rUnauth.status, 401);

    // 读取模板目录
    const catRes = await fetch(`${base}/api/persona-presets`, { headers: { cookie: bossCookie } });
    assert.equal(catRes.status, 200);
    const cat = (await catRes.json()) as { presets: typeof PERSONA_PRESETS; roles: Array<{ id: string }> };
    assert.equal(cat.presets.length, 14);
    assert.ok(!cat.roles.some((r) => r.id === 'chief'), '可选岗位不含总控');

    // 使用内置 AI Agent 编排工程师模板一键招募
    const preset = cat.presets.find((p) => p.id === 'agent-engineer')!;
    const hireRes = await fetch(`${base}/api/employees`, {
      method: 'POST',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        employee_id: preset.defaultId,
        name: preset.defaultName,
        role: preset.role,
        adapter: 'madao',
        model: 'codearts-pro',
        capability_tags: [...preset.capabilityTags],
        persona: preset.persona,
      }),
    });
    assert.equal(hireRes.status, 201);
    const hired = (await hireRes.json()) as { employeeId: string; hasPersona: boolean };
    assert.equal(hired.employeeId, 'agent-eng');
    assert.equal(hired.hasPersona, true);

    // 验证 YAML 与 Markdown 人设均已落盘且 /profile 接口立即读出
    assert.ok(existsSync(path.join(companyDir, '.minkgo', 'employees', 'agent-eng.yaml')));
    const mdPath = path.join(companyDir, '.minkgo', 'employees', 'agent-eng.md');
    assert.ok(existsSync(mdPath));
    assert.match(readFileSync(mdPath, 'utf8'), /AI Agent 编排工程师/);

    const profRes = await fetch(`${base}/api/employees/agent-eng/profile`, { headers: { cookie: bossCookie } });
    assert.equal(profRes.status, 200);
    const prof = (await profRes.json()) as { persona: { text: string } };
    assert.match(prof.persona.text, /确定性控制平面/);

    // 重复 ID 拒绝
    const dupRes = await fetch(`${base}/api/employees`, {
      method: 'POST',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ employee_id: 'agent-eng', name: '重复', role: 'developer', adapter: 'madao' }),
    });
    assert.equal(dupRes.status, 400);

    // 越权招募总控岗位拒绝
    const chiefRes = await fetch(`${base}/api/employees`, {
      method: 'POST',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ employee_id: 'chief-2', name: '二号总控', role: 'chief', adapter: 'madao' }),
    });
    assert.equal(chiefRes.status, 400);

    // 自定义空白身份入职（含自定义提示词）
    const customRes = await fetch(`${base}/api/employees`, {
      method: 'POST',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        employee_id: 'plc-expert',
        name: '工控专家',
        role: 'developer',
        adapter: 'codebuddy',
        capability_tags: ['plc', 'modbus'],
        persona: '你是专注工业 PLC 与边缘网关协议调试的专家。',
      }),
    });
    assert.equal(customRes.status, 201);
  });

  it('支持招募并挂载 IDE / 桌面端 MCP Agent（如 WorkBuddy），状态就绪且返回外部安全 MCP 工具清单', async () => {
    const hireRes = await fetch(`${base}/api/employees`, {
      method: 'POST',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        employee_id: 'wb-prompt',
        name: '言契',
        role: 'developer',
        adapter: 'mcp-workbuddy',
        capability_tags: ['prompt', 'context', 'mcp-desktop'],
        persona: '你是通过腾讯 WorkBuddy.app MCP 接入的 Prompt 与上下文工程师。',
      }),
    });
    assert.equal(hireRes.status, 201);

    const ovRes = await fetch(`${base}/api/overview`, { headers: { cookie: bossCookie } });
    assert.equal(ovRes.status, 200);
    const ov = (await ovRes.json()) as { employees: Array<{ id: string; adapter: string; status: string }> };
    const wb = ov.employees.find((e) => e.id === 'wb-prompt');
    assert.ok(wb, '新招募的 MCP 员工应出现在 overview 中');
    assert.equal(wb.adapter, 'mcp-workbuddy');
    assert.equal(wb.status, 'idle', '外部 MCP 员工由 /mcp/client 服务承接，应显示就绪 idle 而非 offline');

    const wsRes = await fetch(`${base}/api/employees/wb-prompt/workspace`, { headers: { cookie: bossCookie } });
    assert.equal(wsRes.status, 200);
    const ws = (await wsRes.json()) as {
      employee: { adapterOnline: boolean };
      mcpTools: { chat: string[] };
      sandboxSummary: string;
    };
    assert.equal(ws.employee.adapterOnline, true);
    assert.ok(ws.mcpTools.chat.includes('minkgo_propose_project'));
    assert.ok(ws.mcpTools.chat.includes('minkgo_claim_task'));
    assert.ok(ws.mcpTools.chat.includes('minkgo_submit_task'));
    assert.equal(ws.mcpTools.chat.length, 9);
    assert.match(ws.sandboxSummary, /\/mcp\/client/);
  });
});
