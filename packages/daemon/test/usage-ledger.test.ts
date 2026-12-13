/**
 * 用量台账存储层（第 7 批）：迁移回填、增量累加、收尾幂等、异常退出标记、分组汇总、时间范围起点。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';

import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { Store } from '../src/db/store.ts';
import { EventBus } from '../src/events/bus.ts';
import { usageRangeStart } from '../src/http/app.ts';
import { UsageMeter } from '../src/runtime/usage-meter.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'minkgo-usage-'));
  roots.push(d);
  return d;
};
const start = (turnId: string, extra: Partial<Parameters<Store['startUsage']>[0]> = {}) => ({
  turnId,
  kind: 'employee' as const,
  adapter: 'claude',
  model: null,
  employeeId: 'dev',
  projectId: 'p1',
  planId: 'plan1',
  taskId: 't1',
  ...extra,
});

describe('usage_stats 迁移回填', () => {
  it('从 v3 旧库升级：agent.usage 事件逐条回填，归属取自任务 / 计划 / 总控', () => {
    const file = path.join(tmp(), 'old.db');
    const db = new DatabaseSync(file);
    assert.equal(migrate(db, MIGRATIONS.filter((m) => m.version <= 3)), 3);
    const now = '2026-12-01T10:00:00.000Z';
    db.prepare(`INSERT INTO plans (id, project_id, title, goal, state, ctx_json, version, created_at, updated_at) VALUES ('plan1', 'proj', 't', 'g', 'EXECUTING', '{}', 0, ?, ?)`).run(now, now);
    db.prepare(
      `INSERT INTO tasks (id, plan_id, title, brief, employee_id, state, ctx_json, employee_snapshot_json, created_at, updated_at) VALUES ('t1', 'plan1', 't', 'b', 'dev', 'RUNNING', '{}', ?, ?, ?)`,
    ).run(JSON.stringify({ id: 'dev', adapter: 'codex', model: 'm1' }), now, now);
    const ev = db.prepare('INSERT INTO events (ts, entity_type, entity_id, type, payload_json) VALUES (?, ?, ?, ?, ?)');
    ev.run(now, 'task', 't1', 'agent.usage', JSON.stringify({ type: 'usage', inputTokens: 10, outputTokens: 2 }));
    ev.run(now, 'plan', 'plan1', 'agent.usage', JSON.stringify({ type: 'usage', inputTokens: 5, outputTokens: 1, costUsd: 0.25 }));
    ev.run(now, 'system', 'chief', 'agent.usage', JSON.stringify({ type: 'usage', inputTokens: 3, outputTokens: 1, costUsd: 0.1 }));
    ev.run(now, 'task', 't1', 'agent.text', JSON.stringify({}));
    db.close();

    const store = new Store(file, new EventBus());
    try {
      const rows = store.db.prepare('SELECT * FROM usage_stats ORDER BY turn_id').all() as any[];
      assert.equal(rows.length, 3, '只回填 agent.usage');
      const [t, p, c] = rows;
      assert.deepEqual([t.kind, t.adapter, t.model, t.employee_id, t.project_id, t.plan_id, t.task_id, t.input_tokens, t.cost_usd, t.outcome], ['employee', 'codex', 'm1', 'dev', 'proj', 'plan1', 't1', 10, null, 'backfilled']);
      assert.deepEqual([p.kind, p.adapter, p.project_id, p.plan_id, p.task_id, p.cost_usd], ['manager', null, 'proj', 'plan1', null, 0.25]);
      assert.deepEqual([c.kind, c.project_id, c.plan_id, c.cost_usd], ['chief', null, null, 0.1]);
      assert.match(t.turn_id, /^backfill:\d+$/);
    } finally {
      store.close();
    }
    // 再次打开：迁移不重复执行
    const again = new Store(file, new EventBus());
    try {
      assert.equal((again.db.prepare('SELECT COUNT(*) AS n FROM usage_stats').get() as { n: number }).n, 3);
    } finally {
      again.close();
    }
  });
});

describe('usage_stats 读写', () => {
  it('增量累加、部分金额、收尾幂等、异常退出标记 interrupted、分组排序', () => {
    const file = path.join(tmp(), 'u.db');
    const store = new Store(file, new EventBus());
    try {
      store.startUsage(start('a'));
      store.addUsage('a', 10, 1, undefined);
      store.addUsage('a', 5, 1, 0.5);
      store.addUsage('a', -3, 0.4, undefined); // 负数按 0、小数取整
      store.endUsage('a', 'completed');
      store.endUsage('a', 'failed'); // 已收尾：不覆盖
      const a = store.getUsage('a') as any;
      assert.deepEqual([a.input_tokens, a.output_tokens, a.cost_usd, a.outcome], [15, 2, 0.5, 'completed']);
      assert.ok(a.duration_ms >= 0 && a.ended_at);

      store.startUsage(start('b', { adapter: 'codex', employeeId: 'dev2' }));
      store.addUsage('b', 100, 10, undefined);
      store.startUsage(start('c', { kind: 'chief', adapter: 'codex', projectId: null, planId: null, taskId: null }));
      assert.equal(store.markInterruptedUsage(), 2);
      assert.equal((store.getUsage('b') as any).outcome, 'interrupted');
      store.endUsage('b', 'completed');
      assert.equal((store.getUsage('b') as any).outcome, 'interrupted', 'interrupted 行不再被改写');

      const totals = store.usageTotals({});
      assert.deepEqual([totals.turns, totals.inputTokens, totals.outputTokens, totals.costedTurns, totals.costUsd], [3, 115, 12, 1, 0.5]);
      const groups = store.usageGroups({}, 'adapter');
      assert.deepEqual(
        groups.map((g) => [g.key, g.turns, g.costUsd]),
        [
          ['codex', 2, null],
          ['claude', 1, 0.5],
        ],
        '按 Token 量降序；没有金额的组 costUsd 为 null（不估价）',
      );
      assert.deepEqual(store.usageGroups({}, 'project').map((g) => g.key).sort(), [null, 'p1'].sort());
      assert.equal(store.usageTotals({ planId: 'plan1' }).turns, 2);
      assert.equal(store.usageTotals({ from: '2999-01-01T00:00:00.000Z' }).turns, 0);
      assert.equal(store.usageTotals({ from: '2999-01-01T00:00:00.000Z' }).costUsd, null);
    } finally {
      store.close();
    }
  });

  it('UsageMeter：交卷优先；先到的非正常原因优先；无事件按 failed', () => {
    const store = new Store(path.join(tmp(), 'm.db'), new EventBus());
    try {
      const run = (id: string, f: (m: UsageMeter) => void) => {
        const m = new UsageMeter(store, start(id));
        f(m);
        m.end();
        m.end();
        return (store.getUsage(id) as any).outcome;
      };
      assert.equal(run('m1', (m) => m.observe({ type: 'completed', result: null, finalText: '' })), 'completed');
      assert.equal(run('m2', (m) => (m.mark('timeout'), m.mark('cancelled'))), 'timeout');
      assert.equal(run('m3', (m) => m.observe({ type: 'failed', error: 'x' })), 'failed');
      assert.equal(run('m4', () => undefined), 'failed');
      assert.equal(run('m5', (m) => (m.mark('cancelled'), m.observe({ type: 'completed', result: null, finalText: '' }))), 'completed');
      const m6 = new UsageMeter(store, start('m6'));
      m6.end();
      m6.observe({ type: 'usage', inputTokens: 9, outputTokens: 9 });
      assert.equal((store.getUsage('m6') as any).input_tokens, 0, '收尾后的事件不再计入');
    } finally {
      store.close();
    }
  });
});

describe('usageRangeStart', () => {
  it('today / 7d / 30d 取本机时区零点；all 为 null', () => {
    const now = new Date(2026, 11, 2, 15, 30);
    assert.equal(usageRangeStart('today', now), new Date(2026, 11, 2).toISOString());
    assert.equal(usageRangeStart('7d', now), new Date(2026, 10, 26).toISOString());
    assert.equal(usageRangeStart('30d', now), new Date(2026, 10, 3).toISOString());
    assert.equal(usageRangeStart('all', now), null);
  });
});
