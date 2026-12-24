/**
 * 多员工 Bot 对话引擎（docs/20261203-多Bot聊天工作台与桌面端演进设计.md §5.3，由 ChiefDesk 演进）。
 *
 * - 每个员工（含总控）有若干会话线程：主聊天 + 专题会话；老板每发一条消息触发该线程的一个轮次；
 * - 同一线程同一时刻至多跑一轮，进行中到达的消息排队、结束后合并成一次；只有老板发消息才会触发轮次
 *   （总控与员工都不能唤醒自己或别人，不会自循环）；
 * - 总控轮次：cwd 是公司目录，挂公司 MCP（按岗位权限挂 propose_*），计划 / 提议卡片进总控主聊天；
 * - 普通 Bot 的对话（ADR-0004）：按工具原生方式运行（mode=chat），直接在关联项目的目录里干活，没选项目时在个人工作区；
 *   加载用户自己的配置，权限请求与提问转给用户处理，XKeel 不拦截；额外挂 kb_search 与 task_draft（放到后台跑）；
 *   同一目录里的对话排队，用户可以直接开始或停止；
 * - 两类轮次都与主管 / 员工任务共用并发槽、墙钟超时、适配器熔断（Profile D 护栏）；
 * - 分配给员工的任务在关键节点以卡片插进该员工的主聊天；由任务卡开始的任务则回到发起它的对话。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

import type { AgentRuntimeAdapter, ApprovalDecision, QuestionAnswers, TaskState, ToolQuestion } from '@xkeel/core';

import { turnOutputs } from './file-preview.ts';
import { permissionsOf, type ConfigStore, type EmployeeConfig } from '../config/company-config.ts';
import { COMPANY_RULES } from '../config/templates.ts';
import type { BotThreadRow, ChatImageAttachment, ChatMessage, ChatMessageMeta, ChatPermission, ChatRequestRow, ChatStepSummary, Store, TaskDraftRow } from '../db/store.ts';
import type { EventBus, StoredEvent } from '../events/bus.ts';
import { CommandInvalidError, CommandRejectedError, deniedCommand, managerToolVerdict, type Orchestrator } from '../runtime/orchestrator.ts';
import { promptTemplateHash } from '../runtime/prompts.ts';
import { UsageMeter } from '../runtime/usage-meter.ts';
import { DirectoryQueue, editedFiles, nativeStep, redactForChat, TurnClock } from './native-chat.ts';
import { clipForPrompt, PROFILE_LIMITS, profileBlock, readProfile } from './profile.ts';
import { ensurePersonalProject } from './project-registry.ts';
import type { ProposalDesk } from './proposals.ts';

export interface ChiefGrant {
  readonly chiefId: string;
  readonly turnId: string;
}

/** 员工自由咨询轮次的 MCP 凭据：检索知识库（作用域 = 线程关联项目 + 全公司）与起草本轮的任务卡 */
export interface EmployeeChatGrant {
  readonly employeeId: string;
  readonly turnId: string;
  readonly threadId: string;
  readonly projectId: string | null;
}

type Grant = ({ kind: 'chief' } & ChiefGrant) | ({ kind: 'employee_chat' } & EmployeeChatGrant);

/** 插进总控对话的计划节点 */
const PLAN_CARD_STATES: Record<string, string> = {
  PLAN_PENDING: '计划已拆解，等待批准',
  AWAITING_BOSS: '协调 Agent 有问题等你回答',
  READY_FOR_BOSS: '计划已完成，等待你验收合并',
  MERGED: '计划已合并',
  FAILED: '计划失败',
  CANCELLED: '计划已取消',
};

/** 插进员工主聊天的任务节点（设计 §5.3-6） */
const TASK_CARD_STATES: Partial<Record<TaskState, string>> = {
  APPROVAL_PENDING: '等待你审批高危操作',
  NEEDS_INPUT: '有问题等你回答',
  REVIEWING: '已交付，等待验收',
  COMPLETED: '已完成',
  FAILED: '失败',
};

/**
 * 总控主聊天里的派出 / 汇报卡片（docs/20261203-竞品调研-Orca.md §4 P0）：主管统筹的任务（reviewer≠boss）
 * 在这些节点插一张卡，老板只跟总控聊也能看清全盘。老板自己直派的任务不插（已在员工主聊天里）。
 */
const DISPATCH_CARD_STATES: Readonly<Record<string, string>> = {
  CREATED: '已派出',
  NEEDS_INPUT: '有问题升级给你',
  REVIEWING: '已交付，等待验收',
  COMPLETED: '已验收完成',
  FAILED: '失败',
};

/** 由任务卡开始的任务：这些节点回到发起它的对话 */
const DRAFT_TASK_STATES: Readonly<Record<string, string>> = {
  CREATED: '已开始',
  APPROVAL_PENDING: '有一项操作等你批准',
  NEEDS_INPUT: '有问题等你回答',
  REVIEWING: '已交付，等你验收',
  COMPLETED: '已完成',
  FAILED: '失败',
  TIMED_OUT: '执行超时',
  INTERRUPTED: '已中断',
  MERGE_CONFLICT: '合并有冲突，等你处理',
  CANCELLED: '已取消',
};
const DRAFT_PLAN_STATES: Readonly<Record<string, string>> = {
  READY_FOR_BOSS: '改动已就绪，等你确认合并',
  MERGED: '已合并',
};

const SLOT_POLL_MS = 500;
const RECENT_MESSAGES = 20;
const MAX_STEPS = 30;
const MAX_NATIVE_STEPS = 200;
const LIVE_TEXT_MAX = 20_000;
const MAX_FILES = 10;
const STEP_SUMMARY_MAX = 120;

interface ThreadWorker {
  pending: ChatMessage[];
  running: Promise<void> | null;
  current: { adapter: AgentRuntimeAdapter; turnId: string; meter: UsageMeter } | null;
  /** 用户点了停止 */
  stop: boolean;
  /** 用户选择不等同目录的其他对话 */
  startNow: boolean;
  /** 正在等哪个对话用完目录 */
  waitingFor: string | null;
  live: LiveTurn | null;
}

/** 进行中的轮次给界面看的内容（只在内存里） */
export interface LiveTurn {
  readonly turnId: string;
  readonly startedAt: string;
  readonly permission: ChatPermission | null;
  readonly steps: readonly ChatStepSummary[];
  text: string;
}

/** 用户对授权或提问的答复 */
export type ChatRequestAnswer =
  | { readonly decision: 'allow' | 'allow_session' | 'deny'; readonly message?: string | undefined }
  | { readonly answers: QuestionAnswers | null };

interface LiveRequest {
  readonly turnId: string;
  settle(answer: ChatRequestAnswer): Promise<void>;
}

export class BotChatDesk {
  private readonly store: Store;
  private readonly config: ConfigStore;
  private readonly orchestrator: Orchestrator;
  private readonly proposals: ProposalDesk;
  private readonly grants = new Map<string, Grant>();
  private readonly workers = new Map<string, ThreadWorker>();
  private readonly dirs = new DirectoryQueue();
  private readonly requests = new Map<string, LiveRequest>();
  private readonly dataDir: string | undefined;
  /** 已做过历史归并的总控 id */
  private readonly adopted = new Set<string>();
  /** 每个任务最近一次插卡的状态（防刷屏） */
  private readonly taskCarded = new Map<string, string>();
  private readonly dispatchCarded = new Map<string, string>();
  private closed = false;
  private readonly unsubscribe: () => void;
  private readonly mcpUrl: () => string;

  constructor(deps: { store: Store; bus: EventBus; config: ConfigStore; orchestrator: Orchestrator; proposals: ProposalDesk; mcpUrl: () => string; dataDir?: string }) {
    this.dataDir = deps.dataDir;
    this.mcpUrl = deps.mcpUrl;
    this.store = deps.store;
    this.config = deps.config;
    this.orchestrator = deps.orchestrator;
    this.proposals = deps.proposals;
    this.unsubscribe = deps.bus.subscribe((e) => {
      if (this.closed) return;
      // 推迟到当前调用栈之外，避免在别人的写入流程中再写库
      setImmediate(() => {
        if (!this.closed) this.onEvent(e);
      });
    });
    // 有 Bot 正在用户目录里干活时，不往里合并
    this.orchestrator.setDirectoryBusy((dir) => {
      const thread = this.dirs.user(dir);
      const row = thread ? this.store.getThread(thread) : null;
      return row ? (this.config.snapshot.employees.get(row.employeeId)?.name ?? row.employeeId) : null;
    });
    this.recoverDrafts();
    // 上次退出时还在等的授权和提问已经没有工具在接，不能再批准
    this.store.expireChatRequests();
  }

  // ───────────── 查询 ─────────────

  /** 总控（未配置或已归档 / 无 boss_chat 权限时为 null） */
  chief(): EmployeeConfig | null {
    const snap = this.config.snapshot;
    const id = snap.company.chief;
    const emp = id ? snap.employees.get(id) : undefined;
    if (!emp || emp.archived) return null;
    if (snap.roles.size && !permissionsOf(snap, emp.id).has('boss_chat')) return null;
    return emp;
  }

  /** 未归档的员工（含总控） */
  employee(id: string): EmployeeConfig | null {
    const emp = this.config.snapshot.employees.get(id);
    return emp && !emp.archived ? emp : null;
  }

  /**
   * 员工的主聊天线程（懒创建）。总控的主聊天首次取用时归并 v5 之前的历史消息，
   * 并把旧的 kv 会话续接 id（chief_session:<id>:<工具>）迁到线程上。
   */
  primaryThread(employeeId: string): BotThreadRow {
    const t = this.store.ensurePrimaryThread(employeeId);
    if (employeeId !== this.config.snapshot.company.chief || this.adopted.has(employeeId)) return t;
    this.adopted.add(employeeId);
    this.store.transaction(() => {
      this.store.adoptLegacyMessages(t.id);
      const emp = this.config.snapshot.employees.get(employeeId);
      const key = emp ? `chief_session:${employeeId}:${emp.adapter}` : null;
      const legacy = key ? this.store.getKv(key) : null;
      if (key && legacy && emp) {
        if (!t.adapterSessionId) this.store.patchThread(t.id, { session: { id: legacy, adapter: emp.adapter } });
        this.store.setKv(key, null);
      }
    });
    return this.store.getThread(t.id) as BotThreadRow;
  }

  /** 总控的主聊天（没有总控时为 null） */
  chiefThread(): BotThreadRow | null {
    const chief = this.chief();
    return chief ? this.primaryThread(chief.id) : null;
  }

  /** 总控主聊天是否有进行中或排队的轮次（兼容 /api/chat 与 overview.chatBusy） */
  get busy(): boolean {
    const t = this.chief() ? this.store.ensurePrimaryThread(this.chief()!.id) : null;
    return t ? this.threadBusy(t.id) : false;
  }

  threadBusy(threadId: string): boolean {
    const w = this.workers.get(threadId);
    return Boolean(w && (w.running || w.pending.length));
  }

  /** 进行中的轮次与排队情况，供界面显示 */
  activity(threadId: string): { live: LiveTurn | null; waitingFor: { threadId: string; title: string; botName: string } | null } {
    const w = this.workers.get(threadId);
    const other = w?.waitingFor ? this.store.getThread(w.waitingFor) : null;
    return {
      live: w?.live ?? null,
      waitingFor: other ? { threadId: other.id, title: other.title, botName: this.config.snapshot.employees.get(other.employeeId)?.name ?? other.employeeId } : null,
    };
  }

  employeeBusy(employeeId: string): boolean {
    return this.store.listThreads(employeeId).some((t) => this.threadBusy(t.id));
  }

  grantFor(token: string): ChiefGrant | null {
    const g = this.grants.get(token);
    return g?.kind === 'chief' ? { chiefId: g.chiefId, turnId: g.turnId } : null;
  }

  employeeChatGrantFor(token: string): EmployeeChatGrant | null {
    const g = this.grants.get(token);
    return g?.kind === 'employee_chat' ? { employeeId: g.employeeId, turnId: g.turnId, threadId: g.threadId, projectId: g.projectId } : null;
  }

  // ───────────── 老板操作 ─────────────

  /** 老板发消息给总控主聊天（兼容 POST /api/chat） */
  send(text: string, images?: readonly ChatImageAttachment[]): ChatMessage {
    if (!this.chief()) throw new CommandRejectedError('工作区还没有协调 Agent（company.yaml 的 chief），无法对话');
    return this.sendToThread((this.chiefThread() as BotThreadRow).id, text, images);
  }

  /** 老板在某个线程里发消息 */
  sendToThread(threadId: string, text: string, images?: readonly ChatImageAttachment[]): ChatMessage {
    if (this.closed) throw new CommandRejectedError('Daemon 正在关闭');
    const thread = this.store.getThread(threadId);
    if (!thread) throw new CommandRejectedError(`会话不存在：${threadId}`);
    const emp = this.employee(thread.employeeId);
    if (!emp) throw new CommandRejectedError(`Bot「${thread.employeeId}」不存在或已归档，不能对话`);
    if (emp.id === this.config.snapshot.company.chief && !this.chief()) throw new CommandRejectedError('协调 Agent 没有 boss_chat 权限，无法对话');
    const cleanText = text.trim();
    const content = cleanText || (images?.length ? '[图片]' : '');
    const meta: ChatMessageMeta | null = images?.length ? { images } : null;
    const msg = this.post(thread, { role: 'boss', content, meta });
    this.worker(threadId).pending.push(msg);
    this.kick(threadId);
    return msg;
  }

  createThread(employeeId: string, o: { title?: string | undefined; projectId?: string | null | undefined }): BotThreadRow {
    if (!this.employee(employeeId)) throw new CommandRejectedError(`Bot「${employeeId}」不存在或已归档`);
    this.assertProject(o.projectId);
    this.primaryThread(employeeId);
    const thread = this.store.createThread({ id: randomUUID(), employeeId, title: o.title ?? '新会话', projectId: o.projectId ?? null });
    this.threadEvent('thread.created', thread);
    return thread;
  }

  /** 改标题 / 关联项目 / 权限档位 / 重置会话；切到「全部允许」立刻生效（含正在等的授权），切回从下一轮起生效；换关联项目时自动重置（下一轮以新的 cwd 冷启） */
  patchThread(threadId: string, o: { title?: string | undefined; projectId?: string | null | undefined; resetSession?: boolean | undefined; permission?: ChatPermission | undefined }): BotThreadRow {
    const t = this.store.getThread(threadId);
    if (!t) throw new CommandRejectedError(`会话不存在：${threadId}`);
    if (o.projectId !== undefined) this.assertProject(o.projectId);
    const projectChanged = o.projectId !== undefined && o.projectId !== t.projectId;
    if (o.permission !== undefined && t.employeeId === this.config.snapshot.company.chief) throw new CommandInvalidError('协调 Agent 的对话是只读的，没有权限档位');
    // Codex 的会话会记住「全部允许」：切回时重开会话，下一轮带上最近对话
    const dropFull = o.permission === 'ask' && t.permission === 'full' && t.sessionAdapter === 'codex';
    const updated = this.store.patchThread(threadId, {
      ...(o.permission !== undefined ? { permission: o.permission } : {}),
      ...(o.title !== undefined ? { title: o.title } : {}),
      ...(o.projectId !== undefined ? { projectId: o.projectId } : {}),
      ...(projectChanged || o.resetSession || dropFull ? { session: null } : {}),
    });
    this.threadEvent('thread.updated', updated);
    if (o.permission === 'full') this.allowWaiting(threadId);
    return updated;
  }

  /** 切到「全部允许」时，把这个对话里正在等的授权一并放行；提问仍等用户回答 */
  private allowWaiting(threadId: string): void {
    for (const id of [...this.requests.keys()]) {
      const r = this.store.getChatRequest(id);
      if (r?.threadId !== threadId || r.kind !== 'permission' || r.status !== 'pending') continue;
      void this.answerRequest(id, { decision: 'allow' }).catch((e: unknown) => console.error('[xkeel] 放行等待中的授权失败：', e));
    }
  }

  /** 停止进行中（或排队中）的轮次：已完成的改动保留，还没处理的消息不再发送 */
  async stopThread(threadId: string): Promise<void> {
    const w = this.workers.get(threadId);
    if (!w?.running) throw new CommandRejectedError('这个对话现在没有在运行');
    w.stop = true;
    w.current?.meter.mark('cancelled');
    await w.current?.adapter.cancel(w.current.turnId);
  }

  /** 不等同目录的其他对话，直接开始 */
  startNow(threadId: string): void {
    const w = this.workers.get(threadId);
    if (!w?.waitingFor) throw new CommandRejectedError('这个对话现在没有在排队');
    w.startNow = true;
  }

  /** 用户处理一个授权或提问；只能处理一次 */
  async answerRequest(id: string, answer: ChatRequestAnswer): Promise<ChatRequestRow> {
    const row = this.store.getChatRequest(id) as ChatRequestRow;
    if (('decision' in answer) !== (row.kind === 'permission')) throw new CommandInvalidError(row.kind === 'permission' ? '这是授权请求，请选择允许或拒绝' : '这是提问，请给出答案');
    if ('decision' in answer && answer.decision === 'allow_session' && !(row.payload as { canAllowSession?: boolean }).canAllowSession) throw new CommandInvalidError('这个操作不支持「本会话都允许」');
    const live = this.requests.get(id);
    const denied = 'decision' in answer ? answer.decision === 'deny' : answer.answers === null;
    if (!live || !this.store.settleChatRequest(id, denied ? 'denied' : 'answered', this.shownAnswer(row, answer))) throw new CommandRejectedError('这个请求已经处理过，或者已经失效');
    this.requests.delete(id);
    this.requestEvent(row.threadId, id);
    await live.settle(answer);
    return this.store.getChatRequest(id) as ChatRequestRow;
  }

  /** 落库的答复：保密问题只记「已回答」 */
  private shownAnswer(row: ChatRequestRow, answer: ChatRequestAnswer): unknown {
    if (!('answers' in answer) || !answer.answers) return redactForChat(answer);
    const secret = new Set((row.payload as { questions: ToolQuestion[] }).questions.filter((q) => q.secret).map((q) => q.id));
    return redactForChat({ answers: Object.fromEntries(Object.entries(answer.answers).map(([k, v]) => [k, secret.has(k) ? ['（已回答）'] : v])) });
  }

  private requestEvent(threadId: string, requestId: string): void {
    this.store.appendEvent({ entityType: 'system', entityId: threadId, type: 'chat_request.updated', payload: { threadId, requestId } });
  }

  /** 把工具的请求放进对话，等用户处理 */
  private openRequest(thread: BotThreadRow, turnId: string, kind: ChatRequestRow['kind'], payload: unknown, content: string, settle: LiveRequest['settle']): void {
    const id = randomUUID();
    this.store.transaction(() => {
      this.store.addChatRequest({ id, threadId: thread.id, turnId, kind, payload });
      this.post(thread, { role: 'system', content, card: { kind: 'chat_request', requestId: id } });
    });
    this.requests.set(id, { turnId, settle });
    this.requestEvent(thread.id, id);
  }

  /** 删除专题会话；主聊天不可删，进行中的会话先拒绝 */
  deleteThread(threadId: string): void {
    const t = this.store.getThread(threadId);
    if (!t) throw new CommandRejectedError(`会话不存在：${threadId}`);
    if (t.isPrimary) throw new CommandRejectedError('主聊天不能删除，只能重置上下文');
    if (this.threadBusy(threadId)) throw new CommandRejectedError('这个会话还有进行中的轮次，结束后再删除');
    this.store.deleteThread(threadId);
    this.workers.delete(threadId);
    this.threadEvent('thread.deleted', t);
  }

  private assertProject(projectId: string | null | undefined): void {
    if (projectId && !this.config.snapshot.projects.has(projectId)) throw new CommandRejectedError(`项目不存在：${projectId}`);
  }

  private threadEvent(type: 'thread.created' | 'thread.updated' | 'thread.deleted', t: BotThreadRow): void {
    this.store.appendEvent({ entityType: 'system', entityId: t.id, type, payload: { threadId: t.id, employeeId: t.employeeId } });
  }

  // ───────────── 轮次 ─────────────

  private worker(threadId: string): ThreadWorker {
    let w = this.workers.get(threadId);
    if (!w) {
      w = { pending: [], running: null, current: null, stop: false, startNow: false, waitingFor: null, live: null };
      this.workers.set(threadId, w);
    }
    return w;
  }

  private post(thread: BotThreadRow, m: { role: ChatMessage['role']; content: string; card?: unknown; meta?: ChatMessageMeta | null }): ChatMessage {
    const msg = this.store.addThreadMessage({ threadId: thread.id, ...m });
    this.store.appendEvent({ entityType: 'system', entityId: thread.id, type: 'thread.message', payload: { id: msg.id, threadId: thread.id, employeeId: thread.employeeId, role: msg.role } });
    // 兼容旧控制台：总控主聊天的消息继续发 chat.message
    if (thread.isPrimary && thread.employeeId === this.config.snapshot.company.chief) {
      this.store.appendEvent({ entityType: 'system', entityId: 'chat', type: 'chat.message', payload: { id: msg.id, role: msg.role, threadId: thread.id } });
    }
    return msg;
  }

  private postTo(threadId: string, m: Parameters<BotChatDesk['post']>[1]): void {
    const t = this.store.getThread(threadId);
    if (!t) return;
    try {
      this.post(t, m);
    } catch {
      // 存储已关闭
    }
  }

  private kick(threadId: string): void {
    const w = this.worker(threadId);
    if (w.running || this.closed || !w.pending.length) return;
    w.stop = false;
    w.startNow = false;
    w.running = this.runTurn(threadId, w)
      .catch((e: unknown) => {
        // 没来得及开始的消息不留到下一轮，避免反复失败
        w.pending = [];
        console.error('[xkeel] 对话轮次异常：', e);
        this.postTo(threadId, { role: 'system', content: `对话轮次异常：${String(e)}` });
      })
      .finally(() => {
        w.running = null;
        w.live = null;
        w.waitingFor = null;
        this.dirs.leave(threadId);
        if (this.store.getThread(threadId)) this.kick(threadId);
        else this.workers.delete(threadId);
      });
  }

  private async runTurn(threadId: string, w: ThreadWorker): Promise<void> {
    const thread0 = this.store.getThread(threadId);
    if (!thread0) {
      w.pending = [];
      return;
    }
    const emp = this.employee(thread0.employeeId);
    const isChief = emp !== null && emp.id === this.config.snapshot.company.chief;
    if (!emp || (isChief && !this.chief())) {
      w.pending = [];
      this.post(thread0, { role: 'system', content: '这个 Bot 已不可用（不存在、已归档或没有对话权限），消息未送达。' });
      return;
    }
    const who = isChief ? '协调 Agent' : `Bot「${emp.name}」`;
    const adapter = this.orchestrator.usableAdapter(emp.adapter);
    if (!adapter) {
      w.pending = [];
      this.post(thread0, { role: 'system', content: `${who}使用的工具「${emp.adapter}」未接入或已熔断，消息未送达。请检查工具登录状态后重启 Daemon，或在控制台恢复适配器。` });
      return;
    }
    const native = !isChief;
    // 等目录和并发槽（与主管 / 员工任务共用）；等待期间到达的消息一并处理
    let place: { projectId: string | null; cwd: string } | null;
    try {
      place = native ? await this.enterProject(threadId, w, emp.adapter) : (await this.waitSlot(w, emp.adapter)) ? { projectId: null, cwd: this.config.companyDir } : null;
    } catch (e) {
      w.pending = [];
      this.post(thread0, { role: 'system', content: `${who}没有开始：${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    if (!place) {
      if (this.closed) return;
      w.pending = [];
      this.post(thread0, { role: 'system', content: '已取消，消息没有发给 Bot。' });
      return;
    }
    const { projectId, cwd } = place;
    let thread = this.store.getThread(threadId) ?? thread0;
    // 只读对话与原生对话的工具会话不能互相续接（旧版本留下的会话、协调 Agent 改为普通 Bot）
    const runtime = native ? 'native' : 'readonly';
    if (thread.runtime !== runtime) thread = this.store.patchThread(threadId, { runtime, session: null });
    const permission = native ? thread.permission : null;
    const messages = w.pending.splice(0);
    const turnId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    this.grants.set(token, isChief ? { kind: 'chief', chiefId: emp.id, turnId } : { kind: 'employee_chat', employeeId: emp.id, turnId, threadId, projectId });
    const sessionId = thread.adapterSessionId && thread.sessionAdapter === emp.adapter ? thread.adapterSessionId : null;
    const prompt = isChief ? this.chiefPrompt(emp, thread, messages, sessionId !== null) : this.nativePrompt(emp, thread, messages, sessionId !== null);
    const evType = isChief ? 'chief' : 'employee_chat';
    const entityId = isChief ? 'chief' : emp.id;
    const audit = this.orchestrator.auditForProject(projectId);
    const anchor = audit.level !== 'off' ? this.orchestrator.anchor() : null;
    const chatKind = isChief ? 'chief' : 'employee_chat';
    this.store.appendEvent({
      entityType: 'system',
      entityId,
      type: `${evType}.turn_started`,
      payload: { turnId, threadId, employeeId: emp.id, messages: messages.length, resumed: sessionId !== null, ...this.orchestrator.rawLogRef(turnId, audit.recordRawLog) },
    });

    let outcome: { ok: true; text: string } | { ok: false; error: string } = { ok: false, error: '事件流在轮次结束前中断' };
    let timedOut = false;
    const startedAt = Date.now();
    const steps: ChatStepSummary[] = [];
    const files = new Set<string>();
    const tokens = { input: 0, output: 0, cost: null as number | null };
    const meter = new UsageMeter(
      this.store,
      {
        turnId,
        kind: chatKind,
        adapter: emp.adapter,
        model: emp.model ?? null,
        employeeId: emp.id,
        projectId,
        planId: null,
        taskId: null,
        ...(anchor
          ? {
              audit: {
                turnPurpose: isChief ? 'chief_chat' : 'employee_chat',
                resumed: sessionId !== null,
                effort: emp.effort ?? null,
                executionMode: native ? 'unsandboxed' : 'guarded',
                promptChars: prompt.length,
                xkeelVersion: anchor.xkeelVersion,
                xkeelGitSha: anchor.xkeelGitSha,
                promptHash: promptTemplateHash(chatKind, isChief ? this.chiefPrompt.toString() : this.nativePrompt.toString()),
                policyHash: anchor.policyHash,
              },
            }
          : {}),
      },
      { trackAudit: audit.level !== 'off' },
    );
    const clock = new TurnClock(this.orchestrator.turnTimeoutMs, () => {
      timedOut = true;
      meter.mark('timeout');
      void adapter.cancel(turnId).catch(() => undefined);
    });
    /** 改动的文件 → 次数；被拒绝的编辑会减掉 */
    const changed = new Map<string, number>();
    const countEdits = (toolName: string, input: unknown, by: number): void => {
      for (const f of editedFiles(toolName, input, cwd)) changed.set(f, (changed.get(f) ?? 0) + by);
    };
    /** 工具有过实际进展：之后失败也保留会话 */
    let progressed = false;
    const live: LiveTurn = { turnId, startedAt: new Date(startedAt).toISOString(), permission, steps, text: '' };
    w.live = live;
    w.current = { adapter, turnId, meter };
    try {
      const handle = await adapter.startTurn({
        turnId,
        cwd,
        env: {},
        prompt,
        ...(sessionId ? { sessionId } : {}),
        ...(emp.model ? { model: emp.model } : {}),
        ...(emp.effort ? { effort: emp.effort } : {}),
        mcpServers: [{ name: 'xkeel', url: this.mcpUrl(), bearer: token }],
        // 总控物理只读：复用主管轮次已实测的只读工具集与 OS 沙箱只读；普通 Bot 按工具原生方式运行
        ...(permission ? { mode: 'chat' as const, chatPermission: permission } : { mode: 'manager' as const }),
        recordRawLog: audit.recordRawLog,
        wallClockMs: this.orchestrator.turnTimeoutMs,
      });
      // 启动期间就点了停止：适配器当时还没登记这一轮
      if (w.stop) void adapter.cancel(turnId).catch(() => undefined);
      for await (const ev of handle.events) {
        meter.observe(ev);
        if (ev.type === 'session_started') {
          // 运行中已从「全部允许」切回的 Codex 会话不再续接
          const stale = permission === 'full' && emp.adapter === 'codex' && this.store.getThread(threadId)?.permission === 'ask';
          if (!stale) this.store.patchThread(threadId, { session: { id: ev.sessionId, adapter: emp.adapter } });
        } else if (ev.type !== 'failed') progressed = true;
        if (ev.type === 'text_delta') live.text = (live.text + ev.text).slice(-LIVE_TEXT_MAX);
        if (ev.type === 'usage') {
          tokens.input += ev.inputTokens;
          tokens.output += ev.outputTokens;
          if (typeof ev.costUsd === 'number') tokens.cost = (tokens.cost ?? 0) + ev.costUsd;
          this.store.appendEvent({ entityType: 'system', entityId, type: 'agent.usage', payload: ev });
        }
        if (ev.type === 'tool_call') {
          const s = native ? nativeStep(ev.toolName, ev.input, cwd) : stepSummary(ev.toolName, ev.input, cwd);
          if (steps.length < (native ? MAX_NATIVE_STEPS : MAX_STEPS)) steps.push(s.step);
          if (s.file && files.size < MAX_FILES) files.add(s.file);
          if (native) {
            countEdits(ev.toolName, ev.input, 1);
            live.text = '';
          }
        }
        if (ev.type === 'question_required') {
          const respond = async (a: QuestionAnswers | null): Promise<void> => adapter.respondQuestion?.(ev.questionId, a);
          if (!native) await respond(null);
          else {
            clock.pause();
            this.openRequest(thread, turnId, 'question', redactForChat({ questions: ev.questions }, [token]), `${emp.name}有问题要问你`, async (a) => {
              clock.resume();
              await respond('answers' in a ? a.answers : null);
            });
          }
        }
        if (ev.type === 'approval_required' && native) {
          const { approvalId, toolName, input, canAllowSession = false } = ev.request;
          // XKeel 自己的知识库检索和起草不打扰用户
          // 读当前档位：运行中切到「全部允许」立刻生效
          if (permission === 'full' || this.store.getThread(threadId)?.permission === 'full' || toolName === 'mcp:xkeel' || toolName.startsWith('mcp__xkeel__')) await adapter.respondApproval(approvalId, { behavior: 'allow' });
          else {
            clock.pause();
            this.openRequest(thread, turnId, 'permission', redactForChat({ toolName, input, canAllowSession }, [token]), `${emp.name}需要你的授权`, async (a) => {
              clock.resume();
              const decision: ApprovalDecision =
                'decision' in a && a.decision !== 'deny'
                  ? { behavior: 'allow', scope: a.decision === 'allow_session' ? 'session' : 'once' }
                  : { behavior: 'deny', message: ('decision' in a && a.message) || '用户拒绝了这个操作' };
              if (decision.behavior === 'deny') countEdits(toolName, input, -1);
              await adapter.respondApproval(approvalId, decision);
            });
          }
        } else if (ev.type === 'approval_required') {
          const v = managerToolVerdict(
            this.orchestrator.riskEngine,
            ev.request.toolName,
            ev.request.input,
            { worktreeRoot: cwd, homeDir: this.orchestrator.home, companyDir: this.config.companyDir },
            ['xkeel'],
          );
          if (!v.allow) {
            meter.observeToolError();
            this.store.appendEvent({
              entityType: 'system',
              entityId,
              type: `${evType}.tool_denied`,
              payload: { turnId, threadId, employeeId: emp.id, toolName: ev.request.toolName, reason: v.reason, ...deniedCommand(ev.request.input) },
            });
          }
          await adapter.respondApproval(ev.request.approvalId, v.allow ? { behavior: 'allow' } : { behavior: 'deny', message: v.reason });
        }
        if (ev.type === 'completed') {
          outcome = { ok: true, text: ev.finalText.trim() || ev.result?.summary || '' };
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
      clock.stop();
      for (const [id, r] of this.requests) if (r.turnId === turnId) this.requests.delete(id);
      if (this.store.expireChatRequests(turnId)) this.requestEvent(threadId, turnId);
      meter.end();
      w.current = null;
      this.grants.delete(token);
      await this.orchestrator.releaseSlot(emp.adapter);
    }
    if (timedOut) outcome = { ok: false, error: `${who}轮次超时（${Math.round(this.orchestrator.turnTimeoutMs / 1000)} 秒）` };
    const stopped = w.stop && !outcome.ok && !timedOut;
    // 用户主动停止不算工具故障
    if (!stopped) await this.orchestrator.noteAdapterOutcome(emp.adapter, outcome.ok);
    this.store.appendEvent({
      entityType: 'system',
      entityId,
      type: `${evType}.turn_ended`,
      payload: outcome.ok ? { turnId, threadId, employeeId: emp.id, ok: true } : { turnId, threadId, employeeId: emp.id, ok: false, ...(stopped ? { stopped } : {}), error: outcome.error },
    });
    const edits = [...changed].filter(([, n]) => n > 0).map(([f]) => f);
    const outputs = native ? await turnOutputs({ cwd, since: startedAt, text: outcome.ok ? outcome.text : '', edits }) : [];
    if (this.closed) return;
    const now = this.store.getThread(threadId);
    if (!now) return;
    const meta: ChatMessageMeta = {
      turnId,
      durationMs: Date.now() - startedAt,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      costUsd: tokens.cost,
      steps,
      files: [...files],
      ...(native ? { changed: edits, outputs } : {}),
    };
    if (outcome.ok) {
      const { text } = outcome;
      this.store.transaction(() => {
        const draft = this.store.pendingTaskDraftOfTurn(turnId);
        const msg = this.post(now, {
          role: isChief ? 'chief' : 'employee',
          content: text || (draft ? '任务卡已起草，请查看。' : `（${who}本轮没有回复内容）`),
          meta,
          ...(draft ? { card: { kind: 'task_draft', draftId: draft.id } } : {}),
        });
        if (draft) this.store.readyTaskDraft(draft.id, msg.id);
      });
    } else {
      this.store.discardPendingTaskDrafts(turnId);
      if (stopped) {
        const dropped = w.pending.splice(0).length;
        this.post(now, { role: 'system', content: `已停止，已经完成的改动都保留着。${dropped ? `排队的 ${dropped} 条消息没有发送。` : ''}`, meta });
        return;
      }
      // 会话可能已损坏：下一轮重新开会话（带最近对话做上下文）；原生对话有过进展就保留
      if (!native || !progressed) this.store.patchThread(threadId, { session: null });
      const error = String(redactForChat(outcome.error, [token]));
      this.post(now, { role: 'system', content: `${who}这一轮没有完成：${error}。可以重新发送消息。`, ...(native ? { meta } : {}) });
    }
  }

  /** 等到并发槽；用户停止或 Daemon 关闭时返回 false */
  private async waitSlot(w: ThreadWorker, adapter: string): Promise<boolean> {
    while (!w.stop && !this.closed) {
      if (await this.orchestrator.acquireSlot(adapter)) return true;
      await new Promise((r) => setTimeout(r, SLOT_POLL_MS));
    }
    return false;
  }

  /** 原生对话开始前：确定工作目录，等同目录的其他对话结束，再等并发槽 */
  private async enterProject(threadId: string, w: ThreadWorker, adapter: string): Promise<{ projectId: string | null; cwd: string } | null> {
    for (;;) {
      const projectId = this.projectOf(this.store.getThread(threadId) as BotThreadRow);
      const cwd = await this.nativeCwd(projectId);
      this.dirs.enter(threadId, cwd);
      while (!w.stop && !w.startNow && !this.closed) {
        const blocker = this.dirs.blocker(threadId);
        if (w.waitingFor !== blocker) {
          w.waitingFor = blocker;
          this.threadEvent('thread.updated', this.store.getThread(threadId) as BotThreadRow);
        }
        if (!blocker) break;
        await new Promise((r) => setTimeout(r, SLOT_POLL_MS));
      }
      w.waitingFor = null;
      if (!(await this.waitSlot(w, adapter))) return null;
      // 等待期间可能换了项目：以最新的为准
      const latest = this.store.getThread(threadId);
      if (!latest || this.projectOf(latest) === projectId) return { projectId, cwd };
      await this.orchestrator.releaseSlot(adapter);
    }
  }

  /** 关联项目的目录；没选项目时用默认的个人工作区，不在 XKeel 自己的配置目录里运行 */
  private async nativeCwd(projectId: string | null): Promise<string> {
    const project = projectId ? this.config.snapshot.projects.get(projectId) : await this.config.exclusive(() => ensurePersonalProject(this.config, this.store, this.dataDir));
    if (!project || !existsSync(project.repo)) throw new Error(`项目目录不存在：${project?.repo ?? projectId}`);
    return project.repo;
  }

  /** 线程关联的项目（项目已删除时视为未关联） */
  private projectOf(thread: BotThreadRow): string | null {
    return thread.projectId && this.config.snapshot.projects.has(thread.projectId) ? thread.projectId : null;
  }

  // ───────────── Prompt ─────────────

  private stateBlock(): string {
    const snap = this.config.snapshot;
    const roster = [...snap.employees.values()]
      .filter((e) => !e.archived)
      .map((e) => `- \`${e.id}\` ${e.name}（岗位 ${snap.roles.get(e.role)?.name ?? e.role}，工具 ${e.adapter}${this.orchestrator.usableAdapter(e.adapter) ? '' : '，当前不可用'}）`)
      .join('\n');
    const plans = this.store.listPlans().filter((p) => !['MERGED', 'CANCELLED', 'FAILED'].includes(p.state));
    const planLines = plans.length ? plans.map((p) => `- \`${p.id}\` ${p.title}（项目 ${p.projectId}，状态 ${p.state}）`).join('\n') : '（无）';
    const projects = [...snap.projects.values()].map((p) => `- \`${p.id}\` ${p.name}（${p.kind === 'managed' ? '托管工作区' : '关联仓库'}，${p.manager ? `主管 ${p.manager}` : '无主管'}）`).join('\n') || '（还没有项目）';
    const pending = this.store.listProposals('pending');
    const proposalLines = pending.length ? pending.map((p) => `- ${p.kind === 'project' ? '立项' : '招聘'}提议 \`${p.id.slice(0, 8)}\`：${p.reason.slice(0, 100)}`).join('\n') : '（无）';
    return `### 员工\n${roster || '（无）'}\n\n### 项目\n${projects}\n\n### 进行中的计划\n${planLines}\n\n### 等老板处理的提议\n${proposalLines}`;
  }

  private formatMessageLine(m: ChatMessage): string {
    const card = m.card as { kind?: string; draftId?: string } | null;
    const draft = card?.kind === 'task_draft' && card.draftId ? this.store.getTaskDraft(card.draftId) : null;
    if (draft) return `${m.content}\n[任务卡「${draft.title}」：${draft.status === 'started' ? '已开始' : draft.status === 'dismissed' ? '用户已忽略' : '等用户点「开始」'}]`;
    const imgs = m.meta?.images;
    if (!imgs?.length) return m.content;
    const lines = imgs.map((im, idx) => {
      const p = im.absPath ?? path.join(this.config.companyDir, 'attachments', im.id);
      return `[附带图片 ${idx + 1}：${im.name}，本机路径：${p}（可用 Read 工具直接查看图片内容）]`;
    });
    return `${m.content}\n${lines.join('\n')}`;
  }

  private history(thread: BotThreadRow, messages: readonly ChatMessage[], self: string, user = '老板'): string {
    const newIds = new Set(messages.map((m) => m.id));
    return this.store
      .recentThreadMessages(thread.id, RECENT_MESSAGES + messages.length)
      .filter((m) => !newIds.has(m.id) && (m.card as { kind?: string } | null)?.kind !== 'chat_request')
      .slice(-RECENT_MESSAGES)
      .map((m) => `**${m.role === 'boss' ? user : m.role === 'system' ? '系统' : self}**：${this.formatMessageLine(m)}`)
      .join('\n\n');
  }

  private chiefPrompt(chief: EmployeeConfig, thread: BotThreadRow, messages: readonly ChatMessage[], resumed: boolean): string {
    const snap = this.config.snapshot;
    const newMsgs = messages.map((m) => `[${m.createdAt}] ${this.formatMessageLine(m)}`).join('\n\n');
    if (resumed) {
      return `老板发来了新消息。

## 公司最新状态
${this.stateBlock()}

## 老板的新消息
${newMsgs}`;
    }
    const role = snap.roles.get(chief.role);
    const history = this.history(thread, messages, '你');
    return `你是公司「${snap.company.name}」的总控「${chief.name}」，老板在 XKeel 控制台里和你对话。${snap.company.mission ? `\n公司使命：${snap.company.mission}` : ''}

## 你的职责
${role ? `${role.duty}\n\n交付标准：${role.deliverable}` : '老板的唯一对接人：弄清老板想做什么，提议立项和招聘，担任项目主管。'}
${profileBlock(this.config.companyDir, chief.id)}
## 公司规矩（任何情况下都要遵守）
${COMPANY_RULES.map((r, i) => `${i + 1}. ${r}`).join('\n')}

## 公司章程
${snap.charter.trim() || '（未配置）'}

## 你能做什么
- 只读：可以读公司目录里的文件（如 \`knowledge/\`），不能改任何文件、不能执行命令（会被拒绝）。
- MCP 服务器 \`xkeel\` 的工具：\`roster_list\` / \`role_list\` / \`project_list\` / \`plan_status\` / \`kb_search\` 查信息；\`propose_project\`（立项或在已有项目里开新计划）/ \`propose_hire\`（招聘）提交提议。
- **提议不会立即生效**：老板在收件箱批准后才执行。提交后告诉老板“已提交，等你批准”，不要说“已完成”。
- 立项时优先用托管工作区（workspace = managed）；关联老板已有的仓库要老板明确给出路径。
- 计划开工后由你担任主管拆解和派活（那是另外的轮次，不在这次对话里）。

## 回复要求
- 你这一轮最后的文字会原样发给老板：用简体中文，简洁直接。
- 不知道的就说不知道，不要编造进度、数据或结论；需要查的先用工具查。
- 老板的想法还不清楚时先问清楚，不要急着提议。

## 公司当前状态
${this.stateBlock()}
${history ? `\n## 之前的对话（最近 ${RECENT_MESSAGES} 条以内）\n${history}\n` : ''}
## 老板的新消息
${newMsgs}`;
  }

  /** 原生对话只发用户的话；新开会话时才附上用户写的人设、记忆和之前的对话 */
  private nativePrompt(emp: EmployeeConfig, thread: BotThreadRow, messages: readonly ChatMessage[], resumed: boolean): string {
    const text = messages.map((m) => this.formatMessageLine(m)).join('\n\n');
    if (resumed) return text;
    const profile = (kind: 'persona' | 'memory'): string => clipForPrompt(readProfile(this.config.companyDir, kind, emp.id), PROFILE_LIMITS[kind]);
    const blocks = [
      ['你的人设', profile('persona')],
      ['需要记住的事', profile('memory')],
      ['之前的对话', this.history(thread, messages, '你', '用户')],
    ].filter(([, body]) => body);
    return blocks.length ? [...blocks, ['用户的新消息', text]].map(([title, body]) => `## ${title}\n${body}`).join('\n\n') : text;
  }

  // ───────────── 计划 / 提议 / 任务卡片 ─────────────

  /** 启动时：丢掉没跑完的轮次留下的草稿，补发上次退出前没来得及投递的最新状态 */
  private recoverDrafts(): void {
    this.store.discardPendingTaskDrafts();
    const latest = new Map<string, StoredEvent>();
    for (const e of this.store.undeliveredTaskDraftEvents()) {
      const draft = this.draftOf(e);
      const found = draftLabel(e);
      if (!draft || !found) continue;
      // 已经过去的状态（如早已处理的审批）不再提醒
      const now = e.entityType === 'plan' ? this.store.getPlan(e.entityId)?.state : this.store.getTask(e.entityId)?.state;
      if (found.state === 'CREATED' || found.state === now) latest.set(draft.id, e);
    }
    for (const e of latest.values()) this.draftCard(e, this.draftOf(e) as TaskDraftRow);
  }

  private draftOf(e: StoredEvent): TaskDraftRow | null {
    return e.entityType === 'plan' ? this.store.taskDraftOfPlan(e.entityId) : this.store.taskDraftOfTask(e.entityId);
  }

  /** 任务卡的状态回到发起它的对话；对话已删除时投到起草 Bot 的主聊天。同一事件只投一次 */
  private draftCard(e: StoredEvent, draft: TaskDraftRow): void {
    const found = draftLabel(e);
    if (!found) return;
    this.store.transaction(() => {
      if (!this.store.advanceTaskDraftCard(draft.id, e.seq)) return;
      const thread = this.store.getThread(draft.threadId) ?? this.primaryThread(draft.employeeId);
      const kind = e.entityType === 'plan' ? 'plan' : 'task';
      this.post(thread, { role: 'system', content: `任务「${draft.title}」：${found.label}`, card: { kind, taskId: draft.taskId, planId: draft.planId, state: found.state, draftId: draft.id } });
    });
  }

  private onEvent(e: StoredEvent): void {
    if (e.type === 'plan.transition' || e.type === 'task.created' || e.type === 'task.transition') {
      const draft = this.draftOf(e);
      if (draft) return this.draftCard(e, draft);
    }
    if (e.type === 'plan.transition') {
      const thread = this.chiefThread();
      if (!thread) return;
      const to = (e.payload as { to?: string }).to ?? '';
      const label = PLAN_CARD_STATES[to];
      if (!label) return;
      const plan = this.store.getPlan(e.entityId);
      if (!plan) return;
      if (to === 'PLAN_PENDING' && this.config.snapshot.company.autonomy.approvePlans) {
        this.post(thread, { role: 'system', content: `计划「${plan.title}」：按工作区授权（autonomy.approvePlans）由协调 Agent 批准。`, card: { kind: 'plan', planId: plan.id, state: to, autoApproved: true } });
        this.store.appendEvent({ entityType: 'plan', entityId: plan.id, type: 'plan.auto_approved', payload: { by: 'autonomy.approvePlans' } });
        void this.orchestrator.bossPlanEvent(plan.id, 'PLAN_APPROVED', '按工作区授权（autonomy.approvePlans）自动批准').catch((err: unknown) => {
          this.postTo(thread.id, { role: 'system', content: `计划「${plan.title}」自动批准失败：${String(err)}，请在收件箱手动处理。` });
        });
        return;
      }
      this.post(thread, { role: 'system', content: `计划「${plan.title}」：${label}`, card: { kind: 'plan', planId: plan.id, state: to } });
    } else if (e.type === 'proposal.created' || e.type === 'proposal.decided') {
      const thread = this.chiefThread();
      if (!thread) return;
      const p = this.store.getProposal(e.entityId);
      if (!p) return;
      const kind = p.kind === 'project' ? '立项' : '添加 Bot 的';
      const content =
        e.type === 'proposal.created'
          ? `协调 Agent 提交了${kind}提议，等待你批准：${p.reason}`
          : `你${p.status === 'approved' ? '批准' : '拒绝'}了${kind}提议${p.decisionNote ? `（${p.decisionNote}）` : ''}`;
      this.post(thread, { role: 'system', content, card: { kind: 'proposal', proposalId: p.id, status: p.status } });
    } else if (e.type === 'task.created' || e.type === 'task.transition') {
      this.taskCard(e);
      this.dispatchCard(e);
    } else if (e.type === 'task.question_escalated') {
      this.dispatchCard(e);
    }
  }

  /** 主管统筹的任务：派出与汇报节点以卡片插进总控主聊天（同一任务同一状态只插一次） */
  private dispatchCard(e: StoredEvent): void {
    const thread = this.chiefThread();
    const task = this.store.getTask(e.entityId);
    if (!thread || !task?.employeeId || task.ctx.reviewer === 'boss') return;
    // 总控自己接的活：自己的主聊天里已有任务卡
    if (thread.employeeId === task.employeeId) return;
    let state: string;
    if (e.type === 'task.created') state = 'CREATED';
    else if (e.type === 'task.question_escalated') state = 'NEEDS_INPUT';
    else {
      state = (e.payload as { to?: string }).to ?? '';
      // 澄清问题先由主管代答，升级给老板时才插卡（见上面的 task.question_escalated）
      if (state === 'NEEDS_INPUT') return;
    }
    const label = DISPATCH_CARD_STATES[state];
    if (!label || this.dispatchCarded.get(task.id) === state) return;
    this.dispatchCarded.set(task.id, state);
    const name = this.employee(task.employeeId)?.name ?? task.employeeId;
    const phase = state === 'CREATED' ? 'dispatch' : 'report';
    const content = phase === 'dispatch' ? `已派给 ${name}：「${task.title}」` : `${name} 汇报「${task.title}」：${label}`;
    this.post(thread, { role: 'system', content, card: { kind: 'dispatch', phase, taskId: task.id, planId: task.planId, employeeId: task.employeeId, state } });
  }

  /** 分配给员工的任务：创建与关键节点以卡片插进该员工的主聊天（同一任务同一状态只插一次） */
  private taskCard(e: StoredEvent): void {
    const task = this.store.getTask(e.entityId);
    if (!task?.employeeId || !this.employee(task.employeeId)) return;
    let state: string;
    let label: string;
    if (e.type === 'task.created') {
      state = 'CREATED';
      label = '新任务已分配';
    } else {
      state = (e.payload as { to?: string }).to ?? '';
      const l = TASK_CARD_STATES[state as TaskState];
      if (!l) return;
      // 主管统筹任务的澄清问题升级后才算“等老板回答”
      if (state === 'NEEDS_INPUT' && task.ctx.reviewer !== 'boss' && task.escalatedAt === null) return;
      label = l;
    }
    if (this.taskCarded.get(task.id) === state) return;
    this.taskCarded.set(task.id, state);
    const thread = this.primaryThread(task.employeeId);
    this.post(thread, { role: 'system', content: `任务「${task.title}」：${label}`, card: { kind: 'task', taskId: task.id, planId: task.planId, state } });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    for (const w of this.workers.values()) {
      if (w.current) {
        w.current.meter.mark('cancelled');
        await w.current.adapter.cancel(w.current.turnId).catch(() => undefined);
      }
    }
    await Promise.all([...this.workers.values()].map((w) => w.running?.catch(() => undefined)));
  }

  /** 测试用：等到所有线程都没有进行中的轮次 */
  async idle(timeoutMs = 10_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    const active = (): boolean => [...this.workers.values()].some((w) => w.running || w.pending.length);
    while (active() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setImmediate(r));
  }

  get proposalDesk(): ProposalDesk {
    return this.proposals;
  }
}

function draftLabel(e: StoredEvent): { state: string; label: string } | null {
  const state = e.type === 'task.created' ? 'CREATED' : ((e.payload as { to?: string }).to ?? '');
  const label = (e.entityType === 'plan' ? DRAFT_PLAN_STATES : DRAFT_TASK_STATES)[state];
  return label ? { state, label } : null;
}

const clip = (s: string): string => (s.length > STEP_SUMMARY_MAX ? `${s.slice(0, STEP_SUMMARY_MAX - 1)}…` : s);

/**
 * 工具调用的脱敏简述：读文件只记工作目录内的相对路径（目录外只记“工作目录外”），检索只记模式 / 关键词，
 * 其他工具（含 shell 命令）只记工具名——不记录命令、输出或任何参数值，避免把凭据带进对话记录。
 */
export function stepSummary(toolName: string, input: unknown, cwd: string): { step: ChatStepSummary; file: string | null } {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (k: string): string | null => (typeof o[k] === 'string' ? (o[k] as string) : null);
  const tool = toolName.replace(/^mcp__xkeel__/, '');
  if (tool === 'Read') {
    const p = str('file_path') ?? str('path');
    if (!p) return { step: { tool, summary: '' }, file: null };
    const rel = path.relative(cwd, path.resolve(cwd, p));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { step: { tool, summary: '（工作目录外）' }, file: null };
    const normRel = rel.replaceAll('\\', '/');
    return { step: { tool, summary: clip(normRel) }, file: normRel };
  }
  if (tool === 'Grep' || tool === 'Glob') return { step: { tool, summary: clip(str('pattern') ?? '') }, file: null };
  if (tool === 'kb_search') return { step: { tool, summary: clip(str('query') ?? '') }, file: null };
  return { step: { tool: clip(tool), summary: '' }, file: null };
}
