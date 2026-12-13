/**
 * 状态机回归门禁：逐个回放 `samples/fsm-golden/{plan,task}/*.json`，
 * 并校验 RFC §4.1 / §4.2 转移表的每条规则都至少被一个用例覆盖。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { IllegalTransitionError, type Snapshot, type StepResult } from '../src/fsm/engine.ts';
import { PLAN_RULES, stepPlan, type PlanCtx, type PlanEvent, type PlanState } from '../src/fsm/plan-fsm.ts';
import { TASK_RULES, stepTask, type TaskCtx, type TaskEvent, type TaskState } from '../src/fsm/task-fsm.ts';

const GOLDEN_DIR = path.resolve(import.meta.dirname, '../../../samples/fsm-golden');

interface GoldenStep {
  event: { type: string } & Record<string, unknown>;
  state?: string;
  rule?: string;
  effects?: string[];
  ctx?: Record<string, unknown>;
  error?: boolean;
}

interface GoldenCase {
  name: string;
  initial: { state: string; ctx: Record<string, unknown> };
  steps: GoldenStep[];
}

function loadCases(kind: 'plan' | 'task'): Array<{ file: string; golden: GoldenCase }> {
  const dir = path.join(GOLDEN_DIR, kind);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => ({ file, golden: JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as GoldenCase }));
}

type Stepper = (snap: Snapshot<string, unknown>, event: { type: string }) => StepResult<string, unknown, string>;

function replay(kind: 'plan' | 'task', stepper: Stepper, ruleIds: readonly string[]): void {
  const covered = new Set<string>();
  const cases = loadCases(kind);
  assert.ok(cases.length > 0, `samples/fsm-golden/${kind}/ 下没有用例`);

  for (const { file, golden } of cases) {
    it(`${file}：${golden.name}`, () => {
      let snap: Snapshot<string, unknown> = { state: golden.initial.state, ctx: golden.initial.ctx };
      golden.steps.forEach((s, i) => {
        const where = `${file} 第 ${i + 1} 步（${s.event.type}）`;
        if (s.error) {
          assert.throws(() => stepper(snap, s.event), IllegalTransitionError, `${where} 应为非法转移`);
          return;
        }
        const r = stepper(snap, s.event);
        covered.add(r.ruleId);
        assert.equal(r.snapshot.state, s.state, `${where} 目标状态`);
        if (s.rule) assert.equal(r.ruleId, s.rule, `${where} 命中规则`);
        for (const e of s.effects ?? []) assert.ok(r.effects.includes(e), `${where} 缺少副作用 ${e}（实际：${r.effects.join(', ')}）`);
        for (const [k, v] of Object.entries(s.ctx ?? {})) {
          assert.deepEqual((r.snapshot.ctx as Record<string, unknown>)[k], v, `${where} ctx.${k}`);
        }
        snap = r.snapshot;
      });
    });
  }

  it('转移表全覆盖：每条规则至少被一个 golden 用例命中', () => {
    const missing = ruleIds.filter((id) => !covered.has(id));
    assert.deepEqual(missing, [], `未被覆盖的规则：${missing.join(', ')}`);
  });
}

describe('Plan FSM golden（RFC §4.1）', () => {
  replay(
    'plan',
    (snap, ev) => stepPlan(snap as Snapshot<PlanState, PlanCtx>, ev as PlanEvent),
    PLAN_RULES.map((r) => r.id),
  );
});

describe('Task FSM golden（RFC §4.2）', () => {
  replay(
    'task',
    (snap, ev) => stepTask(snap as Snapshot<TaskState, TaskCtx>, ev as TaskEvent),
    TASK_RULES.map((r) => r.id),
  );
});
