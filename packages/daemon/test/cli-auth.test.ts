/**
 * T007 安全负向与零信任防线测试（AC-4 / AC-12 / Q1 / Q2 / T004 M4）：
 * 1. CLI 拒绝 --mode unsandboxed 与 --auto-approve-plan（绝不接触 Daemon）；
 * 2. cli.sock 白名单硬隔离：拒绝高危审批（APPROVAL_ALLOWED）、Plan Gate（PLAN_APPROVED）、
 *    无沙箱授权（POST/DELETE /trust/unsandboxed）、最终合并（BOSS_MERGE_CONFIRMED）、
 *    计划解冻（/unfreeze）、登录链接/nonce 换 Cookie、外部 MCP token、路径穿越与携带 Boss Cookie 提权；
 * 3. HTTP TCP 来源禁止访问 POST /api/cli/bootstrap-project（即使带老板 Cookie）；
 * 4. Q1 铁律：仅控制台浏览器 HttpOnly Cookie 批准计划 / 直派确认 / 显式续期时刷新 project_trust_grants.last_used_at；
 *    cli.sock 派活（含继承无沙箱默认档）绝不刷新 last_used_at；
 * 5. T004 M4：自定义 dataDir 显式透传给 ConfigStore，阻断将自定义 dataDir 写入项目 sandbox.extraRead；
 * 6. macOS Seatbelt 沙箱内直连 <dataDir>/cli.sock 与 /tmp/xkeel-* 回落路径均报 EPERM。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { runSandboxedShell, SANDBOX_EXEC } from '@xkeel/core';

import { SESSION_COOKIE } from '../src/auth/sessions.ts';
import { requestUnixSocket } from '../src/cli/client.ts';
import { runCli } from '../src/cli/commands.ts';
import { ConfigError } from '../src/config/company-config.ts';
import { resolveCliSocketPath } from '../src/http/cli-socket.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { Workflow } from '../src/domain/workflow.ts';
import { makeCompany } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];

after(async () => {
  for (const d of daemons) {
    await d.close().catch(() => undefined);
  }
  for (const r of roots) {
    rmSync(r, { recursive: true, force: true });
  }
});

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function loginBoss(d: RunningDaemon): Promise<{ cookie: string; origin: string; base: string }> {
  const base = `http://127.0.0.1:${d.port}`;
  const res = await fetch(d.loginUrl, { redirect: 'manual' });
  assert.equal(res.status, 303);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] as string;
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
  return { cookie, origin: base, base };
}

describe('AC-12 CLI 禁止高危参数负向拦截', () => {
  for (const badArgs of [
    ['run', '尝试无沙箱', '--mode', 'unsandboxed'],
    ['run', '尝试无沙箱等号', '--mode=unsandboxed'],
    ['run', '尝试自动批计划', '--auto-approve-plan'],
    ['run', '尝试自动批计划传值', '--auto-approve-plan=true'],
  ]) {
    it(`xkeel ${badArgs.join(' ')} → 立即拒绝（退出码 2）并指引前往 Web 控制台`, async () => {
      const out: string[] = [];
      const err: string[] = [];
      let spawned = false;
      const code = await runCli(badArgs, {
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
        spawnSupervisor: () => {
          spawned = true;
          return { pid: 0, args: [] };
        },
      });
      assert.equal(code, 2);
      assert.equal(spawned, false, '参数拦截不得拉起后台 Daemon');
      assert.match(err.join('\n'), /控制台/);
    });
  }
});

describe('AC-12 cli.sock 路由白名单硬隔离与防提权', () => {
  it('全面拦截高危审批、Plan Gate、无沙箱授权、合并、解冻、登录换 Cookie、MCP Token 与路径穿越', async () => {
    const root = makeTmp('xkeel-auth-');
    const dataDir = path.join(root, 'data');
    const fixture = makeCompany(path.join(root, 'co'));
    const d = await startDaemon({ dataDir, companyDir: fixture.companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    daemons.push(d);
    assert.ok(d.cliSocketPath, '必须启用 cli.sock');
    const sock = d.cliSocketPath;

    const boss = await loginBoss(d);

    // 准备一个 Plan 与一个 Task 用于高危接口靶点
    const wf = new Workflow(d.store);
    const plan = wf.createPlan({ projectId: 'demo', title: '安全测试计划', goal: '验证 cli.sock 拦截', inputTrust: 'trusted_local' });
    wf.applyPlanEvent(plan.id, { type: 'BOSS_REQUEST' });
    wf.applyPlanEvent(plan.id, { type: 'PLAN_PROPOSED' });
    d.store.freezePlan(plan.id, '模拟主仓异常冻结');

    const dispatch = await d.orchestrator.directDispatch({
      projectId: 'demo',
      title: '审批测试任务',
      brief: '验证 cli.sock 不能放行审批',
      employeeId: 'dev',
    });
    const taskId = dispatch.task.id;

    // 1. 全部高危接口经 cli.sock 一律 403（即使恶意夹带合法老板 Cookie 也不得提权！）
    const forbiddenCases: Array<{ label: string; method: string; reqPath: string; body?: unknown; headers?: Record<string, string> }> = [
      { label: '高危审批放行 APPROVAL_ALLOWED', method: 'POST', reqPath: `/api/tasks/${taskId}/events`, body: { type: 'APPROVAL_ALLOWED' } },
      { label: '批准 Plan Gate PLAN_APPROVED', method: 'POST', reqPath: `/api/plans/${plan.id}/events`, body: { type: 'PLAN_APPROVED' } },
      { label: '最终合并 BOSS_MERGE_CONFIRMED', method: 'POST', reqPath: `/api/plans/${plan.id}/events`, body: { type: 'BOSS_MERGE_CONFIRMED' } },
      { label: '任务验收 review', method: 'POST', reqPath: `/api/tasks/${taskId}/review`, body: { decision: 'approve', feedback: 'ok' } },
      { label: '签发无沙箱授权', method: 'POST', reqPath: '/api/projects/demo/trust/unsandboxed', body: {} },
      { label: '撤销无沙箱授权', method: 'DELETE', reqPath: '/api/projects/demo/trust/unsandboxed' },
      { label: '计划解冻 unfreeze', method: 'POST', reqPath: `/api/plans/${plan.id}/unfreeze`, body: {} },
      { label: '携带合法老板 Cookie 经 cli.sock 解冻', method: 'POST', reqPath: `/api/plans/${plan.id}/unfreeze`, body: {}, headers: { cookie: boss.cookie } },
      { label: '携带合法老板 Cookie 经 cli.sock 开无沙箱', method: 'POST', reqPath: '/api/projects/demo/trust/unsandboxed', body: {}, headers: { cookie: boss.cookie } },
      { label: '获取外部 MCP Token', method: 'GET', reqPath: '/api/mcp-client', headers: { cookie: boss.cookie } },
      { label: '轮换外部 MCP Token', method: 'POST', reqPath: '/api/mcp-client/rotate', body: {}, headers: { cookie: boss.cookie } },
      { label: '路径穿越绕过 ..', method: 'POST', reqPath: `/api/plans/../projects/demo/trust/unsandboxed`, body: {} },
      { label: '编码斜杠绕过 %2f', method: 'GET', reqPath: '/api/plans/..%2fauth%2flogin' },
      { label: '双斜杠绕过 //', method: 'POST', reqPath: `//api/plans/${plan.id}/unfreeze`, body: {} },
      { label: '携带浏览器 Origin 头', method: 'GET', reqPath: '/api/overview', headers: { origin: boss.origin } },
      { label: 'cli.sock 直派请求 unsandboxed', method: 'POST', reqPath: '/api/direct-dispatch', body: { projectId: 'demo', title: 't', brief: 'b', employeeId: 'dev', requestedMode: 'unsandboxed' } },
      { label: 'cli.sock 直派夹带 autoApprovePlan', method: 'POST', reqPath: '/api/direct-dispatch', body: { projectId: 'demo', title: 't', brief: 'b', employeeId: 'dev', autoApprovePlan: true } },
    ];

    for (const c of forbiddenCases) {
      const res = await requestUnixSocket(sock, c.reqPath, {
        method: c.method,
        ...(c.body !== undefined ? { body: c.body } : {}),
        ...(c.headers ? { headers: c.headers } : {}),
      });
      assert.equal(res.status, 403, `${c.label} 必须被 cli.sock 拒绝（实际 ${res.status}: ${res.bodyText}）`);
    }

    // 2. 经 cli.sock 访问 /auth/login?nonce=<fresh> 必须 403，不得返回 Set-Cookie，且 nonce 未被消费
    const freshLoginUrl = d.newLoginUrl();
    const loginPath = new URL(freshLoginUrl).pathname + new URL(freshLoginUrl).search;
    const loginViaSock = await requestUnixSocket(sock, loginPath, { method: 'GET' });
    assert.equal(loginViaSock.status, 403, 'cli.sock 严禁换取登录会话');
    assert.equal(loginViaSock.headers['set-cookie'], undefined, 'cli.sock 响应绝不得含 Set-Cookie');
    // 浏览器访问该一次性链接仍有效，证明 cli.sock 拦截发生在消费 nonce 之前
    const browserLogin = await fetch(freshLoginUrl, { redirect: 'manual' });
    assert.equal(browserLogin.status, 303);

    // 3. HTTP TCP 来源严禁访问 POST /api/cli/bootstrap-project（即使持有老板 Cookie + 同源 Origin）
    const tcpBootstrap = await fetch(`${boss.base}/api/cli/bootstrap-project`, {
      method: 'POST',
      headers: { cookie: boss.cookie, origin: boss.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: fixture.repo }),
    });
    assert.equal(tcpBootstrap.status, 403);
    assert.equal(((await tcpBootstrap.json()) as { error: string }).error, 'cli_socket_only');

    // 4. cli.sock 合法只读查询正常工作
    const trustViaSock = await requestUnixSocket<{ projectId: string; effectiveMode: string }>(sock, '/api/projects/demo/trust');
    assert.equal(trustViaSock.status, 200);
    assert.equal(trustViaSock.json.projectId, 'demo');
    assert.equal(trustViaSock.json.effectiveMode, 'guarded');
  });
});

describe('AC-4 & Q1 铁律：Trust / Unfreeze API 与 last_used_at 仅由浏览器 Cookie 刷新', () => {
  it('浏览器 Cookie 签发/续期/撤销/解冻全闭环；cli.sock 派活绝不刷新无沙箱 last_used_at', async () => {
    const root = makeTmp('xkeel-trust-q1-');
    const dataDir = path.join(root, 'data');
    const fixture = makeCompany(path.join(root, 'co'));
    const d = await startDaemon({ dataDir, companyDir: fixture.companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    daemons.push(d);
    const sock = d.cliSocketPath!;
    const boss = await loginBoss(d);

    const bossPost = (p: string, body: unknown = {}) =>
      fetch(`${boss.base}${p}`, {
        method: 'POST',
        headers: { cookie: boss.cookie, origin: boss.origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // 1. 仅浏览器 Cookie 可签发无沙箱授权（只读密钥必须 403）
    const readKey = (await import('node:fs')).readFileSync(d.readKeyFile, 'utf8').trim();
    const readAttempt = await fetch(`${boss.base}/api/projects/demo/trust/unsandboxed`, {
      method: 'POST',
      headers: { authorization: `Bearer ${readKey}`, origin: boss.origin, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(readAttempt.status, 403);

    const grantedRes = await bossPost('/api/projects/demo/trust/unsandboxed', {});
    assert.equal(grantedRes.status, 200);
    const grantedJson = (await grantedRes.json()) as any;
    assert.equal(grantedJson.effectiveMode, 'unsandboxed');
    assert.equal(grantedJson.grantStatus, 'active');
    assert.equal(grantedJson.downgradedReason, null);
    assert.ok(grantedJson.unsandboxedGrant.expiresAt);
    assert.ok(d.store.listEvents(0).some((e) => e.type === 'trust.granted'));

    // 2. 将 last_used_at 拨回 3 天前，测试 Q1 铁律
    const oldLastUsed = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
    d.store.touchProjectTrustGrantUsed('demo', oldLastUsed);
    assert.equal(d.store.getProjectTrustGrant('demo')?.lastUsedAt, oldLastUsed);

    // 2a. 经 cli.sock 直派（不传 requestedMode，继承无沙箱租期）→ 绝不刷新 last_used_at！
    const cliDispatch = await requestUnixSocket(sock, '/api/direct-dispatch', {
      method: 'POST',
      body: { projectId: 'demo', title: 'CLI 派活不续租', brief: '验证 Q1 铁律', employeeId: 'dev' },
    });
    assert.equal(cliDispatch.status, 201);
    assert.equal(
      d.store.getProjectTrustGrant('demo')?.lastUsedAt,
      oldLastUsed,
      'Q1 铁律：cli.sock 派活绝不能刷新无沙箱 last_used_at',
    );

    // 2a'. 经完整 `xkeel run` CLI（不传 --mode）继承项目有效无沙箱租期，同样绝不刷新 last_used_at！
    const cliOut: string[] = [];
    const cliErr: string[] = [];
    const cliCode = await runCli(['run', '通过 xkeel run 继承无沙箱不续租', '--project', fixture.repo, '--json'], {
      cwd: fixture.repo,
      homeDir: root,
      env: { HOME: root, XKEEL_DATA_DIR: dataDir, XKEEL_COMPANY_DIR: fixture.companyDir },
      stdout: (l) => cliOut.push(l),
      stderr: (l) => cliErr.push(l),
    });
    assert.equal(cliCode, 0, cliErr.join('\n'));
    const cliJson = JSON.parse(cliOut.join('\n')) as any;
    assert.equal(cliJson.inheritedUnsandboxed, true);
    assert.equal(cliJson.task.requestedMode, null);
    assert.equal(
      d.store.getProjectTrustGrant('demo')?.lastUsedAt,
      oldLastUsed,
      'Q1 铁律：xkeel run 继承无沙箱租期时绝不刷新 last_used_at',
    );

    // 2b. 经控制台浏览器 Cookie 批准计划（PLAN_APPROVED）→ 刷新 last_used_at！
    const wf = new Workflow(d.store);
    const plan = wf.createPlan({ projectId: 'demo', title: '浏览器批计划', goal: '验证 Cookie 刷新租期', inputTrust: 'trusted_local' });
    wf.applyPlanEvent(plan.id, { type: 'BOSS_REQUEST' });
    wf.applyPlanEvent(plan.id, { type: 'PLAN_PROPOSED' });

    const approvePlanRes = await bossPost(`/api/plans/${plan.id}/events`, { type: 'PLAN_APPROVED' });
    assert.equal(approvePlanRes.status, 200);
    const afterPlanApprove = d.store.getProjectTrustGrant('demo')?.lastUsedAt ?? '';
    assert.ok(afterPlanApprove > oldLastUsed, '浏览器 Cookie 批准计划必须刷新 last_used_at');

    // 2c. 再次拨回 oldLastUsed，经控制台浏览器 Cookie 直派确认 → 刷新 last_used_at！
    d.store.touchProjectTrustGrantUsed('demo', oldLastUsed);
    const bossDispatchRes = await bossPost('/api/direct-dispatch', {
      projectId: 'demo',
      title: '浏览器直派确认',
      brief: '验证 Cookie 直派刷新租期',
      employeeId: 'dev',
    });
    assert.equal(bossDispatchRes.status, 201);
    const afterBossDispatch = d.store.getProjectTrustGrant('demo')?.lastUsedAt ?? '';
    assert.ok(afterBossDispatch > oldLastUsed, '浏览器 Cookie 直派确认必须刷新 last_used_at');

    // 3. 浏览器 Cookie 解冻计划并记录 plan.security_unfrozen 事件
    d.store.freezePlan(plan.id, '检测到 .git/config core.fsmonitor 篡改');
    const unfreezeRes = await bossPost(`/api/plans/${plan.id}/unfreeze`, {});
    assert.equal(unfreezeRes.status, 200);
    assert.equal(d.store.getPlan(plan.id)?.frozenReason, null);
    assert.ok(d.store.listEvents(0).some((e) => e.type === 'plan.security_unfrozen' && e.entityId === plan.id));

    // 4. 浏览器 Cookie 撤销无沙箱授权 → 立即回落 guarded
    const revokeRes = await fetch(`${boss.base}/api/projects/demo/trust/unsandboxed`, {
      method: 'DELETE',
      headers: { cookie: boss.cookie, origin: boss.origin },
    });
    assert.equal(revokeRes.status, 200);
    const revokeJson = (await revokeRes.json()) as any;
    assert.equal(revokeJson.effectiveMode, 'guarded');
    assert.equal(revokeJson.grantStatus, 'revoked');
    assert.ok(d.store.listEvents(0).some((e) => e.type === 'trust.revoked'));
  });
});

describe('T004 M4 交接：自定义 dataDir 显式透传给 ConfigStore 防白名单越界', () => {
  it('startDaemon 透传自定义 dataDir 给 ConfigStore，拒绝项目 sandbox.extraRead 指向该自定义 dataDir', async () => {
    const root = makeTmp('xkeel-custom-datadir-');
    const customDataDir = path.join(root, 'my-custom-runtime-dir');
    mkdirSync(customDataDir, { recursive: true });
    const fixture = makeCompany(path.join(root, 'co'));

    // 在项目 YAML 中尝试把自定义 dataDir 配进 sandbox.extraRead
    const projYamlPath = path.join(fixture.companyDir, '.xkeel', 'projects', 'demo.yaml');
    const orig = (await import('node:fs')).readFileSync(projYamlPath, 'utf8');
    writeFileSync(projYamlPath, `${orig}\nsandbox:\n  extraRead:\n    - ${JSON.stringify(customDataDir)}\n`);

    await assert.rejects(
      startDaemon({ dataDir: customDataDir, companyDir: fixture.companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /Daemon 运行态目录/);
        return true;
      },
    );
  });
});

describe('AC-12 macOS Seatbelt 沙箱直连 cli.sock 与 /tmp/xkeel-* 回落路径拦截（EPERM）', () => {
  const skipSandbox = process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC);

  it('沙箱内连接 <dataDir>/cli.sock 与 /tmp/xkeel-* 回落路径均报 EPERM', { skip: skipSandbox }, async () => {
    // 1. 短路径 dataDir（<dataDir>/cli.sock <= 96 bytes）
    const shortRoot = mkdtempSync('/tmp/xk-sbx-');
    roots.push(shortRoot);
    const shortDataDir = path.join(shortRoot, 'd');
    const shortFixture = makeCompany(path.join(shortRoot, 'c'));
    const shortResolved = resolveCliSocketPath(shortDataDir);
    assert.equal(shortResolved.isFallback, false, `期望短路径不回落，实际：${shortResolved.socketPath}`);

    const dShort = await startDaemon({ dataDir: shortDataDir, companyDir: shortFixture.companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    daemons.push(dShort);

    // 2. 长路径 dataDir（> 96 bytes，触发 /tmp/xkeel-<uid>/xkeel-<uid>-<sha8>.sock 回落）
    const longRoot = makeTmp('xkeel-sandbox-fallback-very-long-path-prefix-');
    const longDataDir = path.join(longRoot, 'nested-runtime-dir-that-exceeds-ninety-six-bytes-for-fallback-socket');
    const longFixture = makeCompany(path.join(longRoot, 'co'));
    const longResolved = resolveCliSocketPath(longDataDir);
    assert.equal(longResolved.isFallback, true);
    assert.match(longResolved.socketPath, /^\/tmp\/xkeel-/);

    const dLong = await startDaemon({ dataDir: longDataDir, companyDir: longFixture.companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    daemons.push(dLong);

    // 沙箱外确认两个 socket 确实在线
    assert.equal((await requestUnixSocket(dShort.cliSocketPath!, '/api/health')).status, 200);
    assert.equal((await requestUnixSocket(dLong.cliSocketPath!, '/api/health')).status, 200);

    // 沙箱内分别尝试直连两个 Unix Socket（模拟真实 Agent 沙箱：network='all'，开启 H4 加固）
    const wt = path.join(shortRoot, 'wt');
    const fakeHome = path.join(shortRoot, 'home');
    mkdirSync(wt, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    const probeConnectScript = (sockPath: string): string => {
      const code = `const net=require('node:net');const s=net.createConnection(${JSON.stringify(sockPath)});s.on('connect',()=>{console.log('CONNECTED');s.destroy();process.exit(0);});s.on('error',(e)=>{console.error(e.code||e.message);process.exit(1);});`;
      return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
    };

    for (const [label, sockPath] of [
      ['<dataDir>/cli.sock', dShort.cliSocketPath!],
      ['/tmp/xkeel-* 回落路径', dLong.cliSocketPath!],
    ] as const) {
      const res = await runSandboxedShell(probeConnectScript(sockPath), {
        policy: {
          worktree: wt,
          homeDir: fakeHome,
          network: 'all',
          extraDeniedReadDirs: [shortDataDir, longDataDir],
          hardenProcessAndMach: true,
        },
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: fakeHome },
        timeoutMs: 10_000,
      });
      assert.notEqual(res.exitCode, 0, `沙箱内不应连通 ${label}`);
      assert.ok(!res.stdout.includes('CONNECTED'), `沙箱内严禁连通 ${label}`);
      assert.match(res.stderr, /EPERM/, `沙箱内直连 ${label} 必须返回 EPERM，实际 stderr: ${res.stderr}`);
    }
  });
});
