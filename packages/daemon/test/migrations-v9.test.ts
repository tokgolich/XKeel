/**
 * 迁移 v9（overnight_trust_and_resume）与 Store 新增读写接口测试（T004）。
 * 覆盖：全新初始化、真实 v8 带数据升级 + VACUUM INTO 自动备份、备份失败中止、
 * 新增表/列默认值、project_trust_grants CRUD、daemon_git_writes、
 * plans 过夜/单调收紧/冻结、tasks 权限/会话/进程身份/快照/分离续跑计数/沙箱拒绝去重。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';

import { initialPlan, initialTask } from '@xkeel/core';

import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { MAX_SANDBOX_DENIAL_LENGTH, MAX_SANDBOX_DENIALS, Store } from '../src/db/store.ts';
import { Workflow } from '../src/domain/workflow.ts';
import { EventBus } from '../src/events/bus.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function tmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'xkeel-migv9-'));
  roots.push(dir);
  return dir;
}

function userVersion(dbFile: string): number {
  const db = new DatabaseSync(dbFile);
  try {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

function createV8Database(): { dir: string; file: string } {
  const dir = tmpDir();
  const file = path.join(dir, 'xkeel.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  const v = migrate(
    db,
    MIGRATIONS.filter((m) => m.version <= 8),
  );
  assert.equal(v, 8);

  const plan = initialPlan();
  const task = initialTask('manager');
  const now = '2026-12-15T10:00:00.000Z';
  db.prepare('INSERT INTO plans (id, project_id, title, goal, state, ctx_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)').run(
    'plan-v8',
    'demo',
    '既有 v8 计划',
    '验证从 v8 无损升级',
    plan.state,
    JSON.stringify(plan.ctx),
    now,
    now,
  );
  db.prepare(
    'INSERT INTO tasks (id, plan_id, title, brief, employee_id, depends_on_json, owned_paths_json, state, ctx_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
  ).run('task-v8', 'plan-v8', '既有 v8 任务', '描述', 'dev', '[]', '["src/a.ts"]', task.state, JSON.stringify(task.ctx), now, now);
  db.close();
  return { dir, file };
}

describe('数据库迁移 v9（overnight_trust_and_resume）', () => {
  it('全新内存库初始化到 v9，所有新表、索引与列齐全且跳过备份', () => {
    const store = new Store(':memory:', new EventBus());
    try {
      const version = (store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      assert.equal(version, MIGRATIONS.at(-1)!.version);

      const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
      assert.ok(tables.includes('project_trust_grants'));
      assert.ok(tables.includes('daemon_git_writes'));

      const indexes = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
      assert.ok(indexes.includes('idx_daemon_git_writes_project_ref'));

      const planCols = (store.db.prepare('PRAGMA table_info(plans)').all() as Array<{ name: string }>).map((c) => c.name);
      for (const col of ['input_trust', 'overnight_enabled', 'overnight_deadline_at', 'max_crash_resumes', 'frozen_reason']) {
        assert.ok(planCols.includes(col), `plans 应包含列 ${col}`);
      }

      const taskCols = (store.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
      for (const col of [
        'requested_mode',
        'effective_mode',
        'session_adapter',
        'active_pgid',
        'active_proc_started_at',
        'active_proc_cmd_sig',
        'pre_run_git_snapshot_json',
        'resume_after_at',
        'rate_limit_resume_count',
        'crash_resume_count',
        'sandbox_denials_json',
      ]) {
        assert.ok(taskCols.includes(col), `tasks 应包含列 ${col}`);
      }
    } finally {
      store.close();
    }
  });

  it('从真实 v8 库升级到 v9：升级前自动 VACUUM INTO 备份且既有行获得向后兼容默认值', () => {
    const { dir, file } = createV8Database();
    const store = new Store(file, new EventBus());
    try {
      assert.equal(userVersion(file), MIGRATIONS.at(-1)!.version);

      // 校验备份已落盘、版本为 8、权限 0600 且保留原始数据
      const backupsDir = path.join(dir, 'backups');
      assert.ok(existsSync(backupsDir));
      const files = readdirSync(backupsDir).filter((n) => n.startsWith('xkeel-v8-') && n.endsWith('.db'));
      assert.equal(files.length, 1);
      const backupFile = path.join(backupsDir, files[0]!);
      if (process.platform !== 'win32') {
        assert.equal(statSync(backupFile).mode & 0o777, 0o600);
      }
      assert.equal(userVersion(backupFile), 8);
      const backupDb = new DatabaseSync(backupFile);
      try {
        const oldPlan = backupDb.prepare('SELECT title FROM plans WHERE id = ?').get('plan-v8') as { title: string };
        assert.equal(oldPlan.title, '既有 v8 计划');
      } finally {
        backupDb.close();
      }

      // 校验升级后既有 Plan / Task 的默认值
      const p = store.getPlan('plan-v8');
      assert.ok(p);
      assert.equal(p.inputTrust, 'trusted_local');
      assert.equal(p.overnightEnabled, false);
      assert.equal(p.overnightDeadlineAt, null);
      assert.equal(p.maxCrashResumes, 3);
      assert.equal(p.frozenReason, null);

      const t = store.getTask('task-v8');
      assert.ok(t);
      assert.equal(t.requestedMode, null);
      assert.equal(t.effectiveMode, 'guarded');
      assert.equal(t.sessionAdapter, null);
      assert.equal(t.activePgid, null);
      assert.equal(t.activeProcStartedAt, null);
      assert.equal(t.activeProcCmdSig, null);
      assert.equal(t.preRunGitSnapshotJson, null);
      assert.equal(t.resumeAfterAt, null);
      assert.equal(t.rateLimitResumeCount, 0);
      assert.equal(t.crashResumeCount, 0);
      assert.deepEqual(t.sandboxDenials, []);
      assert.deepEqual(t.ownedPaths, ['src/a.ts']);
    } finally {
      store.close();
    }
  });

  it('从 v8 升级时若 backups 不可写则拒绝启动且数据停留在 v8', () => {
    const { dir, file } = createV8Database();
    writeFileSync(path.join(dir, 'backups'), 'occupied-file');
    assert.throws(() => new Store(file, new EventBus()), /迁移前备份失败，已中止升级/);
    assert.equal(userVersion(file), 8);
  });
});

describe('Store v9 读写接口', () => {
  function setupStore() {
    const store = new Store(':memory:', new EventBus());
    const initP = initialPlan();
    const plan = store.insertPlan({ id: 'p1', projectId: 'proj1', title: '计划一', goal: '目标', state: initP.state, ctx: initP.ctx });
    const initT = initialTask('manager');
    const task = store.insertTask({ id: 't1', planId: 'p1', title: '任务一', brief: '内容', employeeId: 'dev', dependsOn: [], state: initT.state, ctx: initT.ctx });
    return { store, plan, task };
  }

  it('project_trust_grants CRUD：upsert / get / list / touchUsed / revoke；DDL CHECK 拒绝非 unsandboxed', () => {
    const { store } = setupStore();
    try {
      assert.equal(store.getProjectTrustGrant('proj1'), null);
      assert.deepEqual(store.listProjectTrustGrants(), []);

      // DDL CHECK 约束拒绝非法 mode
      assert.throws(
        () =>
          store.db
            .prepare(
              `INSERT INTO project_trust_grants (project_id, machine_id_hash, repo_realpath, remote_origin_safe, mode, granted_at, expires_at, last_used_at)
               VALUES ('bad', 'h', '/tmp', '', 'guarded', '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z', '2026-12-01T00:00:00Z')`,
            )
            .run(),
        /CHECK constraint failed/i,
      );

      const g1 = store.upsertProjectTrustGrant({
        projectId: 'proj1',
        machineIdHash: 'hash-machine-1',
        repoRealpath: '/tmp/repo1',
        remoteOriginSafe: 'https://github.com/org/repo1.git',
        mode: 'unsandboxed',
        grantedAt: '2026-12-01T00:00:00.000Z',
        expiresAt: '2026-12-31T00:00:00.000Z',
        lastUsedAt: '2026-12-01T00:00:00.000Z',
        latestTagSnapshot: 'tag-hash-1',
        deployFilesHash: 'deploy-hash-1',
        revokedAt: null,
        revokeReason: null,
      });
      assert.equal(g1.projectId, 'proj1');
      assert.equal(g1.mode, 'unsandboxed');
      assert.equal(g1.revokedAt, null);

      const touched = store.touchProjectTrustGrantUsed('proj1', '2026-12-10T12:00:00.000Z');
      assert.ok(touched);
      assert.equal(touched.lastUsedAt, '2026-12-10T12:00:00.000Z');
      assert.equal(store.touchProjectTrustGrantUsed('missing', '2026-12-10T12:00:00.000Z'), null);

      const revoked = store.revokeProjectTrustGrant('proj1', 'remote_changed', '2026-12-12T00:00:00.000Z');
      assert.ok(revoked);
      assert.equal(revoked.revokedAt, '2026-12-12T00:00:00.000Z');
      assert.equal(revoked.revokeReason, 'remote_changed');
      // 已撤销的授权不能再刷新 last_used_at
      assert.equal(store.touchProjectTrustGrantUsed('proj1', '2026-12-13T00:00:00.000Z'), null);
      assert.equal(store.getProjectTrustGrant('proj1')?.lastUsedAt, '2026-12-10T12:00:00.000Z');

      // 重新签发（upsert 覆盖并清零 revoked_at）
      const renewed = store.upsertProjectTrustGrant({
        ...revoked,
        grantedAt: '2026-12-15T00:00:00.000Z',
        expiresAt: '2027-01-14T00:00:00.000Z',
        lastUsedAt: '2026-12-15T00:00:00.000Z',
        revokedAt: null,
        revokeReason: null,
      });
      assert.equal(renewed.revokedAt, null);
      assert.equal(store.listProjectTrustGrants().length, 1);
    } finally {
      store.close();
    }
  });

  it('daemon_git_writes：登记、按时间查询与清理', () => {
    const { store } = setupStore();
    try {
      const w1 = store.recordDaemonGitWrite({
        id: 'w1',
        projectId: 'proj1',
        refName: 'refs/heads/xkeel/plan-1',
        newOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        recordedAt: '2026-12-16T01:00:00.000Z',
      });
      const w2 = store.recordDaemonGitWrite({
        id: 'w2',
        projectId: 'proj1',
        refName: 'refs/heads/main',
        newOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        recordedAt: '2026-12-16T02:00:00.000Z',
      });
      store.recordDaemonGitWrite({
        id: 'w3',
        projectId: 'proj2',
        refName: 'refs/heads/main',
        newOid: 'cccccccccccccccccccccccccccccccccccccccc',
        recordedAt: '2026-12-16T03:00:00.000Z',
      });

      assert.deepEqual(store.listDaemonGitWrites('proj1'), [w1, w2]);
      assert.deepEqual(store.listDaemonGitWrites('proj1', '2026-12-16T01:30:00.000Z'), [w2]);

      const pruned = store.pruneDaemonGitWrites('2026-12-16T01:30:00.000Z');
      assert.equal(pruned, 1);
      assert.deepEqual(store.listDaemonGitWrites('proj1'), [w2]);
      assert.equal(store.listDaemonGitWrites('proj2').length, 1);
    } finally {
      store.close();
    }
  });

  it('plans：默认 inputTrust 为 untrusted_external（H1）、过夜配置、单调不可放宽、冻结原因追加与解冻', () => {
    const { store } = setupStore();
    try {
      // H1：Store.insertPlan 与 Workflow.createPlan 不传 inputTrust 时一律默认 untrusted_external
      assert.equal(store.getPlan('p1')?.inputTrust, 'untrusted_external', 'insertPlan 不传 inputTrust 默认 untrusted_external');
      const wf = new Workflow(store);
      const wfPlan = wf.createPlan({ projectId: 'proj1', title: '未标来源计划', goal: '测试' });
      assert.equal(wfPlan.inputTrust, 'untrusted_external', 'Workflow.createPlan 不传 inputTrust 默认 untrusted_external');
      const trustedPlan = wf.createPlan({ projectId: 'proj1', title: '显式本地计划', goal: '测试', inputTrust: 'trusted_local' });
      assert.equal(trustedPlan.inputTrust, 'trusted_local');

      const p1 = store.setPlanOvernight(trustedPlan.id, { enabled: true, deadlineAt: '2026-12-17T08:00:00.000Z', maxCrashResumes: 5 });
      assert.equal(p1.overnightEnabled, true);
      assert.equal(p1.overnightDeadlineAt, '2026-12-17T08:00:00.000Z');
      assert.equal(p1.maxCrashResumes, 5);

      assert.throws(() => store.setPlanOvernight(trustedPlan.id, { enabled: true, maxCrashResumes: -1 }), /非负整数/);

      // 单调收紧：trusted_local -> untrusted_external，之后试图改回 trusted_local 必须保持 untrusted_external
      assert.equal(store.tightenPlanInputTrust(trustedPlan.id, 'trusted_local').inputTrust, 'trusted_local');
      assert.equal(store.tightenPlanInputTrust(trustedPlan.id, 'untrusted_external').inputTrust, 'untrusted_external');
      assert.equal(store.tightenPlanInputTrust(trustedPlan.id, 'trusted_local').inputTrust, 'untrusted_external', '一旦收紧不可放宽回 trusted_local');

      // 冻结原因保留首次并追加新原因（去重），不静默覆盖
      assert.throws(() => store.freezePlan('p1', '   '), /冻结原因不能为空/);
      const frozen1 = store.freezePlan('p1', '检测到 core.fsmonitor 被篡改');
      assert.equal(frozen1.frozenReason, '检测到 core.fsmonitor 被篡改');
      const frozen2 = store.freezePlan('p1', '检测到 .git/hooks 新增 post-checkout');
      assert.equal(frozen2.frozenReason, '检测到 core.fsmonitor 被篡改\n检测到 .git/hooks 新增 post-checkout');
      // 相同原因不重复追加
      const frozenDup = store.freezePlan('p1', '检测到 core.fsmonitor 被篡改');
      assert.equal(frozenDup.frozenReason, frozen2.frozenReason);

      const unfrozen = store.unfreezePlan('p1');
      assert.equal(unfrozen.frozenReason, null);
    } finally {
      store.close();
    }
  });

  it('tasks：权限档位、会话归属、活动进程组、快照、分离续跑计数与沙箱拒绝去重/截断/坏数据容错（M5）', () => {
    const { store } = setupStore();
    try {
      const tMode = store.setTaskEffectiveMode('t1', 'auto_in_sandbox', 'unsandboxed');
      assert.equal(tMode.effectiveMode, 'auto_in_sandbox');
      assert.equal(tMode.requestedMode, 'unsandboxed');

      // 仅更新 effectiveMode 不覆盖 requestedMode
      const tMode2 = store.setTaskEffectiveMode('t1', 'guarded');
      assert.equal(tMode2.effectiveMode, 'guarded');
      assert.equal(tMode2.requestedMode, 'unsandboxed');

      // 会话归属
      const tSess = store.setTaskSession('t1', 'sess-1', 'claude');
      assert.equal(tSess.sessionId, 'sess-1');
      assert.equal(tSess.sessionAdapter, 'claude');
      const tSessCleared = store.setTaskSession('t1', null, 'claude');
      assert.equal(tSessCleared.sessionId, null);
      assert.equal(tSessCleared.sessionAdapter, null, '清空 sessionId 时同步清空 sessionAdapter');

      // 活动进程组身份
      const tProc = store.setTaskActiveProcess('t1', { pgid: 43210, startedAt: 'Wed Dec 16 01:02:03 2026', cmdSig: 'claude --output-format' });
      assert.equal(tProc.activePgid, 43210);
      assert.equal(tProc.activeProcStartedAt, 'Wed Dec 16 01:02:03 2026');
      assert.equal(tProc.activeProcCmdSig, 'claude --output-format');
      const tProcCleared = store.setTaskActiveProcess('t1', null);
      assert.equal(tProcCleared.activePgid, null);
      assert.equal(tProcCleared.activeProcStartedAt, null);
      assert.equal(tProcCleared.activeProcCmdSig, null);

      // 快照 JSON
      const tSnap = store.setTaskPreRunGitSnapshot('t1', '{"version":1}');
      assert.equal(tSnap.preRunGitSnapshotJson, '{"version":1}');
      assert.equal(store.setTaskPreRunGitSnapshot('t1', null).preRunGitSnapshotJson, null);

      // 限流与崩溃分离计数
      const r1 = store.scheduleTaskAutoResume('t1', { resumeAfterAt: '2026-12-16T03:00:00.000Z', kind: 'rate_limit' });
      assert.equal(r1.resumeAfterAt, '2026-12-16T03:00:00.000Z');
      assert.equal(r1.rateLimitResumeCount, 1);
      assert.equal(r1.crashResumeCount, 0);

      const r2 = store.scheduleTaskAutoResume('t1', { resumeAfterAt: '2026-12-16T03:15:00.000Z', kind: 'rate_limit' });
      assert.equal(r2.rateLimitResumeCount, 2);
      assert.equal(r2.crashResumeCount, 0);

      const c1 = store.scheduleTaskAutoResume('t1', { resumeAfterAt: '2026-12-16T03:20:00.000Z', kind: 'crash' });
      assert.equal(c1.rateLimitResumeCount, 2, '崩溃续跑绝不挤占限流计数');
      assert.equal(c1.crashResumeCount, 1);

      // 沙箱拒绝去重追加 + 单条长度截断（1024）+ 总条数上限（200）
      const overLong = 'x'.repeat(MAX_SANDBOX_DENIAL_LENGTH + 50);
      const d1 = store.appendTaskSandboxDenials('t1', ['/Users/me/.ssh/id_rsa', '  /etc/secret ', '', '/Users/me/.ssh/id_rsa', overLong]);
      assert.equal(d1.sandboxDenials.length, 3);
      assert.equal(d1.sandboxDenials[0], '/Users/me/.ssh/id_rsa');
      assert.equal(d1.sandboxDenials[1], '/etc/secret');
      assert.equal(d1.sandboxDenials[2]?.length, MAX_SANDBOX_DENIAL_LENGTH);

      const many = Array.from({ length: MAX_SANDBOX_DENIALS + 30 }, (_, i) => `/denied/path/${i}`);
      const dCapped = store.appendTaskSandboxDenials('t1', many);
      assert.equal(dCapped.sandboxDenials.length, MAX_SANDBOX_DENIALS, '总条数严格封顶 200');

      // M5：单条任务 sandbox_denials_json 损坏时 listTasks / getTask 安全回落 [] 不崩溃
      store.db.prepare("UPDATE tasks SET sandbox_denials_json = '{broken-json' WHERE id = 't1'").run();
      assert.deepEqual(store.getTask('t1')?.sandboxDenials, []);
      assert.equal(store.listTasks().length, 1);
      store.db.prepare('UPDATE tasks SET sandbox_denials_json = \'{"not":"array"}\' WHERE id = \'t1\'').run();
      assert.deepEqual(store.getTask('t1')?.sandboxDenials, []);
    } finally {
      store.close();
    }
  });
});
