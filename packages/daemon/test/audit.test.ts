/**
 * M1.5 本地审计埋点、Token 缓存拆解与隐私开关（P0）完整验收测试（AC-1 ～ AC-8）。
 * 100% 零额度（使用 StubAdapter / 内存 SQLite / 临时目录），不发起任何外部网络请求。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';

import { initialPlan, initialTask, riskPolicyFingerprint, StubAdapter, type StubScript } from '@xkeel/core';

import { DOMESTIC_ACP_SPECS, GenericAcpAdapter } from '../src/adapters/acp-domestic-adapter.ts';
import { CodexAdapter } from '../src/adapters/codex-adapter.ts';
import { ConfigError, ConfigStore, loadCompanyConfig } from '../src/config/company-config.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { Store } from '../src/db/store.ts';
import { Workflow } from '../src/domain/workflow.ts';
import { EventBus } from '../src/events/bus.ts';
import { Orchestrator, startDaemon, type RunningDaemon } from '../src/index.ts';
import {
  auditEnvFromEnv,
  inferTaskKind,
  readRepoGitSha,
  resolveAuditStatus,
  resolveBuildAnchor,
  resolveEffectiveAudit,
  shouldAttachRawLog,
  ToolCallTracker,
  type AuditEnvConfig,
  type BuildAnchor,
} from '../src/runtime/audit.ts';
import { promptTemplateHash } from '../src/runtime/prompts.ts';
import { RawLog, REDACTED, redactLine } from '../src/runtime/raw-log.ts';
import { UsageMeter } from '../src/runtime/usage-meter.ts';
import { XKEEL_VERSION } from '../src/version.ts';
import { makeRepo } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];

after(async () => {
  for (const d of daemons.splice(0)) await d.close().catch(() => undefined);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeTmp(prefix = 'xkeel-audit-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const doneScript = (summary = '完成', extra: StubScript['steps'] = []): StubScript => ({
  steps: [
    ...extra,
    {
      emit: {
        type: 'completed',
        result: { status: 'completed', summary, changed_files: [], verification_notes: 'ok', open_questions: [] },
        finalText: summary,
      },
    },
  ],
});

async function loginBoss(d: RunningDaemon): Promise<string> {
  const res = await fetch(d.loginUrl, { redirect: 'manual' });
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert.ok(cookie, '老板登录应返回 Session Cookie');
  return cookie;
}

async function api(d: RunningDaemon, cookie: string, method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const origin = `http://127.0.0.1:${d.port}`;
  const res = await fetch(`${origin}${p}`, {
    method,
    headers: {
      cookie,
      ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function waitFor<T>(label: string, fn: () => Promise<T | null | false | undefined> | T | null | false | undefined, timeoutMs = 8000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待超时：${label}`);
}

describe('M1.5 P0 本地审计：AC-2 配置优先级、急停与校验', () => {
  it('默认全空为 off 且 RawLog.fromEnv 默认关闭', () => {
    const root = makeTmp();
    const env = auditEnvFromEnv({});
    assert.deepEqual(env, { level: null, rawLog: null, rawLogRetentionDays: null, eventsRetentionDays: null });
    assert.deepEqual(resolveEffectiveAudit(env), { level: 'off', recordRawLog: false });
    assert.equal(RawLog.fromEnv(root, {}).enabled, false);
    assert.equal(RawLog.fromEnv(root, {}).open('t-1'), null);
    assert.equal(RawLog.fromEnv(root, { XKEEL_AUDIT_LEVEL: 'full' }).enabled, true);
    assert.equal(RawLog.fromEnv(root, { XKEEL_RAW_LOG: 'on' }).enabled, true);
    assert.equal(RawLog.fromEnv(root, { XKEEL_AUDIT_LEVEL: 'full', XKEEL_RAW_LOG: 'off' }).enabled, false);
    assert.equal(shouldAttachRawLog(env), true, '未设急停时允许惰性挂载 RawLog 供单项目 full 覆写');
  });

  it('优先级 project > env > company > off；显式 XKEEL_AUDIT_LEVEL=off 急停锁死项目覆盖', () => {
    const companyFull = { level: 'full' as const, rawLogRetentionDays: 7, eventsRetentionDays: 30 };
    const envEmpty = auditEnvFromEnv({});
    assert.deepEqual(resolveEffectiveAudit(envEmpty, companyFull), { level: 'full', recordRawLog: true });
    assert.deepEqual(resolveEffectiveAudit(envEmpty, companyFull, 'off'), { level: 'off', recordRawLog: false });
    assert.deepEqual(resolveEffectiveAudit(envEmpty, undefined, 'metrics'), { level: 'metrics', recordRawLog: false });
    assert.deepEqual(resolveEffectiveAudit(envEmpty, undefined, 'full'), { level: 'full', recordRawLog: true });

    const envMetrics = auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'metrics' });
    assert.deepEqual(resolveEffectiveAudit(envMetrics, companyFull), { level: 'metrics', recordRawLog: false });
    assert.deepEqual(resolveEffectiveAudit(envMetrics, companyFull, 'full'), { level: 'full', recordRawLog: true });

    const envKill = auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'off' });
    assert.equal(shouldAttachRawLog(envKill), false);
    assert.deepEqual(resolveEffectiveAudit(envKill, companyFull, 'full'), { level: 'off', recordRawLog: false }, '急停锁死单项目 full');
    assert.equal(resolveAuditStatus(envKill, companyFull).envLocked, true);

    const envKillWithRaw = auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'off', XKEEL_RAW_LOG: 'on' });
    assert.equal(shouldAttachRawLog(envKillWithRaw), false, 'H-2：显式急停优先于 XKEEL_RAW_LOG=on');
    assert.deepEqual(resolveEffectiveAudit(envKillWithRaw, companyFull, 'full'), { level: 'off', recordRawLog: false });

    const envRawOnOnly = auditEnvFromEnv({ XKEEL_RAW_LOG: 'on' });
    assert.deepEqual(resolveEffectiveAudit(envRawOnOnly, undefined, undefined), { level: 'full', recordRawLog: true }, '默认下 XKEEL_RAW_LOG=on 同步升至 full 保持 off 恒不写 .jsonl');
    assert.deepEqual(resolveEffectiveAudit(envRawOnOnly, undefined, 'off'), { level: 'off', recordRawLog: false }, 'H-2：单项目 auditLevel=off 优先于 XKEEL_RAW_LOG=on');
    assert.deepEqual(resolveEffectiveAudit(envRawOnOnly, { level: 'metrics', rawLogRetentionDays: 14 }, undefined), { level: 'metrics', recordRawLog: true });

    const envRawOff = auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'full', XKEEL_RAW_LOG: 'off' });
    assert.equal(shouldAttachRawLog(envRawOff), false);
    assert.deepEqual(resolveEffectiveAudit(envRawOff, companyFull, 'full'), { level: 'full', recordRawLog: false });
  });

  it('非法环境变量与非法 company.yaml audit 配置均直接抛错拒绝启动', async () => {
    const root = makeTmp();
    assert.throws(() => auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'debug' }), /XKEEL_AUDIT_LEVEL/);
    assert.throws(() => auditEnvFromEnv({ XKEEL_RAW_LOG: 'yes' }), /XKEEL_RAW_LOG/);
    assert.throws(() => auditEnvFromEnv({ XKEEL_RAW_LOG_DAYS: '-1' }), /正整数/);
    assert.throws(() => auditEnvFromEnv({ XKEEL_EVENTS_RETENTION_DAYS: '0' }), /正整数/);
    assert.throws(() => auditEnvFromEnv({ XKEEL_EVENTS_RETENTION_DAYS: '3.5' }), /正整数/);
    assert.throws(() => RawLog.fromEnv(root, { XKEEL_RAW_LOG: 'maybe' }), /XKEEL_RAW_LOG/);

    const badCo = path.join(root, 'bad-co');
    await createCompany({ dir: badCo, name: 'x', mission: 'm', chief: { name: 'c', adapter: 'claude' } });
    writeFileSync(path.join(badCo, '.xkeel', 'company.yaml'), 'name: x\nchief: chief\naudit:\n  level: verbose\n');
    assert.throws(() => loadCompanyConfig(badCo), ConfigError);
    writeFileSync(path.join(badCo, '.xkeel', 'company.yaml'), 'name: x\nchief: chief\naudit:\n  rawLogRetentionDays: 0\n');
    assert.throws(() => loadCompanyConfig(badCo), ConfigError);
  });
});

describe('M1.5 P0 本地审计：AC-1 默认 off 零侵入 vs AC-3/AC-4/AC-5 metrics/full 完整落库', () => {
  const NEW_USAGE_COLS = [
    'cache_read_tokens',
    'cache_write_tokens',
    'thought_tokens',
    'turn_purpose',
    'resumed',
    'effort',
    'execution_mode',
    'prompt_chars',
    'tool_calls_count',
    'tool_summary_json',
    'xkeel_version',
    'xkeel_git_sha',
    'prompt_hash',
    'policy_hash',
  ];
  const NEW_TASK_COLS = [
    'queued_ms',
    'setup_ms',
    'running_ms',
    'verifying_ms',
    'waiting_ms',
    'task_kind',
    'reject_reason_code',
    'cancel_reason_code',
    'xkeel_git_sha',
    'policy_hash',
  ];

  it('AC-1：默认 off 保留基础用量，全部 P0 扩展列为 NULL，且不创建 runs/ 目录', async () => {
    const root = makeTmp();
    const companyDir = path.join(root, 'company');
    const dataDir = path.join(root, 'data');
    const repo = makeRepo(path.join(root, 'repo'));
    await createCompany({ dir: companyDir, name: '测试', mission: 'm', chief: { name: '小总', adapter: 'stub-chief' } });
    await writeCompanyFiles(
      companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\nmodel: m-1\neffort: high\n',
        '.xkeel/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
      },
      'init',
    );
    const dev = new StubAdapter([
      doneScript('完成', [
        { emit: { type: 'tool_call', toolName: 'Read', input: { file_path: '/secret/a.ts' } } },
        { emit: { type: 'usage', inputTokens: 100, outputTokens: 20, costUsd: 0.05, cacheReadTokens: 60, cacheWriteTokens: 10, thoughtTokens: 5 } },
      ]),
    ]);
    const d = await startDaemon({
      dataDir,
      companyDir,
      port: 0,
      watchConfig: false,
      webDir: null,
      rawLog: new RawLog({ dataDir }),
      auditEnv: auditEnvFromEnv({}),
      adapters: new Map([
        ['stub-chief', new StubAdapter([])],
        ['stub-dev', dev],
      ]),
    });
    daemons.push(d);
    const cookie = await loginBoss(d);

    const status = await api(d, cookie, 'GET', '/api/audit/status');
    assert.equal(status.status, 200);
    assert.equal(status.json.level, 'off');
    assert.equal(status.json.rawLogEnabled, false);
    assert.equal(status.json.eventsRetentionDays, null);
    assert.equal(status.json.envLocked, false);

    const dd = await api(d, cookie, 'POST', '/api/direct-dispatch', { projectId: 'demo', title: 'fix: 修 bug', brief: 'b', employeeId: 'dev' });
    assert.equal(dd.status, 201, JSON.stringify(dd.json));
    const taskId = dd.json.task.id as string;
    const planId = dd.json.plan.id as string;
    await waitFor('REVIEWING', () => d.store.getTask(taskId)?.state === 'REVIEWING');

    assert.equal(dev.startedTurns[0]?.recordRawLog, false, 'off 档传给适配器的 recordRawLog 必须为 false');
    assert.equal(existsSync(path.join(dataDir, 'runs')), false, 'off 档不得创建 runs/ 目录');

    const usageRow = d.store.db.prepare('SELECT * FROM usage_stats WHERE task_id = ?').get(taskId) as Record<string, unknown>;
    assert.equal(usageRow.input_tokens, 100);
    assert.equal(usageRow.output_tokens, 20);
    assert.equal(usageRow.cost_usd, 0.05);
    for (const col of NEW_USAGE_COLS) assert.equal(usageRow[col], null, `off 档 usage_stats.${col} 必须为 NULL`);

    const taskRow = d.store.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown>;
    for (const col of NEW_TASK_COLS) assert.equal(taskRow[col], null, `off 档 tasks.${col} 必须为 NULL`);

    // AC-6：off 档传入合法 reasonCode 不落库，非法返回 400
    const bad = await api(d, cookie, 'POST', `/api/tasks/${taskId}/review`, { decision: 'request_changes', feedback: '改', reasonCode: 'nope' });
    assert.equal(bad.status, 400);
    const okRev = await api(d, cookie, 'POST', `/api/tasks/${taskId}/review`, { decision: 'request_changes', feedback: '改', reasonCode: 'code_quality' });
    assert.equal(okRev.status, 200);
    assert.equal((d.store.db.prepare('SELECT reject_reason_code FROM tasks WHERE id = ?').get(taskId) as { reject_reason_code: string | null }).reject_reason_code, null);

    d.store.freezePlan(planId, 'test');
    const badUnf = await api(d, cookie, 'POST', `/api/plans/${planId}/unfreeze`, { verdict: 'bad' });
    assert.equal(badUnf.status, 400);
    const okUnf = await api(d, cookie, 'POST', `/api/plans/${planId}/unfreeze`, { verdict: 'false_positive' });
    assert.equal(okUnf.status, 200);
    assert.equal((d.store.db.prepare('SELECT freeze_verdict FROM plans WHERE id = ?').get(planId) as { freeze_verdict: string | null }).freeze_verdict, null);
  });

  it('AC-2/3/4/5/6：metrics 与单项目 full 覆盖完整落库、零路径泄露、5 段耗时与归因标注', async () => {
    const root = makeTmp();
    const companyDir = path.join(root, 'company');
    const dataDir = path.join(root, 'data');
    const repoMetrics = makeRepo(path.join(root, 'repo-m'));
    const repoOff = makeRepo(path.join(root, 'repo-off'));
    const repoFull = makeRepo(path.join(root, 'repo-full'));
    await createCompany({ dir: companyDir, name: '测试', mission: 'm', chief: { name: '小总', adapter: 'stub-chief' } });
    const passVerifyCmd = process.platform === 'win32' ? 'echo ok' : 'true';
    await writeCompanyFiles(
      companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\nmodel: m-pro\neffort: medium\n',
        '.xkeel/projects/pm.yaml': `id: pm\nname: 指标仓\nrepo: ${JSON.stringify(repoMetrics)}\ntargetBranch: main\nmanager: chief\nverify_cmd: ${JSON.stringify(passVerifyCmd)}\n`,
        '.xkeel/projects/poff.yaml': `id: poff\nname: 保密仓\nrepo: ${JSON.stringify(repoOff)}\ntargetBranch: main\nmanager: chief\nauditLevel: off\n`,
        '.xkeel/projects/pfull.yaml': `id: pfull\nname: 实验仓\nrepo: ${JSON.stringify(repoFull)}\ntargetBranch: main\nmanager: chief\nauditLevel: full\n`,
      },
      'init',
    );

    const dev = new StubAdapter([
      doneScript('r1', [
        { emit: { type: 'session_started', sessionId: 's-1' } },
        { emit: { type: 'tool_call', toolName: 'Read', input: { file_path: '/top/secret/alpha.ts' } } },
        { emit: { type: 'tool_call', toolName: 'Read', input: { file_path: '/top/secret/alpha.ts' } } },
        { emit: { type: 'tool_call', toolName: 'Bash', input: { command: 'echo SUPER_SECRET_CMD' } } },
        { emit: { type: 'tool_call', toolName: 'Edit', input: { file_path: '/top/secret/beta.ts', old: 'x' } } },
        { emit: { type: 'tool_call', toolName: 'Edit', input: { file_path: '/top/secret/beta.ts', old: 'y' } } },
        // 触发 HARD_DENY（读受保护目录 ~/.ssh）记入 toolErrors
        { emit: { type: 'approval_required', request: { approvalId: 'ap-1', toolName: 'Read', input: { file_path: path.join(homedir(), '.ssh', 'id_ed25519') } } } },
        { emit: { type: 'usage', inputTokens: 100, outputTokens: 30, cacheReadTokens: 40, thoughtTokens: 0 } },
        { emit: { type: 'usage', inputTokens: 50, outputTokens: 10, cacheReadTokens: 20, thoughtTokens: 8 } },
      ]),
      doneScript('r2-rework', [{ emit: { type: 'usage', inputTokens: 25, outputTokens: 5 } }]),
      doneScript('r-off', [{ emit: { type: 'usage', inputTokens: 10, outputTokens: 2, cacheReadTokens: 5 } }]),
      doneScript('r-full', [{ emit: { type: 'usage', inputTokens: 12, outputTokens: 3, cacheReadTokens: 6 } }]),
    ]);
    const customAnchor: BuildAnchor = { xkeelVersion: XKEEL_VERSION, xkeelGitSha: 'abc1234', policyHash: riskPolicyFingerprint() };
    const auditEnv: AuditEnvConfig = auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'metrics' });
    const d = await startDaemon({
      dataDir,
      companyDir,
      port: 0,
      watchConfig: false,
      webDir: null,
      rawLog: new RawLog({ dataDir }),
      auditEnv,
      buildAnchor: customAnchor,
      adapters: new Map([
        ['stub-chief', new StubAdapter([])],
        ['stub-dev', dev],
      ]),
    });
    daemons.push(d);
    const cookie = await loginBoss(d);

    const dd = await api(d, cookie, 'POST', '/api/direct-dispatch', { projectId: 'pm', title: 'feat: 新增指标', brief: '实现', employeeId: 'dev' });
    const taskId = dd.json.task.id as string;
    const planId = dd.json.plan.id as string;
    await waitFor('REVIEWING', () => d.store.getTask(taskId)?.state === 'REVIEWING');

    const u1 = d.store.db.prepare('SELECT * FROM usage_stats WHERE task_id = ? ORDER BY started_at').get(taskId) as Record<string, unknown>;
    assert.equal(u1.input_tokens, 150, '总 input_tokens 保持含缓存口径');
    assert.equal(u1.output_tokens, 40, '总 output_tokens 保持含思考链口径');
    assert.equal(u1.cache_read_tokens, 60, 'cache_read_tokens 增量累加');
    assert.equal(u1.cache_write_tokens, null, '未上报的 cache_write_tokens 保持 NULL');
    assert.equal(u1.thought_tokens, 8, 'thought_tokens 增量累加（含显式 0）');
    assert.equal(u1.turn_purpose, 'employee_initial');
    assert.equal(u1.resumed, 0);
    assert.equal(u1.effort, 'medium');
    assert.equal(u1.execution_mode, 'guarded');
    assert.ok(typeof u1.prompt_chars === 'number' && u1.prompt_chars > 50);
    assert.equal(u1.tool_calls_count, 5);
    assert.equal(u1.xkeel_version, XKEEL_VERSION);
    assert.equal(u1.xkeel_git_sha, 'abc1234');
    assert.equal(u1.prompt_hash, promptTemplateHash('employee'));
    assert.equal(u1.policy_hash, customAnchor.policyHash);

    const summaryStr = String(u1.tool_summary_json);
    assert.ok(!summaryStr.includes('/top/secret'), 'tool_summary_json 绝不含文件路径');
    assert.ok(!summaryStr.includes('SUPER_SECRET_CMD'), 'tool_summary_json 绝不含命令原文');
    const summary = JSON.parse(summaryStr);
    assert.deepEqual(summary.byTool, { Bash: 1, Edit: 2, Read: 2 });
    assert.equal(summary.duplicateReads, 1);
    assert.equal(summary.repeatedEdits, 1);
    assert.equal(summary.toolErrors, 1);
    assert.equal(summary.firstEditCallIndex, 4);
    assert.ok(typeof summary.firstEditMs === 'number' && summary.firstEditMs >= 0);

    // 验证任务 5 段耗时非负整数与 task_kind
    const tRow = d.store.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown>;
    assert.equal(tRow.task_kind, 'feature');
    assert.equal(tRow.xkeel_git_sha, 'abc1234');
    assert.equal(tRow.policy_hash, customAnchor.policyHash);
    assert.ok(typeof tRow.queued_ms === 'number' && tRow.queued_ms >= 0);
    assert.ok(typeof tRow.setup_ms === 'number' && tRow.setup_ms >= 0);
    assert.ok(typeof tRow.running_ms === 'number' && tRow.running_ms >= 0);
    assert.ok(typeof tRow.verifying_ms === 'number' && tRow.verifying_ms >= 0);

    // 校验总控对话（chief_chat）也会在 metrics 档落库 turn_purpose / prompt_chars / 锚点
    const chief = new StubAdapter([{ steps: [{ emit: { type: 'usage', inputTokens: 8, outputTokens: 2, cacheReadTokens: 3 } }, { emit: { type: 'completed', result: null, finalText: '收到' } }] }]);
    const dChief = await startDaemon({
      dataDir: path.join(root, 'data-chief'),
      companyDir,
      port: 0,
      watchConfig: false,
      webDir: null,
      auditEnv,
      buildAnchor: customAnchor,
      adapters: new Map([
        ['stub-chief', chief],
        ['stub-dev', new StubAdapter([])],
      ]),
    });
    daemons.push(dChief);
    const chiefCookie = await loginBoss(dChief);
    await api(dChief, chiefCookie, 'POST', '/api/chat', { text: '你好' });
    await waitFor('总控回复', () => (dChief.store.db.prepare("SELECT outcome FROM usage_stats WHERE kind = 'chief'").get() as { outcome?: string } | undefined)?.outcome === 'completed');
    const uChief = dChief.store.db.prepare("SELECT * FROM usage_stats WHERE kind = 'chief'").get() as Record<string, unknown>;
    assert.equal(uChief.turn_purpose, 'chief_chat');
    assert.equal(uChief.cache_read_tokens, 3);
    assert.equal(typeof uChief.prompt_hash, 'string');
    assert.equal((uChief.prompt_hash as string).length, 16);
    assert.notEqual(uChief.prompt_hash, promptTemplateHash('chief'), 'M-6：chief prompt_hash 应纳入真实 chiefPrompt 模板源码');
    assert.equal(uChief.xkeel_git_sha, 'abc1234');

    // 老板打回并带 reasonCode → 下一轮 turn_purpose 变为 review_rework 且 resumed=1
    const rev = await api(d, cookie, 'POST', `/api/tasks/${taskId}/review`, { decision: 'request_changes', feedback: '补充', reasonCode: 'verify_insufficient' });
    assert.equal(rev.status, 200);
    assert.equal(rev.json.task.rejectReasonCode, 'verify_insufficient');
    await waitFor('第二轮完成', () => d.store.db.prepare('SELECT COUNT(*) AS c FROM usage_stats WHERE task_id = ? AND outcome = ?').get(taskId, 'completed') && (d.store.db.prepare('SELECT COUNT(*) AS c FROM usage_stats WHERE task_id = ? AND outcome = ?').get(taskId, 'completed') as { c: number }).c === 2);
    const u2 = (d.store.db.prepare('SELECT * FROM usage_stats WHERE task_id = ? ORDER BY rowid').all(taskId) as Array<Record<string, unknown>>)[1]!;
    assert.equal(u2.turn_purpose, 'review_rework');
    assert.equal(u2.resumed, 1);
    assert.equal(u2.cache_read_tokens, null, '本轮未上报子字段保持 NULL');
    assert.equal(u2.prompt_hash, u1.prompt_hash, '同模板不同任务 prompt_hash 保持稳定');

    // 冻结解冻 verdict（含空体兼容与非法 JSON 400）
    d.store.freezePlan(planId, 'fake drift');
    const badJson = await api(d, cookie, 'POST', `/api/plans/${planId}/unfreeze`, '{broken');
    assert.equal(badJson.status, 400);
    const unf = await api(d, cookie, 'POST', `/api/plans/${planId}/unfreeze`, { verdict: 'false_positive' });
    assert.equal(unf.status, 200);
    assert.equal(unf.json.plan.freezeVerdict, 'false_positive');
    d.store.freezePlan(planId, 'second');
    const unfEmpty = await api(d, cookie, 'POST', `/api/plans/${planId}/unfreeze`, '');
    assert.equal(unfEmpty.status, 200);

    // 取消计划带 reasonCode
    const cancel = await api(d, cookie, 'POST', `/api/plans/${planId}/events`, { type: 'BOSS_CANCEL', reasonCode: 'requirement_changed' });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.plan.cancelReasonCode, 'requirement_changed');

    // 单项目 auditLevel 覆写：poff 不写审计列且 recordRawLog=false；pfull 写审计列且 recordRawLog=true
    const ddOff = await api(d, cookie, 'POST', '/api/direct-dispatch', { projectId: 'poff', title: '保密', brief: 'x', employeeId: 'dev' });
    const tOff = ddOff.json.task.id as string;
    await waitFor('poff REVIEWING', () => d.store.getTask(tOff)?.state === 'REVIEWING');
    const uOff = d.store.db.prepare('SELECT cache_read_tokens, turn_purpose FROM usage_stats WHERE task_id = ?').get(tOff) as Record<string, unknown>;
    assert.equal(uOff.cache_read_tokens, null);
    assert.equal(uOff.turn_purpose, null);
    assert.equal(dev.startedTurns[2]?.recordRawLog, false);

    const ddFull = await api(d, cookie, 'POST', '/api/direct-dispatch', { projectId: 'pfull', title: 'docs: 写文档', brief: 'x', employeeId: 'dev' });
    const tFull = ddFull.json.task.id as string;
    await waitFor('pfull REVIEWING', () => d.store.getTask(tFull)?.state === 'REVIEWING');
    const uFull = d.store.db.prepare('SELECT cache_read_tokens, turn_purpose FROM usage_stats WHERE task_id = ?').get(tFull) as Record<string, unknown>;
    assert.equal(uFull.cache_read_tokens, 6);
    assert.equal(uFull.turn_purpose, 'employee_initial');
    assert.equal(dev.startedTurns[3]?.recordRawLog, true);

    // 非 Git 目录与 Git 仓库子目录均回退 null（M-5：绝不向上误读父仓库）
    const nonGit = makeTmp('xkeel-nongit-');
    assert.equal(resolveBuildAnchor({ repoDir: nonGit }).xkeelGitSha, null);
    const nested = path.join(repoMetrics, 'nested-sub');
    mkdirSync(nested, { recursive: true });
    assert.equal(readRepoGitSha(nested), null, '子目录无 .git 时不得向上误读父仓库 SHA');
    assert.equal(inferTaskKind('docs: 补充说明'), 'docs');
    assert.equal(inferTaskKind('refactor(core): 整理状态'), 'refactor');
    assert.equal(inferTaskKind('补充回归测试'), 'test', 'L-4：回归测试应归入 test 而非 bugfix');
    assert.equal(inferTaskKind('修复登录回归'), 'bugfix');
    assert.equal(inferTaskKind('随便写个标题'), null);

    // ToolCallTracker：显式时钟 + H-3 键名白名单防路径/命令泄露 + 64 键上限
    let tick = 1000;
    const tracker = new ToolCallTracker(() => tick);
    tracker.observeToolCall('Read', { file_path: '/a/b' });
    tick += 420;
    tracker.observeToolCall('Write', { path: '/a/c' });
    tracker.observeToolCall('Read /etc/passwd', {});
    tracker.observeToolCall('bash -c rm', {});
    tracker.observeToolCall('bad..tool', {});
    tracker.observeToolError();
    assert.deepEqual(tracker.summarize(), {
      count: 5,
      summary: { byTool: { Read: 1, Write: 1, other: 3 }, duplicateReads: 0, repeatedEdits: 0, toolErrors: 1, firstEditCallIndex: 2, firstEditMs: 420 },
    });

    const capped = new ToolCallTracker();
    for (let i = 0; i < 80; i++) capped.observeToolCall(`tool_${i}`, {});
    const capRes = capped.summarize();
    assert.equal(capRes.count, 80);
    assert.ok(Object.keys(capRes.summary.byTool).length <= 64, 'byTool 最多保留 64 个键');
    assert.equal(capRes.summary.byTool.other, 17);
  });

  it('AC-3 边界：UsageMeter 显式 0 与 NULL 严格区分', () => {
    const store = new Store(':memory:', new EventBus());
    try {
      const m = new UsageMeter(
        store,
        { turnId: 't-zero', kind: 'employee', adapter: 'a', model: null, employeeId: 'e', projectId: 'p', planId: null, taskId: null },
        { trackAudit: true },
      );
      m.observe({ type: 'usage', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 });
      m.end();
      const row = store.getUsage('t-zero')!;
      assert.equal(row.cache_read_tokens, 0);
      assert.equal(row.cache_write_tokens, null);
      assert.equal(row.thought_tokens, null);
    } finally {
      store.close();
    }
  });

  it('AC-3 正路径：Codex cachedInputTokens/reasoningOutputTokens 与国产 ACP cachedReadTokens/thoughtTokens 透传', async () => {
    const root = makeTmp('xkeel-adapter-pos-');
    const dir = path.join(root, 'wt');
    mkdirSync(dir, { recursive: true });
    const fakeCodex = path.join(root, 'fake-codex-pos.mjs');
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import readline from 'node:readline';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'thread/start') return send({ id: m.id, result: { thread: { id: 't1' } } });
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 'u1' } } });
    send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: 20, outputTokens: 10, cachedInputTokens: 7, reasoningOutputTokens: 3 } } } });
    send({ method: 'turn/completed', params: { turn: { id: 'u1', status: 'completed' } } });
  }
});
`,
    );
    const wrapNodeBin = (name: string, scriptPath: string): string => {
      if (process.platform === 'win32') {
        const cmd = path.join(root, `${name}.cmd`);
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
        return cmd;
      }
      chmodSync(scriptPath, 0o755);
      return scriptPath;
    };
    const fakeCodexBin = wrapNodeBin('fake-codex-pos', fakeCodex);
    const codex = new CodexAdapter({ bin: fakeCodexBin, codexHome: path.join(root, 'ch'), rawLog: new RawLog({ dataDir: path.join(root, 'r1') }) });
    const cHandle = await codex.startTurn({ turnId: 'cp1', cwd: dir, env: {}, prompt: 'hi', mode: 'employee', wallClockMs: 5000 });
    const cEvs = [];
    for await (const e of cHandle.events) cEvs.push(e);
    await codex.close();
    const cu = cEvs.find((e) => e.type === 'usage');
    assert.ok(cu && cu.type === 'usage');
    assert.equal(cu.inputTokens, 20);
    assert.equal(cu.outputTokens, 10);
    assert.equal(cu.cacheReadTokens, 7);
    assert.equal(cu.thoughtTokens, 3);
    assert.equal(existsSync(path.join(root, 'r1', 'runs')), false, 'Codex 缺省 recordRawLog 不落盘');

    const fakeAcp = path.join(root, 'fake-acp-pos.mjs');
    writeFileSync(
      fakeAcp,
      `#!/usr/bin/env node
import readline from 'node:readline';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 's-dom' } });
  if (m.method === 'session/prompt') {
    return send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 9, outputTokens: 4, cachedReadTokens: 2, cachedWriteTokens: 1, thoughtTokens: 1 } } });
  }
});
`,
    );
    const fakeAcpBin = wrapNodeBin('fake-acp-pos', fakeAcp);
    const domestic = new GenericAcpAdapter({ ...DOMESTIC_ACP_SPECS[0]!, bin: fakeAcpBin }, { rawLog: new RawLog({ dataDir: path.join(root, 'r2') }) });
    const dHandle = await domestic.startTurn({ turnId: 'dp1', cwd: dir, env: {}, prompt: 'hi', mode: 'employee', executionMode: 'guarded', wallClockMs: 5000 });
    const dEvs = [];
    for await (const e of dHandle.events) dEvs.push(e);
    await domestic.close();
    const du = dEvs.find((e) => e.type === 'usage');
    assert.ok(du && du.type === 'usage', `国产 ACP 应产出 usage，实际：${JSON.stringify(dEvs)}`);
    assert.equal(du.inputTokens, 12);
    assert.equal(du.outputTokens, 5);
    assert.equal(du.cacheReadTokens, 2);
    assert.equal(du.cacheWriteTokens, 1);
    assert.equal(du.thoughtTokens, 1);
    assert.equal(existsSync(path.join(root, 'r2', 'runs')), false, '国产 ACP 缺省 recordRawLog 不落盘');
  });

  it('H-4 / AC-5 / M-2：5 段耗时互斥不重复计费（含 waiting_ms 与 setup_ms），startDaemon 缺省读 process.env 急停，主管轮次记 manager_plan', async () => {
    const root = makeTmp('xkeel-phase-');
    const companyDir = path.join(root, 'company');
    const dataDir = path.join(root, 'data');
    const repo = makeRepo(path.join(root, 'repo'));
    await createCompany({ dir: companyDir, name: 'c', mission: 'm', chief: { name: '小总', adapter: 'stub-mgr' } });
    await writeCompanyFiles(
      companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: dev\nrole: developer\nadapter: stub-dev\n',
        '.xkeel/projects/demo.yaml': `id: demo\nname: demo\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
      },
      'init',
    );
    const store = new Store(path.join(root, 'phase.db'), new EventBus());
    const config = new ConfigStore(companyDir, { dataDir });
    let nowMs = 1_000_000;
    const dev = new StubAdapter([
      {
        steps: [
          { run: async () => void (nowMs += 200) },
          { emit: { type: 'approval_required', request: { approvalId: 'ap-wait', toolName: 'Read', input: { file_path: '.env' } } } },
          {
            awaitApproval: 'ap-wait',
            onAllow: [
              { run: async () => void (nowMs += 300) },
              { emit: { type: 'completed', result: { status: 'completed', summary: 'ok', changed_files: [], verification_notes: 'ok', open_questions: [] }, finalText: 'ok' } },
            ],
            onDeny: [],
          },
        ],
      },
    ]);
    const mgr = new StubAdapter([
      { steps: [{ emit: { type: 'completed', result: null, finalText: 'planned' } }] },
      { steps: [{ emit: { type: 'completed', result: null, finalText: 'replanned' } }] },
    ]);
    const orch = new Orchestrator({
      store,
      workflow: new Workflow(store),
      config,
      adapters: new Map([
        ['stub-dev', dev],
        ['stub-mgr', mgr],
      ]),
      dataDir,
      mcpUrl: () => 'http://127.0.0.1:1/mcp',
      now: () => nowMs,
      limits: { managerDebounceMs: 5 },
      auditEnv: auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'metrics' }),
      buildAnchor: { xkeelVersion: XKEEL_VERSION, xkeelGitSha: 'deadbee', policyHash: '0123456789abcdef' },
    });
    // 发起一条需要主管规划的计划，验证 manager_plan
    const mp = await orch.createPlan({ projectId: 'demo', title: '规划测试', goal: 'g', inputTrust: 'trusted_local' });
    await orch.bossPlanEvent(mp.id, 'BOSS_REQUEST');
    await waitFor('主管完成', () => store.db.prepare("SELECT turn_purpose FROM usage_stats WHERE kind = 'manager'").get());
    const mu = store.db.prepare("SELECT turn_purpose FROM usage_stats WHERE kind = 'manager'").get() as { turn_purpose: string };
    assert.equal(mu.turn_purpose, 'manager_plan');
    // 取消计划（先转 PLAN_PENDING 再 BOSS_CANCEL）写入 cancel_reason_code
    const p2 = await orch.createPlan({ projectId: 'demo', title: '取消测试', goal: 'g', inputTrust: 'trusted_local' });
    store.updatePlanState(p2.id, p2.version, 'PLAN_PENDING', p2.ctx);
    await orch.bossPlanEvent(p2.id, 'BOSS_CANCEL', 'no', undefined, 'requirement_changed');
    assert.equal((store.db.prepare('SELECT cancel_reason_code FROM plans WHERE id = ?').get(p2.id) as { cancel_reason_code: string }).cancel_reason_code, 'requirement_changed');

    // 验证直派任务触发 APPROVAL_PENDING 后的 waiting_ms 与精确互斥耗时（200 + 300 running，750 waiting）
    const dd = await orch.directDispatch({ projectId: 'demo', title: 't', brief: 'b', employeeId: 'dev' });
    await waitFor('审批挂起', () => store.getTask(dd.task.id)?.state === 'APPROVAL_PENDING');
    nowMs += 750;
    await orch.bossTaskEvent(dd.task.id, 'APPROVAL_ALLOWED');
    await waitFor('待验收', () => store.getTask(dd.task.id)?.state === 'REVIEWING');
    const phaseRow = store.db.prepare('SELECT queued_ms, setup_ms, running_ms, waiting_ms FROM tasks WHERE id = ?').get(dd.task.id) as {
      queued_ms: number;
      setup_ms: number;
      running_ms: number;
      waiting_ms: number;
    };
    assert.equal(phaseRow.running_ms, 500, 'running_ms 精确等于 200 + 300，绝不计入 waiting_ms');
    assert.equal(phaseRow.waiting_ms, 750, 'waiting_ms 精确等于 750');
    assert.equal(phaseRow.queued_ms + phaseRow.setup_ms + phaseRow.running_ms + phaseRow.waiting_ms, 1250, '各阶段互斥求和严格等于总推进时长');

    // 验证 REPLAN_REQUESTED 不污染 cancel_reason_code，仅写入 plan.audit_reason 事件
    const pReplan = await orch.createPlan({ projectId: 'demo', title: '重规划测试', goal: 'g', inputTrust: 'trusted_local' });
    store.updatePlanState(pReplan.id, pReplan.version, 'PLAN_PENDING', pReplan.ctx);
    await orch.bossPlanEvent(pReplan.id, 'REPLAN_REQUESTED', '再拆细一点', undefined, 'scope_too_coarse');
    assert.equal((store.db.prepare('SELECT cancel_reason_code FROM plans WHERE id = ?').get(pReplan.id) as { cancel_reason_code: string | null }).cancel_reason_code, null);
    assert.ok(store.listEntityEvents('plan', pReplan.id).some((e) => e.type === 'plan.audit_reason'));

    await orch.close();
    store.close();
    config.close();

    // 独立验证 M-2 与 N-1：
    // 1) startDaemon 不传 auditEnv 时读取 process.env.XKEEL_AUDIT_LEVEL=off 急停；
    // 2) 环境变量干净、不传 auditEnv、即使传入已启用的 RawLog 实例，档位仍保持 off 且绝不创建 runs/ 或写入扩展列（N-1）。
    const prevEnv = process.env.XKEEL_AUDIT_LEVEL;
    const prevRaw = process.env.XKEEL_RAW_LOG;
    process.env.XKEEL_AUDIT_LEVEL = 'off';
    delete process.env.XKEEL_RAW_LOG;
    try {
      const dKill = await startDaemon({
        dataDir: path.join(root, 'data-kill'),
        companyDir,
        port: 0,
        watchConfig: false,
        webDir: null,
        rawLog: new RawLog({ dataDir: path.join(root, 'data-kill') }),
        adapters: new Map(),
      });
      daemons.push(dKill);
      assert.equal(dKill.orchestrator.auditStatus().envLocked, true);
      assert.equal(dKill.orchestrator.auditStatus().rawLogEnabled, false);

      delete process.env.XKEEL_AUDIT_LEVEL;
      const cleanData = path.join(root, 'data-clean-raw');
      const cleanDev = new StubAdapter([
        doneScript('ok', [{ emit: { type: 'usage', inputTokens: 15, outputTokens: 5, cacheReadTokens: 9 } }]),
      ]);
      const dClean = await startDaemon({
        dataDir: cleanData,
        companyDir,
        port: 0,
        watchConfig: false,
        webDir: null,
        rawLog: new RawLog({ dataDir: cleanData }),
        adapters: new Map([['stub-dev', cleanDev]]),
      });
      daemons.push(dClean);
      assert.equal(dClean.orchestrator.auditStatus().level, 'off', 'N-1：传入 RawLog 实例不得悄悄抬档到 full');
      assert.equal(dClean.orchestrator.auditStatus().rawLogEnabled, false);
      const cleanCookie = await loginBoss(dClean);
      const ddClean = await api(dClean, cleanCookie, 'POST', '/api/direct-dispatch', { projectId: 'demo', title: 'fix: x', brief: 'b', employeeId: 'dev' });
      const tid = ddClean.json.task.id as string;
      await waitFor('clean REVIEWING', () => dClean.store.getTask(tid)?.state === 'REVIEWING');
      assert.equal(cleanDev.startedTurns[0]?.recordRawLog, false);
      assert.equal(existsSync(path.join(cleanData, 'runs')), false, 'N-1：不得创建 runs/ 目录');
      const uClean = dClean.store.db.prepare('SELECT cache_read_tokens, turn_purpose FROM usage_stats WHERE task_id = ?').get(tid) as Record<string, unknown>;
      assert.equal(uClean.cache_read_tokens, null);
      assert.equal(uClean.turn_purpose, null);
    } finally {
      if (prevEnv === undefined) delete process.env.XKEEL_AUDIT_LEVEL;
      else process.env.XKEEL_AUDIT_LEVEL = prevEnv;
      if (prevRaw === undefined) delete process.env.XKEEL_RAW_LOG;
      else process.env.XKEEL_RAW_LOG = prevRaw;
    }

    // N-2：promptTemplateHash 不同模板源码不撞缓存键
    assert.notEqual(promptTemplateHash('chief', 'template-A'), promptTemplateHash('chief', 'template-B'));
  });
});

describe('M1.5 P0 本地审计：AC-7 强脱敏与 events 可选滚动清理 + AC-8 v9→v10 迁移', () => {
  it('AC-7：redactLine 拦截常见密钥前缀、PEM 私钥与 Bearer', () => {
    const samples = [
      'key=sk-ant-api03-abcdefghijklmnopqrstuvwx',
      'KEY_sk-ant-api03-zyxwvutsrqponmlkjihgfedcba-',
      'openai=sk-proj-abcdefghijklmnopqrstuvwxyz1234',
      'VAR_sk-abcdefghijklmnopqrstuvwxyz1234',
      'gh=ghp_1234567890abcdefghijklmnopqrstuv',
      'ghpat=github_pat_1234567890abcdefghijklmnopqrstuv',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'gcp=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqeQe',
      'slack=xoxb-1234567890-abcdef',
      'auth=Bearer tok_secret_value_12345',
      'pem=-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEA\\n-----END RSA PRIVATE KEY-----',
    ];
    const line = JSON.stringify({ text: samples.join(' | ') });
    const out = redactLine(line, ['runtime-secret-999']);
    for (const forbidden of ['sk-ant-', 'zyxwvuts', 'sk-proj-', 'sk-abcdef', 'ghp_', 'github_pat_', 'AKIAIOSFODNN7EXAMPLE', 'AIzaSyDaGm', 'xoxb-', 'tok_secret_value', 'BEGIN RSA PRIVATE KEY', 'MIIEowIBAAKCAQEA']) {
      assert.ok(!out.includes(forbidden), `脱敏后不应残留 ${forbidden}：${out}`);
    }
    assert.ok(!out.includes(`${REDACTED}-`), 'L-1：结尾带连字符的密钥不得残留尾巴');
    assert.ok(out.includes(REDACTED));
  });

  it('AC-7 / M-3：events 默认不清理；显式设置保留天数仅分批清理终态实体与 system 事件，保留活跃实体事件', () => {
    const store = new Store(':memory:', new EventBus());
    try {
      const oldTs = '2026-11-01T00:00:00.000Z';
      const newTs = '2026-12-16T12:00:00.000Z';
      const pCtx = JSON.stringify(initialPlan().ctx);
      const tCtx = JSON.stringify(initialTask('boss').ctx);
      store.db.prepare("INSERT INTO plans (id, project_id, title, goal, state, ctx_json, version, created_at, updated_at) VALUES ('p-active', 'd', 'a', 'g', 'EXECUTING', ?, 0, ?, ?)").run(pCtx, oldTs, oldTs);
      store.db.prepare("INSERT INTO plans (id, project_id, title, goal, state, ctx_json, version, created_at, updated_at) VALUES ('p-done', 'd', 'b', 'g', 'MERGED', ?, 0, ?, ?)").run(pCtx, oldTs, oldTs);
      store.db.prepare("INSERT INTO tasks (id, plan_id, title, brief, employee_id, depends_on_json, state, ctx_json, version, created_at, updated_at) VALUES ('t-active', 'p-active', 'a', 'b', 'dev', '[]', 'RUNNING', ?, 0, ?, ?)").run(tCtx, oldTs, oldTs);
      store.db.prepare("INSERT INTO tasks (id, plan_id, title, brief, employee_id, depends_on_json, state, ctx_json, version, created_at, updated_at) VALUES ('t-done', 'p-done', 'b', 'b', 'dev', '[]', 'COMPLETED', ?, 0, ?, ?)").run(tCtx, oldTs, oldTs);

      const ins = store.db.prepare('INSERT INTO events (ts, entity_type, entity_id, type, payload_json) VALUES (?, ?, ?, ?, ?)');
      ins.run(oldTs, 'system', 's', 'old.sys', '{}');
      ins.run(oldTs, 'plan', 'p-active', 'old.plan.active', '{}');
      ins.run(oldTs, 'plan', 'p-done', 'old.plan.done', '{}');
      ins.run(oldTs, 'task', 't-active', 'old.task.active', '{}');
      ins.run(oldTs, 'task', 't-done', 'old.task.done', '{}');
      ins.run(newTs, 'system', 's', 'new.sys', '{}');

      assert.equal(store.pruneEventsOlderThan(0), 0);
      // 使用 batchSize=2 验证分批删除
      const removed = store.pruneEventsOlderThan(30, new Date('2026-12-17T00:00:00.000Z'), 2);
      assert.equal(removed, 3, '仅删除 old.sys、old.plan.done、old.task.done');
      const left = (store.db.prepare('SELECT type FROM events ORDER BY type').all() as Array<{ type: string }>).map((r) => r.type);
      assert.deepEqual(left, ['new.sys', 'old.plan.active', 'old.task.active']);
    } finally {
      store.close();
    }
  });

  it('AC-8：真实 v9 库升级至 v10，自动 VACUUM INTO 备份且历史行与索引完整', () => {
    const root = makeTmp('xkeel-migv10-');
    const file = path.join(root, 'xkeel.db');
    const db = new DatabaseSync(file);
    migrate(db, MIGRATIONS.filter((m) => m.version <= 9));
    const plan = initialPlan();
    const task = initialTask('manager');
    const now = '2026-12-16T12:00:00.000Z';
    db.prepare('INSERT INTO plans (id, project_id, title, goal, state, ctx_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)').run(
      'plan-v9',
      'demo',
      '旧计划',
      'g',
      plan.state,
      JSON.stringify(plan.ctx),
      now,
      now,
    );
    db.prepare('INSERT INTO tasks (id, plan_id, title, brief, employee_id, depends_on_json, state, ctx_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)').run(
      'task-v9',
      'plan-v9',
      '旧任务',
      'b',
      'dev',
      '[]',
      task.state,
      JSON.stringify(task.ctx),
      now,
      now,
    );
    db.prepare('INSERT INTO usage_stats (turn_id, kind, adapter, started_at, input_tokens, output_tokens, outcome) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'u-v9',
      'employee',
      'claude',
      now,
      42,
      8,
      'completed',
    );
    db.close();

    const store = new Store(file, new EventBus());
    try {
      const ver = (store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      assert.equal(ver, MIGRATIONS.at(-1)!.version);
      const backups = readdirSync(path.join(root, 'backups'));
      assert.ok(backups.some((f) => /^xkeel-v9-.*\.db$/.test(f)), `应生成 v9 备份，实际：${JSON.stringify(backups)}`);
      assert.equal(store.getPlan('plan-v9')?.title, '旧计划');
      assert.equal(store.getTask('task-v9')?.title, '旧任务');
      const u = store.getUsage('u-v9')!;
      assert.equal(u.input_tokens, 42);
      assert.equal(u.cache_read_tokens, null);
      const idxs = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
      assert.ok(idxs.includes('idx_usage_purpose'));
      assert.ok(idxs.includes('idx_usage_sha'));
    } finally {
      store.close();
    }
  });
});
