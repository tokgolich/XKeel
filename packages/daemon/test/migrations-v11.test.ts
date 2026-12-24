/**
 * 迁移 v11（task_drafts）：v10 老库升级后既有数据逐行不变，升级前自动备份；草稿表的约束生效。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';

import { initialPlan, initialTask } from '@xkeel/core';

import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { Store } from '../src/db/store.ts';
import { EventBus } from '../src/events/bus.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const dump = (db: DatabaseSync): Record<string, unknown[]> =>
  Object.fromEntries(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'task_drafts' ORDER BY name").all() as Array<{ name: string }>).map(({ name }) => [
      name,
      db.prepare(`SELECT * FROM ${name}`).all(),
    ]),
  );

describe('迁移 v11', () => {
  it('v10 → 最新版：计划、任务、对话、消息与键值逐行不变（v12 只给对话加两列默认值），并留下可用的 v10 备份', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'xkeel-migv11-'));
    roots.push(dir);
    const file = path.join(dir, 'xkeel.db');
    const old = new DatabaseSync(file);
    assert.equal(migrate(old, MIGRATIONS.filter((m) => m.version <= 10)), 10);
    const now = '2026-12-20T00:00:00.000Z';
    old.prepare('INSERT INTO plans (id, project_id, title, goal, state, ctx_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)').run('p', 'demo', '旧计划', '目标', 'EXECUTING', JSON.stringify(initialPlan().ctx), now, now);
    old
      .prepare('INSERT INTO tasks (id, plan_id, title, brief, employee_id, depends_on_json, state, ctx_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)')
      .run('t', 'p', '旧任务', '说明', 'dev', '[]', 'RUNNING', JSON.stringify(initialTask('manager').ctx), now, now);
    old.prepare('INSERT INTO bot_threads (id, employee_id, title, is_primary, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run('th', 'chief', '主聊天', now, now);
    old.prepare('INSERT INTO chat_messages (thread_id, role, content, created_at) VALUES (?, ?, ?, ?)').run('th', 'boss', '老消息', now);
    old.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('k', 'v');
    const before = dump(old);
    assert.ok(['plans', 'tasks', 'bot_threads', 'chat_messages', 'kv'].every((t) => before[t]?.length === 1));
    old.close();

    const store = new Store(file, new EventBus());
    try {
      const threads = (before.bot_threads as object[]).map((t) => ({ ...t, permission: 'ask', runtime: 'readonly' }));
      assert.deepEqual(JSON.parse(JSON.stringify(dump(store.db))), JSON.parse(JSON.stringify({ ...before, bot_threads: threads, chat_requests: [] })));
      const backups = readdirSync(path.join(dir, 'backups')).filter((f) => f.startsWith('xkeel-v10-'));
      assert.equal(backups.length, 1);
      const backup = new DatabaseSync(path.join(dir, 'backups', backups[0] as string));
      assert.deepEqual(dump(backup), before);
      backup.close();
    } finally {
      store.close();
    }
  });

  it('同一轮只有一张草稿，生效后不再被改写；状态只能是约定的几种', () => {
    const store = new Store(':memory:', new EventBus());
    try {
      const put = (id: string, title: string) => store.putPendingTaskDraft({ id, threadId: 'th', employeeId: 'claude', turnId: 'turn', projectId: null, title, brief: 'b' });
      put('d1', '一');
      put('d2', '二');
      assert.deepEqual([store.getTaskDraft('d1')?.title, store.getTaskDraft('d1')?.revision, store.getTaskDraft('d2')], ['二', 2, null]);
      store.readyTaskDraft('d1', 7);
      put('d3', '三');
      assert.deepEqual([store.getTaskDraft('d1')?.title, store.getTaskDraft('d1')?.status], ['二', 'ready']);
      assert.throws(() => store.db.prepare("UPDATE task_drafts SET status = 'x'").run(), /CHECK/);
      assert.deepEqual([store.advanceTaskDraftCard('d1', 5), store.advanceTaskDraftCard('d1', 5), store.advanceTaskDraftCard('d1', 4)], [true, false, false]);
    } finally {
      store.close();
    }
  });
});
