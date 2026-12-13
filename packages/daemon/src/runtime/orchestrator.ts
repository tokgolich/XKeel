/**
 * 调度器 / 副作用执行器（RFC §3.1、§4、§4.4）。
 *
 * 一致性模型：
 * - 所有“状态转移 + 副作用执行”都串行跑在同一把异步互斥锁里（control lock），避免并发转移互相踩踏；
 * - 长耗时动作（Agent 轮次、verify_cmd、worktree.setup）在锁外后台运行，结束后再进锁回写结果；
 * - 每个 Plan 任意时刻至多一个主管轮次（Per-Plan 锁）；轮次运行中到达的唤醒原因进入队列，轮次结束后合并成一次唤醒。
 * - 状态机算出的每个副作用都在这里有明确处理（switch 穷举由类型检查保证），不存在“记了但没人执行”的副作用。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  MAX_REWORK,
  RiskPolicyEngine,
  runGit,
  runVerifyCmd,
  runWorktreeSetup,
  TASK_TERMINAL_STATES,
  type AdapterModelOption,
  type AgentEvent,
  type AgentRuntimeAdapter,
  type ApprovalDecision,
  type PlanEffect,
  type PlanEvent,
  type TaskEffect,
  type TaskEvent,
  type TaskResult,
  type TaskState,
  type FileToolName,
  type RiskContext,
  type ToolCall,
} from '@minkgo/core';

import { evidenceSuspicions } from '../company/evidence.ts';
import { loadKnowledge, searchKnowledge, type KnowledgeHit } from '../company/knowledge.ts';
import { permissionsOf, type ConfigStore, type EmployeeConfig, type Permission, type ProjectConfig } from '../config/company-config.ts';
import type { PlanRow, Store, TaskRow } from '../db/store.ts';
import { NotFoundError, type Workflow } from '../domain/workflow.ts';
import {
  createIntegrationWorktree,
  createTaskWorktree,
  diffFiles,
  diffStat,
  finalizeIntoTarget,
  hasUncommittedChanges,
  integrationContainsTask,
  mergeTaskIntoIntegration,
  planBranch,
  removeWorktreeIfClean,
  syncTaskWithIntegration,
  taskBranch,
} from './git-ops.ts';
import { detectParallelPathConflicts, normalizeOwnedPath, type PathConflictWarning } from './path-conflict.ts';
import { profileBlock } from '../company/profile.ts';
import { buildEmployeePrompt, buildManagerPrompt } from './prompts.ts';
import { fileHunks, formatReviewFeedback, outdatedFlags, resolveComments, ReviewCommentError, taskDiff, type DiffHunk, type ResolvedComment, type ReviewCommentInput, type TaskDiff } from './diff-review.ts';
import { AnswerInvalidError, formatAnswers, questionOfBossAsk, questionsOfResult, type Answers } from '../company/questions.ts';
import { readOnlyShellVerdict } from './readonly-shell.ts';
import type { RawLog } from './raw-log.ts';
import { SlotPool } from './slots.ts';
import { UsageMeter } from './usage-meter.ts';

/** 命令在当前状态下不可执行（映射为 HTTP 409 / MCP isError） */
export class CommandRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandRejectedError';
  }
}

/** 命令参数不合法（映射为 HTTP 400 / MCP isError） */
export class CommandInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandInvalidError';
  }
}

export interface OrchestratorLimits {
  /** 每个 Plan 的主管唤醒上限（RFC §4.4，默认 20） */
  readonly maxManagerWakes: number;
  /** 单轮墙钟（主管与员工，默认 30 分钟；不含审批等待） */
  readonly turnTimeoutMs: number;
  readonly verifyTimeoutMs: number;
  readonly setupTimeoutMs: number;
  /** 审批等待上限（默认 15 分钟，超时自动 deny） */
  readonly approvalWaitMs: number;
  /** 主管唤醒去抖（RFC §3.1：3~5 秒） */
  readonly managerDebounceMs: number;
  /** 适配器连续失败熔断阈值（默认 3） */
  readonly adapterFailureThreshold: number;
}

export const DEFAULT_LIMITS: OrchestratorLimits = {
  maxManagerWakes: 20,
  turnTimeoutMs: 30 * 60_000,
  verifyTimeoutMs: 10 * 60_000,
  setupTimeoutMs: 10 * 60_000,
  approvalWaitMs: 15 * 60_000,
  managerDebounceMs: 3_000,
  adapterFailureThreshold: 3,
};

export interface OrchestratorDeps {
  readonly store: Store;
  readonly workflow: Workflow;
  readonly config: ConfigStore;
  readonly adapters: ReadonlyMap<string, AgentRuntimeAdapter>;
  /** Daemon 运行态目录：Worktree 放在 `<dataDir>/worktrees/` 下 */
  readonly dataDir: string;
  /** 主管 MCP 地址（端口在监听后才确定，所以是函数） */
  readonly mcpUrl: () => string;
  readonly limits?: Partial<OrchestratorLimits>;
  readonly homeDir?: string;
  readonly risk?: RiskPolicyEngine;
  /** 原始事件日志：只用来在轮次开始事件里给出文件路径（写入由适配器负责） */
  readonly rawLog?: RawLog | null;
}

/** 可暂停的墙钟：APPROVAL_PENDING 期间暂停（RFC §4.4） */
class WallClock {
  private remaining: number;
  private startedAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly onFire: () => void;

  constructor(ms: number, onFire: () => void) {
    this.remaining = ms;
    this.onFire = onFire;
  }
  start(): void {
    if (this.timer) return;
    this.startedAt = Date.now();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.remaining = 0;
      this.onFire();
    }, Math.max(0, this.remaining));
  }
  pause(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.remaining -= Date.now() - this.startedAt;
  }
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

interface EmployeeTurn {
  readonly taskId: string;
  readonly turnId: string;
  readonly adapter: AgentRuntimeAdapter;
  /** 配置中的适配器键（并发槽、熔断计数都按它统计） */
  readonly adapterType: string;
  readonly clock: WallClock;
  readonly meter: UsageMeter;
  /** 被 kill / 已结束后置为 true，之后到达的事件一律丢弃 */
  detached: boolean;
  pendingApproval: { dbId: string; adapterId: string; timer: NodeJS.Timeout } | null;
}

interface ManagerTurn {
  readonly planId: string;
  readonly turnId: string;
  readonly adapter: AgentRuntimeAdapter;
  readonly adapterType: string;
  readonly token: string;
  readonly summary: boolean;
  readonly clock: WallClock;
  readonly meter: UsageMeter;
  /** 轮次开始时主管看到的待答问题（任务 id → 问题版本）：本轮结束时仍是同一个问题且未代答的，升级给老板 */
  readonly questions: ReadonlyMap<string, number>;
  detached: boolean;
}

interface ManagerState {
  reasons: string[];
  summary: boolean;
  /** 去抖计时中 */
  timer: NodeJS.Timeout | null;
  /** 已进入等待并发槽队列 */
  queued: boolean;
  running: ManagerTurn | null;
}

export interface McpGrant {
  readonly planId: string;
  readonly turnId: string;
}

const isTerminal = (s: TaskState): boolean => TASK_TERMINAL_STATES.includes(s);
const isExternalMcpAdapter = (adapter: string): boolean => adapter.startsWith('mcp-');

export class Orchestrator {
  readonly limits: OrchestratorLimits;
  private readonly store: Store;
  private readonly workflow: Workflow;
  private readonly config: ConfigStore;
  private readonly adapters: ReadonlyMap<string, AgentRuntimeAdapter>;
  private readonly dataDir: string;
  private readonly mcpUrl: () => string;
  private readonly homeDir: string;
  private readonly risk: RiskPolicyEngine;
  private readonly slots: SlotPool;
  private readonly rawLog: RawLog | null;

  private chain: Promise<unknown> = Promise.resolve();
  private readonly background = new Set<Promise<unknown>>();
  private closed = false;

  private readonly employeeTurns = new Map<string, EmployeeTurn>();
  /** taskId → 占用的适配器槽位 */
  private readonly slotHeld = new Map<string, string>();
  /** 正在创建 Worktree / 跑 setup / 同步集成分支的任务，不可派发 */
  private readonly preparing = new Set<string>();
  private readonly managers = new Map<string, ManagerState>();
  /** 等待并发槽的主管轮次（FIFO，优先于员工派发） */
  private readonly managerQueue: string[] = [];
  private readonly mcpGrants = new Map<string, McpGrant>();
  private readonly adapterFailures = new Map<string, number>();
  private readonly offlineAdapters = new Set<string>();
  /** 已经提醒过“无法派发”的任务，避免每次 pump 刷屏 */
  private readonly undispatchableNotified = new Set<string>();
  /** 已触发 ALL_TASKS_TERMINAL 的计划；新增任务时清除 */
  private readonly allTerminalFired = new Set<string>();
  /** 每个任务的澄清问题版本：每次进入 NEEDS_INPUT 加一，用来区分“主管看过的旧问题”和轮次中途冒出的新问题 */
  private readonly questionVersion = new Map<string, number>();
  private pumping = false;
  private repump = false;

  constructor(deps: OrchestratorDeps) {
    this.store = deps.store;
    this.workflow = deps.workflow;
    this.config = deps.config;
    this.adapters = deps.adapters;
    this.dataDir = deps.dataDir;
    this.mcpUrl = deps.mcpUrl;
    this.homeDir = deps.homeDir ?? homedir();
    this.risk = deps.risk ?? new RiskPolicyEngine();
    this.rawLog = deps.rawLog ?? null;
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.slots = new SlotPool(() => {
      const c = this.config.snapshot.company.concurrency;
      return { global: c.global, perAdapter: (a) => c.perAdapter[a] ?? c.perAdapterDefault };
    });
  }

  // ───────────────────────── 基础设施 ─────────────────────────

  /** 轮次开始事件里附上原始日志路径（未开启时不附） */
  rawLogRef(turnId: string): { rawLog?: string } {
    const file = this.rawLog?.pathFor(turnId);
    return file ? { rawLog: file } : {};
  }

  /** 串行执行控制面操作（不可重入：锁内只调用 *Locked / 私有方法） */
  private lock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(fn, fn) as Promise<T>;
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 后台任务：异常必须落事件留痕，不得静默 */
  private spawn(label: string, fn: () => Promise<void>): void {
    const p = fn().catch((err: unknown) => {
      console.error(`[minkgo] 后台任务失败（${label}）：`, err);
      try {
        this.store.appendEvent({ entityType: 'system', entityId: 'orchestrator', type: 'orchestrator.error', payload: { label, error: String(err) } });
      } catch {
        // 存储已关闭（Daemon 退出中）
      }
    });
    this.background.add(p);
    void p.finally(() => this.background.delete(p));
  }

  private notify(entityType: 'plan' | 'task', entityId: string, kind: string, detail: Record<string, unknown> = {}): void {
    this.store.appendEvent({ entityType, entityId, type: 'notify', payload: { kind, ...detail } });
  }

  /** 测试 / 关停用：等到没有后台任务、没有去抖计时、锁空闲 */
  async idle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.lock(() => undefined);
      const debouncing = [...this.managers.values()].some((m) => m.timer);
      if (!this.background.size && !debouncing) return;
      if (Date.now() > deadline) throw new Error('Orchestrator 未在限定时间内空闲');
      await Promise.race([...this.background, new Promise((r) => setTimeout(r, 10))]);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const m of this.managers.values()) if (m.timer) clearTimeout(m.timer);
    await this.lock(async () => {
      for (const t of this.employeeTurns.values()) await this.detachEmployeeTurn(t);
      for (const m of this.managers.values()) if (m.running) await this.detachManagerTurn(m.running);
    });
    await Promise.allSettled([...this.background]);
  }

  private project(plan: PlanRow): ProjectConfig {
    const p = this.config.snapshot.projects.get(plan.projectId);
    if (!p) throw new CommandRejectedError(`项目「${plan.projectId}」不在当前公司配置中`);
    return p;
  }

  private plan(planId: string): PlanRow {
    const p = this.store.getPlan(planId);
    if (!p) throw new NotFoundError('Plan', planId);
    return p;
  }

  private task(taskId: string): TaskRow {
    const t = this.store.getTask(taskId);
    if (!t) throw new NotFoundError('Task', taskId);
    return t;
  }

  private appendNote(taskId: string, text: string): void {
    const t = this.task(taskId);
    this.store.patchTask(taskId, { pendingNote: t.pendingNote ? `${t.pendingNote}\n\n${text}` : text });
  }

  private worktreeRoot(planId: string): string {
    return path.join(this.dataDir, 'worktrees', planId);
  }

  // ───────────────────────── 转移 + 副作用 ─────────────────────────

  private async planEventLocked(planId: string, event: PlanEvent, note?: string): Promise<PlanRow> {
    const r = this.workflow.transitionPlan(planId, event);
    await this.runPlanEffects(r.row, r.effects, note);
    this.pump();
    return this.plan(planId);
  }

  private async taskEventLocked(taskId: string, event: TaskEvent, note?: string): Promise<TaskRow> {
    const r = this.workflow.transitionTask(taskId, event);
    await this.runTaskEffects(r.row, r.effects, note);
    if (isTerminal(r.row.state)) await this.onTaskTerminal(r.row);
    this.pump();
    return this.task(taskId);
  }

  private async runPlanEffects(plan: PlanRow, effects: readonly PlanEffect[], note: string | undefined): Promise<void> {
    for (const effect of effects) {
      switch (effect) {
        case 'ACQUIRE_PLAN_LOCK_AND_WAKE_MANAGER':
          this.wakeManager(plan.id, note ? `老板：${note}` : `计划进入 ${plan.state}`);
          break;
        case 'WAKE_MANAGER_FOR_SUMMARY':
          this.wakeManager(plan.id, '全部子任务已结束，请做交付汇总', true);
          break;
        case 'CREATE_INTEGRATION_BRANCH': {
          if (plan.integrationPath && existsSync(plan.integrationPath)) break;
          const project = this.project(plan);
          const wt = path.join(this.worktreeRoot(plan.id), 'integration');
          await createIntegrationWorktree(project.repo, project.targetBranch, plan.id, wt);
          this.store.patchPlan(plan.id, { integrationPath: wt });
          break;
        }
        case 'ENQUEUE_READY_TASKS':
          await this.enqueueReady(plan.id);
          break;
        case 'RECORD_BOSS_OVERRIDE':
          if (note) this.store.addBossOverride({ planId: plan.id, taskId: null, note });
          break;
        case 'KILL_ACTIVE_TASKS':
          await this.cancelOpenTasks(plan.id);
          break;
        case 'ARCHIVE_AND_NOTIFY_BOSS': {
          await this.cancelOpenTasks(plan.id);
          const m = this.managers.get(plan.id);
          if (m?.running) await this.detachManagerTurn(m.running);
          this.notify('plan', plan.id, 'plan_closed', { state: plan.state });
          break;
        }
        case 'CLEANUP_CLEAN_WORKTREES':
          await this.cleanupWorktrees(plan);
          break;
        case 'PUSH_PLAN_GATE_CARD':
        case 'PUSH_BOSS_QUESTION_CARD':
        case 'PUSH_FINAL_MERGE_CARD':
          this.notify('plan', plan.id, effect.toLowerCase());
          break;
        // 以下为“由调用方或天然机制保证”的标签，显式列出以保证穷举：
        case 'RELEASE_MANAGER_SLOT': // 主管调用原语后结束本轮，轮次退出时释放槽位
        case 'PAUSE_AUTO_DISPATCH': // pump 只派发 EXECUTING 计划的任务，AWAITING_BOSS 天然暂停
        case 'MERGE_INTEGRATION_INTO_TARGET': // 老板确认前已由 confirmMerge 预检并完成（快进或确认已手动合并）
          break;
        default: {
          const never: never = effect;
          throw new Error(`未处理的 Plan 副作用 ${String(never)}`);
        }
      }
    }
  }

  private async runTaskEffects(task: TaskRow, effects: readonly TaskEffect[], note: string | undefined): Promise<void> {
    for (const effect of effects) {
      switch (effect) {
        case 'CREATE_WORKTREE_FROM_INTEGRATION':
          await this.prepareWorktree(task);
          break;
        case 'REBASE_ON_INTEGRATION':
          await this.rebaseOnIntegration(task);
          break;
        case 'SNAPSHOT_EMPLOYEE': {
          const emp = task.employeeId ? this.config.snapshot.employees.get(task.employeeId) : undefined;
          if (emp) this.store.patchTask(task.id, { employeeSnapshot: emp });
          break;
        }
        case 'START_TURN':
          this.startEmployeeTurn(task.id);
          break;
        case 'PAUSE_WALL_CLOCK':
          this.employeeTurns.get(task.id)?.clock.pause();
          break;
        case 'RESUME_WALL_CLOCK':
          this.employeeTurns.get(task.id)?.clock.start();
          break;
        case 'RETURN_ALLOW':
          await this.answerApproval(task.id, 'allowed', { behavior: 'allow' });
          break;
        case 'RETURN_DENY':
          await this.answerApproval(task.id, 'denied', { behavior: 'deny', message: note ? `老板拒绝：${note}` : '老板拒绝了该操作' });
          break;
        case 'RETURN_DENY_WITH_TIMEOUT_HINT':
          await this.answerApproval(task.id, 'expired', {
            behavior: 'deny',
            message: '老板未在时限内批准该操作。请跳过该操作继续，或以 needs_input 结束并说明需要什么。',
          });
          break;
        case 'KILL_PROCESS_GROUP': {
          const t = this.employeeTurns.get(task.id);
          if (t) await this.detachEmployeeTurn(t);
          break;
        }
        case 'RELEASE_SLOT':
          this.releaseTaskSlot(task.id);
          break;
        case 'RECORD_BOSS_OVERRIDE':
          if (note) this.store.addBossOverride({ planId: task.planId, taskId: task.id, note });
          break;
        case 'WAKE_MANAGER':
          this.wakeManager(task.planId, `任务「${task.title}」进入 ${task.state}`);
          break;
        case 'INCREMENT_ADAPTER_FAILURES':
          this.recordAdapterFailure(task);
          break;
        case 'RUN_VERIFY_IN_SANDBOX':
          this.runVerify(task.id);
          break;
        case 'COLLECT_DIFF_STAT':
          if (task.worktreePath) {
            const [stat, files] = await Promise.all([diffStat(task.worktreePath, task.planId), diffFiles(task.worktreePath, task.planId)]);
            this.store.patchTask(task.id, { diffStat: stat, diffFiles: files });
            // 没配 verify_cmd 时任务可能已先一步进 REVIEWING：补一个事件让界面刷新逐文件行数
            this.store.appendEvent({ entityType: 'task', entityId: task.id, type: 'task.diff_collected', payload: { planId: task.planId, files: files.length } });
          }
          break;
        case 'MARK_DOWNSTREAM_STALE':
          await this.markDownstreamStale(task);
          break;
        case 'PUSH_APPROVAL_CARD':
        case 'PUSH_QUESTION_CARD':
        case 'PUSH_REVIEW_CARD':
        case 'NOTIFY_BOSS':
          this.notify('task', task.id, effect.toLowerCase(), { state: task.state });
          break;
        // 以下为“由调用方在转移前完成”的标签：
        case 'INJECT_NOTE': // 老板答复 / 重试说明已写入 pendingNote
        case 'INJECT_VERIFY_ERRORS': // verify 报错已写入 pendingNote
        case 'INJECT_REVIEW_FEEDBACK': // 审核反馈已写入 pendingNote
        case 'RESUME_TURN': // 派发时只要有 sessionId 就 resume
        case 'BUILD_TASK_RESULT': // TaskResult 在员工交卷时已落库，diff / verify 由 Daemon 采集
        case 'MERGE_INTO_INTEGRATION': // reviewDecision 先合并，再按结果选择事件
        case 'ABORT_MERGE': // 合并冲突时 mergeTaskIntoIntegration 已 merge --abort
        case 'VERIFY_NO_CONFLICT_MARKERS': // 转移前已用 integrationContainsTask 校验
          break;
        default: {
          const never: never = effect;
          throw new Error(`未处理的 Task 副作用 ${String(never)}`);
        }
      }
    }
  }

  // ───────────────────────── 老板命令（HTTP 调用） ─────────────────────────

  createPlan(input: { projectId: string; title: string; goal: string }): Promise<PlanRow> {
    return this.lock(() => {
      if (!this.config.snapshot.projects.has(input.projectId)) throw new CommandInvalidError(`项目「${input.projectId}」不存在`);
      return this.workflow.createPlan(input);
    });
  }

  addTask(planId: string, input: { title: string; brief: string; employeeId: string | null; dependsOn: readonly string[]; ownedPaths?: readonly string[] }): Promise<TaskRow> {
    return this.lock(async () => {
      if (input.employeeId) this.requireEmployee(input.employeeId);
      const ownedPaths = input.ownedPaths?.map(normalizeOwnedPath).filter((p): p is string => p !== null);
      const task = this.workflow.addTask(planId, { ...input, ...(ownedPaths ? { ownedPaths } : {}) });
      this.allTerminalFired.delete(planId);
      if (this.plan(planId).state === 'EXECUTING') await this.enqueueReady(planId);
      this.pump();
      return this.task(task.id);
    });
  }

  /** wallClockMs：按任务覆盖单轮墙钟（定时自动化的 timeoutMinutes），不超过全局 turnTimeoutMs */
  directDispatch(input: {
    projectId: string;
    title: string;
    brief: string;
    employeeId: string;
    ownedPaths?: readonly string[] | undefined;
    wallClockMs?: number | undefined;
  }): Promise<{ plan: PlanRow; task: TaskRow }> {
    return this.lock(async () => {
      if (!this.config.snapshot.projects.has(input.projectId)) throw new CommandInvalidError(`项目「${input.projectId}」不存在`);
      this.requireEmployee(input.employeeId);
      const ownedPaths = input.ownedPaths?.map(normalizeOwnedPath).filter((p): p is string => p !== null);
      const { planId, taskId, effects } = this.store.transaction(() => {
        const plan = this.workflow.createPlan({ projectId: input.projectId, title: input.title, goal: input.brief });
        const r = this.workflow.transitionPlan(plan.id, { type: 'BOSS_DIRECT_DISPATCH' });
        const task = this.workflow.addTask(plan.id, {
          title: input.title,
          brief: input.brief,
          employeeId: input.employeeId,
          dependsOn: [],
          ...(ownedPaths?.length ? { ownedPaths } : {}),
        });
        if (input.wallClockMs !== undefined) this.store.patchTask(task.id, { wallClockMs: Math.min(input.wallClockMs, this.limits.turnTimeoutMs) });
        return { planId: plan.id, taskId: task.id, effects: r.effects };
      });
      await this.runPlanEffects(this.plan(planId), effects, undefined);
      this.pump();
      return { plan: this.plan(planId), task: this.task(taskId) };
    });
  }

  /** answers：结构化答复主管 ask_boss 的问题（只有一个问题，index 为 0），注入文字由服务端生成 */
  bossPlanEvent(planId: string, type: PlanEvent['type'], note?: string, answers?: Answers): Promise<PlanRow> {
    return this.lock(async () => {
      const plan = this.plan(planId);
      if (answers) {
        if (type !== 'BOSS_ANSWERED' || plan.state !== 'AWAITING_BOSS') throw new CommandRejectedError('只有待老板答复的问题才能结构化作答');
        note = this.formatOrReject(questionOfBossAsk(plan.bossQuestion), answers, '老板', note);
      }
      if (type === 'BOSS_MERGE_CONFIRMED' && plan.state === 'READY_FOR_BOSS') {
        const project = this.project(plan);
        const outcome = await finalizeIntoTarget(project.repo, project.targetBranch, plan.id, { managed: project.kind === 'managed' });
        if (outcome.status === 'manual_merge_required') throw new CommandRejectedError(outcome.reason);
        this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.final_merge', payload: outcome });
      }
      if (type === 'BOSS_ANSWERED') {
        // 老板介入后重置主管唤醒计数（唤醒上限只约束无人值守的自动唤醒）
        this.store.patchPlan(planId, { bossQuestion: null, managerWakes: 0 });
      }
      if (type === 'REPLAN_REQUESTED') {
        // 被打回的提案任务全部作废，主管重新提交
        for (const t of this.store.listTasks(planId)) if (!isTerminal(t.state)) await this.taskEventLocked(t.id, { type: 'BOSS_CANCEL' });
      }
      return this.planEventLocked(planId, { type } as PlanEvent, note);
    });
  }

  /** answers：结构化答复员工的 open_questions，注入文字由服务端确定性生成（note 追加为「其他说明」） */
  bossTaskEvent(taskId: string, type: TaskEvent['type'], note?: string, answers?: Answers): Promise<TaskRow> {
    return this.lock(async () => {
      const task = this.task(taskId);
      if (answers) {
        if (type !== 'BOSS_ANSWERED' || task.state !== 'NEEDS_INPUT') throw new CommandRejectedError('只有等待答复的任务才能结构化作答');
        note = this.formatOrReject(questionsOfResult(task.result), answers, '老板', note);
      }
      if (type === 'CONFLICT_RESOLVED_BY_BOSS' && task.state === 'MERGE_CONFLICT') {
        const plan = this.plan(task.planId);
        if (!plan.integrationPath || !(await integrationContainsTask(plan.integrationPath, task.id))) {
          throw new CommandRejectedError(`集成分支尚未包含该任务的改动或仍有未解决冲突。请在 ${plan.integrationPath ?? '集成 Worktree'} 中完成合并并提交后再确认。`);
        }
      }
      if (note && ['BOSS_ANSWERED', 'RETRY', 'BOSS_INTERRUPT', 'STALE_REDO', 'CONFLICT_REWORK'].includes(type)) {
        this.appendNote(taskId, `老板：${note}`);
      }
      return this.taskEventLocked(taskId, { type } as TaskEvent, note);
    });
  }

  /** 审核出口：主管（MCP）与老板（reviewer=boss 的直派任务）共用 */
  reviewDecision(
    taskId: string,
    decision: 'approve' | 'request_changes' | 'escalate_boss',
    feedback: string,
    by: { kind: 'boss' } | { kind: 'manager'; planId: string },
    lines?: { head: string; comments: readonly ReviewCommentInput[] },
  ): Promise<TaskRow> {
    return this.lock(async () => {
      const task = this.task(taskId);
      if (by.kind === 'manager') {
        if (task.planId !== by.planId) throw new CommandRejectedError('只能审核本计划内的任务');
        if (task.ctx.reviewer !== 'manager') throw new CommandRejectedError('该任务由老板亲自验收，主管无权审核');
      } else if (task.ctx.reviewer !== 'boss') {
        throw new CommandRejectedError('该任务由主管验收；如需介入，请对计划下达指示');
      }
      if (task.state !== 'REVIEWING') throw new CommandRejectedError(`任务当前状态为 ${task.state}，不在待验收状态`);

      if (lines?.comments.length && decision !== 'request_changes') throw new CommandInvalidError('只有「要求修改」可以带逐行批注');
      if (lines?.comments.length && by.kind !== 'boss') throw new CommandInvalidError('逐行批注目前只开放给老板');

      if (decision === 'approve') {
        const plan = this.plan(task.planId);
        if (!plan.integrationPath) throw new CommandRejectedError('集成分支尚未创建');
        const merged = await mergeTaskIntoIntegration(plan.integrationPath, task.id, task.title);
        this.store.appendEvent({ entityType: 'task', entityId: task.id, type: 'task.merge', payload: { by: by.kind, ...merged } });
        return this.taskEventLocked(task.id, { type: merged.ok ? 'REVIEW_APPROVED_MERGED' : 'REVIEW_APPROVED_CONFLICT' });
      }
      if (decision === 'request_changes') {
        const comments = lines?.comments ?? [];
        if (!feedback.trim() && !comments.length) throw new CommandInvalidError('request_changes 必须附带反馈或逐行批注');
        const who = by.kind === 'boss' ? '老板' : '主管';
        const round = task.ctx.reworkCount + 1;
        let note = `${who}审核反馈：${feedback}`;
        let resolved: ResolvedComment[] = [];
        let head: string | null = null;
        if (comments.length) {
          ({ resolved, head } = await this.resolveReviewComments(task, lines?.head ?? '', comments));
          note = formatReviewFeedback({ who, round, feedback, comments: resolved, head });
        }
        if (by.kind === 'boss') {
          // 批注历史（设计 §3.3）：不加表，事件只追加
          this.store.appendEvent({ entityType: 'task', entityId: task.id, type: 'task.review_comments', payload: { planId: task.planId, round, by: by.kind, head, feedback, comments: resolved } });
        }
        if (task.ctx.reworkCount < MAX_REWORK) this.appendNote(task.id, note);
        const override = feedback.trim() || `逐行批注 ${comments.length} 条`;
        return this.taskEventLocked(task.id, { type: 'REVIEW_CHANGES_REQUESTED' }, by.kind === 'boss' ? override : undefined);
      }
      this.store.appendEvent({ entityType: 'task', entityId: task.id, type: 'task.escalated', payload: { by: by.kind, feedback } });
      return this.taskEventLocked(task.id, { type: 'REVIEW_ESCALATED' });
    });
  }

  // ───────────────────────── Diff 审阅（docs/20261203-Diff行级批注设计.md） ─────────────────────────

  private repoOf(task: TaskRow): string {
    return this.project(this.plan(task.planId)).repo;
  }

  /** 任务 diff 的文件列表；path 给定时另带该文件的 hunk（不在列表里的路径返回 404） */
  async taskDiffView(taskId: string, path?: string): Promise<(TaskDiff & { hunks?: DiffHunk[] | null }) | { base: null; head: null; files: [] }> {
    const task = this.task(taskId);
    const repo = this.repoOf(task);
    const diff = await taskDiff(repo, task.planId, task.id);
    if (!diff) {
      if (path !== undefined) throw new NotFoundError('文件', path);
      return { base: null, head: null, files: [] };
    }
    if (path === undefined) return diff;
    const file = diff.files.find((f) => f.path === path);
    if (!file) throw new NotFoundError('文件', path);
    return { ...diff, hunks: await fileHunks(repo, diff, file) };
  }

  /** 校验批注针对当前 HEAD、落在 diff 行上，并由服务端截取原代码 */
  private async resolveReviewComments(task: TaskRow, head: string, comments: readonly ReviewCommentInput[]): Promise<{ resolved: ResolvedComment[]; head: string }> {
    const repo = this.repoOf(task);
    const diff = await taskDiff(repo, task.planId, task.id);
    if (!diff) throw new CommandRejectedError('任务还没有提交任何改动，不能逐行批注');
    if (!head || head !== diff.head) throw new CommandRejectedError('员工已有新提交（或批注缺少版本号），请刷新后再批注');
    const byPath = new Map<string, DiffHunk[] | null>();
    for (const p of new Set(comments.map((c) => c.path))) {
      const file = diff.files.find((f) => f.path === p);
      if (file) byPath.set(p, await fileHunks(repo, diff, file));
    }
    try {
      return { resolved: resolveComments(byPath, comments), head: diff.head };
    } catch (e) {
      if (e instanceof ReviewCommentError) throw new CommandInvalidError(e.message);
      throw e;
    }
  }

  /** 批注历史：按轮次列出，标出返工后已被改动（已过时）的批注 */
  async reviewHistory(taskId: string): Promise<Array<{ round: number; at: string; by: string; head: string | null; feedback: string; comments: Array<ResolvedComment & { outdated: boolean }> }>> {
    const task = this.task(taskId);
    const repo = this.repoOf(task);
    const current = (await taskDiff(repo, task.planId, task.id))?.head ?? null;
    const rounds = this.store.listEntityEventsOfType('task', taskId, 'task.review_comments');
    const out = [];
    for (const e of rounds) {
      const p = e.payload as { round: number; by: string; head: string | null; feedback: string; comments: ResolvedComment[] };
      const flags = p.head && current && p.comments.length ? await outdatedFlags(repo, p.head, current, p.comments) : p.comments.map(() => false);
      out.push({ round: p.round, at: e.ts, by: p.by, head: p.head, feedback: p.feedback, comments: p.comments.map((c, i) => ({ ...c, outdated: flags[i] ?? false })) });
    }
    return out;
  }

  /** 老板人工恢复熔断的适配器（RFC §4.4） */
  resetAdapter(adapterType: string): Promise<void> {
    return this.lock(() => {
      this.offlineAdapters.delete(adapterType);
      this.adapterFailures.delete(adapterType);
      this.undispatchableNotified.clear();
      this.store.appendEvent({ entityType: 'system', entityId: adapterType, type: 'adapter.reset', payload: {} });
      this.pump();
    });
  }

  adapterStatus(): Array<{ type: string; online: boolean; consecutiveFailures: number }> {
    return [...this.adapters.keys()].map((type) => ({
      type,
      online: !this.offlineAdapters.has(type),
      consecutiveFailures: this.adapterFailures.get(type) ?? 0,
    }));
  }

  /** 实时获取指定本机 Agent 适配器的真实可用模型列表（优先命中 probe 缓存，refresh=true 强制重查） */
  async listAdapterModels(
    adapterType: string,
    refresh = false,
  ): Promise<{ adapter: string; online: boolean; models: readonly AdapterModelOption[] }> {
    const adapter = this.adapters.get(adapterType);
    if (!adapter) return { adapter: adapterType, online: false, models: [] };
    const online = !this.offlineAdapters.has(adapterType);
    if (!adapter.listModels) return { adapter: adapterType, online, models: [] };
    try {
      const models = await adapter.listModels(refresh);
      return { adapter: adapterType, online, models };
    } catch {
      return { adapter: adapterType, online, models: [] };
    }
  }

  private requireEmployee(id: string): EmployeeConfig {
    const e = this.config.snapshot.employees.get(id);
    if (!e) throw new CommandInvalidError(`员工「${id}」不在花名册中`);
    if (e.archived) throw new CommandInvalidError(`员工「${id}」已归档`);
    return e;
  }

  // ───────────────────────── 主管原语（MCP 调用） ─────────────────────────

  grantFor(token: string): McpGrant | null {
    return this.mcpGrants.get(token) ?? null;
  }

  rosterList(planId: string): Promise<unknown> {
    return this.lock(() => {
      this.plan(planId);
      const busy = new Map<string, number>();
      for (const t of this.store.listTasks()) {
        if (t.employeeId && ['RUNNING', 'APPROVAL_PENDING', 'VERIFYING'].includes(t.state)) busy.set(t.employeeId, (busy.get(t.employeeId) ?? 0) + 1);
      }
      return [...this.config.snapshot.employees.values()]
        .filter((e) => !e.archived)
        .map((e) => ({
          id: e.id,
          name: e.name,
          role: e.role,
          adapter: e.adapter,
          capability_tags: e.capability_tags,
          status: !isExternalMcpAdapter(e.adapter) && (this.offlineAdapters.has(e.adapter) || !this.adapters.has(e.adapter)) ? 'offline' : busy.get(e.id) ? 'busy' : 'idle',
          active_tasks: busy.get(e.id) ?? 0,
        }));
    });
  }

  planPropose(
    planId: string,
    input: {
      summary: string;
      tasks: ReadonlyArray<{ key: string; title: string; brief: string; employee: string; depends_on: readonly string[]; owned_paths?: readonly string[] }>;
    },
  ): Promise<{ plan: PlanRow; tasks: TaskRow[]; pathConflicts: PathConflictWarning[] }> {
    return this.lock(async () => {
      const plan = this.plan(planId);
      if (plan.state !== 'PLANNING') throw new CommandRejectedError(`计划当前状态为 ${plan.state}，只有 PLANNING 阶段可以提交计划；超出已批准计划的新工作请先 ask_boss`);
      if (input.tasks.length < 1 || input.tasks.length > 10) throw new CommandInvalidError('子任务数量必须在 1~10 之间（RFC §4.4），请合并粗粒度任务');
      const keys = new Set<string>();
      for (const t of input.tasks) {
        if (keys.has(t.key)) throw new CommandInvalidError(`任务 key「${t.key}」重复`);
        keys.add(t.key);
        this.requireEmployee(t.employee);
      }
      for (const t of input.tasks) for (const d of t.depends_on) if (!keys.has(d)) throw new CommandInvalidError(`任务「${t.key}」依赖的「${d}」不存在`);
      const order = topoSort(input.tasks);
      if (!order) throw new CommandInvalidError('任务依赖存在环');

      const created = this.store.transaction(() => {
        // 同一 PLANNING 阶段的旧提案（若有）作废
        const keyToId = new Map<string, string>();
        const rows: TaskRow[] = [];
        for (const t of order) {
          const ownedPaths = (t.owned_paths ?? []).map(normalizeOwnedPath).filter((p): p is string => p !== null);
          const row = this.workflow.addTask(planId, {
            title: t.title,
            brief: t.brief,
            employeeId: t.employee,
            dependsOn: t.depends_on.map((k) => keyToId.get(k) as string),
            ownedPaths,
          });
          keyToId.set(t.key, row.id);
          rows.push(row);
        }
        this.store.appendEvent({ entityType: 'plan', entityId: planId, type: 'plan.proposal', payload: { summary: input.summary, taskIds: rows.map((r) => r.id) } });
        return rows;
      });
      const pathConflicts = detectParallelPathConflicts(created);
      if (pathConflicts.length) {
        this.store.appendEvent({ entityType: 'plan', entityId: planId, type: 'plan.path_conflicts', payload: { count: pathConflicts.length, warnings: pathConflicts } });
      }
      const updated = await this.planEventLocked(planId, { type: 'PLAN_PROPOSED' });
      return { plan: updated, tasks: created, pathConflicts };
    });
  }

  /**
   * 外部 IDE / 桌面端 MCP 员工认领 DAG 任务（零命令行同台协作）：
   * 严格走 Task FSM（QUEUED → RUNNING），下发隔离 Worktree 路径与文件写入边界。
   */
  claimExternalTask(
    taskId: string,
    employeeId?: string,
  ): Promise<{
    task_id: string;
    plan_id: string;
    title: string;
    brief: string;
    employee_id: string;
    adapter: string;
    owned_paths: readonly string[];
    worktree_path: string;
    task_branch: string;
    integration_branch: string;
    pending_note: string | null;
    boss_overrides: ReadonlyArray<{ at: string; note: string }>;
    persona: string;
  }> {
    return this.lock(() => {
      const task = this.task(taskId);
      const plan = this.plan(task.planId);
      if (plan.state !== 'EXECUTING') throw new CommandRejectedError(`计划当前状态为 ${plan.state}，只有 EXECUTING 中的任务可被认领`);
      if (task.state !== 'QUEUED') throw new CommandRejectedError(`任务当前状态为 ${task.state}，只有 QUEUED 状态才可认领`);
      if (!task.employeeId) throw new CommandRejectedError('任务尚未指派负责人');
      if (employeeId && task.employeeId !== employeeId) throw new CommandRejectedError(`该任务分配给员工「${task.employeeId}」，与传入的「${employeeId}」不符`);
      const emp = this.requireEmployee(task.employeeId);
      if (!isExternalMcpAdapter(emp.adapter)) {
        throw new CommandRejectedError(`员工「${emp.name}」绑定的是本机 CLI 适配器（${emp.adapter}），由 Daemon 自动调度，无需外部 MCP 认领`);
      }
      if (!task.worktreePath || this.preparing.has(task.id)) {
        throw new CommandRejectedError('任务的隔离 Worktree 仍在准备中，请稍后重试');
      }

      const pendingNote = task.pendingNote;
      const r = this.workflow.transitionTask(task.id, { type: 'SLOT_ACQUIRED' });
      this.store.patchTask(task.id, { employeeSnapshot: emp, pendingNote: null });
      this.store.appendEvent({
        entityType: 'task',
        entityId: task.id,
        type: 'task.external_claimed',
        payload: { employeeId: emp.id, adapter: emp.adapter, worktreePath: task.worktreePath, state: r.row.state },
      });
      return {
        task_id: task.id,
        plan_id: plan.id,
        title: task.title,
        brief: task.brief,
        employee_id: emp.id,
        adapter: emp.adapter,
        owned_paths: task.ownedPaths,
        worktree_path: task.worktreePath,
        task_branch: taskBranch(task.id),
        integration_branch: planBranch(plan.id),
        pending_note: pendingNote,
        boss_overrides: this.store.listBossOverrides(plan.id, task.id).map((o) => ({ at: o.createdAt, note: o.note })),
        persona: profileBlock(this.config.companyDir, emp.id),
      };
    });
  }

  /**
   * 外部 IDE / 桌面端 MCP 员工交卷：
   * 走与 CLI 员工完全一致的 Task FSM、自动补交未提交改动、客观运行 verify_cmd 与 evidenceSuspicions 核对。
   */
  submitExternalTask(input: {
    taskId: string;
    employeeId?: string | undefined;
    status: 'completed' | 'needs_input' | 'blocked';
    summary: string;
    changed_files?: readonly string[] | undefined;
    verification_notes?: string | undefined;
    evidence?: ReadonlyArray<{ claim: string; source: string }> | undefined;
    open_questions?: TaskResult['open_questions'] | undefined;
  }): Promise<{ task_id: string; state: TaskState; worktree_path: string | null; message: string }> {
    return this.lock(async () => {
      const task = this.task(input.taskId);
      if (task.state !== 'RUNNING') throw new CommandRejectedError(`任务当前状态为 ${task.state}，只有 RUNNING 中的任务可交卷`);
      if (!task.employeeId) throw new CommandRejectedError('任务尚未指派负责人');
      if (input.employeeId && task.employeeId !== input.employeeId) {
        throw new CommandRejectedError(`该任务分配给员工「${task.employeeId}」，与传入的「${input.employeeId}」不符`);
      }
      const emp = (task.employeeSnapshot as EmployeeConfig | null) ?? this.requireEmployee(task.employeeId);
      if (!isExternalMcpAdapter(emp.adapter)) {
        throw new CommandRejectedError(`该任务由本机 CLI 适配器（${emp.adapter}）托管，不能通过外部 MCP 交卷`);
      }

      const result: TaskResult = {
        status: input.status,
        summary: input.summary,
        changed_files: [...(input.changed_files ?? [])],
        verification_notes: input.verification_notes ?? '',
        open_questions: [...(input.open_questions ?? [])],
        ...(input.evidence ? { evidence: [...input.evidence] } : {}),
      };
      this.store.patchTask(task.id, { result, escalatedAt: null });
      this.store.appendEvent({
        entityType: 'task',
        entityId: task.id,
        type: 'task.external_submitted',
        payload: { employeeId: emp.id, adapter: emp.adapter, status: input.status },
      });

      if (input.status === 'needs_input') {
        this.questionVersion.set(task.id, (this.questionVersion.get(task.id) ?? 0) + 1);
        await this.taskEventLocked(task.id, { type: 'RESULT_NEEDS_INPUT' });
      } else if (input.status === 'blocked') {
        await this.taskEventLocked(task.id, { type: 'RESULT_BLOCKED' });
      } else {
        await this.commitLeftovers(task.id);
        await this.taskEventLocked(task.id, { type: 'RESULT_COMPLETED' });
      }

      const latest = this.task(task.id);
      return {
        task_id: latest.id,
        state: latest.state,
        worktree_path: latest.worktreePath,
        message:
          input.status === 'completed'
            ? `已交卷，任务进入 ${latest.state}（Daemon 将自动运行客观验证与 diff 采集，验收通过后合入集成分支）。`
            : `已提交 ${input.status} 状态，任务当前为 ${latest.state}。`,
      };
    });
  }

  taskInspect(planId: string, taskId: string): Promise<unknown> {
    return this.lock(() => {
      const task = this.task(taskId);
      if (task.planId !== planId) throw new CommandRejectedError('只能查看本计划内的任务');
      return {
        task: { id: task.id, title: task.title, state: task.state, employee: task.employeeId, rework_count: task.ctx.reworkCount, reviewer: task.ctx.reviewer },
        boss_overrides: this.store.listBossOverrides(planId, taskId).map((o) => ({ at: o.createdAt, note: o.note })),
        diff_stat: task.diffStat,
        verify: task.verify,
        employee_result: task.result,
        suspicions: evidenceSuspicions(task),
      };
    });
  }

  /**
   * 主管带依据代答（task_answer，公司模型修订 §7.3）：citations 必填，且只能引用知识库条目或章程条款（kb_search 返回的 id）。
   * 没有依据就不能代答——从机制上杜绝主管编答案。
   */
  taskAnswer(planId: string, taskId: string, answer: string | undefined, citations: readonly string[], answers?: Answers): Promise<TaskRow> {
    return this.lock(async () => {
      const task = this.task(taskId);
      if (task.planId !== planId) throw new CommandRejectedError('只能回答本计划内的任务');
      if (task.state !== 'NEEDS_INPUT') throw new CommandRejectedError(`任务当前状态为 ${task.state}，没有待回答的问题`);
      if (task.ctx.reviewer !== 'manager') throw new CommandRejectedError('该任务由老板直接负责，主管不能代答');
      if (answers) answer = this.formatOrReject(questionsOfResult(task.result), answers, '主管', answer);
      if (!answer?.trim()) throw new CommandInvalidError('answer 与 answers 至少给一个');
      const uniq = [...new Set(citations.map((c) => c.trim()).filter(Boolean))];
      if (!uniq.length) throw new CommandInvalidError('citations 必填：没有知识库或章程依据就不能代答，请结束本轮，问题会转给老板');
      const project = this.project(this.plan(planId));
      const known = new Set(
        loadKnowledge(this.config.companyDir, this.config.snapshot.charter)
          .filter((e) => e.scope === 'company' || e.scope === `project:${project.id}`)
          .map((e) => e.id),
      );
      const unknown = uniq.filter((c) => !known.has(c));
      if (unknown.length) throw new CommandInvalidError(`以下依据不存在或不适用于本项目：${unknown.join('、')}。请用 kb_search 返回的 id`);
      this.appendNote(taskId, `主管代答（依据：${uniq.join('、')}）：${answer}`);
      this.store.appendEvent({ entityType: 'task', entityId: taskId, type: 'task.manager_answered', payload: { citations: uniq } });
      return this.taskEventLocked(taskId, { type: 'MANAGER_ANSWERED' });
    });
  }

  /** 结构化答复 → 注入文字；答复与问题不匹配时作为非法命令拒绝（HTTP 400 / MCP isError） */
  private formatOrReject(questions: Parameters<typeof formatAnswers>[0], answers: Answers, who: string, extra: string | undefined): string {
    try {
      return formatAnswers(questions, answers, who, extra);
    } catch (e) {
      if (e instanceof AnswerInvalidError) throw new CommandInvalidError(e.message);
      throw e;
    }
  }

  /** 本计划主管的权限（主管 MCP 按此挂工具） */
  managerPermissions(planId: string): ReadonlySet<Permission> {
    const plan = this.store.getPlan(planId);
    const project = plan ? this.config.snapshot.projects.get(plan.projectId) : undefined;
    return project ? permissionsOf(this.config.snapshot, project.manager) : new Set();
  }

  /** 知识库检索（全公司 + 本项目范围） */
  kbSearch(planId: string, query: string): KnowledgeHit[] {
    const plan = this.plan(planId);
    return searchKnowledge(loadKnowledge(this.config.companyDir, this.config.snapshot.charter), query, { projectId: plan.projectId });
  }

  askBoss(planId: string, question: string, options: readonly string[], recommended?: number): Promise<PlanRow> {
    return this.lock(async () => {
      const plan = this.plan(planId);
      if (plan.state !== 'PLANNING' && plan.state !== 'EXECUTING') throw new CommandRejectedError(`计划当前状态为 ${plan.state}，无法提问`);
      if (recommended !== undefined && recommended >= options.length) throw new CommandInvalidError(`recommended 越界（共 ${options.length} 个选项）`);
      if (new Set(options).size !== options.length) throw new CommandInvalidError('选项重复');
      this.store.patchPlan(planId, { bossQuestion: { question, options: [...options], ...(recommended !== undefined ? { recommended } : {}) } });
      return this.planEventLocked(planId, { type: 'ASK_BOSS' });
    });
  }

  // ───────────────────────── 派发（DAG + 并发槽） ─────────────────────────

  private async enqueueReady(planId: string): Promise<void> {
    const tasks = this.store.listTasks(planId);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const t of tasks) {
      if (t.state !== 'PENDING') continue;
      const deps = t.dependsOn.map((d) => byId.get(d));
      if (deps.some((d) => d?.state === 'CANCELLED')) {
        this.store.appendEvent({ entityType: 'task', entityId: t.id, type: 'task.dependency_cancelled', payload: {} });
        await this.taskEventLocked(t.id, { type: 'BOSS_CANCEL' });
        continue;
      }
      if (deps.every((d) => d?.state === 'COMPLETED')) await this.taskEventLocked(t.id, { type: 'DEPS_MERGED' });
    }
  }

  private async onTaskTerminal(task: TaskRow): Promise<void> {
    const plan = this.plan(task.planId);
    if (plan.state !== 'EXECUTING') return;
    await this.enqueueReady(plan.id);
    const tasks = this.store.listTasks(plan.id);
    if (tasks.length && tasks.every((t) => isTerminal(t.state))) {
      // 嵌套取消（依赖被取消的下游）会递归进来，同一批“全部终结”只能触发一次
      if (this.plan(plan.id).state !== 'EXECUTING' || this.allTerminalFired.has(plan.id)) return;
      this.allTerminalFired.add(plan.id);
      await this.planEventLocked(plan.id, { type: 'ALL_TASKS_TERMINAL', completedCount: tasks.filter((t) => t.state === 'COMPLETED').length });
    }
  }

  private async cancelOpenTasks(planId: string): Promise<void> {
    for (const t of this.store.listTasks(planId)) {
      if (!isTerminal(this.task(t.id).state)) await this.taskEventLocked(t.id, { type: 'BOSS_CANCEL' });
    }
  }

  private async markDownstreamStale(task: TaskRow): Promise<void> {
    const all = this.store.listTasks(task.planId);
    const stale = new Set<string>();
    const visit = (id: string): void => {
      for (const t of all) if (t.dependsOn.includes(id) && !stale.has(t.id)) {
        stale.add(t.id);
        visit(t.id);
      }
    };
    visit(task.id);
    for (const id of stale) {
      const t = this.task(id);
      if (t.state !== 'PENDING' && !isTerminal(t.state) && t.state !== 'STALE') await this.taskEventLocked(id, { type: 'UPSTREAM_REWORKED' });
    }
  }

  /** 派发泵：主管轮次优先，其次按创建顺序（FIFO）派发 EXECUTING 计划中的 QUEUED 任务 */
  private pump(): void {
    if (this.closed) return;
    if (this.pumping) {
      this.repump = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.repump = false;
        this.pumpManagers();
        this.pumpEmployees();
      } while (this.repump);
    } finally {
      this.pumping = false;
    }
  }

  private pumpEmployees(): void {
    for (const plan of this.store.listPlans().reverse()) {
      if (plan.state !== 'EXECUTING') continue;
      for (const t of this.store.listTasks(plan.id)) {
        if (t.state !== 'QUEUED' || !t.worktreePath || this.preparing.has(t.id)) continue;
        const emp = t.employeeId ? this.config.snapshot.employees.get(t.employeeId) : undefined;
        // 外部 IDE / 桌面端 MCP 员工保持 QUEUED，等待其在 IDE 里通过 minkgo_claim_task 主动认领
        if (emp && !emp.archived && isExternalMcpAdapter(emp.adapter)) continue;
        const adapterType = emp?.adapter;
        const why = !emp ? '未指派员工或员工不在花名册中' : emp.archived ? '员工已归档' : !this.adapters.has(emp.adapter) ? `适配器 ${emp.adapter} 未接入` : this.offlineAdapters.has(emp.adapter) ? `适配器 ${emp.adapter} 已熔断` : null;
        if (why || !adapterType) {
          if (!this.undispatchableNotified.has(t.id)) {
            this.undispatchableNotified.add(t.id);
            this.notify('task', t.id, 'undispatchable', { reason: why });
          }
          continue;
        }
        if (!this.slots.tryAcquire(adapterType)) continue;
        this.slotHeld.set(t.id, adapterType);
        this.undispatchableNotified.delete(t.id);
        // SLOT_ACQUIRED 的副作用（SNAPSHOT_EMPLOYEE、START_TURN）都是同步的，可在 pump 内直接执行
        const r = this.workflow.transitionTask(t.id, { type: 'SLOT_ACQUIRED' });
        this.runDispatchEffects(r.row, r.effects);
      }
    }
  }

  private runDispatchEffects(task: TaskRow, effects: readonly TaskEffect[]): void {
    for (const effect of effects) {
      if (effect === 'SNAPSHOT_EMPLOYEE') {
        const emp = task.employeeId ? this.config.snapshot.employees.get(task.employeeId) : undefined;
        if (emp) this.store.patchTask(task.id, { employeeSnapshot: emp });
      } else if (effect === 'START_TURN') {
        try {
          this.startEmployeeTurn(task.id);
        } catch (e) {
          this.releaseTaskSlot(task.id);
          this.store.appendEvent({ entityType: 'task', entityId: task.id, type: 'task.start_failed', payload: { error: String(e) } });
          void this.lock(async () => {
            if (this.task(task.id).state === 'RUNNING') await this.taskEventLocked(task.id, { type: 'PROCESS_FAILED' });
          });
        }
      } else {
        throw new Error(`SLOT_ACQUIRED 出现了未预期的副作用 ${effect}，请同步更新 runDispatchEffects`);
      }
    }
  }

  private releaseTaskSlot(taskId: string): void {
    const a = this.slotHeld.get(taskId);
    if (!a) return;
    this.slotHeld.delete(taskId);
    this.slots.release(a);
  }

  private recordAdapterFailure(task: TaskRow): void {
    const emp = (task.employeeSnapshot as EmployeeConfig | null) ?? (task.employeeId ? this.config.snapshot.employees.get(task.employeeId) : undefined);
    if (emp) this.bumpAdapterFailure(emp.adapter);
  }

  private bumpAdapterFailure(adapterType: string): void {
    const n = (this.adapterFailures.get(adapterType) ?? 0) + 1;
    this.adapterFailures.set(adapterType, n);
    if (n >= this.limits.adapterFailureThreshold && !this.offlineAdapters.has(adapterType)) {
      this.offlineAdapters.add(adapterType);
      this.store.appendEvent({ entityType: 'system', entityId: adapterType, type: 'adapter.offline', payload: { consecutiveFailures: n } });
    }
  }

  // ───────────── 总控对话轮次用（公司模型修订 §4）：与主管 / 员工共用并发槽、熔断与风控 ─────────────

  get riskEngine(): RiskPolicyEngine {
    return this.risk;
  }

  get home(): string {
    return this.homeDir;
  }

  get turnTimeoutMs(): number {
    return this.limits.turnTimeoutMs;
  }

  /** 已接入且未熔断的适配器 */
  usableAdapter(adapterType: string): AgentRuntimeAdapter | null {
    return this.offlineAdapters.has(adapterType) ? null : (this.adapters.get(adapterType) ?? null);
  }

  /** 全局并发槽占用（控制台状态条） */
  concurrency(): { used: number; limit: number } {
    return { used: this.slots.inUse.global, limit: this.config.snapshot.company.concurrency.global };
  }

  acquireSlot(adapterType: string): Promise<boolean> {
    return this.lock(() => !this.closed && this.slots.tryAcquire(adapterType));
  }

  releaseSlot(adapterType: string): Promise<void> {
    return this.lock(() => {
      this.slots.release(adapterType);
      this.pump();
    });
  }

  /** 轮次结果计入适配器熔断：成功清零，失败累计 */
  noteAdapterOutcome(adapterType: string, ok: boolean): Promise<void> {
    return this.lock(() => {
      if (ok) this.adapterFailures.delete(adapterType);
      else this.bumpAdapterFailure(adapterType);
    });
  }

  // ───────────────────────── Worktree 准备 ─────────────────────────

  private async prepareWorktree(task: TaskRow): Promise<void> {
    const plan = this.plan(task.planId);
    const project = this.project(plan);
    if (!task.worktreePath) {
      const wt = path.join(this.worktreeRoot(plan.id), task.id);
      const copied = await createTaskWorktree(project.repo, plan.id, task.id, wt, project.worktree.copy);
      this.store.patchTask(task.id, { worktreePath: wt });
      this.store.appendEvent({ entityType: 'task', entityId: task.id, type: 'task.worktree_created', payload: { path: wt, ...copied } });
    }
    const setup = project.worktree.setup;
    if (!setup) return;
    this.preparing.add(task.id);
    this.spawn(`worktree.setup ${task.id}`, async () => {
      let summary: Record<string, unknown>;
      try {
        const r = await runWorktreeSetup({
          command: setup,
          worktree: this.task(task.id).worktreePath as string,
          homeDir: this.homeDir,
          timeoutMs: this.limits.setupTimeoutMs,
          extraDeniedReadDirs: [path.join(this.config.companyDir, '.minkgo')],
        });
        summary = { ok: r.exitCode === 0 && !r.timedOut, exitCode: r.exitCode, timedOut: r.timedOut, output: tail(r.stdout + r.stderr) };
      } catch (e) {
        summary = { ok: false, error: String(e) };
      }
      await this.lock(() => {
        this.preparing.delete(task.id);
        this.store.appendEvent({ entityType: 'task', entityId: task.id, type: 'task.setup', payload: summary });
        if (!summary.ok) {
          this.appendNote(task.id, `注意：worktree.setup 执行失败，环境可能不完整：\n${String(summary.output ?? summary.error)}`);
          this.notify('task', task.id, 'setup_failed');
        }
        this.pump();
      });
    });
  }

  private async rebaseOnIntegration(task: TaskRow): Promise<void> {
    if (!task.worktreePath) return this.prepareWorktree(task);
    this.preparing.add(task.id);
    try {
      const { conflicts } = await syncTaskWithIntegration(task.worktreePath, task.planId);
      if (conflicts.length) {
        this.appendNote(task.id, `已把最新集成分支合并进你的分支，以下文件存在冲突，请先解决冲突并提交：\n${conflicts.map((f) => `- ${f}`).join('\n')}`);
      } else {
        this.appendNote(task.id, '已把最新集成分支合并进你的分支，请在最新基线上继续。');
      }
    } finally {
      this.preparing.delete(task.id);
    }
  }

  private async cleanupWorktrees(plan: PlanRow): Promise<void> {
    const project = this.project(plan);
    const results: Record<string, string> = {};
    for (const t of this.store.listTasks(plan.id)) {
      if (t.worktreePath) results[t.id] = await removeWorktreeIfClean(project.repo, t.worktreePath);
    }
    if (plan.integrationPath) results.integration = await removeWorktreeIfClean(project.repo, plan.integrationPath);
    this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.cleanup', payload: results });
  }

  // ───────────────────────── 员工轮次 ─────────────────────────

  private startEmployeeTurn(taskId: string): void {
    const task = this.task(taskId);
    const emp = (task.employeeSnapshot as EmployeeConfig | null) ?? this.requireEmployee(task.employeeId as string);
    const adapter = this.adapters.get(emp.adapter);
    if (!adapter || !task.worktreePath) throw new Error(`任务 ${taskId} 无法启动：适配器或 Worktree 缺失`);
    const plan = this.plan(task.planId);
    const resumed = Boolean(task.sessionId);
    const wallClockMs = Math.min(task.wallClockMs ?? this.limits.turnTimeoutMs, this.limits.turnTimeoutMs);
    const prompt = buildEmployeePrompt({
      task,
      employee: emp,
      role: this.config.snapshot.roles.get(emp.role),
      overrides: this.store.listBossOverrides(plan.id, task.id),
      resumed,
      profile: resumed ? '' : profileBlock(this.config.companyDir, emp.id),
    });
    this.store.patchTask(taskId, { pendingNote: null });

    const turnId = randomUUID();
    const turn: EmployeeTurn = {
      taskId,
      turnId,
      adapter,
      adapterType: emp.adapter,
      detached: false,
      pendingApproval: null,
      meter: new UsageMeter(this.store, {
        turnId,
        kind: 'employee',
        adapter: emp.adapter,
        model: emp.model ?? null,
        employeeId: emp.id,
        projectId: plan.projectId,
        planId: plan.id,
        taskId,
      }),
      clock: new WallClock(wallClockMs, () => {
        void this.lock(async () => {
          if (turn.detached || this.task(taskId).state !== 'RUNNING') return;
          turn.meter.mark('timeout');
          this.store.appendEvent({ entityType: 'task', entityId: taskId, type: 'task.timeout', payload: { turnId } });
          await this.taskEventLocked(taskId, { type: 'WALL_CLOCK_TIMEOUT' });
        });
      }),
    };
    this.employeeTurns.set(taskId, turn);
    this.store.appendEvent({ entityType: 'task', entityId: taskId, type: 'task.turn_started', payload: { turnId, adapter: emp.adapter, resumed, ...this.rawLogRef(turnId) } });

    this.spawn(`employee turn ${taskId}`, async () => {
      let finished = false;
      try {
        const handle = await adapter.startTurn({
          turnId,
          cwd: task.worktreePath as string,
          env: {},
          prompt,
          ...(task.sessionId ? { sessionId: task.sessionId } : {}),
          ...(emp.model ? { model: emp.model } : {}),
          ...(emp.effort ? { effort: emp.effort } : {}),
          mode: 'employee',
          wallClockMs,
        });
        turn.clock.start();
        for await (const ev of handle.events) {
          turn.meter.observe(ev);
          if (turn.detached) break;
          finished = await this.lock(() => this.onEmployeeEvent(turn, ev));
          if (finished) break;
        }
      } catch (e) {
        await this.lock(() => this.failEmployeeTurn(turn, `适配器异常：${String(e)}`));
        return;
      } finally {
        turn.clock.stop();
        turn.meter.end();
      }
      if (!finished) await this.lock(() => this.failEmployeeTurn(turn, '事件流在交卷前结束'));
    });
  }

  private isCurrent(turn: EmployeeTurn): boolean {
    return !turn.detached && this.employeeTurns.get(turn.taskId) === turn;
  }

  private async failEmployeeTurn(turn: EmployeeTurn, error: string): Promise<void> {
    if (!this.isCurrent(turn)) return;
    this.finishEmployeeTurn(turn);
    this.store.patchTask(turn.taskId, { result: { error } });
    if (this.task(turn.taskId).state === 'RUNNING') await this.taskEventLocked(turn.taskId, { type: 'PROCESS_FAILED' });
  }

  private finishEmployeeTurn(turn: EmployeeTurn): void {
    turn.detached = true;
    turn.clock.stop();
    if (turn.pendingApproval) clearTimeout(turn.pendingApproval.timer);
    if (this.employeeTurns.get(turn.taskId) === turn) this.employeeTurns.delete(turn.taskId);
  }

  private async detachEmployeeTurn(turn: EmployeeTurn): Promise<void> {
    turn.meter.mark('cancelled');
    const approval = turn.pendingApproval;
    this.finishEmployeeTurn(turn);
    if (approval) {
      const row = this.store.getApproval(approval.dbId);
      if (row?.status === 'pending') this.store.decideApproval(approval.dbId, 'cancelled');
    }
    await turn.adapter.cancel(turn.turnId).catch((e: unknown) => console.error('[minkgo] 取消轮次失败：', e));
  }

  /** 返回 true 表示本轮已结束 */
  private async onEmployeeEvent(turn: EmployeeTurn, ev: AgentEvent): Promise<boolean> {
    if (!this.isCurrent(turn)) return true;
    const taskId = turn.taskId;
    if (ev.type !== 'text_delta' && ev.type !== 'thinking') {
      this.store.appendEvent({ entityType: 'task', entityId: taskId, type: `agent.${ev.type}`, payload: redactAgentEvent(ev) });
    }
    switch (ev.type) {
      case 'session_started':
        this.store.patchTask(taskId, { sessionId: ev.sessionId });
        return false;
      case 'approval_required': {
        const task = this.task(taskId);
        const verdict = this.risk.evaluate(toToolCall(ev.request.toolName, ev.request.input), {
          worktreeRoot: task.worktreePath as string,
          homeDir: this.homeDir,
          companyDir: this.config.companyDir,
          auditedSensitiveFiles: this.project(this.plan(task.planId)).worktree.copy,
        });
        this.store.appendEvent({ entityType: 'task', entityId: taskId, type: 'task.risk', payload: { toolName: ev.request.toolName, ...verdict } });
        if (verdict.decision === 'ALLOW') {
          await turn.adapter.respondApproval(ev.request.approvalId, { behavior: 'allow' });
          return false;
        }
        if (verdict.decision === 'HARD_DENY') {
          await turn.adapter.respondApproval(ev.request.approvalId, { behavior: 'deny', message: `MinkGo 安全策略拒绝：${verdict.reason}` });
          return false;
        }
        const dbId = `${taskId}:${ev.request.approvalId}`;
        this.store.insertApproval({ id: dbId, taskId, toolName: ev.request.toolName, input: ev.request.input, riskRule: verdict.ruleId, reason: verdict.reason });
        const timer = setTimeout(() => {
          void this.lock(async () => {
            if (!this.isCurrent(turn) || turn.pendingApproval?.dbId !== dbId) return;
            if (this.task(taskId).state === 'APPROVAL_PENDING') await this.taskEventLocked(taskId, { type: 'APPROVAL_WAIT_EXPIRED' });
          });
        }, this.limits.approvalWaitMs);
        turn.pendingApproval = { dbId, adapterId: ev.request.approvalId, timer };
        await this.taskEventLocked(taskId, { type: 'RISK_ASK_BOSS' });
        return false;
      }
      case 'rate_limited':
        turn.meter.mark('failed');
        await this.detachEmployeeTurn(turn);
        await this.taskEventLocked(taskId, { type: 'RATE_LIMIT_HIT' });
        return true;
      case 'completed': {
        this.finishEmployeeTurn(turn);
        this.adapterFailures.delete(turn.adapterType);
        const result: TaskResult = ev.result ?? {
          status: 'completed',
          summary: ev.finalText,
          changed_files: [],
          verification_notes: '',
          open_questions: [],
        };
        // 新的澄清问题重新走升级链
        this.store.patchTask(taskId, { result, escalatedAt: null });
        if (result.status === 'needs_input') this.questionVersion.set(taskId, (this.questionVersion.get(taskId) ?? 0) + 1);
        if (this.task(taskId).state !== 'RUNNING') return true;
        if (result.status === 'needs_input') {
          await this.taskEventLocked(taskId, { type: 'RESULT_NEEDS_INPUT' });
        } else if (result.status === 'blocked') {
          await this.taskEventLocked(taskId, { type: 'RESULT_BLOCKED' });
        } else {
          await this.commitLeftovers(taskId);
          await this.taskEventLocked(taskId, { type: 'RESULT_COMPLETED' });
        }
        return true;
      }
      case 'failed':
        await this.failEmployeeTurn(turn, ev.error);
        return true;
      default:
        return false;
    }
  }

  private async answerApproval(taskId: string, status: 'allowed' | 'denied' | 'expired', decision: ApprovalDecision): Promise<void> {
    const turn = this.employeeTurns.get(taskId);
    const pending = turn?.pendingApproval;
    if (!turn || !pending) return;
    clearTimeout(pending.timer);
    turn.pendingApproval = null;
    this.store.decideApproval(pending.dbId, status);
    await turn.adapter.respondApproval(pending.adapterId, decision);
  }

  /** 员工忘记提交的改动由 Daemon 代为提交（.gitignore 内的复制文件不会被纳入） */
  private async commitLeftovers(taskId: string): Promise<void> {
    const wt = this.task(taskId).worktreePath;
    if (!wt || !(await hasUncommittedChanges(wt))) return;
    await runGit(['add', '-A'], { cwd: wt });
    await runGit(['commit', '-q', '-m', 'minkgo: 提交员工未提交的改动'], {
      cwd: wt,
      extraEnv: { GIT_AUTHOR_NAME: 'MinkGo Daemon', GIT_AUTHOR_EMAIL: 'daemon@minkgo.invalid', GIT_COMMITTER_NAME: 'MinkGo Daemon', GIT_COMMITTER_EMAIL: 'daemon@minkgo.invalid' },
    });
    this.store.appendEvent({ entityType: 'task', entityId: taskId, type: 'task.auto_commit', payload: {} });
  }

  private runVerify(taskId: string): void {
    this.spawn(`verify ${taskId}`, async () => {
      const task = this.task(taskId);
      const project = this.project(this.plan(task.planId));
      let outcome: { passed: boolean; detail: Record<string, unknown> };
      if (!project.verify_cmd) {
        outcome = { passed: true, detail: { skipped: true, note: '项目未配置 verify_cmd，跳过确定性门禁' } };
      } else {
        try {
          const r = await runVerifyCmd({
            command: project.verify_cmd,
            worktree: task.worktreePath as string,
            homeDir: this.homeDir,
            timeoutMs: this.limits.verifyTimeoutMs,
            extraDeniedReadDirs: [path.join(this.config.companyDir, '.minkgo')],
          });
          outcome = {
            passed: r.exitCode === 0 && !r.timedOut,
            detail: { command: project.verify_cmd, exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs, output: tail(r.stdout + r.stderr) },
          };
        } catch (e) {
          outcome = { passed: false, detail: { command: project.verify_cmd, error: String(e) } };
        }
      }
      await this.lock(async () => {
        if (this.task(taskId).state !== 'VERIFYING') return; // 期间被取消 / 打断
        this.store.patchTask(taskId, { verify: { passed: outcome.passed, ...outcome.detail } });
        if (outcome.passed) {
          await this.taskEventLocked(taskId, { type: 'VERIFY_PASSED' });
        } else {
          this.appendNote(taskId, `verify_cmd 未通过，请修复后重新提交：\n${String(outcome.detail.output ?? outcome.detail.error)}`);
          await this.taskEventLocked(taskId, { type: 'VERIFY_FAILED' });
        }
      });
    });
  }

  // ───────────────────────── 主管轮次（Per-Plan 锁 + 去抖） ─────────────────────────

  private managerState(planId: string): ManagerState {
    let m = this.managers.get(planId);
    if (!m) {
      m = { reasons: [], summary: false, timer: null, queued: false, running: null };
      this.managers.set(planId, m);
    }
    return m;
  }

  private wakeManager(planId: string, reason: string, summary = false): void {
    if (this.closed) return;
    const m = this.managerState(planId);
    m.reasons.push(reason);
    if (summary) m.summary = true;
    // 轮次运行中：只排队，轮次结束后合并唤醒（绝不并发 resume 同一会话）
    if (m.running || m.queued || m.timer) return;
    m.timer = setTimeout(() => {
      m.timer = null;
      void this.lock(() => {
        if (m.running || m.queued) return;
        m.queued = true;
        this.managerQueue.push(planId);
        this.pump();
      });
    }, this.limits.managerDebounceMs);
  }

  private pumpManagers(): void {
    for (let i = 0; i < this.managerQueue.length; ) {
      const planId = this.managerQueue[i] as string;
      const m = this.managerState(planId);
      const plan = this.store.getPlan(planId);
      const drop = (): void => {
        this.managerQueue.splice(i, 1);
        m.queued = false;
      };
      if (!plan || (plan.state !== 'PLANNING' && plan.state !== 'EXECUTING')) {
        m.reasons = [];
        m.summary = false;
        drop();
        // 计划暂停中（如等老板答复）主管不会被唤醒：等答复的任务问题直接转给老板
        if (plan) this.escalateQuestions(planId, null, `计划处于 ${plan.state}，主管暂不处理`);
        continue;
      }
      const project = this.config.snapshot.projects.get(plan.projectId);
      const manager = project ? this.config.snapshot.employees.get(project.manager) : undefined;
      const adapter = manager ? this.adapters.get(manager.adapter) : undefined;
      if (!project || !manager || !adapter || this.offlineAdapters.has(manager.adapter)) {
        drop();
        const reason = !project ? '项目不在配置中' : !manager ? '主管不在花名册中' : `主管适配器 ${manager.adapter} 未接入或已熔断`;
        this.store.appendEvent({ entityType: 'plan', entityId: planId, type: 'plan.manager_unavailable', payload: { reason } });
        // pump 是同步的；需要 await 的转移放到下一个锁周期执行
        void this.lock(() => this.handleManagerUnavailable(planId, reason));
        continue;
      }
      if (plan.state === 'EXECUTING' && plan.managerWakes >= this.limits.maxManagerWakes) {
        drop();
        m.reasons = [];
        m.summary = false;
        void this.lock(async () => {
          if (this.plan(planId).state !== 'EXECUTING') return;
          this.escalateQuestions(planId, null, '主管唤醒次数已达上限');
          this.store.patchPlan(planId, { bossQuestion: { question: `主管唤醒次数已达上限（${this.limits.maxManagerWakes} 次），自动唤醒已暂停。请检查进展后答复以继续。`, options: [] } });
          await this.planEventLocked(planId, { type: 'WAKE_LIMIT_REACHED' });
        });
        continue;
      }
      if (!this.slots.tryAcquire(manager.adapter)) {
        i++;
        continue;
      }
      drop();
      this.startManagerTurn(plan, project, manager, adapter);
    }
  }

  /** 把仍在等答复、尚未升级的问题推给老板（seen 不传则为本计划全部；传则只升级主管看过且仍未变化的问题） */
  private escalateQuestions(planId: string, seen: ReadonlyMap<string, number> | null, reason: string): void {
    for (const t of this.store.listTasks(planId)) {
      if (seen && seen.get(t.id) !== (this.questionVersion.get(t.id) ?? 0)) continue;
      if (t.state !== 'NEEDS_INPUT' || t.escalatedAt !== null) continue;
      this.store.patchTask(t.id, { escalatedAt: new Date().toISOString() });
      this.store.appendEvent({ entityType: 'task', entityId: t.id, type: 'task.question_escalated', payload: { reason } });
      this.notify('task', t.id, 'push_question_card', { state: t.state, escalated: true });
    }
  }

  private async handleManagerUnavailable(planId: string, reason: string): Promise<void> {
    this.escalateQuestions(planId, null, `主管无法启动：${reason}`);
    const plan = this.plan(planId);
    if (plan.state === 'PLANNING') {
      await this.planEventLocked(planId, { type: 'MANAGER_FAILED' });
    } else if (plan.state === 'EXECUTING') {
      this.store.patchPlan(planId, { bossQuestion: { question: `主管无法启动：${reason}`, options: [] } });
      await this.planEventLocked(planId, { type: 'ASK_BOSS' });
    }
  }

  private startManagerTurn(plan: PlanRow, project: ProjectConfig, manager: EmployeeConfig, adapter: AgentRuntimeAdapter): void {
    const m = this.managerState(plan.id);
    const reasons = m.reasons.splice(0);
    const summary = m.summary;
    m.summary = false;
    const turnId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    this.mcpGrants.set(token, { planId: plan.id, turnId });
    this.store.patchPlan(plan.id, { managerWakes: plan.managerWakes + 1 });

    const turn: ManagerTurn = {
      planId: plan.id,
      turnId,
      adapter,
      adapterType: manager.adapter,
      token,
      summary,
      questions: new Map(
        this.store
          .listTasks(plan.id)
          .filter((t) => t.state === 'NEEDS_INPUT' && t.ctx.reviewer === 'manager' && t.escalatedAt === null)
          .map((t) => [t.id, this.questionVersion.get(t.id) ?? 0] as const),
      ),
      detached: false,
      meter: new UsageMeter(this.store, {
        turnId,
        kind: 'manager',
        adapter: manager.adapter,
        model: manager.model ?? null,
        employeeId: manager.id,
        projectId: plan.projectId,
        planId: plan.id,
        taskId: null,
      }),
      clock: new WallClock(this.limits.turnTimeoutMs, () => {
        void this.lock(async () => {
          if (turn.detached) return;
          turn.meter.mark('timeout');
          this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.manager_timeout', payload: { turnId } });
          await this.detachManagerTurn(turn);
          await this.afterManagerTurn(turn, { ok: false, error: '主管轮次超时' });
        });
      }),
    };
    m.running = turn;
    const prompt = buildManagerPrompt({
      plan,
      project,
      tasks: this.store.listTasks(plan.id),
      overrides: this.store.listBossOverrides(plan.id),
      reasons,
      summary,
      canAskBoss: this.managerPermissions(plan.id).has('ask_boss'),
      profile: profileBlock(this.config.companyDir, project.manager),
    });
    this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.manager_turn_started', payload: { turnId, reasons, summary, wake: plan.managerWakes + 1, ...this.rawLogRef(turnId) } });

    this.spawn(`manager turn ${plan.id}`, async () => {
      let outcome: { ok: true } | { ok: false; error: string } = { ok: false, error: '事件流在轮次结束前中断' };
      try {
        const handle = await adapter.startTurn({
          turnId,
          cwd: project.repo,
          env: {},
          prompt,
          ...(plan.managerSessionId ? { sessionId: plan.managerSessionId } : {}),
          ...(manager.model ? { model: manager.model } : {}),
          ...(manager.effort ? { effort: manager.effort } : {}),
          mcpServers: [{ name: 'minkgo', url: this.mcpUrl(), bearer: token }],
          mode: 'manager',
          wallClockMs: this.limits.turnTimeoutMs,
        });
        turn.clock.start();
        for await (const ev of handle.events) {
          turn.meter.observe(ev);
          if (turn.detached) return;
          if (ev.type === 'session_started') await this.lock(() => void this.store.patchPlan(plan.id, { managerSessionId: ev.sessionId }));
          if (ev.type === 'usage') {
            await this.lock(() => void this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'agent.usage', payload: ev }));
          }
          if (ev.type === 'approval_required') {
            // 主管轮次物理只读：写文件、执行命令一律拒绝，不打扰老板
            const v = managerToolVerdict(this.risk, ev.request.toolName, ev.request.input, {
              worktreeRoot: project.repo,
              homeDir: this.homeDir,
              companyDir: this.config.companyDir,
            }, ['minkgo']);
            if (!v.allow) {
              await this.lock(() => void this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.manager_tool_denied', payload: { turnId, toolName: ev.request.toolName, reason: v.reason, ...deniedCommand(ev.request.input) } }));
            }
            await adapter.respondApproval(ev.request.approvalId, v.allow ? { behavior: 'allow' } : { behavior: 'deny', message: v.reason });
          }
          if (ev.type === 'completed') {
            outcome = { ok: true };
            break;
          }
          if (ev.type === 'failed') {
            outcome = { ok: false, error: ev.error };
            break;
          }
        }
      } catch (e) {
        outcome = { ok: false, error: `适配器异常：${String(e)}` };
      } finally {
        turn.clock.stop();
        turn.meter.end();
      }
      await this.lock(async () => {
        if (turn.detached) return;
        this.finishManagerTurn(turn);
        await this.afterManagerTurn(turn, outcome);
      });
    });
  }

  private finishManagerTurn(turn: ManagerTurn): void {
    turn.detached = true;
    turn.clock.stop();
    this.mcpGrants.delete(turn.token);
    const m = this.managerState(turn.planId);
    if (m.running === turn) {
      m.running = null;
      this.slots.release(turn.adapterType);
    }
  }

  private async detachManagerTurn(turn: ManagerTurn): Promise<void> {
    if (turn.detached) return;
    turn.meter.mark('cancelled');
    this.finishManagerTurn(turn);
    await turn.adapter.cancel(turn.turnId).catch((e: unknown) => console.error('[minkgo] 取消主管轮次失败：', e));
  }

  private async afterManagerTurn(turn: ManagerTurn, outcome: { ok: true } | { ok: false; error: string }): Promise<void> {
    const plan = this.plan(turn.planId);
    this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.manager_turn_ended', payload: { turnId: turn.turnId, ...outcome } });
    // 升级链：主管本轮看到了却没有代答的问题，转给老板
    this.escalateQuestions(plan.id, turn.questions, outcome.ok ? '主管无法依据知识库代答' : `主管轮次失败：${outcome.error}`);
    if (!outcome.ok) {
      if (plan.state === 'PLANNING') await this.planEventLocked(plan.id, { type: 'MANAGER_FAILED' });
      else if (plan.state === 'EXECUTING') {
        this.store.patchPlan(plan.id, { bossQuestion: { question: `主管轮次失败：${outcome.error}。请检查后答复以继续。`, options: [] } });
        await this.planEventLocked(plan.id, { type: 'ASK_BOSS' });
      }
    } else if (plan.state === 'PLANNING') {
      this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.manager_no_action', payload: { turnId: turn.turnId } });
      await this.planEventLocked(plan.id, { type: 'MANAGER_FAILED' });
    } else if (plan.state === 'EXECUTING') {
      const tasks = this.store.listTasks(plan.id);
      if (turn.summary && plan.ctx.reviewer === 'manager' && tasks.every((t) => isTerminal(t.state))) {
        await this.planEventLocked(plan.id, { type: 'MANAGER_SUMMARY_DONE' });
      } else if (tasks.some((t) => t.state === 'REVIEWING' && t.ctx.reviewer === 'manager')) {
        // 主管本轮未给出验收结论：再次唤醒（受唤醒上限约束，不会无限循环）
        this.wakeManager(plan.id, '仍有待验收（REVIEWING）的任务，请调用 task_review_decision');
      }
    }
    // 轮次运行期间排队的唤醒原因：合并成下一次唤醒
    const m = this.managerState(plan.id);
    if (m.reasons.length && !m.timer && !m.queued) {
      const pending = m.reasons.splice(0);
      const summary = m.summary;
      m.summary = false;
      for (const r of pending) this.wakeManager(plan.id, r, summary);
    }
    this.pump();
  }

  // ───────────────────────── 启动恢复 ─────────────────────────

  /** Daemon 重启后对账：运行中的进程已不存在，按 FSM 标记为 INTERRUPTED；可继续的计划重新唤醒 */
  recover(): Promise<void> {
    return this.lock(async () => {
      for (const t of this.store.listTasks()) {
        if (t.state === 'APPROVAL_PENDING') {
          const a = this.store.pendingApprovalForTask(t.id);
          if (a) this.store.decideApproval(a.id, 'expired');
          await this.taskEventLocked(t.id, { type: 'APPROVAL_WAIT_EXPIRED' });
        }
        const s = this.task(t.id).state;
        if (s === 'RUNNING' || s === 'VERIFYING') await this.taskEventLocked(t.id, { type: 'ORPHAN_DETECTED' });
      }
      for (const plan of this.store.listPlans()) {
        if (plan.state === 'PLANNING') this.wakeManager(plan.id, 'Daemon 重启，继续规划');
        // 未升级的员工问题重新走升级链（计划暂停中时，唤醒会直接转给老板）
        if (this.store.listTasks(plan.id).some((t) => t.state === 'NEEDS_INPUT' && t.ctx.reviewer === 'manager' && t.escalatedAt === null)) {
          this.wakeManager(plan.id, 'Daemon 重启，继续处理员工的澄清问题');
        }
        if (plan.state !== 'EXECUTING') continue;
        for (const t of this.store.listTasks(plan.id)) {
          // Worktree 创建前崩溃的任务补建；已建好的直接复用
          if (t.state === 'QUEUED' && !t.worktreePath) await this.prepareWorktree(t);
          if (t.state === 'REVIEWING' && t.ctx.reviewer === 'manager') this.wakeManager(plan.id, 'Daemon 重启，继续验收');
        }
        await this.enqueueReady(plan.id);
      }
      this.pump();
    });
  }
}

// ───────────────────────── 工具函数 ─────────────────────────

function tail(s: string, max = 4000): string {
  return s.length > max ? `…（已截断前 ${s.length - max} 字符）\n${s.slice(-max)}` : s;
}

function topoSort<T extends { key: string; depends_on: readonly string[] }>(tasks: readonly T[]): T[] | null {
  const out: T[] = [];
  const done = new Set<string>();
  const remaining = [...tasks];
  while (remaining.length) {
    const idx = remaining.findIndex((t) => t.depends_on.every((d) => done.has(d)));
    if (idx < 0) return null;
    const [t] = remaining.splice(idx, 1) as [T];
    out.push(t);
    done.add(t.key);
  }
  return out;
}

const FILE_TOOLS: Readonly<Record<string, FileToolName>> = {
  Read: 'Read',
  Edit: 'Edit',
  MultiEdit: 'Edit',
  NotebookEdit: 'Edit',
  Write: 'Write',
  Glob: 'Glob',
  Grep: 'Grep',
  List: 'List',
  LS: 'List',
};
/** 搜索类工具不带 path 时默认搜索当前目录（即 Worktree） */
const DEFAULT_CWD_TOOLS = new Set(['Glob', 'Grep', 'List', 'LS']);
/** 主管轮次只允许的只读工具 */
const MANAGER_READ_TOOLS = new Set<FileToolName>(['Read', 'Glob', 'Grep', 'List']);

/** 适配器审批请求 → RiskPolicyEngine 的标准化工具调用 */
export function toToolCall(toolName: string, input: unknown): ToolCall {
  const o = (input ?? {}) as Record<string, unknown>;
  if (toolName === 'Bash' && typeof o.command === 'string') return { kind: 'bash', command: o.command };
  const tool = FILE_TOOLS[toolName];
  if (tool) {
    const p = o.file_path ?? o.path ?? o.notebook_path ?? (DEFAULT_CWD_TOOLS.has(toolName) ? '.' : undefined);
    if (typeof p === 'string') return { kind: 'file', tool, path: p };
  }
  return { kind: 'other', tool: toolName };
}

/** 被拒的命令文本（截断）随拒绝事件落库，便于排查主管为什么被拒；只取 command 字段 */
export function deniedCommand(input: unknown): { command?: string } {
  const c = (input as { command?: unknown } | null)?.command;
  return typeof c === 'string' ? { command: c.slice(0, 200) } : {};
}

/** 主管轮次的工具审批：只放行本轮挂载的 minkgo MCP 工具、风控判定为 ALLOW 的只读文件工具与仓库内只读命令 */
export function managerToolVerdict(
  risk: RiskPolicyEngine,
  toolName: string,
  input: unknown,
  ctx: RiskContext,
  mcpServerNames: readonly string[],
): { allow: boolean; reason: string } {
  if (mcpServerNames.some((n) => toolName.startsWith(`mcp__${n}__`))) return { allow: true, reason: 'minkgo MCP 原语' };
  const call = toToolCall(toolName, input);
  // 没有独立读文件工具的引擎（Codex / agy）用 shell 读仓库：只放行严格白名单里的仓库内只读命令（判定 25）
  if (call.kind === 'bash') return readOnlyShellVerdict(risk, call.command, ctx);
  if (call.kind !== 'file' || !MANAGER_READ_TOOLS.has(call.tool)) return { allow: false, reason: `主管轮次只读，不允许使用 ${toolName}` };
  const v = risk.evaluate(call, ctx);
  return v.decision === 'ALLOW' ? { allow: true, reason: v.reason } : { allow: false, reason: `MinkGo 安全策略拒绝：${v.reason}` };
}

/** 落库前裁剪 Agent 事件（不记录大段文本，不记录任何凭据类字段） */
function redactAgentEvent(ev: AgentEvent): unknown {
  switch (ev.type) {
    case 'completed':
      return { result: ev.result, finalText: tail(ev.finalText, 2000) };
    case 'tool_call':
      return { toolName: ev.toolName };
    case 'approval_required':
      return { toolName: ev.request.toolName, approvalId: ev.request.approvalId };
    default:
      return ev;
  }
}
