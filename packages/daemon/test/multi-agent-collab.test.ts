/**
 * 多 Agent 协作增强测试：
 * 1. 事前文件写入边界（owned_paths）与并行冲突检测：
 *    - 并行任务重叠路径立即预警；
 *    - 有直接/传递依赖的串行任务绝不误报；
 *    - 越界路径（..）被规范化过滤；
 * 2. 外部 IDE / 桌面端 MCP 员工认领（xkeel_claim_task）与交卷（xkeel_submit_task）全闭环：
 *    - 分配给 mcp-workbuddy 的任务保持 QUEUED 且 Worktree 已就绪，不被本机 CLI 误拉起；
 *    - WorkBuddy 通过 MCP 认领 → 在隔离 Worktree 写文件 → 交卷 → Daemon 自动补提交 + 客观 diff 采集 + 进入 REVIEWING 验收；
 *    - 零信任防线：不可越权认领本机 CLI 员工的任务，不可用错误 employee_id 认领或交卷。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter } from '@xkeel/core';

import { evidenceSuspicions } from '../src/company/evidence.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { detectParallelPathConflicts, normalizeOwnedPath, pathsOverlap } from '../src/runtime/path-conflict.ts';
import { makeRepo } from './helpers.ts';

async function waitUntil(pred: () => boolean, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）`);
}

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-collab-'));
const companyDir = path.join(root, 'company');
let d: RunningDaemon;
let base: string;
let bossCookie: string;

before(async () => {
  const repo = makeRepo(path.join(root, 'repo'));
  await createCompany({
    dir: companyDir,
    name: '多Agent协作测试公司',
    mission: '验证事前路径冲突检测与 IDE/MCP 员工 DAG 认领闭环',
    chief: { name: '凌云', adapter: 'stub-chief' },
  });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev-cli.yaml': 'id: dev-cli\nname: 程远\nrole: developer\nadapter: stub-dev\ncapability_tags: [backend]\n',
      '.xkeel/employees/ide-wb.yaml': 'id: ide-wb\nname: 言析\nrole: developer\nadapter: mcp-workbuddy\ncapability_tags: [prompt, ui]\n',
      '.xkeel/projects/demo.yaml': `id: demo\nname: 核心网关\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
    },
    'init collab test',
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
  bossCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  assert.ok(bossCookie.startsWith('xkeel_sid='));
});

after(async () => {
  await d?.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

async function connectExternalMcp(): Promise<Client> {
  const infoRes = await fetch(`${base}/api/mcp-client`, { headers: { cookie: bossCookie } });
  const info = (await infoRes.json()) as { token: string };
  const client = new Client({ name: 'workbuddy-ide', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/client`), {
    requestInit: { headers: { Authorization: `Bearer ${info.token}` } },
  });
  await client.connect(transport);
  return client;
}

describe('多 Agent 协作：事前路径冲突检测与 IDE/MCP 认领交卷', () => {
  it('路径规范化与重叠检测能准确拦截并行冲突并放行串行依赖', () => {
    assert.equal(normalizeOwnedPath('./src/auth/'), 'src/auth');
    assert.equal(normalizeOwnedPath('../escape'), null);
    assert.equal(pathsOverlap('src/auth/**', 'src/auth/login.ts'), true);
    assert.equal(pathsOverlap('src/auth', 'src/billing'), false);

    // A 与 B 并行且都改 src/policy → 必告警；C 间接依赖 A 也改 src/policy → 串行不误报
    const conflicts = detectParallelPathConflicts([
      { id: 't1', title: '风控策略引擎', employeeId: 'dev-cli', dependsOn: [], ownedPaths: ['src/policy/**'] },
      { id: 't2', title: '审计日志扩展', employeeId: 'ide-wb', dependsOn: [], ownedPaths: ['src/policy/audit.ts', 'src/logs/**'] },
      { id: 't3', title: '集成回归测试', employeeId: 'dev-cli', dependsOn: ['t1', 't2'], ownedPaths: ['src/policy/**'] },
      { id: 't4', title: '已取消任务', employeeId: 'ide-wb', dependsOn: [], ownedPaths: ['src/policy/**'], state: 'CANCELLED' },
    ]);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.taskAId, 't1');
    assert.equal(conflicts[0]?.taskBId, 't2');
    assert.ok(conflicts[0]?.overlappingPaths.some((p) => p.includes('src/policy')));
  });

  it('IDE/MCP 员工（mcp-workbuddy）通过 /mcp/client 认领 DAG 任务、在隔离 Worktree 写代码并交卷进入验收', async () => {
    // 1. 通过直派创建 EXECUTING 计划并指派给 mcp-workbuddy 员工（含 owned_paths）
    const { plan, task } = await d.orchestrator.directDispatch({
      projectId: 'demo',
      title: '编写 WorkBuddy 联调文档',
      brief: '在 docs/workbuddy.md 中补充接入说明并交付证据。',
      employeeId: 'ide-wb',
    });
    d.store.patchTask(task.id, { ownedPaths: ['docs/workbuddy.md'] });

    // 等待 Worktree 创建完成，任务保持 QUEUED（不被 CLI 误拉起）
    await waitUntil(() => {
      const cur = d.store.getTask(task.id);
      return Boolean(cur && cur.state === 'QUEUED' && cur.worktreePath && existsSync(cur.worktreePath));
    });

    // 再往同一计划添加一个并行的重叠任务，验证 GET /api/plans/:id 能返回 pathConflicts
    const cliTask = await d.orchestrator.addTask(plan.id, {
      title: '同步更新文档索引',
      brief: '补充索引条目',
      employeeId: 'dev-cli',
      dependsOn: [],
      ownedPaths: ['docs/**'],
    });
    const planRes = await fetch(`${base}/api/plans/${plan.id}`, { headers: { cookie: bossCookie } });
    assert.equal(planRes.status, 200);
    const planJson = (await planRes.json()) as { pathConflicts: Array<{ taskAId: string; taskBId: string }> };
    assert.equal(planJson.pathConflicts.length, 1);

    // 2. 连接外部 MCP 客户端
    const client = await connectExternalMcp();
    try {
      // 红线校验：用错误的 employee_id 认领会被拒绝
      const badClaim = await client.callTool({
        name: 'xkeel_claim_task',
        arguments: { task_id: task.id, employee_id: 'dev-cli' },
      });
      assert.equal(badClaim.isError, true);

      // 红线校验：不能认领分配给本机 CLI 员工的任务
      const cliClaim = await client.callTool({
        name: 'xkeel_claim_task',
        arguments: { task_id: cliTask.id },
      });
      assert.equal(cliClaim.isError, true);

      // 合法认领 mcp-workbuddy 任务 → QUEUED 转 RUNNING，返回专属隔离 Worktree 路径与写入边界
      const claimRes = await client.callTool({
        name: 'xkeel_claim_task',
        arguments: { task_id: task.id, employee_id: 'ide-wb' },
      });
      assert.equal(claimRes.isError ?? false, false);
      const claimed = JSON.parse((claimRes.content as Array<{ text: string }>)[0]!.text) as {
        worktree_path: string;
        owned_paths: string[];
        task_branch: string;
      };
      assert.ok(existsSync(claimed.worktree_path));
      assert.deepEqual(claimed.owned_paths, ['docs/workbuddy.md']);
      assert.equal(d.store.getTask(task.id)?.state, 'RUNNING');

      // 模拟用户在 WorkBuddy / Cursor IDE 中直接在专属隔离 Worktree 写入代码
      const docFile = path.join(claimed.worktree_path, 'docs/workbuddy.md');
      mkdirSync(path.dirname(docFile), { recursive: true });
      writeFileSync(docFile, '# WorkBuddy MCP 协作交付\n\n通过独立 Git Worktree 完成。\n');

      // 3. 通过 MCP 交卷 → Daemon 自动补提交 + 采集客观 diff + 走完 VERIFYING 进入 REVIEWING
      const submitRes = await client.callTool({
        name: 'xkeel_submit_task',
        arguments: {
          task_id: task.id,
          employee_id: 'ide-wb',
          status: 'completed',
          summary: '已在隔离 Worktree 完成文档编写',
          changed_files: ['docs/workbuddy.md'],
          evidence: [{ claim: '新增 WorkBuddy 联调文档', source: 'docs/workbuddy.md:1-3' }],
        },
      });
      assert.equal(submitRes.isError ?? false, false);

      await waitUntil(() => d.store.getTask(task.id)?.state === 'REVIEWING');
      const reviewed = d.store.getTask(task.id)!;
      assert.match(reviewed.diffStat ?? '', /docs\/workbuddy\.md/);

      // 4. 老板批准验收 → Daemon 自动合入集成分支，任务 COMPLETED
      const approved = await d.orchestrator.reviewDecision(task.id, 'approve', '', { kind: 'boss' });
      assert.equal(approved.state, 'COMPLETED');
    } finally {
      await client.close();
    }
  });

  it('事后越界修改审计（evidenceSuspicions）与直派 ownedPaths + 在线换引擎/归档（PATCH /api/employees/:id）', async () => {
    // 1. 事后越界审计：边界内修改 0 疑点，越界修改必报疑点
    const okSus = evidenceSuspicions({
      result: { status: 'completed', evidence: [{ claim: '已更新', source: 'docs/guide.md:1' }] },
      worktreePath: null,
      verify: { passed: true },
      ownedPaths: ['docs/**'],
      diffFiles: [{ path: 'docs/guide.md' }],
    });
    assert.equal(okSus.length, 0);

    const outSus = evidenceSuspicions({
      result: { status: 'completed', evidence: [{ claim: '已更新', source: 'docs/guide.md:1' }] },
      worktreePath: null,
      verify: { passed: true },
      ownedPaths: ['docs/**'],
      diffFiles: [{ path: 'docs/guide.md' }, { path: 'src/core-secret.ts' }],
    });
    assert.equal(outSus.length, 1);
    assert.match(outSus[0] ?? '', /越出声明的文件写入边界.*src\/core-secret\.ts/);

    // 2. 直派 API 支持传入 ownedPaths
    const ddRes = await fetch(`${base}/api/direct-dispatch`, {
      method: 'POST',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: 'demo',
        title: '验证直派写入边界',
        brief: '仅修改 docs/api.md',
        employeeId: 'ide-wb',
        ownedPaths: ['docs/api.md', '../illegal-escape'],
      }),
    });
    assert.equal(ddRes.status, 201);
    const dd = (await ddRes.json()) as { task: { ownedPaths: string[] } };
    assert.deepEqual(dd.task.ownedPaths, ['docs/api.md']);

    // 3. 在线换引擎（CLI ↔ IDE-MCP）与安全红线（总控不可归档/不可换 MCP）
    const chiefArc = await fetch(`${base}/api/employees/chief`, {
      method: 'PATCH',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(chiefArc.status, 400);

    const chiefMcp = await fetch(`${base}/api/employees/chief`, {
      method: 'PATCH',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ adapter: 'mcp-cursor' }),
    });
    assert.equal(chiefMcp.status, 400);

    const patchRes = await fetch(`${base}/api/employees/dev-cli`, {
      method: 'PATCH',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '程远·Cursor版',
        adapter: 'mcp-cursor',
        model: null,
        capability_tags: ['backend', 'cursor-mcp'],
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { employee: { name: string; adapter: string; capabilityTags: string[] } };
    assert.equal(patched.employee.name, '程远·Cursor版');
    assert.equal(patched.employee.adapter, 'mcp-cursor');
    assert.deepEqual(patched.employee.capabilityTags, ['backend', 'cursor-mcp']);

    // 归档普通员工后不再出现在 overview 活跃名单
    const arcRes = await fetch(`${base}/api/employees/dev-cli`, {
      method: 'PATCH',
      headers: { cookie: bossCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(arcRes.status, 200);
    const ovRes = await fetch(`${base}/api/overview`, { headers: { cookie: bossCookie } });
    const ov = (await ovRes.json()) as { employees: Array<{ id: string }> };
    assert.ok(!ov.employees.some((e) => e.id === 'dev-cli'));
  });
});
