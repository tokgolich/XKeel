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
} from '@xkeel/core';

import { isOsSandboxConfiguredAndAvailable, resolveTurnSandboxPlan, wrapInSandbox, type OsSandboxConfig } from './agent-sandbox.ts';
import { agentEnv, chatEnv, EventQueue, onLines, runQuick, spawnAgent, type AgentProcess } from './process.ts';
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
 * XKeel 专用的 agy 应用数据目录（`~/.gemini/<此名>`，2026-12-03）：会话、缓存与 agy 每次执行命令前重写的
 * bin/agentapi 都落在这里，不碰老板自己 agy 的 ~/.gemini/antigravity-cli（沙箱对后者整体禁写）。登录态不在此目录，实测不受影响。
 */
export const AGY_APP_DATA_DIR = 'xkeel-agent';
/**
 * 账号不可用（2026-12-03 实测：账号待验证时 session/prompt 只回一句“⚠ Verification Required”、end_turn、无用量）。
 * 只在“零用量”时据此判定，正常回复里提到登录等字样不受影响。
 */
const ACCOUNT_ERROR = /verification required|not eligible|verify your account|sign[ -]?in|log[ -]?in|authenticat|unauthori[sz]ed/i;
/** 上游拒绝请求（2026-12-03 实测：如 “⚠ INVALID_ARGUMENT (code 400): …”，end_turn、无用量）：只认零用量时以 ⚠ 开头的回复 */
const UPSTREAM_ERROR = /^\s*⚠/;
const CANCEL_GRACE_MS = 1000;
const CLOSED_PIPE_ERROR_CODES = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ECONNRESET',
  'EOF',
]);

function isClosedPipeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && CLOSED_PIPE_ERROR_CODES.has(code);
}

/**
 * 强账单 / 消费上限类致命错误信号（AC-9.1 / AC-9.2）：
 * 严格限定为明确账单/余额/消费上限/账号停用信号，绝不匹配宽泛的单独 `billing`（避免误杀 Gemini 429
 * "You exceeded your current quota, please check your plan and billing details" 真实限流报文）。
 */
const STRONG_BILLING_FATAL_RE =
  /\b(?:payment[ _-]?required|insufficient[ _-]?(?:credits?|funds?|balance)|out[ _-]+of[ _-]+credits?|no[ _-]+credits?[ _-]+remaining|credits?[ _-]+exhausted|credit[ _-]+balance[ _-]+is[ _-]+too[ _-]+low|spend(?:ing)?[ _-]?limit|budget[ _-]?exceeded|billing[ _-]?hard[ _-]?limit|billing[ _-]?account(?:[ _-]?is)?[ _-]?(?:disabled|delinquent|suspended|closed|inactive|not[ _-]?found|required)|billing[ _-]+(?:disabled|suspended|delinquent|not[ _-]+enabled)|enable[ _-]+billing|account[ _-]?(?:suspended|disabled|deactivated|banned|terminated)|subscription[ _-]?(?:expired|inactive|cancell?ed|required))\b|(?:http|status|code|error)\s*[:=]?\s*402\b|消费上限|余额不足|欠费|账号已停用|账单停用/i;

const INSUFFICIENT_QUOTA_RE = /\binsufficient[ _-]?quota\b/i;

/** 瞬时限流信号（仅在未命中强账单致命错误时启用） */
const RATE_LIMIT_RE =
  /(?:^|[\s(:=\[/])429(?=$|[\s):,\]/])|\b(?:resource_exhausted|rate[ _-]?limit(?:ed|ing|s)?|too[ _-]?many[ _-]?requests|quota[ _-]?exceeded|exceeded\s+(?:your\s+)?(?:current\s+)?quota|retry[ _-]?after|throttl(?:ed|ing)|capacity[ _-]?exhausted)\b|请求过于频繁|频率超限|触发限流|限流/i;

/** 仅匹配明确的结构化错误/限流 JSON-RPC 通知方法名，排除普通状态更新 */
const ERROR_NOTIFICATION_METHOD_RE =
  /^(?:error|rate_limit|quota_exceeded|session\/(?:error|rate_limit|quota_exceeded)|notifications?\/(?:error|rate_limit|quota_exceeded))$/i;

export type AgyErrorKind = 'billing_fatal' | 'rate_limited' | 'other';

export interface AgyErrorClassification {
  readonly kind: AgyErrorKind;
  readonly retryAfterMs: number | null;
  readonly summary: string;
}

const EN_DURATION_UNIT = '(?:milliseconds?|ms|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-zA-Z])';
const CN_DURATION_UNIT = '(?:小时|分钟|分|秒)';
const DURATION_UNIT_PART = `(?:${EN_DURATION_UNIT}|${CN_DURATION_UNIT})`;
const DURATION_TOKEN_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${DURATION_UNIT_PART})`, 'gi');

function parseDurationExpressionMs(expr: string): number | null {
  let totalMs = 0;
  let matched = false;
  for (const m of expr.matchAll(DURATION_TOKEN_RE)) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) continue;
    const unit = (m[2] ?? '').toLowerCase();
    matched = true;
    if (unit === 'ms' || unit.startsWith('millisecond')) totalMs += val;
    else if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour') || unit === '小时') totalMs += val * 3_600_000;
    else if (unit === 'm' || unit.startsWith('min') || unit === '分钟' || unit === '分') totalMs += val * 60_000;
    else totalMs += val * 1_000;
  }
  return matched && totalMs > 0 ? Math.round(totalMs) : null;
}

function parseTimestampOrDuration(raw: unknown, nowMs: number, numericUnit: 'ms' | 's' | 'timestamp'): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (numericUnit === 'ms') return raw > 0 ? Math.round(raw) : null;
    if (numericUnit === 's') return raw > 0 ? Math.round(raw * 1000) : null;
    const tsMs = raw > 1e12 ? raw : raw * 1000;
    const delta = tsMs - nowMs;
    return delta > 0 ? Math.round(delta) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseTimestampOrDuration(Number(trimmed), nowMs, numericUnit);
    }
    const dur = parseDurationExpressionMs(trimmed);
    if (dur !== null) return dur;
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > nowMs) return Math.round(parsed - nowMs);
  }
  return null;
}

function extractRetryAfterFromData(data: unknown, nowMs: number, depth = 0): number | null {
  if (!data || typeof data !== 'object' || depth > 4) return null;
  if (Array.isArray(data)) {
    for (const item of data) {
      const hit = extractRetryAfterFromData(item, nowMs, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  }
  const obj = data as Record<string, unknown>;
  for (const key of ['retryAfterMs', 'retry_after_ms']) {
    const ms = parseTimestampOrDuration(obj[key], nowMs, 'ms');
    if (ms !== null) return ms;
  }
  for (const key of ['retryAfterSec', 'retry_after_sec', 'retryAfterSeconds', 'retry_after_seconds', 'retryAfter', 'retry_after', 'retryDelay', 'retry_delay']) {
    const ms = parseTimestampOrDuration(obj[key], nowMs, 's');
    if (ms !== null) return ms;
  }
  for (const key of ['resetsAt', 'resetAt', 'resets_at', 'reset_at']) {
    const ms = parseTimestampOrDuration(obj[key], nowMs, 'timestamp');
    if (ms !== null) return ms;
  }
  for (const nested of [obj.error, obj.rate_limit_info, obj.rateLimitInfo, obj.details, obj.metadata, obj.data]) {
    const hit = extractRetryAfterFromData(nested, nowMs, depth + 1);
    if (hit !== null) return hit;
  }
  return null;
}

const CONTEXT_DURATION_RE = new RegExp(
  `(?:retry[\\s_-]*after|try\\s+again\\s+in|retry\\s+in|wait(?:\\s+for)?|reset[s]?\\s+in|available\\s+in|backoff\\s*(?:of)?|请(?:在|于)?)\\s*[:=]?\\s*((?:\\d+(?:\\.\\d+)?\\s*${DURATION_UNIT_PART}\\s*)+)`,
  'i',
);
const RETRY_AFTER_HEADER_SEC_RE = /retry[\s_-]*after\s*[:=]\s*(\d+(?:\.\d+)?)(?=$|[\s,;)\r\n])/i;
const RETRY_DELAY_FIELD_RE = /"?retry[_-]?delay"?\s*[:=]\s*"?(\d+(?:\.\d+)?\s*(?:ms|s|m|h)(?![a-zA-Z]))"?/i;
const RETRY_DATE_RE =
  /(?:retry[\s_-]*after|reset[s]?\s+at|available\s+at)\s*[:=]?\s*([A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i;

/** 从结构化错误数据或报错文本中解析重试等待时间（毫秒）；无法解析时返回 null */
export function parseRetryAfterMs(text: string, data?: unknown, nowMs = Date.now()): number | null {
  const fromData = extractRetryAfterFromData(data, nowMs);
  if (fromData !== null) return fromData;
  if (!text) return null;

  const dateMatch = RETRY_DATE_RE.exec(text);
  if (dateMatch?.[1]) {
    const parsed = Date.parse(dateMatch[1]);
    if (Number.isFinite(parsed) && parsed > nowMs) return Math.round(parsed - nowMs);
  }
  const ctxMatch = CONTEXT_DURATION_RE.exec(text);
  if (ctxMatch?.[1]) {
    const ms = parseDurationExpressionMs(ctxMatch[1]);
    if (ms !== null) return ms;
  }
  const delayMatch = RETRY_DELAY_FIELD_RE.exec(text);
  if (delayMatch?.[1]) {
    const ms = parseDurationExpressionMs(delayMatch[1]);
    if (ms !== null) return ms;
  }
  const secMatch = RETRY_AFTER_HEADER_SEC_RE.exec(text);
  if (secMatch?.[1]) {
    const sec = Number(secMatch[1]);
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  }
  return null;
}

/** 判定错误是否属于强账单 / 消费上限类致命错误（绝不可自动重试） */
export function isBillingFatalError(text: string, code?: number, data?: unknown): boolean {
  if (code === 402) return true;
  if (STRONG_BILLING_FATAL_RE.test(text)) return true;
  if (INSUFFICIENT_QUOTA_RE.test(text) && parseRetryAfterMs(text, data) === null && !/\bresource_exhausted\b/i.test(text)) {
    return true;
  }
  return false;
}

/**
 * 统一对 agy 的结构化 RPC 错误、结构化通知、stderr 或零用量简短错误正文做分类：
 * 1. 先判定明确强账单/消费上限致命错误（如 402 / payment required / insufficient credits / spend limit / account suspended / 无 retryDelay 的 insufficient_quota）；
 * 2. 当错误码为 429 或 gRPC 8、含 RESOURCE_EXHAUSTED、带 retryDelay/retryAfter 或命中限流模式时，判为 rate_limited 并返回 retryAfterMs；
 * 3. 其余按普通错误返回。
 */
export function classifyAgyError(
  text: string,
  opts: { readonly code?: number; readonly data?: unknown; readonly nowMs?: number } = {},
): AgyErrorClassification {
  const summary = text.trim().replace(/\s+/g, ' ').slice(0, 300);
  const dataText =
    opts.data !== undefined
      ? (() => {
          try {
            return typeof opts.data === 'string' ? opts.data : JSON.stringify(opts.data);
          } catch {
            return '';
          }
        })()
      : '';
  const combined = dataText ? `${text}\n${dataText}` : text;
  const retryAfterMs = parseRetryAfterMs(combined, opts.data, opts.nowMs);

  if (opts.code === 402 || STRONG_BILLING_FATAL_RE.test(combined)) {
    return { kind: 'billing_fatal', retryAfterMs: null, summary };
  }
  if (INSUFFICIENT_QUOTA_RE.test(combined) && retryAfterMs === null && !/\bresource_exhausted\b/i.test(combined)) {
    return { kind: 'billing_fatal', retryAfterMs: null, summary };
  }
  if (opts.code === 429 || opts.code === 8 || retryAfterMs !== null || RATE_LIMIT_RE.test(combined)) {
    return { kind: 'rate_limited', retryAfterMs, summary };
  }
  return { kind: 'other', retryAfterMs: null, summary };
}

class AcpRpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(`ACP 错误 ${code}：${message}`);
    this.name = 'AcpRpcError';
    this.code = code;
    this.data = data;
  }
}

function continuationPrompt(reasons: readonly string[]): string {
  return `以下操作已被 XKeel 安全策略拒绝：\n${reasons.map((r) => `- ${r}`).join('\n')}\n不要重试或换方式绕过这些操作。请用允许的方式继续完成原来的任务。`;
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
  error?: { code: number; message: string; data?: unknown };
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
 * MCP 工具只对本轮注入的服务器名归一为 `mcp__<服务器>__<工具>`：旧版 agy 的 name 形如 `mcp_<服务器>_<工具>`；
 * 1.6.4 实测改为标题 `MCP Tool <工具>`，服务器、工具和参数在 rawInput 的 ServerName / ToolName / Arguments 里。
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
  if (typeof raw.ToolName === 'string' && raw.ToolName && title === `MCP Tool ${raw.ToolName}` && mcpServerNames.includes(raw.ServerName as string) && !filePath && !command) {
    return { toolName: `mcp__${String(raw.ServerName)}__${raw.ToolName}`, input: (raw.Arguments ?? {}) as Record<string, unknown> };
  }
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
  readonly osSandbox?: OsSandboxConfig | null;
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
  private readonly osSandbox: OsSandboxConfig | null;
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
    return { ...AGY_CAPABILITIES, sandbox: isOsSandboxConfiguredAndAvailable(this.osSandbox) };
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
    const sbxPlan = resolveTurnSandboxPlan({ tool: 'agy', spec, osSandbox: this.osSandbox, supportsMultiMode: true });
    const queue = new EventQueue<AgentEvent>();
    const mcpNames = (spec.mcpServers ?? []).map((s) => s.name);
    // 外层 Seatbelt 开或 unsandboxed 档均不传 --sandbox（防嵌套 / 释放沙箱），但全档保留 session/request_permission
    const useNativeSandbox = this.nativeSandbox && !sbxPlan.useOsSandbox && sbxPlan.effectiveMode !== 'unsandboxed';
    const chat = spec.mode === 'chat';
    // 对话用用户自己的数据目录（规则、MCP、权限设置）；其余模式用 XKeel 专用目录
    const args = chat
      ? ['acp', '--stdio', ...(spec.chatPermission === 'full' ? ['--dangerously-skip-permissions'] : [])]
      : ['acp', '--stdio', '--app-data-dir', AGY_APP_DATA_DIR, ...(useNativeSandbox ? ['--sandbox'] : [])];
    const sbx =
      sbxPlan.useOsSandbox && sbxPlan.sandboxConfig
        ? wrapInSandbox(this.bin, args, {
            tool: 'agy',
            cwd: spec.cwd,
            readOnly: sbxPlan.readOnly,
            protectDirs: sbxPlan.sandboxConfig.protectDirs,
            ...(sbxPlan.sandboxConfig.dataDir ? { dataDir: sbxPlan.sandboxConfig.dataDir } : {}),
            ...(sbxPlan.projectCacheDir ? { projectCacheDir: sbxPlan.projectCacheDir } : {}),
            ...(sbxPlan.extraReadPaths ? { extraReadPaths: sbxPlan.extraReadPaths } : {}),
            ...(sbxPlan.extraWritePaths ? { extraWritePaths: sbxPlan.extraWritePaths } : {}),
          })
        : null;
    const raw = spec.recordRawLog === true ? (this.rawLog?.open(spec.turnId, (spec.mcpServers ?? []).map((m) => m.bearer)) ?? null) : null;
    const env = chat ? chatEnv(spec.env) : agentEnv({ ...spec.env, ...sbxPlan.cacheEnv, ...(sbx ? { TMPDIR: sbx.tmpDir } : {}) });
    const proc = sbx ? spawnAgent(sbx.bin, sbx.args, { cwd: spec.cwd, env, raw }) : spawnAgent(this.bin, args, { cwd: spec.cwd, env, raw });
    const logUnexpectedStdinError = (err: unknown): void => {
      this.debugRaw?.('out', `[stdin-error] ${err instanceof Error ? err.message : String(err)}`);
    };
    proc.child.stdin.on('error', (err: unknown) => {
      if (!isClosedPipeError(err)) {
        logUnexpectedStdinError(err);
      }
    });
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
        const stdin = proc.child.stdin;
        if (
          stdin.destroyed ||
          stdin.writableEnded ||
          !stdin.writable ||
          proc.child.exitCode !== null ||
          proc.child.signalCode !== null ||
          proc.child.killed
        ) {
          return;
        }
        const line = JSON.stringify({ jsonrpc: '2.0', ...msg });
        this.debugRaw?.('out', line);
        raw?.write('out', line);
        try {
          stdin.write(`${line}\n`, (err) => {
            if (err && !isClosedPipeError(err)) {
              logUnexpectedStdinError(err);
            }
          });
        } catch (err: unknown) {
          if (!isClosedPipeError(err)) throw err;
        }
      },
    };
    this.turns.set(spec.turnId, turn);

    const finish = (ev: AgentEvent): void => {
      if (queue.isClosed) return;
      queue.push(ev);
      queue.close();
    };

    let rateLimitEmitted = false;
    /** 中途收到的结构化限流/账单通知仅先暂存，避免 ACP 内部自动重试成功后被误判死或丢弃产出 */
    let pendingRateLimit: { readonly retryAfterMs: number | null; readonly summary: string } | null = null;
    let pendingBillingFatal: string | null = null;
    const emitRateLimited = (retryAfterMs: number | null): void => {
      if (rateLimitEmitted || queue.isClosed || turn.cancelled) return;
      rateLimitEmitted = true;
      queue.push({ type: 'rate_limited', retryAfterMs });
    };

    const inspectPayloadForError = (payload: Record<string, unknown>): void => {
      const errObj = payload.error && typeof payload.error === 'object' ? (payload.error as Record<string, unknown>) : null;
      const code = typeof errObj?.code === 'number' ? errObj.code : typeof payload.code === 'number' ? payload.code : undefined;
      const msgText = [
        typeof errObj?.message === 'string' ? errObj.message : '',
        typeof payload.message === 'string' ? payload.message : '',
        typeof payload.reason === 'string' ? payload.reason : '',
        typeof payload.status === 'string' ? payload.status : '',
      ]
        .filter(Boolean)
        .join(' ');
      const cls = classifyAgyError(msgText || JSON.stringify(payload), { ...(code !== undefined ? { code } : {}), data: payload });
      if (cls.kind === 'billing_fatal') {
        pendingBillingFatal = cls.summary;
      } else if (cls.kind === 'rate_limited') {
        pendingRateLimit = { retryAfterMs: cls.retryAfterMs, summary: cls.summary };
      }
    };

    const call = (method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = timeoutMs
          ? setTimeout(() => {
              pending.delete(id);
              reject(new Error(`ACP 请求 ${method} 超时`));
            }, timeoutMs)
          : null;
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
    let promptText = '';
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
        if (msg.error) p.reject(new AcpRpcError(msg.error.code, msg.error.message, msg.error.data));
        else p.resolve(msg.result ?? {});
        return;
      }
      if (msg.method === 'session/update') {
        const update = (msg.params?.update ?? {}) as Record<string, unknown>;
        if (update.sessionUpdate === 'error' || update.sessionUpdate === 'rate_limit' || update.sessionUpdate === 'quota_exceeded' || update.error !== undefined) {
          inspectPayloadForError(update);
        }
        const ev = translateUpdate(update, mcpNames);
        if (ev?.type === 'text_delta') {
          finalText += ev.text;
          promptText += ev.text;
        }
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
          const want = d.behavior === 'allow' ? (d.scope === 'session' ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always']) : ['reject_once', 'reject_always'];
          const opt = want.map((k) => options.find((o) => o.kind === k)).find(Boolean);
          turn.send({ id: requestId, result: opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } } });
        };
        if (turn.cancelled) return reply({ behavior: 'deny', message: '轮次已取消' });
        turn.approvals.set(approvalId, reply);
        const { toolName, input } = normalizeAcpToolCall(toolCall, mcpNames);
        // 用户在场的对话：XKeel 自己的工具不打扰用户；全部允许时工具若仍来问，直接放行
        if (chat && (spec.chatPermission === 'full' || mcpNames.some((n) => toolName.startsWith(`mcp__${n}__`)))) {
          turn.approvals.delete(approvalId);
          return reply({ behavior: 'allow' });
        }
        const canAllowSession = chat && options.some((o) => o.kind === 'allow_always');
        queue.push({ type: 'approval_required', request: { approvalId, toolName, input, ...(canAllowSession ? { canAllowSession } : {}) } });
        return;
      }
      if (msg.id === undefined && msg.method !== undefined) {
        // 仅拦截明确结构化错误/限流通知方法名，排除普通状态更新通知
        if (ERROR_NOTIFICATION_METHOD_RE.test(msg.method) && msg.params) {
          inspectPayloadForError(msg.params);
        }
        return;
      }
      if (msg.id !== undefined && msg.method !== undefined) {
        // 不支持的客户端能力（fs / terminal 等）：明确拒绝，避免 Agent 一直等待
        turn.send({ id: msg.id, error: { code: -32601, message: `XKeel 不支持 ${msg.method}` } });
      }
    });

    void proc.exited.then(({ code, signal }) => {
      for (const p of pending.values()) p.reject(new Error('agy 进程已退出'));
      pending.clear();
      for (const reply of turn.approvals.values()) reply({ behavior: 'deny', message: '轮次已结束' });
      turn.approvals.clear();
      if (!queue.isClosed) {
        if (turn.cancelled) {
          finish({ type: 'failed', error: '轮次已取消' });
        } else {
          const stderr = proc.stderrTail();
          const cls = classifyAgyError(stderr);
          if (cls.kind === 'billing_fatal') {
            finish({ type: 'failed', error: `[billing_fatal] agy 账单/消费上限致命错误（不可自动重试）：${cls.summary}` });
          } else if (pendingBillingFatal) {
            finish({ type: 'failed', error: `[billing_fatal] agy 账单/消费上限致命错误（不可自动重试）：${pendingBillingFatal}` });
          } else if (cls.kind === 'rate_limited') {
            emitRateLimited(cls.retryAfterMs);
            finish({ type: 'failed', error: `agy 触发限流（code=${code ?? 'null'}）：${cls.summary}` });
          } else if (pendingRateLimit) {
            emitRateLimited(pendingRateLimit.retryAfterMs);
            finish({ type: 'failed', error: `agy 触发限流（code=${code ?? 'null'}）：${pendingRateLimit.summary}` });
          } else {
            finish({
              type: 'failed',
              error: `agy 进程退出（code=${code ?? 'null'}，signal=${signal ?? 'null'}）：${stderr.slice(-500)}`,
            });
          }
        }
      }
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
      let lastPromptResult: Record<string, unknown> = {};
      const prompt = async (text: string): Promise<string> => {
        promptText = '';
        const r = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, null);
        lastPromptResult = r;
        const u = (r.usage ?? {}) as Record<string, unknown>;
        const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
        const optNum = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
        const cacheReadTokens = optNum(u.cachedReadTokens);
        const cacheWriteTokens = optNum(u.cachedWriteTokens);
        const thoughtTokens = optNum(u.thoughtTokens);
        const usage = {
          type: 'usage' as const,
          inputTokens: num(u.inputTokens) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
          outputTokens: num(u.outputTokens) + (thoughtTokens ?? 0),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
        };
        lastTokens = usage.inputTokens + usage.outputTokens;
        queue.push(usage);
        return String(r.stopReason ?? '');
      };
      const checkPromptFatalOrRateLimit = (stopReason: string): boolean => {
        // 1. 优先检查 session/prompt 响应自带的结构化 error 字段（绝不扫描模型正文）
        if (lastPromptResult.error !== undefined) {
          const errRaw =
            typeof lastPromptResult.error === 'string' ? lastPromptResult.error : JSON.stringify(lastPromptResult.error);
          const errCode =
            typeof lastPromptResult.error === 'object' && lastPromptResult.error !== null && typeof (lastPromptResult.error as { code?: unknown }).code === 'number'
              ? ((lastPromptResult.error as { code: number }).code)
              : undefined;
          const cls = classifyAgyError(errRaw, { ...(errCode !== undefined ? { code: errCode } : {}), data: lastPromptResult.error });
          if (cls.kind === 'billing_fatal') {
            finish({ type: 'failed', error: `[billing_fatal] agy 账单/消费上限致命错误（不可自动重试）：${cls.summary}` });
            return true;
          }
          if (cls.kind === 'rate_limited') {
            emitRateLimited(cls.retryAfterMs);
            finish({ type: 'failed', error: `agy 触发限流：${cls.summary}` });
            return true;
          }
        }

        // 2. 明确的限流 stopReason：消费暂存通知或结构化响应的 retryAfterMs
        if (stopReason === 'rate_limited' || stopReason === 'quota_exceeded') {
          const retryMs = pendingRateLimit?.retryAfterMs ?? parseRetryAfterMs('', lastPromptResult);
          emitRateLimited(retryMs);
          finish({ type: 'failed', error: `agy 触发限流：${pendingRateLimit?.summary ?? `stopReason=${stopReason}`}` });
          return true;
        }

        // 3. 正常有真实 token 产出：
        //    - end_turn 说明中途即便有过限流通知，ACP 内部也已重试成功 → 清空暂存通知，绝不丢弃产出；
        //    - max_tokens / max_turn_requests 等截断带真实代码正文 → 严禁扫描 promptText（防止把员工写的账单/429 代码误判为报错）
        if (lastTokens > 0) {
          if (stopReason === 'end_turn') {
            pendingRateLimit = null;
            pendingBillingFatal = null;
          }
          return false;
        }

        // 4. 零 token 产出时：先消费中途收到的结构化错误/限流通知
        if (pendingBillingFatal) {
          finish({ type: 'failed', error: `[billing_fatal] agy 账单/消费上限致命错误（不可自动重试）：${pendingBillingFatal}` });
          return true;
        }
        if (pendingRateLimit) {
          emitRateLimited(pendingRateLimit.retryAfterMs);
          finish({ type: 'failed', error: `agy 触发限流：${pendingRateLimit.summary}` });
          return true;
        }

        // 5. 仅在 end_turn + 零 token 产出 + 无合法 TaskResult 时，兜底扫描简短错误正文与 stderr
        const trimmed = promptText.trim();
        if (stopReason === 'end_turn' && trimmed.length > 0 && trimmed.length <= 1000 && extractTaskResult(trimmed) === null) {
          const candidateText = [trimmed, proc.stderrTail()].filter(Boolean).join('\n');
          const cls = classifyAgyError(candidateText, { data: lastPromptResult });
          if (cls.kind === 'billing_fatal') {
            finish({ type: 'failed', error: `[billing_fatal] agy 账单/消费上限致命错误（不可自动重试）：${cls.summary}` });
            return true;
          }
          if (cls.kind === 'rate_limited') {
            emitRateLimited(cls.retryAfterMs);
            finish({ type: 'failed', error: `agy 触发限流：${cls.summary}` });
            return true;
          }
        } else if (stopReason !== 'end_turn') {
          // 非 end_turn 且零产出时只查 stderr（结构化通道），不扫描 promptText
          const stderr = proc.stderrTail();
          if (stderr) {
            const cls = classifyAgyError(stderr, { data: lastPromptResult });
            if (cls.kind === 'billing_fatal') {
              finish({ type: 'failed', error: `[billing_fatal] agy 账单/消费上限致命错误（不可自动重试）：${cls.summary}` });
              return true;
            }
            if (cls.kind === 'rate_limited') {
              emitRateLimited(cls.retryAfterMs);
              finish({ type: 'failed', error: `agy 触发限流：${cls.summary}` });
              return true;
            }
          }
        }
        return false;
      };
      let stop = await prompt(spec.prompt);
      if (checkPromptFatalOrRateLimit(stop)) return;
      // 账号不可用 / 上游拒绝请求时 agy 照样 end_turn：按失败上报（计入熔断），不续跑、不追问，不当成员工交卷
      if (stop === 'end_turn' && lastTokens === 0 && (ACCOUNT_ERROR.test(finalText) || UPSTREAM_ERROR.test(finalText))) {
        const text = finalText.trim().slice(0, 300);
        finish({
          type: 'failed',
          error: ACCOUNT_ERROR.test(finalText) ? `agy 账号不可用，请在终端运行 agy 按提示完成验证：${text}` : `agy 上游报错（未实际调用模型）：${text}`,
        });
        return;
      }
      // 实测：agy 在工具调用被拒绝后会直接结束本轮。把拒绝原因告诉它并续跑（每轮最多 MAX_CONTINUATIONS 次，防止循环）
      for (let n = 0; !chat && n < MAX_CONTINUATIONS && stop === 'end_turn' && turn.denials.length && !turn.cancelled; n++) {
        const reasons = turn.denials.splice(0);
        stop = await prompt(continuationPrompt(reasons));
        if (checkPromptFatalOrRateLimit(stop)) return;
      }
      let result = spec.mode === 'employee' && stop === 'end_turn' ? extractTaskResult(finalText) : null;
      // 实测：工具调用被拒绝后 agy 可能直接结束本轮、不交 TaskResult —— 追问一次（仅一次，防止循环）
      if (spec.mode === 'employee' && stop === 'end_turn' && !result && !turn.cancelled) {
        finalText = '';
        stop = await prompt(RESULT_FOLLOW_UP);
        if (checkPromptFatalOrRateLimit(stop)) return;
        result = stop === 'end_turn' ? extractTaskResult(finalText) : null;
      }
      if (stop === 'end_turn') {
        finish({ type: 'completed', result, finalText });
      } else {
        finish({ type: 'failed', error: turn.cancelled || stop === 'cancelled' ? '轮次已取消' : `agy 轮次异常结束（stopReason=${stop}）` });
      }
    };

    turn.runDone = run()
      .catch((e: unknown) => {
        if (turn.cancelled) {
          finish({ type: 'failed', error: '轮次已取消' });
          return;
        }
        const errMsg = e instanceof Error ? e.message : String(e);
        const code = e instanceof AcpRpcError ? e.code : undefined;
        const data = e instanceof AcpRpcError ? e.data : undefined;
        const combined = [errMsg, proc.stderrTail()].filter(Boolean).join('\n');
        const cls = classifyAgyError(combined, { ...(code !== undefined ? { code } : {}), data });
        if (cls.kind === 'billing_fatal') {
          finish({ type: 'failed', error: `[billing_fatal] agy 账单/消费上限致命错误（不可自动重试）：${cls.summary}` });
        } else if (pendingBillingFatal) {
          finish({ type: 'failed', error: `[billing_fatal] agy 账单/消费上限致命错误（不可自动重试）：${pendingBillingFatal}` });
        } else if (cls.kind === 'rate_limited') {
          emitRateLimited(cls.retryAfterMs);
          finish({ type: 'failed', error: `agy 触发限流：${cls.summary}` });
        } else if (pendingRateLimit) {
          emitRateLimited(pendingRateLimit.retryAfterMs);
          finish({ type: 'failed', error: `agy 触发限流：${pendingRateLimit.summary}` });
        } else {
          finish({ type: 'failed', error: errMsg });
        }
      })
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
