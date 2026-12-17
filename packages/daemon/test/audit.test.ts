/**
 * M1.5 本地审计埋点、Token 缓存拆解与隐私开关（P0）完整验收测试（AC-1 ～ AC-8）。
 * 100% 零额度（使用 StubAdapter / 内存 SQLite / 临时目录），不发起任何外部网络请求。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';

import { initialPlan, initialTask, riskPolicyFingerprint, StubAdapter, type StubScript } from '@xkeel/core';

import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { Store } from '../src/db/store.ts';
import { EventBus } from '../src/events/bus.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import {
  auditEnvFromEnv,
  inferTaskKind,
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
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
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
    assert.equal(shouldAttachRawLog(envKillWithRaw), true);
    assert.deepEqual(resolveEffectiveAudit(envKillWithRaw, companyFull, 'full'), { level: 'off', recordRawLog: true });

    const envRawOff = auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'full', XKEEL_RAW_LOG: 'off' });
    assert.equal(shouldAttachRawLog(envRawOff), false);
    assert.deepEqual(resolveEffectiveAudit(envRawOff, companyFull, 'full'), { level: 'full', recordRawLog: false });
  });

  it('非法环境变量直接抛错拒绝启动', () => {
    const root = makeTmp();
    assert.throws(() => auditEnvFromEnv({ XKEEL_AUDIT_LEVEL: 'debug' }), /XKEEL_AUDIT_LEVEL/);
    assert.throws(() => auditEnvFromEnv({ XKEEL_RAW_LOG: 'yes' }), /XKEEL_RAW_LOG/);
    assert.throws(() => auditEnvFromEnv({ XKEEL_RAW_LOG_DAYS: '-1' }), /正整数/);
    assert.throws(() => auditEnvFromEnv({ XKEEL_EVENTS_RETENTION_DAYS: '0' }), /正整数/);
    assert.throws(() => auditEnvFromEnv({ XKEEL_EVENTS_RETENTION_DAYS: '3.5' }), /正整数/);
    assert.throws(() => RawLog.fromEnv(root, { XKEEL_RAW_LOG: 'maybe' }), /XKEEL_RAW_LOG/);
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
    await writeCompanyFiles(
      companyDir,
      {
        '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: stub-dev\nmodel: m-pro\neffort: medium\n',
        '.xkeel/projects/pm.yaml': `id: pm\nname: 指标仓\nrepo: ${JSON.stringify(repoMetrics)}\ntargetBranch: main\nmanager: chief\nverify_cmd: "true"\n`,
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
    assert.equal(uChief.prompt_hash, promptTemplateHash('chief'));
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

    // 非 Git 目录 anchor 回退 null
    const nonGit = makeTmp('xkeel-nongit-');
    assert.equal(resolveBuildAnchor({ repoDir: nonGit }).xkeelGitSha, null);
    assert.equal(inferTaskKind('docs: 补充说明'), 'docs');
    assert.equal(inferTaskKind('refactor(core): 整理状态'), 'refactor');
    assert.equal(inferTaskKind('随便写个标题'), null);

    // ToolCallTracker 独立验证显式时钟
    let tick = 1000;
    const tracker = new ToolCallTracker(() => tick);
    tracker.observeToolCall('Read', { file_path: '/a/b' });
    tick += 420;
    tracker.observeToolCall('Write', { path: '/a/c' });
    tracker.observeToolError();
    assert.deepEqual(tracker.summarize(), {
      count: 2,
      summary: { byTool: { Read: 1, Write: 1 }, duplicateReads: 0, repeatedEdits: 0, toolErrors: 1, firstEditCallIndex: 2, firstEditMs: 420 },
    });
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
});

describe('M1.5 P0 本地审计：AC-7 强脱敏与 events 可选滚动清理 + AC-8 v9→v10 迁移', () => {
  it('AC-7：redactLine 拦截常见密钥前缀、PEM 私钥与 Bearer', () => {
    const samples = [
      'key=sk-ant-api03-abcdefghijklmnopqrstuvwx',
      'openai=sk-proj-abcdefghijklmnopqrstuvwxyz1234',
      'classic=sk-abcdefghijklmnopqrstuvwxyz1234',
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
    for (const forbidden of ['sk-ant-', 'sk-proj-', 'sk-abcdef', 'ghp_', 'github_pat_', 'AKIAIOSFODNN7EXAMPLE', 'AIzaSyDaGm', 'xoxb-', 'tok_secret_value', 'BEGIN RSA PRIVATE KEY', 'MIIEowIBAAKCAQEA']) {
      assert.ok(!out.includes(forbidden), `脱敏后不应残留 ${forbidden}：${out}`);
    }
    assert.ok(out.includes(REDACTED));
  });

  it('AC-7：events 默认不清理；显式设置保留天数仅清理更早记录且保留主表', () => {
    const store = new Store(':memory:', new EventBus());
    try {
      const oldTs = '2026-11-01T00:00:00.000Z';
      const newTs = '2026-12-16T12:00:00.000Z';
      store.db.prepare('INSERT INTO events (ts, entity_type, entity_id, type, payload_json) VALUES (?, ?, ?, ?, ?)').run(oldTs, 'system', 's', 'old.ev', '{}');
      store.db.prepare('INSERT INTO events (ts, entity_type, entity_id, type, payload_json) VALUES (?, ?, ?, ?, ?)').run(newTs, 'system', 's', 'new.ev', '{}');
      assert.equal(store.pruneEventsOlderThan(0), 0);
      assert.equal((store.db.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c, 2);
      const removed = store.pruneEventsOlderThan(30, new Date('2026-12-17T00:00:00.000Z'));
      assert.equal(removed, 1);
      const left = store.db.prepare('SELECT type FROM events').all() as Array<{ type: string }>;
      assert.deepEqual(left.map((r) => r.type), ['new.ev']);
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
      assert.equal(ver, 10);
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
