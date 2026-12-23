/**
 * 定时自动化调度器（docs/20261203-定时自动化设计.md §4~§7）。
 * - 定义来自公司配置 `.xkeel/automations/*.yaml`（进 Git）；运行记录与运行态（熔断、已检查到的时间点）在 SQLite（迁移 v7）
 * - 一个 setTimeout 指向最近的到期时间，但最长 60 秒醒一次再重算（抗休眠、改系统时间、配置热加载）
 * - 幂等：automation_runs 的 (automation_id, scheduled_for) 唯一
 * - 动作只有「直派给一名员工」：复用 Orchestrator.directDispatch，reviewer=boss，产出照常进收件箱
 * - 护栏：不重叠、积压上限、每日 Token 预算（开跑前检查）、适配器离线跳过、连续失败熔断、单次墙钟
 */
import { randomUUID } from 'node:crypto';

import type { TaskState } from '@xkeel/core';

import { AutomationSchema, scheduleOf, toAutomationYaml, validateAutomation, type AutomationConfig, type AutomationEntry, type ConfigStore } from '../config/company-config.ts';
import { writeCompanyFiles } from '../config/company-repo.ts';
import type { AutomationRunRow, AutomationStateRow, Store } from '../db/store.ts';
import type { EventBus, StoredEvent } from '../events/bus.ts';
import { NotFoundError } from '../domain/workflow.ts';
import { describeSchedule, firesBetween, nextFireTimes, renderTemplate } from './automation-schedule.ts';
import { CommandInvalidError, CommandRejectedError, type Orchestrator } from './orchestrator.ts';

/** 连续失败多少次熔断（设计 §5） */
export const AUTOMATION_FAILURE_THRESHOLD = 3;
/** 到期多久之内算「准时」；超过就按错过处理（补跑规则） */
export const ON_TIME_GRACE_MS = 5 * 60_000;
/** 最长多久醒一次 */
const MAX_SLEEP_MS = 60_000;
/** 一次检查最多记录多少条「错过」（Daemon 停了很久时不刷屏） */
const MAX_MISSED_RECORDS = 20;

/** 还在跑（不重叠运行）：待入队、排队、执行、审批、核验、限流、中断待恢复、需重跑 */
const ACTIVE: ReadonlySet<TaskState> = new Set<TaskState>(['PENDING', 'QUEUED', 'RUNNING', 'APPROVAL_PENDING', 'VERIFYING', 'RATE_LIMITED', 'INTERRUPTED', 'STALE']);
/** 等老板处理（计入积压上限）：待验收、等答复、合并冲突、失败待裁决 */
const AWAITING_BOSS: ReadonlySet<TaskState> = new Set<TaskState>(['REVIEWING', 'NEEDS_INPUT', 'MERGE_CONFLICT', 'FAILED', 'TIMED_OUT', 'BLOCKED']);
/** 进入这些状态算本次运行失败（CANCELLED 是老板主动取消，不计入熔断） */
const FAILED_STATES: ReadonlySet<TaskState> = new Set<TaskState>(['FAILED', 'TIMED_OUT', 'BLOCKED']);

export type SkipReason = 'previous_running' | 'pending_reviews' | 'budget' | 'adapter_offline' | 'missed' | 'disabled_globally';

export interface AutomationView {
  readonly id: string;
  readonly file: string;
  readonly valid: boolean;
  readonly issues: readonly string[];
  readonly config: AutomationConfig | null;
  readonly scheduleText: string | null;
  readonly timezone: string | null;
  /** 接下来 5 次（有效时总是给出，方便禁用时预览） */
  readonly nextRuns: readonly string[];
  readonly state: { readonly tripped: boolean; readonly trippedAt: string | null; readonly consecutiveFailures: number };
  readonly lastRun: AutomationRunRow | null;
}

export interface SchedulerDeps {
  readonly store: Store;
  readonly bus: EventBus;
  readonly config: ConfigStore;
  readonly orchestrator: Pick<Orchestrator, 'directDispatch' | 'usableAdapter'>;
  /** 可注入时钟（测试） */
  readonly now?: () => number;
  /** false 时不起计时器，只靠测试手动 tick */
  readonly autoTick?: boolean;
}

export class AutomationScheduler {
  private readonly store: Store;
  private readonly config: ConfigStore;
  private readonly orchestrator: SchedulerDeps['orchestrator'];
  private readonly now: () => number;
  private readonly autoTick: boolean;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  /** 串行化：tick、试跑、写配置都排在这条链上 */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly unsubscribe: Array<() => void> = [];

  constructor(deps: SchedulerDeps) {
    this.store = deps.store;
    this.config = deps.config;
    this.orchestrator = deps.orchestrator;
    this.now = deps.now ?? Date.now;
    this.autoTick = deps.autoTick ?? true;
    this.unsubscribe.push(
      deps.bus.subscribe((e) => {
        if (this.closed || e.entityType !== 'task' || e.type !== 'task.transition') return;
        // 推迟到当前写入流程之外再写库
        setImmediate(() => {
          if (!this.closed) this.onTaskTransition(e);
        });
      }),
    );
    this.unsubscribe.push(this.config.onChange((e) => e.ok && this.schedule(0)));
  }

  start(): void {
    this.schedule(0);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const u of this.unsubscribe) u();
    await this.chain.catch(() => undefined); // 关停时只等它结束；链上的错误已在各自调用方报告过
  }

  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined); // 链本身不传染错误；错误由 p 的调用方处理
    return p;
  }

  private schedule(delayMs: number): void {
    if (!this.autoTick || this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick()
        .catch((e: unknown) => console.error('[xkeel] 定时自动化检查失败：', e))
        .finally(() => this.schedule(this.sleepMs()));
    }, delayMs);
    this.timer.unref();
  }

  /** 距最近一个到期时间的毫秒数，最长 60 秒 */
  private sleepMs(): number {
    const now = this.now();
    let next = now + MAX_SLEEP_MS;
    for (const a of this.eligible()) {
      const t = nextFireTimes(scheduleOf(a), now, 1)[0];
      if (t !== undefined) next = Math.min(next, t);
    }
    return Math.max(1_000, next - now + 50);
  }

  private eligible(): AutomationConfig[] {
    const snap = this.config.snapshot;
    if (!snap.company.automations.enabled) return [];
    return [...snap.automations.values()]
      .filter((e): e is AutomationEntry & { config: AutomationConfig } => e.config !== null && e.issues.length === 0 && e.config.enabled)
      .filter((e) => !this.store.getAutomationState(e.id)?.trippedAt)
      .map((e) => e.config);
  }

  private state(id: string): AutomationStateRow {
    return this.store.getAutomationState(id) ?? { automationId: id, checkedThrough: new Date(this.now()).toISOString(), consecutiveFailures: 0, trippedAt: null };
  }

  // ───────────── 定时检查 ─────────────

  /** 检查所有自动化的到期触发点（测试可直接调用） */
  tick(): Promise<void> {
    return this.serial(() => this.tickLocked());
  }

  private async tickLocked(): Promise<void> {
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    const eligible = new Set(this.eligible().map((a) => a.id));
    for (const entry of this.config.snapshot.automations.values()) {
      const st = this.store.getAutomationState(entry.id);
      // 不在运行的（禁用、无效、熔断、总开关关）：已检查时间点跟着走，启用 / 恢复后不把这段时间当成「错过」
      if (!eligible.has(entry.id) || !entry.config) {
        if (st) this.store.putAutomationState({ ...st, checkedThrough: nowIso });
        continue;
      }
      if (!st) {
        // 第一次见到已启用的自动化：从现在开始算
        this.store.putAutomationState({ ...this.state(entry.id), checkedThrough: nowIso });
        continue;
      }
      const a = entry.config;
      const fires = firesBetween(scheduleOf(a), Date.parse(st.checkedThrough), now);
      const onTime = fires.filter((t) => now - t <= ON_TIME_GRACE_MS);
      const late = fires.filter((t) => now - t > ON_TIME_GRACE_MS);
      let fire: { t: number; trigger: 'schedule' | 'catch_up' } | null = null;
      if (onTime.length) fire = { t: onTime[onTime.length - 1] as number, trigger: 'schedule' };
      else if (a.catchUp === 'once' && late.length && now - (late[late.length - 1] as number) <= a.catchUpWindowMinutes * 60_000) {
        fire = { t: late.pop() as number, trigger: 'catch_up' };
      }
      for (const t of late.slice(-MAX_MISSED_RECORDS)) this.record(a.id, t, 'schedule', 'skipped', 'missed');
      // 先推进检查点再开跑：开跑中途崩溃也不会重复（唯一约束兜底）
      this.store.putAutomationState({ ...this.state(a.id), checkedThrough: nowIso });
      if (fire) await this.fire(a, fire.t, fire.trigger);
    }
  }

  private record(automationId: string, t: number, trigger: AutomationRunRow['trigger'], status: AutomationRunRow['status'], skipReason: SkipReason | null): AutomationRunRow | null {
    return this.store.insertAutomationRun({
      id: randomUUID(),
      automationId,
      scheduledFor: new Date(t).toISOString(),
      firedAt: status === 'started' ? new Date(this.now()).toISOString() : null,
      trigger,
      status,
      skipReason,
      planId: null,
      taskId: null,
    });
  }

  /** 开跑前的护栏检查（设计 §4 的判定顺序 2~5）；通过返回 null */
  private skipReason(a: AutomationConfig): SkipReason | null {
    if (!this.config.snapshot.company.automations.enabled) return 'disabled_globally';
    const runs = this.store.listAutomationRunsWithTask(a.id, 200);
    const stateOf = (r: AutomationRunRow) => (r.taskId ? this.store.getTask(r.taskId)?.state : undefined);
    if (runs.some((r) => ACTIVE.has(stateOf(r) as TaskState))) return 'previous_running';
    if (runs.filter((r) => AWAITING_BOSS.has(stateOf(r) as TaskState)).length >= a.limits.maxPendingReviews) return 'pending_reviews';
    const since = new Date(this.now() - 24 * 3600_000).toISOString();
    if (this.store.automationTokensSince(a.id, since) >= a.limits.dailyTokens) return 'budget';
    const emp = this.config.snapshot.employees.get(a.action.employee);
    if (emp && !this.orchestrator.usableAdapter(emp.adapter)) return 'adapter_offline';
    return null;
  }

  private async fire(a: AutomationConfig, t: number, trigger: AutomationRunRow['trigger']): Promise<AutomationRunRow | null> {
    const reason = this.skipReason(a);
    if (reason) {
      const r = this.record(a.id, t, trigger, 'skipped', reason);
      if (r) this.store.appendEvent({ entityType: 'system', entityId: `automation:${a.id}`, type: 'automation.skipped', payload: { runId: r.id, reason } });
      return r;
    }
    const run = this.record(a.id, t, trigger, 'started', null);
    if (!run) return null; // 同一触发点已经有记录：幂等
    const tz = scheduleOf(a).timezone;
    const lastOk = this.store.listAutomationRuns(a.id, 200).find((r) => r.status === 'succeeded');
    const since = lastOk ? Date.parse(lastOk.scheduledFor) : null;
    try {
      // 安全红线（AC-4.2 / Q1）：定时自动化仅走本地既有直派口径，绝不刷新项目无沙箱授权的 last_used_at（不调用 touchProjectTrustGrantUsed）
      const { plan, task } = await this.orchestrator.directDispatch({
        projectId: a.action.project,
        employeeId: a.action.employee,
        title: renderTemplate(a.action.title, t, since, tz).slice(0, 200),
        brief: renderTemplate(a.action.brief, t, since, tz),
        wallClockMs: a.limits.timeoutMinutes * 60_000,
        inputTrust: 'trusted_local',
      });
      this.store.patchAutomationRun(run.id, { planId: plan.id, taskId: task.id });
      this.store.appendEvent({ entityType: 'system', entityId: `automation:${a.id}`, type: 'automation.started', payload: { runId: run.id, trigger, planId: plan.id, taskId: task.id } });
    } catch (e) {
      // 派不出去（项目被删、员工归档等）：本次失败，计入熔断（试跑除外）
      const error = e instanceof Error ? e.message : String(e);
      this.store.patchAutomationRun(run.id, { status: 'failed', finishedAt: new Date(this.now()).toISOString() });
      this.store.appendEvent({ entityType: 'system', entityId: `automation:${a.id}`, type: 'automation.failed', payload: { runId: run.id, error } });
      if (trigger !== 'manual') this.countFailure(a.id);
      if (trigger === 'manual') throw new CommandRejectedError(`试跑失败：${error}`);
    }
    return this.store.getAutomationRun(run.id);
  }

  private countFailure(id: string): void {
    const st = this.state(id);
    const n = st.consecutiveFailures + 1;
    const trip = n >= AUTOMATION_FAILURE_THRESHOLD && !st.trippedAt;
    this.store.putAutomationState({ ...st, consecutiveFailures: n, trippedAt: trip ? new Date(this.now()).toISOString() : st.trippedAt });
    if (trip) this.store.appendEvent({ entityType: 'system', entityId: `automation:${id}`, type: 'automation.tripped', payload: { consecutiveFailures: n } });
  }

  /** 任务状态变化 → 回填运行结果、维护连续失败计数 */
  private onTaskTransition(e: StoredEvent): void {
    const run = this.store.automationRunOfTask(e.entityId);
    if (!run) return;
    const to = (e.payload as { to?: TaskState }).to;
    const at = new Date(this.now()).toISOString();
    const finished = (status: 'succeeded' | 'failed') =>
      this.store.appendEvent({ entityType: 'system', entityId: `automation:${run.automationId}`, type: 'automation.run_finished', payload: { runId: run.id, status, taskState: to } });
    if (to === 'COMPLETED') {
      this.store.patchAutomationRun(run.id, { status: 'succeeded', finishedAt: at });
      finished('succeeded');
      const st = this.store.getAutomationState(run.automationId);
      if (st && st.consecutiveFailures) this.store.putAutomationState({ ...st, consecutiveFailures: 0 });
    } else if (to === 'CANCELLED' && run.status === 'started') {
      this.store.patchAutomationRun(run.id, { status: 'failed', finishedAt: at });
      finished('failed');
    } else if (to && FAILED_STATES.has(to) && run.status === 'started') {
      this.store.patchAutomationRun(run.id, { status: 'failed', finishedAt: at });
      finished('failed');
      if (run.trigger !== 'manual') this.countFailure(run.automationId);
    }
  }

  // ───────────── 查询与老板操作（HTTP 用） ─────────────

  view(entry: AutomationEntry): AutomationView {
    const a = entry.config;
    const valid = a !== null && entry.issues.length === 0;
    const spec = a ? scheduleOf(a) : null;
    const st = this.store.getAutomationState(entry.id);
    const now = this.now();
    let nextRuns: string[] = [];
    if (valid && spec) nextRuns = nextFireTimes(spec, now, 5).map((t) => new Date(t).toISOString());
    return {
      id: entry.id,
      file: entry.file,
      valid,
      issues: entry.issues,
      config: a,
      scheduleText: spec && valid ? describeSchedule(spec) : null,
      timezone: spec?.timezone ?? null,
      nextRuns,
      state: { tripped: Boolean(st?.trippedAt), trippedAt: st?.trippedAt ?? null, consecutiveFailures: st?.consecutiveFailures ?? 0 },
      lastRun: this.store.listAutomationRuns(entry.id, 1)[0] ?? null,
    };
  }

  list(): { automations: AutomationView[]; globalEnabled: boolean } {
    const snap = this.config.snapshot;
    return { automations: [...snap.automations.values()].map((e) => this.view(e)), globalEnabled: snap.company.automations.enabled };
  }

  /** 已熔断的自动化（收件箱用） */
  tripped(): Array<{ id: string; name: string; trippedAt: string; consecutiveFailures: number }> {
    const out: Array<{ id: string; name: string; trippedAt: string; consecutiveFailures: number }> = [];
    for (const e of this.config.snapshot.automations.values()) {
      const st = this.store.getAutomationState(e.id);
      if (st?.trippedAt) out.push({ id: e.id, name: e.config?.name ?? e.id, trippedAt: st.trippedAt, consecutiveFailures: st.consecutiveFailures });
    }
    return out;
  }

  private entry(id: string): AutomationEntry {
    const e = this.config.snapshot.automations.get(id);
    if (!e) throw new NotFoundError('Automation', id);
    return e;
  }

  runs(id: string): AutomationRunRow[] {
    this.entry(id);
    return this.store.listAutomationRuns(id, 50);
  }

  /** 预览：校验一份定义（不落盘），返回问题与接下来 5 次运行时间 */
  preview(input: unknown): { issues: string[]; scheduleText: string | null; nextRuns: string[] } {
    const r = AutomationSchema.safeParse(input);
    if (!r.success) return { issues: r.error.issues.map((i) => `${i.path.join('.') || '(根)'} ${i.message}`), scheduleText: null, nextRuns: [] };
    const issues = validateAutomation(r.data, this.config.snapshot);
    if (issues.length) return { issues, scheduleText: null, nextRuns: [] };
    const spec = scheduleOf(r.data);
    return { issues: [], scheduleText: describeSchedule(spec), nextRuns: nextFireTimes(spec, this.now(), 5).map((t) => new Date(t).toISOString()) };
  }

  /** 新建或修改：新建一律禁用；修改保留原来的 enabled（启用只能走 setEnabled） */
  save(id: string, input: unknown): Promise<AutomationView> {
    return this.serial(async () => {
      const existing = this.config.snapshot.automations.get(id);
      const r = AutomationSchema.safeParse({ ...(input as object), id });
      if (!r.success) throw new CommandInvalidError(r.error.issues.map((i) => `${i.path.join('.') || '(根)'} ${i.message}`).join('；'));
      const enabled = existing?.config?.enabled ?? false;
      const a: AutomationConfig = { ...r.data, enabled };
      const issues = validateAutomation(a, this.config.snapshot);
      if (issues.length) throw new CommandInvalidError(issues.join('；'));
      await this.write(id, toAutomationYaml(a), `自动化：${existing ? '修改' : '新建'}「${a.name}」`);
      return this.view(this.entry(id));
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<AutomationView> {
    return this.serial(async () => {
      const e = this.entry(id);
      if (!e.config) throw new CommandInvalidError(`自动化「${id}」的配置无效，先修正：${e.issues.join('；')}`);
      if (enabled && e.issues.length) throw new CommandInvalidError(`自动化「${id}」有问题，不能启用：${e.issues.join('；')}`);
      if (e.config.enabled !== enabled) {
        await this.write(id, toAutomationYaml({ ...e.config, enabled }), `自动化：${enabled ? '启用' : '停用'}「${e.config.name}」`);
      }
      // 从现在开始算：启用之前的触发点不算错过
      this.store.putAutomationState({ ...this.state(id), checkedThrough: new Date(this.now()).toISOString() });
      this.schedule(0);
      return this.view(this.entry(id));
    });
  }

  remove(id: string): Promise<void> {
    return this.serial(async () => {
      const e = this.entry(id);
      await this.write(id, null, `自动化：删除「${e.config?.name ?? id}」`);
    });
  }

  /** 试跑一次：不受「禁用」限制，但照样受总开关、不重叠、积压、预算、适配器检查 */
  runNow(id: string): Promise<AutomationRunRow> {
    return this.serial(async () => {
      const e = this.entry(id);
      if (!e.config || e.issues.length) throw new CommandInvalidError(`自动化「${id}」有问题，不能试跑：${e.issues.join('；')}`);
      const reason = this.skipReason(e.config);
      if (reason) throw new CommandRejectedError(SKIP_TEXT[reason]);
      const run = await this.fire(e.config, this.now(), 'manual');
      if (!run) throw new CommandRejectedError('刚刚已经试跑过，请稍后再试');
      return run;
    });
  }

  /** 熔断恢复：计数清零，从现在开始算 */
  reset(id: string): Promise<AutomationView> {
    return this.serial(() => {
      this.entry(id);
      this.store.putAutomationState({ ...this.state(id), consecutiveFailures: 0, trippedAt: null, checkedThrough: new Date(this.now()).toISOString() });
      this.store.appendEvent({ entityType: 'system', entityId: `automation:${id}`, type: 'automation.reset', payload: {} });
      this.schedule(0);
      return this.view(this.entry(id));
    });
  }

  private async write(id: string, yaml: string | null, message: string): Promise<void> {
    await this.config.exclusive(async () => {
      try {
        await writeCompanyFiles(this.config.companyDir, { [`.xkeel/automations/${id}.yaml`]: yaml }, message);
      } catch (e) {
        throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
      }
      if (!this.config.reload()) throw new CommandInvalidError('配置写入后重载失败，请检查 .xkeel/');
    });
  }
}

export const SKIP_TEXT: Record<SkipReason, string> = {
  previous_running: '上一次运行还没结束',
  pending_reviews: '待你处理的运行已达上限',
  budget: '过去 24 小时的 Token 已达每日预算',
  adapter_offline: 'Bot 的工具处于熔断离线状态',
  missed: 'Daemon 没在运行，错过了',
  disabled_globally: '工作区已关闭全部自动化',
};
