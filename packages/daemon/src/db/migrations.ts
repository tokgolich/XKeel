/**
 * 运行态 SQLite 的可追踪迁移（AGENTS.md §3.3-4：Schema 变更须走可追踪迁移）。
 * 规则：只追加新版本，绝不修改已发布的迁移；版本号记录在 PRAGMA user_version。
 */
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'plans_tasks_events',
    sql: `
      CREATE TABLE plans (
        id          TEXT PRIMARY KEY,
        title       TEXT NOT NULL,
        goal        TEXT NOT NULL,
        state       TEXT NOT NULL,
        ctx_json    TEXT NOT NULL,
        version     INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id                      TEXT PRIMARY KEY,
        plan_id                 TEXT NOT NULL REFERENCES plans(id),
        title                   TEXT NOT NULL,
        brief                   TEXT NOT NULL,
        employee_id             TEXT,
        depends_on_json         TEXT NOT NULL DEFAULT '[]',
        state                   TEXT NOT NULL,
        ctx_json                TEXT NOT NULL,
        employee_snapshot_json  TEXT,
        version                 INTEGER NOT NULL DEFAULT 0,
        created_at              TEXT NOT NULL,
        updated_at              TEXT NOT NULL
      );
      CREATE INDEX idx_tasks_plan ON tasks(plan_id);
      CREATE TABLE events (
        seq          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts           TEXT NOT NULL,
        entity_type  TEXT NOT NULL,
        entity_id    TEXT NOT NULL,
        type         TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX idx_events_entity ON events(entity_type, entity_id);
    `,
  },
  {
    version: 2,
    name: 'scheduler_runtime',
    sql: `
      ALTER TABLE plans ADD COLUMN project_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE plans ADD COLUMN manager_session_id TEXT;
      ALTER TABLE plans ADD COLUMN manager_wakes INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plans ADD COLUMN integration_path TEXT;
      ALTER TABLE plans ADD COLUMN boss_question_json TEXT;
      ALTER TABLE tasks ADD COLUMN worktree_path TEXT;
      ALTER TABLE tasks ADD COLUMN session_id TEXT;
      ALTER TABLE tasks ADD COLUMN result_json TEXT;
      ALTER TABLE tasks ADD COLUMN verify_json TEXT;
      ALTER TABLE tasks ADD COLUMN diff_stat TEXT;
      ALTER TABLE tasks ADD COLUMN pending_note TEXT;
      CREATE TABLE approvals (
        id          TEXT PRIMARY KEY,
        task_id     TEXT NOT NULL REFERENCES tasks(id),
        tool_name   TEXT NOT NULL,
        input_json  TEXT NOT NULL,
        risk_rule   TEXT NOT NULL,
        reason      TEXT NOT NULL,
        status      TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        decided_at  TEXT
      );
      CREATE INDEX idx_approvals_task ON approvals(task_id);
      CREATE TABLE boss_overrides (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id     TEXT NOT NULL REFERENCES plans(id),
        task_id     TEXT,
        note        TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
      CREATE INDEX idx_overrides_plan ON boss_overrides(plan_id);
    `,
  },
  {
    version: 3,
    name: 'company_model',
    sql: `
      CREATE TABLE chat_messages (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        role        TEXT NOT NULL,
        content     TEXT NOT NULL,
        card_json   TEXT,
        created_at  TEXT NOT NULL
      );
      CREATE TABLE proposals (
        id           TEXT PRIMARY KEY,
        kind         TEXT NOT NULL,
        status       TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        reason       TEXT NOT NULL,
        proposed_by  TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        decided_at   TEXT,
        decision_note TEXT,
        result_json  TEXT
      );
      CREATE INDEX idx_proposals_status ON proposals(status);
      ALTER TABLE tasks ADD COLUMN escalated_at TEXT;
      CREATE TABLE kv (
        key    TEXT PRIMARY KEY,
        value  TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    name: 'usage_stats',
    // 第 7 批：用量台账，每个 Agent 轮次一行；并把历史 agent.usage 事件逐条回填（outcome='backfilled'）
    sql: `
      CREATE TABLE usage_stats (
        turn_id        TEXT PRIMARY KEY,
        kind           TEXT NOT NULL,
        adapter        TEXT,
        model          TEXT,
        employee_id    TEXT,
        project_id     TEXT,
        plan_id        TEXT,
        task_id        TEXT,
        started_at     TEXT NOT NULL,
        ended_at       TEXT,
        duration_ms    INTEGER,
        input_tokens   INTEGER NOT NULL DEFAULT 0,
        output_tokens  INTEGER NOT NULL DEFAULT 0,
        cost_usd       REAL,
        outcome        TEXT NOT NULL
      );
      CREATE INDEX idx_usage_started ON usage_stats(started_at);
      CREATE INDEX idx_usage_project ON usage_stats(project_id, started_at);
      CREATE INDEX idx_usage_adapter ON usage_stats(adapter, started_at);
      INSERT INTO usage_stats (turn_id, kind, adapter, model, employee_id, project_id, plan_id, task_id, started_at, ended_at, input_tokens, output_tokens, cost_usd, outcome)
      SELECT
        'backfill:' || e.seq,
        CASE e.entity_type WHEN 'task' THEN 'employee' WHEN 'plan' THEN 'manager' ELSE 'chief' END,
        CASE e.entity_type WHEN 'task' THEN json_extract(t.employee_snapshot_json, '$.adapter') END,
        CASE e.entity_type WHEN 'task' THEN json_extract(t.employee_snapshot_json, '$.model') END,
        CASE e.entity_type WHEN 'task' THEN t.employee_id END,
        COALESCE(pt.project_id, pp.project_id),
        CASE e.entity_type WHEN 'task' THEN t.plan_id WHEN 'plan' THEN e.entity_id END,
        CASE e.entity_type WHEN 'task' THEN e.entity_id END,
        e.ts,
        e.ts,
        COALESCE(json_extract(e.payload_json, '$.inputTokens'), 0),
        COALESCE(json_extract(e.payload_json, '$.outputTokens'), 0),
        json_extract(e.payload_json, '$.costUsd'),
        'backfilled'
      FROM events e
      LEFT JOIN tasks t ON e.entity_type = 'task' AND t.id = e.entity_id
      LEFT JOIN plans pt ON pt.id = t.plan_id
      LEFT JOIN plans pp ON e.entity_type = 'plan' AND pp.id = e.entity_id
      WHERE e.type = 'agent.usage';
    `,
  },
  {
    version: 5,
    name: 'bot_threads',
    // 多员工 Bot 聊天工作台 Phase 1（docs/20261203-多Bot聊天工作台与桌面端演进设计.md §5.1）：员工会话线程。
    // 纯 DDL：历史总控消息（thread_id IS NULL）由 Store.ensurePrimaryThread 在知道总控 id 后归并。
    // session_adapter：adapter_session_id 属于哪个工具（员工换工具后不能拿旧会话 id 去续接，实现期判定）
    sql: `
      CREATE TABLE bot_threads (
        id                  TEXT PRIMARY KEY,
        employee_id         TEXT NOT NULL,
        title               TEXT NOT NULL,
        is_primary          INTEGER NOT NULL DEFAULT 0,
        project_id          TEXT,
        adapter_session_id  TEXT,
        session_adapter     TEXT,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL
      );
      CREATE INDEX idx_bot_threads_emp ON bot_threads(employee_id, is_primary DESC, updated_at DESC);
      CREATE UNIQUE INDEX idx_bot_threads_primary ON bot_threads(employee_id) WHERE is_primary = 1;
      ALTER TABLE chat_messages ADD COLUMN thread_id TEXT;
      ALTER TABLE chat_messages ADD COLUMN meta_json TEXT;
      CREATE INDEX idx_chat_messages_thread ON chat_messages(thread_id, id);
    `,
  },
  {
    version: 6,
    name: 'task_diff_files',
    // 逐文件改动行数（docs/20261203-竞品调研-Orca.md §4 P0）：Daemon 用 git diff --numstat 客观统计，不信员工自报。
    // JSON 数组 [{ path, added, deleted }]（二进制文件 added / deleted 为 null）；旧任务为 NULL，界面回退显示 diff_stat 文本。
    sql: `
      ALTER TABLE tasks ADD COLUMN diff_files_json TEXT;
    `,
  },
  {
    version: 7,
    name: 'automations',
    // 定时自动化（docs/20261203-定时自动化设计.md §6）：定义在公司配置 .xkeel/automations/*.yaml，这里只存运行记录与运行态。
    // (automation_id, scheduled_for) 唯一：重启、重复唤醒都不会让同一触发点跑两次。
    // tasks.wall_clock_ms：按任务覆盖单轮墙钟（自动化的 timeoutMinutes）；NULL 表示用全局默认。
    sql: `
      CREATE TABLE automation_runs (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        scheduled_for TEXT NOT NULL,
        fired_at TEXT,
        trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'catch_up', 'manual')),
        status TEXT NOT NULL CHECK (status IN ('started', 'skipped', 'succeeded', 'failed')),
        skip_reason TEXT,
        plan_id TEXT,
        task_id TEXT,
        finished_at TEXT,
        UNIQUE (automation_id, scheduled_for)
      );
      CREATE INDEX automation_runs_by_auto ON automation_runs (automation_id, scheduled_for DESC);
      CREATE INDEX automation_runs_by_task ON automation_runs (task_id);
      CREATE TABLE automation_state (
        automation_id TEXT PRIMARY KEY,
        checked_through TEXT NOT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        tripped_at TEXT
      );
      ALTER TABLE tasks ADD COLUMN wall_clock_ms INTEGER;
    `,
  },
  {
    version: 8,
    name: 'task_owned_paths',
    // 多 Agent 并行协作「事前文件写入边界」声明（JSON 数组），用于 Plan Gate 冲突预警与员工提示词约束
    sql: `
      ALTER TABLE tasks ADD COLUMN owned_paths_json TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 9,
    name: 'overnight_trust_and_resume',
    // M1：项目级无沙箱信任授权、Daemon 合法 Git 写入登记、计划级来源/过夜/冻结态与任务权限/进程身份/分离续跑计数
    sql: `
      CREATE TABLE project_trust_grants (
        project_id           TEXT PRIMARY KEY,
        machine_id_hash      TEXT NOT NULL,
        repo_realpath        TEXT NOT NULL,
        remote_origin_safe   TEXT NOT NULL DEFAULT '',
        mode                 TEXT NOT NULL CHECK (mode = 'unsandboxed'),
        granted_at           TEXT NOT NULL,
        expires_at           TEXT NOT NULL,
        last_used_at         TEXT NOT NULL,
        latest_tag_snapshot  TEXT NOT NULL DEFAULT '',
        deploy_files_hash    TEXT NOT NULL DEFAULT '',
        revoked_at           TEXT,
        revoke_reason        TEXT
      );
      CREATE TABLE daemon_git_writes (
        id                   TEXT PRIMARY KEY,
        project_id           TEXT NOT NULL,
        ref_name             TEXT NOT NULL,
        new_oid              TEXT NOT NULL,
        recorded_at          TEXT NOT NULL
      );
      CREATE INDEX idx_daemon_git_writes_project_ref ON daemon_git_writes(project_id, ref_name);
      ALTER TABLE plans ADD COLUMN input_trust TEXT NOT NULL DEFAULT 'trusted_local';
      ALTER TABLE plans ADD COLUMN overnight_enabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plans ADD COLUMN overnight_deadline_at TEXT;
      ALTER TABLE plans ADD COLUMN max_crash_resumes INTEGER NOT NULL DEFAULT 3;
      ALTER TABLE plans ADD COLUMN frozen_reason TEXT;
      ALTER TABLE tasks ADD COLUMN requested_mode TEXT;
      ALTER TABLE tasks ADD COLUMN effective_mode TEXT NOT NULL DEFAULT 'guarded';
      ALTER TABLE tasks ADD COLUMN session_adapter TEXT;
      ALTER TABLE tasks ADD COLUMN active_pgid INTEGER;
      ALTER TABLE tasks ADD COLUMN active_proc_started_at TEXT;
      ALTER TABLE tasks ADD COLUMN active_proc_cmd_sig TEXT;
      ALTER TABLE tasks ADD COLUMN pre_run_git_snapshot_json TEXT;
      ALTER TABLE tasks ADD COLUMN resume_after_at TEXT;
      ALTER TABLE tasks ADD COLUMN rate_limit_resume_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN crash_resume_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN sandbox_denials_json TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 10,
    name: 'local_audit_p0',
    // M1.5 P0：本地审计埋点、Token 缓存/思考链细分、轮次用途与轻量工具汇总、版本锚点、5 段耗时与可选归因码（全可空列，off 档保持 NULL）
    sql: `
      ALTER TABLE usage_stats ADD COLUMN cache_read_tokens INTEGER;
      ALTER TABLE usage_stats ADD COLUMN cache_write_tokens INTEGER;
      ALTER TABLE usage_stats ADD COLUMN thought_tokens INTEGER;
      ALTER TABLE usage_stats ADD COLUMN turn_purpose TEXT;
      ALTER TABLE usage_stats ADD COLUMN resumed INTEGER;
      ALTER TABLE usage_stats ADD COLUMN effort TEXT;
      ALTER TABLE usage_stats ADD COLUMN execution_mode TEXT;
      ALTER TABLE usage_stats ADD COLUMN prompt_chars INTEGER;
      ALTER TABLE usage_stats ADD COLUMN tool_calls_count INTEGER;
      ALTER TABLE usage_stats ADD COLUMN tool_summary_json TEXT;
      ALTER TABLE usage_stats ADD COLUMN xkeel_version TEXT;
      ALTER TABLE usage_stats ADD COLUMN xkeel_git_sha TEXT;
      ALTER TABLE usage_stats ADD COLUMN prompt_hash TEXT;
      ALTER TABLE usage_stats ADD COLUMN policy_hash TEXT;
      CREATE INDEX idx_usage_purpose ON usage_stats(turn_purpose, started_at);
      CREATE INDEX idx_usage_sha ON usage_stats(xkeel_git_sha);
      ALTER TABLE tasks ADD COLUMN queued_ms INTEGER;
      ALTER TABLE tasks ADD COLUMN setup_ms INTEGER;
      ALTER TABLE tasks ADD COLUMN running_ms INTEGER;
      ALTER TABLE tasks ADD COLUMN verifying_ms INTEGER;
      ALTER TABLE tasks ADD COLUMN waiting_ms INTEGER;
      ALTER TABLE tasks ADD COLUMN task_kind TEXT;
      ALTER TABLE tasks ADD COLUMN reject_reason_code TEXT;
      ALTER TABLE tasks ADD COLUMN cancel_reason_code TEXT;
      ALTER TABLE tasks ADD COLUMN xkeel_git_sha TEXT;
      ALTER TABLE tasks ADD COLUMN policy_hash TEXT;
      ALTER TABLE plans ADD COLUMN cancel_reason_code TEXT;
      ALTER TABLE plans ADD COLUMN freeze_verdict TEXT;
      ALTER TABLE plans ADD COLUMN xkeel_git_sha TEXT;
    `,
  },
  {
    version: 11,
    name: 'task_drafts',
    // Bot 在对话里起草的任务卡：轮次成功后 pending → ready，用户点「开始」后才建计划和任务
    sql: `
      CREATE TABLE task_drafts (
        id            TEXT PRIMARY KEY,
        thread_id     TEXT NOT NULL,
        message_id    INTEGER,
        employee_id   TEXT NOT NULL,
        turn_id       TEXT NOT NULL UNIQUE,
        project_id    TEXT,
        title         TEXT NOT NULL,
        brief         TEXT NOT NULL,
        status        TEXT NOT NULL CHECK (status IN ('pending','ready','started','dismissed')),
        revision      INTEGER NOT NULL DEFAULT 1,
        plan_id       TEXT,
        task_id       TEXT UNIQUE,
        last_card_seq INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX idx_task_drafts_thread ON task_drafts(thread_id, created_at);
    `,
  },
  {
    version: 12,
    name: 'native_chat',
    // 对话按工具原生方式运行（ADR-0004）：每个会话自己的权限档位；runtime 用来识别只读时代的旧会话；chat_requests 是等用户处理的授权与提问
    sql: `
      ALTER TABLE bot_threads ADD COLUMN permission TEXT NOT NULL DEFAULT 'ask' CHECK (permission IN ('ask','full'));
      ALTER TABLE bot_threads ADD COLUMN runtime TEXT NOT NULL DEFAULT 'readonly' CHECK (runtime IN ('readonly','native'));
      CREATE TABLE chat_requests (
        id           TEXT PRIMARY KEY,
        thread_id    TEXT NOT NULL,
        turn_id      TEXT NOT NULL,
        kind         TEXT NOT NULL CHECK (kind IN ('permission','question')),
        payload_json TEXT NOT NULL,
        status       TEXT NOT NULL CHECK (status IN ('pending','answered','denied','expired')),
        answer_json  TEXT,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      CREATE INDEX idx_chat_requests_thread ON chat_requests(thread_id, created_at);
      CREATE INDEX idx_chat_requests_status ON chat_requests(status);
    `,
  },
];

/** 迁移前备份（Phase 3c E7）：换新版安装包就等于在真实数据上跑迁移，降级又会被拒绝，备份是唯一的回退途径 */
export interface MigrationBackup {
  /** 备份目录（`<dataDir>/backups`） */
  readonly dir: string;
  /** 保留最近几份，默认 3 */
  readonly keep?: number;
  readonly now?: () => Date;
}

export const BACKUP_FILE = /^xkeel-v(\d+)-(\d{8}T\d{6}\d{3}Z)\.db$/;

/** 用 VACUUM INTO 写一份一致的快照（WAL 模式下也安全），权限 0600；再按时间只保留最近 keep 份 */
function backupBeforeMigrate(db: DatabaseSync, from: number, opts: MigrationBackup): string {
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const stamp = (opts.now?.() ?? new Date()).toISOString().replace(/[-:.]/g, '');
  const file = path.join(opts.dir, `xkeel-v${from}-${stamp}.db`);
  db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  chmodSync(file, 0o600);
  const keep = Math.max(1, opts.keep ?? 3);
  const old = readdirSync(opts.dir)
    .map((name) => ({ name, at: BACKUP_FILE.exec(name)?.[2] }))
    .filter((f): f is { name: string; at: string } => f.at !== undefined)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .slice(keep);
  for (const f of old) rmSync(path.join(opts.dir, f.name), { force: true });
  return file;
}

export function migrate(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS, backup?: MigrationBackup): number {
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const known = migrations.map((m) => m.version);
  if (current > Math.max(0, ...known)) {
    throw new Error(`数据库版本 ${current} 高于程序已知的最新迁移 ${Math.max(...known)}：请升级 XKeel，切勿降级运行`);
  }
  // 全新库（current = 0）没有可丢的数据，不备份；备份失败则中止，绝不带着风险迁移
  if (backup && current > 0 && migrations.some((m) => m.version > current)) {
    try {
      backupBeforeMigrate(db, current, backup);
    } catch (e) {
      throw new Error(`迁移前备份失败，已中止升级（数据未改动）：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  for (const m of migrations) {
    if (m.version <= current) continue;
    db.exec('BEGIN');
    try {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`迁移 v${m.version}（${m.name}）失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}
