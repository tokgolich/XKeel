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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { runSandboxedShell, SANDBOX_EXEC } from '@xkeel/core';

import { SESSION_COOKIE } from '../src/auth/sessions.ts';
import { CliSocketClient, requestUnixSocket } from '../src/cli/client.ts';
import { runCli } from '../src/cli/commands.ts';
import { ConfigError } from '../src/config/company-config.ts';
import {
  cleanupCliSocketFile,
  createCliSocketFetchHandler,
  isCliSocketRequest,
  isCliSocketRouteAllowed,
  isWindowsNamedPipePath,
  prepareCliSocketPath,
  resolveCliSocketPath,
} from '../src/http/cli-socket.ts';
import { serveUnix } from '../src/http/node-server.ts';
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

describe('在其他浏览器登录', () => {
  it('只有已登录的浏览器能签发链接；链接只能用一次；不进事件', async () => {
    const root = makeTmp('xkeel-login-link-');
    const { companyDir } = makeCompany(path.join(root, 'co'));
    const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters: new Map() });
    daemons.push(d);
    const { cookie, origin, base } = await loginBoss(d);
    const post = (headers: Record<string, string>) => fetch(`${base}/api/auth/login-link`, { method: 'POST', headers });
    assert.equal((await post({ origin })).status, 401);
    const readKey = readFileSync(d.readKeyFile, 'utf8').trim();
    assert.equal((await post({ origin, authorization: `Bearer ${readKey}` })).status, 403);
    assert.equal((await post({ cookie, origin: 'http://evil.example' })).status, 403);
    assert.ok(d.cliSocketPath);
    assert.equal((await requestUnixSocket(d.cliSocketPath, '/api/auth/login-link', { method: 'POST', body: {} })).status, 403);

    const res = await post({ cookie, origin });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { url } = (await res.json()) as { url: string };
    const login = await fetch(url, { redirect: 'manual' });
    assert.equal(login.status, 303);
    const other = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    assert.notEqual(other, cookie);
    assert.equal((await post({ cookie: other, origin })).status, 200, '新浏览器已登录');
    assert.equal((await post({ cookie, origin })).status, 200, '原来的浏览器仍然有效');
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 401, '用过即作废');
    const nonce = new URL(url).searchParams.get('nonce') as string;
    assert.ok(!JSON.stringify(d.store.listEvents(0)).includes(nonce));
  });
});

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
      { label: 'H1：cli.sock 往 EXECUTING 计划追加任务绕过 Plan Gate', method: 'POST', reqPath: `/api/plans/${dispatch.plan.id}/tasks`, body: { title: '注入任务', brief: '绕过 Plan Gate' } },
      { label: 'H1：携带 Boss Cookie 经 cli.sock 往计划塞任务', method: 'POST', reqPath: `/api/plans/${dispatch.plan.id}/tasks`, body: { title: '注入任务', brief: '绕过 Plan Gate' }, headers: { cookie: boss.cookie } },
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

    // 4. cli.sock 合法只读查询正常工作，且被拒的 addTask 未向 EXECUTING 计划注入任何任务
    assert.equal(d.store.listTasks(dispatch.plan.id).length, 1, 'H1：cli.sock 绝不能向已批准计划塞入任务');
    const trustViaSock = await requestUnixSocket<{ projectId: string; effectiveMode: string }>(sock, '/api/projects/demo/trust');
    assert.equal(trustViaSock.status, 200);
    assert.equal(trustViaSock.json.projectId, 'demo');
    assert.equal(trustViaSock.json.effectiveMode, 'guarded');

    // 5. 非阻断建议：deadlineAt 钳位至 48h 上限，防止 2099 年绕过防暴走截止时间
    const farFuture = '2099-01-01T00:00:00.000Z';
    const beforeMs = Date.now();
    const overnightRes = await requestUnixSocket<{ plan: { overnightEnabled: boolean; overnightDeadlineAt: string | null } }>(
      sock,
      `/api/plans/${dispatch.plan.id}/overnight`,
      { method: 'POST', body: { enabled: true, deadlineAt: farFuture } },
    );
    assert.equal(overnightRes.status, 200);
    assert.equal(overnightRes.json.plan.overnightEnabled, true);
    const clampedMs = Date.parse(overnightRes.json.plan.overnightDeadlineAt ?? '');
    assert.ok(Number.isFinite(clampedMs));
    assert.ok(clampedMs <= beforeMs + 48 * 3600_000 + 5_000, `deadlineAt 必须钳位至 48h 内，实际：${overnightRes.json.plan.overnightDeadlineAt}`);
    assert.ok(clampedMs >= beforeMs + 47 * 3600_000, '超大 deadlineAt 应钳位到 48h 上界');

    const directOvernight = await requestUnixSocket<{ plan: { overnightEnabled: boolean; overnightDeadlineAt: string | null } }>(
      sock,
      '/api/direct-dispatch',
      {
        method: 'POST',
        body: {
          projectId: 'demo',
          title: '原子过夜钳位校验',
          brief: '验证 direct-dispatch 原子过夜与 deadlineAt 钳位',
          employeeId: 'dev',
          overnight: { enabled: true, deadlineAt: farFuture },
        },
      },
    );
    assert.equal(directOvernight.status, 201);
    assert.equal(directOvernight.json.plan.overnightEnabled, true);
    const directClampedMs = Date.parse(directOvernight.json.plan.overnightDeadlineAt ?? '');
    assert.ok(directClampedMs <= Date.now() + 48 * 3600_000 + 5_000);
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

    // 4. H2 回归：已超过 14 天不活跃（revoked_at 仍为 NULL）的无沙箱授权，老板批准计划或直派时绝不能复活，必须撤销并记 trust.downgraded
    const stale15Days = new Date(Date.now() - 15 * 24 * 3600_000).toISOString();
    d.store.touchProjectTrustGrantUsed('demo', stale15Days);
    assert.equal(d.store.getProjectTrustGrant('demo')?.revokedAt, null);

    const plan2 = wf.createPlan({ projectId: 'demo', title: 'H2 防复活计划批准', goal: '验证 15 天不活跃不复活', inputTrust: 'trusted_local' });
    wf.applyPlanEvent(plan2.id, { type: 'BOSS_REQUEST' });
    wf.applyPlanEvent(plan2.id, { type: 'PLAN_PROPOSED' });
    const seqBeforePlanApprove = d.store.lastEventSeq();
    assert.equal((await bossPost(`/api/plans/${plan2.id}/events`, { type: 'PLAN_APPROVED' })).status, 200);

    const afterStaleApproveGrant = d.store.getProjectTrustGrant('demo');
    assert.ok(afterStaleApproveGrant?.revokedAt !== null, 'H2：15 天不活跃授权在老板批准计划时绝不能复活，必须撤销');
    assert.equal(afterStaleApproveGrant?.revokeReason, 'idle_expired');
    assert.equal(afterStaleApproveGrant?.lastUsedAt, stale15Days, 'H2：过期授权的 last_used_at 绝不能被刷新');
    assert.ok(
      d.store.listEvents(seqBeforePlanApprove).some((e) => e.type === 'trust.downgraded' && (e.payload as { reason?: string }).reason === 'idle_expired'),
      'H2：必须记录 trust.downgraded 事件',
    );
    const trustAfterStale = (await (await fetch(`${boss.base}/api/projects/demo/trust`, { headers: { cookie: boss.cookie } })).json()) as any;
    assert.equal(trustAfterStale.effectiveMode, 'guarded');
    assert.equal(trustAfterStale.grantStatus, 'revoked');

    // 重新签发后再拨回 15 天前，验证老板 Cookie 直派同样绝不复活过期授权
    assert.equal((await bossPost('/api/projects/demo/trust/unsandboxed', {})).status, 200);
    d.store.touchProjectTrustGrantUsed('demo', stale15Days);
    const seqBeforeDirect = d.store.lastEventSeq();
    assert.equal(
      (
        await bossPost('/api/direct-dispatch', {
          projectId: 'demo',
          title: 'H2 防复活直派',
          brief: '验证直派同样不复活 15 天不活跃授权',
          employeeId: 'dev',
        })
      ).status,
      201,
    );
    assert.equal(d.store.getProjectTrustGrant('demo')?.revokeReason, 'idle_expired');
    assert.ok(d.store.listEvents(seqBeforeDirect).some((e) => e.type === 'trust.downgraded'));

    // 重新签发后再验证浏览器 Cookie 显式撤销无沙箱授权 → 立即回落 guarded
    assert.equal((await bossPost('/api/projects/demo/trust/unsandboxed', {})).status, 200);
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

describe('AC-5 Windows Named Pipe 本地 CLI IPC：路径解析、防误调 POSIX fs、白名单与不可伪造标记', () => {
  it('resolveCliSocketPath 在 win32 下生成确定性 \\\\.\\pipe\\xkeel-<sha8(user)>-<sha8(absDataDir)> 且大小写一致', () => {
    const p1 = resolveCliSocketPath('C:\\Users\\Alice\\.xkeel', { platform: 'win32', username: 'Alice' });
    const p2 = resolveCliSocketPath('c:\\users\\alice\\.xkeel\\', { platform: 'win32', username: 'ALICE' });
    const pVerbatim = resolveCliSocketPath('\\\\?\\C:\\Users\\Alice\\.xkeel', { platform: 'win32', username: 'alice' });
    const pOtherUser = resolveCliSocketPath('C:\\Users\\Alice\\.xkeel', { platform: 'win32', username: 'Bob' });
    const pOtherDir = resolveCliSocketPath('D:\\Work\\xkeel-data', { platform: 'win32', username: 'Alice' });

    assert.equal(p1.isNamedPipe, true);
    assert.equal(p1.isFallback, false);
    assert.equal(p1.fallbackDir, null);
    assert.match(p1.socketPath, /^\\\\\.\\pipe\\xkeel-[0-9a-f]{8}-[0-9a-f]{8}$/);
    assert.equal(isWindowsNamedPipePath(p1.socketPath), true);
    assert.equal(p1.socketPath, p2.socketPath, 'Windows 用户名与目录路径应大小写不敏感且去尾斜杠');
    assert.equal(p1.socketPath, pVerbatim.socketPath, '带 \\\\?\\ 前缀的路径应映射到同一 Named Pipe');
    assert.notEqual(p1.socketPath, pOtherUser.socketPath, '不同用户必须隔离 Named Pipe 名称');
    assert.notEqual(p1.socketPath, pOtherDir.socketPath, '不同 dataDir 必须隔离 Named Pipe 名称');

    // Unix 保持既有行为且 isNamedPipe === false
    const unixShort = resolveCliSocketPath('/tmp/xk-u', { platform: 'darwin' });
    assert.equal(unixShort.isNamedPipe, false);
    assert.equal(unixShort.isFallback, false);
    assert.equal(isWindowsNamedPipePath(unixShort.socketPath), false);

    // CliSocketClient 正确识别 Named Pipe
    const pipeClient = new CliSocketClient(p1.socketPath);
    assert.equal(pipeClient.isNamedPipe, true);
    assert.equal(pipeClient.socketPath, p1.socketPath);
  });

  it('prepareCliSocketPath / cleanupCliSocketFile / serveUnix 对 Windows Named Pipe 跳过 mkdir/lstat/unlink/chmod 且仍防重听活 Daemon', async () => {
    const resolved = resolveCliSocketPath('C:\\Users\\Alice\\.xkeel', { platform: 'win32', username: 'Alice' });
    let fsCalls = 0;
    const failFs = (): never => {
      fsCalls += 1;
      throw new Error('Windows Named Pipe 绝不能调用 POSIX 文件系统操作');
    };

    // 1. 无活跃 Daemon 时直接通过，不调用任何 mkdir/lstat/unlink/chmod
    let probedPath: string | null = null;
    await prepareCliSocketPath(resolved, {
      probeAlive: async (sp) => {
        probedPath = sp;
        return false;
      },
      mkdir: failFs as any,
      lstat: failFs as any,
      unlink: failFs as any,
      chmod: failFs as any,
    });
    assert.equal(probedPath, resolved.socketPath);
    assert.equal(fsCalls, 0);

    // 2. 已有活跃 Daemon 时仍探测存活并报 EADDRINUSE
    await assert.rejects(
      prepareCliSocketPath(resolved, {
        probeAlive: async () => true,
        mkdir: failFs as any,
        lstat: failFs as any,
        unlink: failFs as any,
        chmod: failFs as any,
      }),
      (err: unknown) => {
        assert.equal((err as NodeJS.ErrnoException).code, 'EADDRINUSE');
        return true;
      },
    );
    assert.equal(fsCalls, 0);

    // 3. cleanupCliSocketFile 对 Named Pipe 跳过 lstat/unlink
    cleanupCliSocketFile(resolved.socketPath, { lstat: failFs as any, unlink: failFs as any });
    assert.equal(fsCalls, 0);

    // 4. serveUnix 在 win32 下跳过 chmodSync（Windows 真机使用 Named Pipe，非 Windows 使用本地临时 UDS + platform:'win32'）
    const fakeSock =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\xkeel-test-${process.pid}-${Date.now()}`
        : path.join(makeTmp('xkeel-serve-win-'), 's.sock');
    let chmodCalled = 0;
    const srv = await serveUnix(
      createCliSocketFetchHandler((req) => Response.json({ marked: isCliSocketRequest(req) })),
      {
        socketPath: fakeSock,
        platform: 'win32',
        chmodFn: () => {
          chmodCalled += 1;
        },
      },
    );
    try {
      assert.equal(chmodCalled, 0, 'Windows Named Pipe / win32 监听绝不能调用 chmodSync');
      const okRes = await requestUnixSocket<{ marked: boolean }>(fakeSock, '/api/health');
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json.marked, true, '经 CLI IPC 通道的请求必须带不可伪造 WeakSet 标记');

      const deniedRes = await requestUnixSocket(fakeSock, '/api/projects/demo/trust/unsandboxed', { method: 'POST', body: {} });
      assert.equal(deniedRes.status, 403, '高危路由必须继续被 403 硬隔离');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('路由白名单与不可伪造 WeakSet<Request> 标记在跨平台下保持零放宽', async () => {
    assert.equal(isCliSocketRouteAllowed('GET', '/api/health').allowed, true);
    assert.equal(isCliSocketRouteAllowed('POST', '/api/cli/bootstrap-project').allowed, true);
    assert.equal(isCliSocketRouteAllowed('POST', '/api/projects/demo/trust/unsandboxed').allowed, false);
    assert.equal(isCliSocketRouteAllowed('GET', '/api/plans/..\\auth\\login').allowed, false);
    assert.equal(isCliSocketRouteAllowed('GET', '/api/plans/%5cauth').allowed, false);

    const forged = new Request('http://daemon.local/api/health', { headers: { 'x-xkeel-cli-socket': '1' } });
    assert.equal(isCliSocketRequest(forged), false, 'HTTP Header 绝不能伪造 WeakSet 标记');

    let seenMarked = false;
    const wrapped = createCliSocketFetchHandler((req) => {
      seenMarked = isCliSocketRequest(req);
      return Response.json({ ok: true });
    });
    const res = await wrapped(new Request('http://daemon.local/api/health'));
    assert.equal(res.status, 200);
    assert.equal(seenMarked, true);

    const withOrigin = await wrapped(new Request('http://daemon.local/api/health', { headers: { origin: 'http://127.0.0.1:3737' } }));
    assert.equal(withOrigin.status, 403);
  });
});
