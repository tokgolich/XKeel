/**
 * AgyAcpAdapter（RFC §7.3-1）：`agy acp --stdio`（Agent Client Protocol，NDJSON 上的 JSON-RPC 2.0）。
 *
 * - 每个轮次起一个 ACP 进程：initialize → session/new 或 session/resume（动态注入带 Bearer 的 HTTP MCP）
 *   → 可选 session/set_model → session/prompt；轮次结束即回收进程（会话由 agy 自己持久化，可跨进程续接）。
 * - `session/request_permission` 转成统一的 `approval_required`，由 Daemon 的 RiskPolicyEngine / 老板答复；
 *   工具名与参数先归一成 Claude 风格（Read / Edit / Bash + file_path / command），复用同一套风控规则。
 * - agy 没有原生结构化产出：员工的 TaskResult 从最终文本末尾的 JSON 块中提取，提取失败由 Daemon 兜底封装。
 */
import type {
  AdapterCapabilities,
  AdapterModelEffortOption,
  AdapterModelOption,
  AgentEvent,
  AgentRuntimeAdapter,
  ApprovalDecision,
  ProbeResult,
  TurnHandle,
  TurnSpec,
} from '@minkgo/core';

import { wrapInSandbox } from './agent-sandbox.ts';
import { agentEnv, EventQueue, onLines, runQuick, spawnAgent, type AgentProcess } from './process.ts';
import type { RawLog } from '../runtime/raw-log.ts';
import { extractTaskResult } from './task-result.ts';

export const AGY_CAPABILITIES: AdapterCapabilities = {
  streamEvents: true,
  resume: true,
  structuredOutput: false,
  midTurnInput: false,
  approvalCallback: true,
  mcp: true,
  sandbox: false,
};

const MAX_CONTINUATIONS = 3;
/**
 * MinkGo 专用的 agy 应用数据目录（`~/.gemini/<此名>`，2026-12-03）：会话、缓存与 agy 每次执行命令前重写的
 * bin/agentapi 都落在这里，不碰老板自己 agy 的 ~/.gemini/antigravity-cli（沙箱对后者整体禁写）。登录态不在此目录，实测不受影响。
 */
export const AGY_APP_DATA_DIR = 'minkgo-agent';
/**
 * 账号不可用（2026-12-03 实测：账号待验证时 session/prompt 只回一句“⚠ Verification Required”、end_turn、无用量）。
 * 只在“零用量”时据此判定，正常回复里提到登录等字样不受影响。
 */
const ACCOUNT_ERROR = /verification required|not eligible|verify your account|sign[ -]?in|log[ -]?in|authenticat|unauthori[sz]ed/i;
/** 上游拒绝请求（2026-12-03 实测：如 “⚠ INVALID_ARGUMENT (code 400): …”，end_turn、无用量）：只认零用量时以 ⚠ 开头的回复 */
const UPSTREAM_ERROR = /^\s*⚠/;
const CANCEL_GRACE_MS = 1000;

function continuationPrompt(reasons: readonly string[]): string {
  return `以下操作已被 MinkGo 安全策略拒绝：\n${reasons.map((r) => `- ${r}`).join('\n')}\n不要重试或换方式绕过这些操作。请用允许的方式继续完成原来的任务。`;
}

const RESULT_FOLLOW_UP =
  '请不要再调用任何工具。根据你目前的工作情况，只输出一个 TaskResult JSON 代码块：' +
  '{"status":"completed"|"needs_input"|"blocked","summary":"…","changed_files":[…],"verification_notes":"…","open_questions":[…]}';

interface RpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface PermissionOption {
  optionId: string;
  kind?: string;
}

interface AgyTurn {
  readonly proc: AgentProcess;
  readonly queue: EventQueue<AgentEvent>;
  /** approvalId → 答复回调 */
  readonly approvals: Map<string, (d: ApprovalDecision) => void>;
  sessionId: string | null;
  cancelled: boolean;
  /** 本次 session/prompt 期间被拒绝的操作说明（用于续跑提示） */
  denials: string[];
  /** session/prompt 流程结束（含失败）时兑现 */
  runDone: Promise<void>;
  send(msg: Omit<RpcMessage, 'jsonrpc'>): void;
}

/**
 * ACP 工具调用 → Claude 风格的工具名与参数（供 toToolCall / RiskPolicyEngine 使用）。
 * 实测 agy 的 MCP 工具名形如 `mcp_<服务器>_<工具>`，只对本轮注入的服务器名归一为 `mcp__<服务器>__<工具>`。
 */
export function normalizeAcpToolCall(
  toolCall: Record<string, unknown>,
  mcpServerNames: readonly string[] = [],
): { toolName: string; input: Record<string, unknown> } {
  const raw = (toolCall.rawInput ?? {}) as Record<string, unknown>;
  const name = typeof toolCall.name === 'string' ? toolCall.name : '';
  for (const server of mcpServerNames) {
    const prefix = `mcp_${server}_`;
    if (name.startsWith(prefix) && name.length > prefix.length) return { toolName: `mcp__${server}__${name.slice(prefix.length)}`, input: raw };
  }
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) if (typeof raw[k] === 'string') return raw[k];
    return undefined;
  };
  const locations = Array.isArray(toolCall.locations) ? (toolCall.locations as Array<{ path?: unknown }>) : [];
  const locPath = typeof locations[0]?.path === 'string' ? locations[0].path : undefined;
  const filePath = pick('Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'TargetFile', 'File') ?? locPath;
  const command = pick('CommandLine', 'command', 'Command', 'cmd');
  const title = typeof toolCall.title === 'string' ? toolCall.title : 'unknown';
  switch (toolCall.kind) {
    case 'read':
      return filePath ? { toolName: 'Read', input: { file_path: filePath, raw } } : { toolName: `agy:${title}`, input: { raw } };
    case 'search':
      return filePath ? { toolName: 'Grep', input: { path: filePath, raw } } : { toolName: `agy:${title}`, input: { raw } };
    case 'edit':
    case 'delete':
    case 'move':
      return filePath ? { toolName: 'Edit', input: { file_path: filePath, raw } } : { toolName: `agy:${title}`, input: { raw } };
    case 'execute':
      return command ? { toolName: 'Bash', input: { command, raw } } : { toolName: `agy:${title}`, input: { raw } };
    case 'fetch':
      return { toolName: 'WebFetch', input: { raw } };
    default:
      return { toolName: `agy:${title}`, input: { raw } };
  }
}

export interface AgyAdapterOptions {
  readonly bin?: string;
  /**
   * 是否加 `--sandbox`（agy 原生终端限制）；默认开启。
   * 实测：沙箱内无法写 Git 元数据，模型可能申请 `BypassSandbox`，该申请同样经 Daemon 风控判定。
   */
  readonly nativeSandbox?: boolean;
  /** 单个 RPC 请求（握手类）的超时，默认 60 秒；session/prompt 不受此限，由 Daemon 墙钟控制 */
  readonly rpcTimeoutMs?: number;
  /** 用 OS 沙箱包裹 agy 进程（null 表示不包裹）；启用时不再叠加 agy 原生 --sandbox（macOS 不允许嵌套沙箱） */
  readonly osSandbox?: { readonly protectDirs: readonly string[] } | null;
  /** 排错用：原始协议收发（含 MCP 凭据，严禁在生产中接到日志） */
  readonly debugRaw?: (direction: 'in' | 'out', line: string) => void;
  /** 原始事件日志（第 7 批）：每轮一个脱敏后的 JSONL 文件；不传则不记录 */
  readonly rawLog?: RawLog | null;
}

export class AgyAcpAdapter implements AgentRuntimeAdapter {
  readonly adapterType = 'agy';
  private readonly bin: string;
  private readonly nativeSandbox: boolean;
  private readonly rpcTimeoutMs: number;
  private readonly osSandbox: { readonly protectDirs: readonly string[] } | null;
  private readonly debugRaw: ((direction: 'in' | 'out', line: string) => void) | undefined;
  private readonly rawLog: RawLog | null;
  private readonly turns = new Map<string, AgyTurn>();
  private cachedModels: readonly AdapterModelOption[] | null = null;

  constructor(opts: AgyAdapterOptions = {}) {
    this.bin = opts.bin ?? 'agy';
    this.nativeSandbox = opts.nativeSandbox ?? true;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 60_000;
    this.debugRaw = opts.debugRaw;
    this.rawLog = opts.rawLog ?? null;
    this.osSandbox = opts.osSandbox ?? null;
  }

  private get capabilities(): AdapterCapabilities {
    return { ...AGY_CAPABILITIES, sandbox: this.osSandbox !== null };
  }

  private parseAgyModels(stdout: string): AdapterModelOption[] {
    const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
    const EFFORT_LABEL: Readonly<Record<string, string>> = {
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'Extra High',
      max: 'Max',
    };
    const grouped = new Map<string, { label: string; effortTitle: string; variants: AdapterModelEffortOption[]; rawIds: Set<string> }>();
    const standalone: AdapterModelOption[] = [];
    const seenIds = new Set<string>();

    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^fetching\b/i.test(line)) continue;
      const m = /^([A-Za-z0-9._:/-]+)\t+(.+)$/.exec(line);
      if (!m) continue;
      const id = m[1]!;
      const label = m[2]!.trim();
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      // 形式如 `Gemini 4 Neon (High)` / `Claude Opus 5.5 (Low)` / `Orchestrator (Neon)`
      const paren = /^(.+?)\s*\(([^()]+)\)$/.exec(label);
      if (paren) {
        const baseLabel = paren[1]!.trim();
        const rawVar = paren[2]!.trim();
        const lowVar = rawVar.toLowerCase();
        const isEffort = lowVar in EFFORT_LABEL || lowVar === 'extra high';
        const effId = lowVar === 'extra high' ? 'xhigh' : lowVar;
        const effLabel = EFFORT_LABEL[effId] ?? rawVar;
        const entry = grouped.get(baseLabel) ?? {
          label: baseLabel,
          effortTitle: isEffort ? 'Thinking effort（推理强度）' : '模式变体',
          variants: [],
          rawIds: new Set<string>(),
        };
        if (!entry.rawIds.has(id)) {
          entry.rawIds.add(id);
          entry.variants.push({ id: effId, label: effLabel, modelId: id });
        }
        grouped.set(baseLabel, entry);
      } else {
        standalone.push({ id, label });
      }
    }

    const out: AdapterModelOption[] = [];
    for (const g of grouped.values()) {
      const sorted = [...g.variants].sort((a, b) => {
        const ia = EFFORT_ORDER.indexOf(a.id);
        const ib = EFFORT_ORDER.indexOf(b.id);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return 0;
      });
      // 优先以原列表第一个作为该组默认强度（如 agy 输出顺序里 Gemini 4 Neon (High) 排第一）
      const preferred = g.variants[0] ?? sorted[0]!;
      out.push({
        id: preferred.modelId ?? preferred.id,
        label: g.label,
        efforts: sorted,
        defaultEffort: preferred.id,
        effortTitle: g.effortTitle,
      });
    }
    return [...out, ...standalone];
  }

  async listModels(refresh = false): Promise<readonly AdapterModelOption[]> {
    if (!refresh && this.cachedModels !== null) return this.cachedModels;
    const res = await runQuick(this.bin, ['models'], 30_000).catch(() => ({ ok: false, stdout: '' }));
    if (!res.ok) return this.cachedModels ?? [];
    this.cachedModels = this.parseAgyModels(res.stdout);
    return this.cachedModels;
  }

  async probe(): Promise<ProbeResult> {
    const version = await runQuick(this.bin, ['--version']).catch(() => ({ ok: false, stdout: '' }));
    if (!version.ok) return { installed: false, version: null, loggedIn: false, capabilities: this.capabilities };
    // `agy models` 需要已登录才能列出模型（输出不落日志）
    const models = await runQuick(this.bin, ['models'], 30_000).catch(() => ({ ok: false, stdout: '' }));
    const parsed = models.ok ? this.parseAgyModels(models.stdout) : [];
    if (models.ok) this.cachedModels = parsed;
    return { installed: true, version: version.stdout.trim().split(/\s+/).pop() ?? null, loggedIn: models.ok, capabilities: this.capabilities, models: parsed };
  }

  async startTurn(spec: TurnSpec): Promise<TurnHandle> {
    const queue = new EventQueue<AgentEvent>();
    const mcpNames = (spec.mcpServers ?? []).map((s) => s.name);
    const args = ['acp', '--stdio', '--app-data-dir', AGY_APP_DATA_DIR, ...(this.nativeSandbox && !this.osSandbox ? ['--sandbox'] : [])];
    const sbx = this.osSandbox
      ? wrapInSandbox(this.bin, args, { tool: 'agy', cwd: spec.cwd, readOnly: spec.mode === 'manager', protectDirs: this.osSandbox.protectDirs })
      : null;
    const raw = this.rawLog?.open(spec.turnId, (spec.mcpServers ?? []).map((m) => m.bearer)) ?? null;
    const proc = sbx
      ? spawnAgent(sbx.bin, sbx.args, { cwd: spec.cwd, env: agentEnv({ ...spec.env, TMPDIR: sbx.tmpDir }), raw })
      : spawnAgent(this.bin, args, { cwd: spec.cwd, env: agentEnv(spec.env), raw });
    const pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
    let nextId = 0;

    const turn: AgyTurn = {
      proc,
      queue,
      approvals: new Map(),
      sessionId: null,
      cancelled: false,
      denials: [],
      runDone: Promise.resolve(),
      send: (msg) => {
        if (!proc.child.stdin.writable) return;
        const line = JSON.stringify({ jsonrpc: '2.0', ...msg });
        this.debugRaw?.('out', line);
        raw?.write('out', line);
        proc.child.stdin.write(`${line}\n`);
      },
    };
    this.turns.set(spec.turnId, turn);

    const call = (method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = timeoutMs ? setTimeout(() => {
          pending.delete(id);
          reject(new Error(`ACP 请求 ${method} 超时`));
        }, timeoutMs) : null;
        pending.set(id, {
          resolve: (r) => {
            if (timer) clearTimeout(timer);
            resolve(r);
          },
          reject: (e) => {
            if (timer) clearTimeout(timer);
            reject(e);
          },
        });
        turn.send({ id, method, params });
      });

    let finalText = '';
    onLines(proc.child.stdout, (line) => {
      this.debugRaw?.('in', line);
      let msg: RpcMessage;
      try {
        msg = JSON.parse(line) as RpcMessage;
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(Number(msg.id));
        if (!p) return;
        pending.delete(Number(msg.id));
        if (msg.error) p.reject(new Error(`ACP 错误 ${msg.error.code}：${msg.error.message}`));
        else p.resolve(msg.result ?? {});
        return;
      }
      if (msg.method === 'session/update') {
        const update = (msg.params?.update ?? {}) as Record<string, unknown>;
        const ev = translateUpdate(update, mcpNames);
        if (ev?.type === 'text_delta') finalText += ev.text;
        if (ev) queue.push(ev);
        return;
      }
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        const requestId = msg.id;
        const params = msg.params ?? {};
        const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
        const options = (Array.isArray(params.options) ? params.options : []) as PermissionOption[];
        const approvalId = `${String(toolCall.toolCallId ?? 'perm')}:${String(requestId)}`;
        const reply = (d: ApprovalDecision): void => {
          if (d.behavior === 'deny') turn.denials.push(`${String(toolCall.title ?? toolCall.name ?? '工具调用')}：${d.message}`);
          const want = d.behavior === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
          const opt = want.map((k) => options.find((o) => o.kind === k)).find(Boolean);
          turn.send({ id: requestId, result: opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } } });
        };
        if (turn.cancelled) return reply({ behavior: 'deny', message: '轮次已取消' });
        turn.approvals.set(approvalId, reply);
        const { toolName, input } = normalizeAcpToolCall(toolCall, mcpNames);
        queue.push({ type: 'approval_required', request: { approvalId, toolName, input } });
        return;
      }
      if (msg.id !== undefined && msg.method !== undefined) {
        // 不支持的客户端能力（fs / terminal 等）：明确拒绝，避免 Agent 一直等待
        turn.send({ id: msg.id, error: { code: -32601, message: `MinkGo 不支持 ${msg.method}` } });
      }
    });

    const finish = (ev: AgentEvent): void => {
      if (queue.isClosed) return;
      queue.push(ev);
      queue.close();
    };

    void proc.exited.then(({ code, signal }) => {
      for (const p of pending.values()) p.reject(new Error('agy 进程已退出'));
      pending.clear();
      for (const reply of turn.approvals.values()) reply({ behavior: 'deny', message: '轮次已结束' });
      turn.approvals.clear();
      finish({
        type: 'failed',
        error: turn.cancelled ? '轮次已取消' : `agy 进程退出（code=${code ?? 'null'}，signal=${signal ?? 'null'}）：${proc.stderrTail().slice(-500)}`,
      });
      this.turns.delete(spec.turnId);
      sbx?.dispose();
    });

    const run = async (): Promise<void> => {
      const t = this.rpcTimeoutMs;
      await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, t);
      const mcpServers = (spec.mcpServers ?? []).map((s) => ({
        type: 'http',
        name: s.name,
        url: s.url,
        headers: [{ name: 'Authorization', value: `Bearer ${s.bearer}` }],
      }));
      let sessionId: string;
      if (spec.sessionId) {
        await call('session/resume', { sessionId: spec.sessionId, cwd: spec.cwd, mcpServers }, t);
        sessionId = spec.sessionId;
      } else {
        const r = await call('session/new', { cwd: spec.cwd, mcpServers }, t);
        if (typeof r.sessionId !== 'string') throw new Error('ACP session/new 未返回 sessionId');
        sessionId = r.sessionId;
      }
      turn.sessionId = sessionId;
      queue.push({ type: 'session_started', sessionId });
      if (spec.model) await call('session/set_model', { sessionId, modelId: spec.model }, t);
      let lastTokens = 0;
      const prompt = async (text: string): Promise<string> => {
        const r = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, null);
        const u = (r.usage ?? {}) as Record<string, unknown>;
        const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
        const usage = {
          type: 'usage' as const,
          inputTokens: num(u.inputTokens) + num(u.cachedReadTokens) + num(u.cachedWriteTokens),
          outputTokens: num(u.outputTokens) + num(u.thoughtTokens),
        };
        lastTokens = usage.inputTokens + usage.outputTokens;
        queue.push(usage);
        return String(r.stopReason ?? '');
      };
      let stop = await prompt(spec.prompt);
      // 账号不可用 / 上游拒绝请求时 agy 照样 end_turn：按失败上报（计入熔断），不续跑、不追问，不当成员工交卷
      if (stop === 'end_turn' && lastTokens === 0 && (ACCOUNT_ERROR.test(finalText) || UPSTREAM_ERROR.test(finalText))) {
        const text = finalText.trim().slice(0, 300);
        finish({
          type: 'failed',
          error: ACCOUNT_ERROR.test(finalText) ? `agy 账号不可用，请老板在终端运行 agy 按提示完成验证：${text}` : `agy 上游报错（未实际调用模型）：${text}`,
        });
        return;
      }
      // 实测：agy 在工具调用被拒绝后会直接结束本轮。把拒绝原因告诉它并续跑（每轮最多 MAX_CONTINUATIONS 次，防止循环）
      for (let n = 0; n < MAX_CONTINUATIONS && stop === 'end_turn' && turn.denials.length && !turn.cancelled; n++) {
        const reasons = turn.denials.splice(0);
        stop = await prompt(continuationPrompt(reasons));
      }
      let result = spec.mode === 'employee' && stop === 'end_turn' ? extractTaskResult(finalText) : null;
      // 实测：工具调用被拒绝后 agy 可能直接结束本轮、不交 TaskResult —— 追问一次（仅一次，防止循环）
      if (spec.mode === 'employee' && stop === 'end_turn' && !result && !turn.cancelled) {
        finalText = '';
        stop = await prompt(RESULT_FOLLOW_UP);
        result = stop === 'end_turn' ? extractTaskResult(finalText) : null;
      }
      if (stop === 'end_turn') {
        finish({ type: 'completed', result, finalText });
      } else {
        finish({ type: 'failed', error: turn.cancelled || stop === 'cancelled' ? '轮次已取消' : `agy 轮次异常结束（stopReason=${stop}）` });
      }
    };

    turn.runDone = run()
      .catch((e: unknown) => finish({ type: 'failed', error: turn.cancelled ? '轮次已取消' : String(e instanceof Error ? e.message : e) }))
      .finally(() => void proc.kill());

    return { turnId: spec.turnId, events: queue };
  }

  async respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
    for (const t of this.turns.values()) {
      const reply = t.approvals.get(approvalId);
      if (reply) {
        t.approvals.delete(approvalId);
        reply(decision);
        return;
      }
    }
  }

  async cancel(turnId: string): Promise<void> {
    const t = this.turns.get(turnId);
    if (!t) return;
    t.cancelled = true;
    for (const reply of t.approvals.values()) reply({ behavior: 'deny', message: '轮次已取消' });
    t.approvals.clear();
    if (t.sessionId) {
      // 先按协议取消，给 agy 最多 1 秒收尾（保存会话，便于之后续接），再回收进程组
      t.send({ method: 'session/cancel', params: { sessionId: t.sessionId } });
      await Promise.race([t.runDone, new Promise((r) => setTimeout(r, CANCEL_GRACE_MS))]);
    }
    await t.proc.kill();
  }

  async close(): Promise<void> {
    await Promise.all([...this.turns.keys()].map((id) => this.cancel(id)));
  }
}

function translateUpdate(update: Record<string, unknown>, mcpNames: readonly string[]): AgentEvent | null {
  const content = (update.content ?? {}) as { type?: unknown; text?: unknown };
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return typeof content.text === 'string' ? { type: 'text_delta', text: content.text } : null;
    case 'agent_thought_chunk':
      return typeof content.text === 'string' ? { type: 'thinking', text: content.text } : null;
    case 'tool_call': {
      const { toolName, input } = normalizeAcpToolCall(update, mcpNames);
      return { type: 'tool_call', toolName, input };
    }
    // usage_update 只是上下文窗口占用（used / size），真实用量在 session/prompt 的返回里
    default:
      return null;
  }
}
