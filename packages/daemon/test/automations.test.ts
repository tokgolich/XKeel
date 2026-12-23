/**
 * 定时自动化调度器（docs/20261203-定时自动化设计.md §4~§7）：注入时钟 + 真实 SQLite / 公司配置 + 替身派单。
 * 覆盖：到点触发与幂等、每种跳过原因、补跑规则、连续失败熔断与恢复、禁用 / 总开关、试跑、保存校验、坏文件隔离。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import type { TaskState } from '@xkeel/core';

import { ConfigStore } from '../src/config/company-config.ts';
import { Store } from '../src/db/store.ts';
import { Workflow } from '../src/domain/workflow.ts';
import { EventBus } from '../src/events/bus.ts';
import { AutomationScheduler } from '../src/runtime/automations.ts';
import { CommandInvalidError, CommandRejectedError } from '../src/runtime/orchestrator.ts';
import { makeCompany } from './helpers.ts';

const roots: string[] = [];
const closables: Array<{ close(): void }> = [];
after(() => {
  for (const c of closables.splice(0)) {
    try {
      c.close();
    } catch {
      // 忽略重复关闭
    }
  }
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const DEF = {
  name: '工作日日报',
  schedule: { preset: 'daily', at: '09:00', timezone: 'Asia/Shanghai' },
  action: { kind: 'dispatch', project: 'demo', employee: 'dev', title: '日报 {{date}}', brief: '汇总 {{since}} 以来的进展' },
};
/** 上海 09:00 = UTC 01:00 */
const NINE = (day: string) => Date.parse(`${day}T01:00:00Z`);
const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));

async function setup(opts: { def?: Record<string, unknown>; companyYaml?: string } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-auto-'));
  roots.push(root);
  const fx = makeCompany(root);
  if (opts.companyYaml) writeFileSync(path.join(fx.companyDir, '.xkeel', 'company.yaml'), opts.companyYaml);
  const bus = new EventBus();
  const store = new Store(path.join(root, 'db.sqlite'), bus);
  const workflow = new Workflow(store);
  const config = new ConfigStore(fx.companyDir);
  closables.push(config, store);
  const clock = { now: Date.parse('2026-12-01T00:00:00Z') };
  const offline = new Set<string>();
  const dispatched: Array<{ title: string; brief: string; wallClockMs?: number | undefined; taskId: string }> = [];
  let failNext: string | null = null;
  const orchestrator = {
    directDispatch: async (input: { projectId: string; title: string; brief: string; employeeId: string; wallClockMs?: number | undefined }) => {
      if (failNext) {
        const m = failNext;
        failNext = null;
        throw new Error(m);
      }
      const plan = workflow.createPlan({ projectId: input.projectId, title: input.title, goal: input.brief });
      const task = workflow.addTask(plan.id, { title: input.title, brief: input.brief, employeeId: input.employeeId, dependsOn: [] });
      dispatched.push({ title: input.title, brief: input.brief, wallClockMs: input.wallClockMs, taskId: task.id });
      return { plan: store.getPlan(plan.id)!, task: store.getTask(task.id)! };
    },
    usableAdapter: (type: string) => (offline.has(type) ? null : ({} as never)),
  };
  const s = new AutomationScheduler({ store, bus, config, orchestrator, now: () => clock.now, autoTick: false });
  /** 模拟任务状态变化（走真实的 task.transition 事件） */
  const setState = async (taskId: string, to: TaskState) => {
    const t = store.getTask(taskId)!;
    store.updateTaskState(taskId, t.version, to, t.ctx);
    store.appendEvent({ entityType: 'task', entityId: taskId, type: 'task.transition', payload: { from: t.state, to } });
    await settle();
  };
  const runs = () => store.listAutomationRuns('daily', 100).map((r) => [r.trigger, r.status, r.skipReason]);
  if (opts.def !== null) await s.save('daily', opts.def ?? DEF);
  return { root, fx, store, config, clock, offline, dispatched, s, setState, runs, failOnce: (m: string) => (failNext = m) };
}

/** 启用并让调度器「见过」它（第一次 tick 只初始化检查点） */
async function enableAt(t: Awaited<ReturnType<typeof setup>>, now: number) {
  t.clock.now = now;
  await t.s.setEnabled('daily', true);
  await t.s.tick();
}

describe('定时自动化：保存、校验、预览', () => {
  it('新建一律禁用（忽略请求里的 enabled）；修改保留原 enabled；配置非法 / 间隔过短 / 未知变量 / 不存在的员工 → 400', async () => {
    const t = await setup({ def: { ...DEF, enabled: true } });
    const v = t.s.list().automations[0]!;
    assert.equal(v.config?.enabled, false);
    assert.equal(v.valid, true);
    assert.equal(v.scheduleText, '每天 09:00（Asia/Shanghai）');
    assert.equal(v.nextRuns.length, 5);
    assert.equal(v.nextRuns[0], '2026-12-01T01:00:00.000Z');
    await t.s.setEnabled('daily', true);
    await t.s.save('daily', { ...DEF, name: '改名', enabled: false });
    assert.equal(t.s.list().automations[0]!.config?.enabled, true, '修改不改 enabled');
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...DEF, schedule: { cron: '*/30 * * * *', timezone: 'UTC' } }, /最少间隔 60 分钟/],
      [{ ...DEF, schedule: { preset: 'daily', at: '09:00', timezone: 'Mars/Base' } }, /时区/],
      [{ ...DEF, action: { ...DEF.action, title: '{{who}}' } }, /未知的模板变量：\{\{who\}\}/],
      [{ ...DEF, action: { ...DEF.action, employee: 'ghost' } }, /不在花名册/],
      [{ ...DEF, limits: { dailyTokens: 0 } }, /dailyTokens/],
      [{ ...DEF, limits: { timeoutMinutes: 31 } }, /timeoutMinutes/],
      [{ ...DEF, action: { ...DEF.action, kind: 'plan' } }, /kind/],
    ];
    for (const [def, re] of bad) await assert.rejects(t.s.save('daily', def), (e: unknown) => e instanceof CommandInvalidError && re.test(e.message), JSON.stringify(def));
    assert.deepEqual(t.s.preview({ ...DEF, id: 'x', schedule: { cron: '0 9 * * 1', timezone: 'UTC' } }).nextRuns[0], '2026-12-07T09:00:00.000Z');
    assert.match(t.s.preview({ ...DEF, id: 'x', schedule: { cron: '* * * * *', timezone: 'UTC' } }).issues.join(), /最少间隔/);
  });

  it('坏文件只让它自己失效，不拖垮整套配置', async () => {
    const t = await setup();
    writeFileSync(path.join(t.fx.companyDir, '.xkeel', 'automations', 'broken.yaml'), 'id: broken\nname: [\n');
    writeFileSync(path.join(t.fx.companyDir, '.xkeel', 'automations', 'odd.yaml'), 'id: odd\nname: x\nschedule: { cron: "* * * * *" }\naction: { kind: dispatch, project: demo, employee: dev, title: t, brief: b }\n');
    assert.equal(t.config.reload(), true);
    const list = t.s.list().automations;
    assert.deepEqual(list.map((a) => [a.id, a.valid]), [['broken', false], ['daily', true], ['odd', false]]);
    assert.match(list[0]!.issues.join(), /YAML 解析失败/);
    assert.match(list[2]!.issues.join(), /最少间隔/);
    await assert.rejects(t.s.setEnabled('odd', true), CommandInvalidError);
    await assert.rejects(t.s.runNow('odd'), CommandInvalidError);
  });
});

describe('定时自动化：触发', () => {
  it('到点触发一次（模板变量、单次墙钟），重复 tick 不重复触发；禁用期间的触发点不算错过', async () => {
    const t = await setup();
    // 禁用时到点：什么都不发生
    t.clock.now = NINE('2026-12-01') + 60_000;
    await t.s.tick();
    assert.equal(t.dispatched.length, 0);
    // 12-02 08:00 启用：12-01 的 9 点不算错过
    await enableAt(t, NINE('2026-12-02') - 3600_000);
    assert.equal(t.dispatched.length, 0);
    t.clock.now = NINE('2026-12-02') + 30_000;
    await t.s.tick();
    await t.s.tick();
    assert.equal(t.dispatched.length, 1);
    assert.equal(t.dispatched[0]!.title, '日报 2026-12-02');
    assert.equal(t.dispatched[0]!.brief, '汇总 2026-12-02 以来的进展');
    assert.equal(t.dispatched[0]!.wallClockMs, 20 * 60_000);
    assert.deepEqual(t.runs(), [['schedule', 'started', null]]);
    // 成功后 since 取上次成功的触发日
    await t.setState(t.dispatched[0]!.taskId, 'COMPLETED');
    assert.deepEqual(t.runs(), [['schedule', 'succeeded', null]]);
    t.clock.now = NINE('2026-12-03') + 1000;
    await t.s.tick();
    assert.equal(t.dispatched[1]!.brief, '汇总 2026-12-02 以来的进展');
  });

  it('跳过原因：上一次还在跑 / 待老板处理达上限 / 每日预算 / 适配器离线', async () => {
    const t = await setup({ def: { ...DEF, limits: { maxPendingReviews: 1, dailyTokens: 1000 } } });
    await enableAt(t, NINE('2026-12-01') - 60_000);
    t.clock.now = NINE('2026-12-01') + 1000;
    await t.s.tick();
    const first = t.dispatched[0]!.taskId;
    await t.setState(first, 'RUNNING');
    t.clock.now = NINE('2026-12-02') + 1000;
    await t.s.tick();
    await t.setState(first, 'REVIEWING');
    t.clock.now = NINE('2026-12-03') + 1000;
    await t.s.tick();
    await t.setState(first, 'COMPLETED');
    // 预算：本自动化的计划上记 1000 Token
    const planId = t.store.automationRunOfTask(first)!.planId!;
    t.store.startUsage({ turnId: 'u1', kind: 'employee', adapter: 'stub-dev', model: null, employeeId: 'dev', projectId: 'demo', planId, taskId: first });
    t.store.addUsage('u1', 600, 400, undefined);
    // 预算窗口按开跑时间（过去 24 小时）算：把第一次的开跑时间挪到 12-04 9 点前 1 小时
    t.store.db.prepare('UPDATE automation_runs SET fired_at = ? WHERE task_id = ?').run(new Date(NINE('2026-12-04') - 3600_000).toISOString(), first);
    t.clock.now = NINE('2026-12-04') + 1000;
    await t.s.tick();
    t.offline.add('stub-dev');
    t.clock.now = NINE('2026-12-06') + 1000; // 12-05 的触发点已超出 2 小时补跑窗口 → missed
    t.store.db.prepare('UPDATE automation_runs SET fired_at = ? WHERE task_id = ?').run('2026-11-01T00:00:00.000Z', first);
    await t.s.tick();
    assert.deepEqual(t.runs(), [
      ['schedule', 'skipped', 'adapter_offline'],
      ['schedule', 'skipped', 'missed'],
      ['schedule', 'skipped', 'budget'],
      ['schedule', 'skipped', 'pending_reviews'],
      ['schedule', 'skipped', 'previous_running'],
      ['schedule', 'succeeded', null],
    ]);
    assert.equal(t.dispatched.length, 1);
  });

  it('补跑：窗口内只补最近一个，其余记为错过；窗口外全部错过；catchUp: skip 不补', async () => {
    const t = await setup();
    await enableAt(t, NINE('2026-12-01') - 60_000);
    // Daemon 停了 3 天：12-01 ~ 12-03 的 9 点都错过，12-03 9:30 回来（窗口 120 分钟内）
    t.clock.now = NINE('2026-12-03') + 30 * 60_000;
    await t.s.tick();
    assert.deepEqual(t.runs(), [
      ['catch_up', 'started', null],
      ['schedule', 'skipped', 'missed'],
      ['schedule', 'skipped', 'missed'],
    ]);
    await t.setState(t.dispatched[0]!.taskId, 'COMPLETED');
    // 窗口外：12-04 9 点错过，12-04 12:00 才回来
    t.clock.now = NINE('2026-12-04') + 3 * 3600_000;
    await t.s.tick();
    assert.equal(t.dispatched.length, 1);
    assert.deepEqual(t.runs()[0], ['schedule', 'skipped', 'missed']);
    // catchUp: skip
    await t.s.save('daily', { ...DEF, catchUp: 'skip' });
    t.clock.now = NINE('2026-12-05') + 10 * 60_000;
    await t.s.tick();
    assert.equal(t.dispatched.length, 1);
    assert.deepEqual(t.runs()[0], ['schedule', 'skipped', 'missed']);
  });

  it('连续 3 次失败熔断：不再触发、收件箱可见；恢复后从现在开始算；成功会清零计数；派单本身失败也计入', async () => {
    // 失败的任务也算「待老板处理」：调高积压上限，单独观察熔断
    const t = await setup({ def: { ...DEF, limits: { maxPendingReviews: 20 } } });
    await enableAt(t, NINE('2026-12-01') - 60_000);
    const day = (d: number) => NINE(`2026-12-${String(d).padStart(2, '0')}`) + 1000;
    t.clock.now = day(1);
    await t.s.tick();
    await t.setState(t.dispatched[0]!.taskId, 'FAILED');
    t.clock.now = day(2);
    await t.s.tick();
    await t.setState(t.dispatched[1]!.taskId, 'COMPLETED'); // 成功：清零
    assert.equal(t.store.getAutomationState('daily')?.consecutiveFailures, 0);
    t.clock.now = day(3);
    await t.s.tick();
    await t.setState(t.dispatched[2]!.taskId, 'TIMED_OUT');
    t.clock.now = day(4);
    await t.s.tick();
    await t.setState(t.dispatched[3]!.taskId, 'CANCELLED'); // 老板取消：记失败但不计入熔断
    assert.equal(t.store.getAutomationState('daily')?.consecutiveFailures, 1);
    t.clock.now = day(5);
    await t.s.tick();
    await t.setState(t.dispatched[4]!.taskId, 'BLOCKED');
    t.failOnce('项目被删了');
    t.clock.now = day(6);
    await t.s.tick();
    const st = t.store.getAutomationState('daily')!;
    assert.equal(st.consecutiveFailures, 3);
    assert.ok(st.trippedAt);
    assert.deepEqual(t.s.tripped().map((x) => x.id), ['daily']);
    t.clock.now = day(7);
    await t.s.tick();
    assert.equal(t.dispatched.length, 5, '熔断后不再触发');
    // 恢复：12-07 的触发点不补
    t.clock.now = day(7) + 3600_000;
    await t.s.reset('daily');
    await t.s.tick();
    assert.equal(t.dispatched.length, 5);
    t.clock.now = day(8);
    await t.s.tick();
    assert.equal(t.dispatched.length, 6);
    assert.equal(t.s.tripped().length, 0);
  });

  it('试跑：禁用时也能跑，不计入熔断；上一次还在跑时拒绝；总开关关掉后定时与试跑都停', async () => {
    const t = await setup();
    t.clock.now = NINE('2026-12-01') + 3 * 3600_000;
    const run = await t.s.runNow('daily');
    assert.equal(run.trigger, 'manual');
    assert.equal(t.dispatched[0]!.title, '日报 2026-12-01');
    await assert.rejects(t.s.runNow('daily'), (e: unknown) => e instanceof CommandRejectedError && /上一次运行还没结束/.test(e.message));
    await t.setState(t.dispatched[0]!.taskId, 'FAILED');
    assert.equal(t.store.getAutomationState('daily')?.consecutiveFailures ?? 0, 0, '试跑失败不计入熔断');
    t.failOnce('派不出去');
    t.clock.now += 1000;
    await assert.rejects(t.s.runNow('daily'), /试跑失败：派不出去/);
    // 总开关
    writeFileSync(path.join(t.fx.companyDir, '.xkeel', 'company.yaml'), 'name: 测试公司\nautomations:\n  enabled: false\n');
    assert.equal(t.config.reload(), true);
    await assert.rejects(t.s.runNow('daily'), /工作区已关闭全部自动化/);
    await t.s.setEnabled('daily', true);
    t.clock.now = NINE('2026-12-02') + 1000;
    await t.s.tick();
    assert.equal(t.dispatched.length, 1);
    assert.equal(t.s.list().globalEnabled, false);
  });

  it('删除：YAML 移除、运行记录保留', async () => {
    const t = await setup();
    t.clock.now = NINE('2026-12-01');
    await t.s.runNow('daily');
    await t.s.remove('daily');
    assert.equal(t.s.list().automations.length, 0);
    assert.equal(t.store.listAutomationRuns('daily').length, 1);
    assert.throws(() => t.s.runs('daily'), /Automation/);
  });
});
