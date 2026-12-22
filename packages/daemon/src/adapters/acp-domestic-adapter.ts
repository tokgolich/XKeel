/**
 * 通用国产 ACP（Agent Client Protocol）适配器：
 * 面向遵循开放 ACP 标准（JSON-RPC 2.0 over stdio NDJSON）的国产 Coding Agent CLI：
 * - madao（华为云 码道 / CodeArts Agent CLI，支持环境变量覆盖启动命令便于现场适配）
 * - codebuddy（腾讯 CodeBuddy Code / WorkBuddy 同源 CLI）
 * - qoder（阿里 Qoder CLI）
 * - qwen（通义 Qwen Code CLI）
 * - kimi（月之暗面 Kimi Code CLI）
 *
 * 复用 XKeel 完整的零信任治理闭环：
 * - OS 级 Seatbelt 进程沙箱（只写 Worktree 与工具缓存，禁写配置/MCP/凭据）；
 * - 动态 HTTP MCP + Bearer 注入；
 * - session/request_permission 实时映射到统一 approval_required，走 RiskPolicyEngine 三档风控与老板审批；
 * - 跨进程 session/resume 续接与 TaskResult 结构化抽取。
 */
import type {
  AdapterCapabilities,
  AdapterModelOption,
  AgentEvent,
  AgentRuntimeAdapter,
  ApprovalDecision,
  ProbeResult,
  TurnHandle,
  TurnSpec,
} from '@xkeel/core';

import { isOsSandboxConfiguredAndAvailable, resolveTurnSandboxPlan, wrapInSandbox, type AgentTool, type OsSandboxConfig } from './agent-sandbox.ts';
import { normalizeAcpToolCall } from './agy-acp-adapter.ts';
import { agentEnv, EventQueue, onLines, runQuick, spawnAgent, type AgentProcess } from './process.ts';
import type { RawLog } from '../runtime/raw-log.ts';
import { extractTaskResult } from './task-result.ts';

export interface DomesticAcpSpec {
  readonly key: Extract<AgentTool, 'codebuddy' | 'qoder' | 'qwen' | 'kimi' | 'madao'>;
  readonly label: string;
  readonly vendor: string;
  readonly bin: string;
  readonly acpArgs: readonly string[];
  readonly versionArgs?: readonly string[];
  /** 可选：检查登录态的快捷命令；省略时通过 ACP initialize 握手探测 */
  readonly loginCheckArgs?: readonly string[];
  /** 可选：若以下任意环境变量已设置，视为已具备模型鉴权 */
  readonly authEnvKeys?: readonly string[];
  /** 可选：支持通过环境变量覆盖实际可执行文件路径与 ACP 参数（如现场临时调整命令） */
  readonly binEnvOverride?: string;
  readonly argsEnvOverride?: string;
}

export const DOMESTIC_ACP_SPECS: readonly DomesticAcpSpec[] = [
  {
    key: 'madao',
    label: '华为云 码道 CLI',
    vendor: '华为云',
    bin: 'codearts',
    acpArgs: ['--acp'],
    binEnvOverride: 'XKEEL_MADAO_BIN',
    argsEnvOverride: 'XKEEL_MADAO_ARGS',
    authEnvKeys: ['HUAWEICLOUD_API_KEY', 'MODELARTS_API_KEY', 'MADAO_API_KEY'],
  },
  {
    key: 'codebuddy',
    label: '腾讯 CodeBuddy (WorkBuddy CLI)',
    vendor: '腾讯云',
    bin: 'codebuddy',
    acpArgs: ['--acp'],
    authEnvKeys: ['CODEBUDDY_API_KEY', 'TENCENT_API_KEY'],
  },
  {
    key: 'qoder',
    label: '阿里 Qoder CLI',
    vendor: '阿里巴巴',
    bin: 'qodercli',
    acpArgs: ['--acp'],
    authEnvKeys: ['QODER_API_KEY', 'DASHSCOPE_API_KEY'],
  },
  {
    key: 'qwen',
    label: '通义 Qwen Code',
    vendor: '阿里云通义',
    bin: 'qwen',
    acpArgs: ['--acp'],
    authEnvKeys: ['DASHSCOPE_API_KEY', 'OPENAI_API_KEY'],
  },
  {
    key: 'kimi',
    label: '月之暗面 Kimi CLI',
    vendor: '月之暗面',
    bin: 'kimi',
    acpArgs: ['acp'],
    authEnvKeys: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  },
];

export const GENERIC_ACP_CAPABILITIES: AdapterCapabilities = {
  streamEvents: true,
  resume: true,
  structuredOutput: false,
  midTurnInput: false,
  approvalCallback: true,
  mcp: true,
  sandbox: false,
};

const MAX_CONTINUATIONS = 3;
const CANCEL_GRACE_MS = 1000;
const AUTH_ERROR = /not logged in|please login|sign[ -]?in|unauthori[sz]ed|invalid api key|missing api key|未登录|请先登录/i;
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

function attachSafeStdinErrorHandler(
  stdin: AgentProcess['child']['stdin'],
  onUnexpected?: (err: unknown) => void,
): void {
  stdin.on('error', (err: unknown) => {
    if (!isClosedPipeError(err)) {
      onUnexpected?.(err);
    }
  });
}

function writeStdinLineSafely(
  proc: AgentProcess,
  payload: string,
  onUnexpected?: (err: unknown) => void,
): void {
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
  try {
    stdin.write(payload, (err) => {
      if (err && !isClosedPipeError(err)) {
        onUnexpected?.(err);
      }
    });
  } catch (err: unknown) {
    if (!isClosedPipeError(err)) throw err;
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
  error?: { code: number; message: string };
}

interface PermissionOption {
  optionId: string;
  kind?: string;
}

interface AcpTurn {
  readonly proc: AgentProcess;
  readonly queue: EventQueue<AgentEvent>;
  readonly approvals: Map<string, (d: ApprovalDecision) => void>;
  sessionId: string | null;
  cancelled: boolean;
  denials: string[];
  runDone: Promise<void>;
  send(msg: Omit<RpcMessage, 'jsonrpc'>): void;
}

/** 归一 ACP 工具调用（同时兼容 mcp_<server>_<tool> 与 mcp__<server>__<tool> 命名） */
export function normalizeDomesticAcpTool(
  toolCall: Record<string, unknown>,
  mcpServerNames: readonly string[] = [],
  adapterKey = 'acp',
): { toolName: string; input: Record<string, unknown> } {
  const raw = (toolCall.rawInput ?? {}) as Record<string, unknown>;
  const name = typeof toolCall.name === 'string' ? toolCall.name : '';
  for (const server of mcpServerNames) {
    const doublePrefix = `mcp__${server}__`;
    if (name.startsWith(doublePrefix) && name.length > doublePrefix.length) {
      return { toolName: name, input: raw };
    }
  }
  const normalized = normalizeAcpToolCall(toolCall, mcpServerNames);
  if (normalized.toolName.startsWith('agy:')) {
    return { toolName: `${adapterKey}:${normalized.toolName.slice(4)}`, input: normalized.input };
  }
  return normalized;
}

export interface GenericAcpAdapterOptions {
  readonly bin?: string;
  readonly acpArgs?: readonly string[];
  readonly rpcTimeoutMs?: number;
  readonly osSandbox?: OsSandboxConfig | null;
  readonly rawLog?: RawLog | null;
  /** 排错用：原始协议收发 */
  readonly debugRaw?: (direction: 'in' | 'out', line: string) => void;
}

export class GenericAcpAdapter implements AgentRuntimeAdapter {
  readonly adapterType: string;
  private readonly spec: DomesticAcpSpec;
  private readonly bin: string;
  private readonly acpArgs: readonly string[];
  private readonly rpcTimeoutMs: number;
  private readonly osSandbox: OsSandboxConfig | null;
  private readonly rawLog: RawLog | null;
  private readonly debugRaw: ((direction: 'in' | 'out', line: string) => void) | undefined;
  private readonly turns = new Map<string, AcpTurn>();

  constructor(spec: DomesticAcpSpec, opts: GenericAcpAdapterOptions = {}) {
    this.spec = spec;
    this.adapterType = spec.key;
    const envBin = spec.binEnvOverride ? process.env[spec.binEnvOverride]?.trim() : undefined;
    const envArgs = spec.argsEnvOverride ? process.env[spec.argsEnvOverride]?.trim() : undefined;
    this.bin = opts.bin ?? (envBin || spec.bin);
    this.acpArgs = opts.acpArgs ?? (envArgs ? envArgs.split(/\s+/).filter(Boolean) : spec.acpArgs);
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 60_000;
    this.osSandbox = opts.osSandbox ?? null;
    this.rawLog = opts.rawLog ?? null;
    this.debugRaw = opts.debugRaw;
  }

  private cachedModels: readonly AdapterModelOption[] | null = null;

  private get capabilities(): AdapterCapabilities {
    return { ...GENERIC_ACP_CAPABILITIES, sandbox: isOsSandboxConfiguredAndAvailable(this.osSandbox) };
  }

  async listModels(refresh = false): Promise<readonly AdapterModelOption[]> {
    if (!refresh && this.cachedModels !== null) return this.cachedModels;
    const res = await runQuick(this.bin, ['models'], 6_000).catch(() => ({ ok: false, stdout: '' }));
    if (!res.ok) {
      this.cachedModels = [];
      return [];
    }
    const out: AdapterModelOption[] = [];
    const seen = new Set<string>();
    for (const raw of res.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || /^(fetching|usage|available|error|unknown)/i.test(line)) continue;
      const tab = /^([A-Za-z0-9._:/-]+)\t+(.+)$/.exec(line);
      if (tab) {
        const id = tab[1]!;
        if (!seen.has(id)) {
          seen.add(id);
          out.push({ id, label: tab[2]!.trim() });
        }
      }
    }
    this.cachedModels = out;
    return out;
  }

  async probe(): Promise<ProbeResult> {
    const versionArgs = [...(this.spec.versionArgs ?? ['--version'])];
    const ver = await runQuick(this.bin, versionArgs, 5_000).catch(() => ({ ok: false, stdout: '' }));
    if (!ver.ok) return { installed: false, version: null, loggedIn: false, capabilities: this.capabilities };
    const versionText = ver.stdout.trim().split(/\r?\n/)[0] ?? '';
    const version = versionText.split(/\s+/).pop() ?? null;

    // 1. 环境变量已提供鉴权 Key 时直接视为就绪
    if (this.spec.authEnvKeys?.some((k) => Boolean(process.env[k]?.trim()))) {
      return { installed: true, version, loggedIn: true, capabilities: this.capabilities };
    }
    // 2. 指定了登录状态检查命令时按该命令结果判定
    if (this.spec.loginCheckArgs?.length) {
      const check = await runQuick(this.bin, [...this.spec.loginCheckArgs], 8_000).catch(() => ({ ok: false, stdout: '', stderr: '' }));
      return { installed: true, version, loggedIn: check.ok, capabilities: this.capabilities };
    }
    // 3. 默认通过一次轻量 ACP initialize 握手探测协议是否就绪
    const handshakeOk = await this.probeAcpInitialize();
    return { installed: true, version, loggedIn: handshakeOk, capabilities: this.capabilities };
  }

  private async probeAcpInitialize(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void proc.kill();
        resolve(ok);
      };
      const proc = spawnAgent(this.bin, [...this.acpArgs], { cwd: process.cwd(), env: agentEnv({}) });
      attachSafeStdinErrorHandler(proc.child.stdin);
      const timer = setTimeout(() => done(false), 5_000);
      onLines(proc.child.stdout, (line) => {
        try {
          const msg = JSON.parse(line) as RpcMessage;
          if (msg.id === 1 && msg.result && !msg.error) done(true);
          else if (msg.id === 1 && msg.error) done(false);
        } catch {
          // 忽略非 JSON 启动横幅行
        }
      });
      void proc.exited.then(() => done(false));
      writeStdinLineSafely(
        proc,
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
        })}\n`,
      );
    });
  }

  async startTurn(spec: TurnSpec): Promise<TurnHandle> {
    // 5 款国产 ACP 适配器强制锁定 guarded：收到 auto_in_sandbox 或 unsandboxed 直接抛错拒绝，绝不静默降级
    const sbxPlan = resolveTurnSandboxPlan({
      tool: this.spec.key,
      spec,
      osSandbox: this.osSandbox,
      supportsMultiMode: false,
    });
    const queue = new EventQueue<AgentEvent>();
    const mcpNames = (spec.mcpServers ?? []).map((s) => s.name);
    const args = [...this.acpArgs];
    const sbx =
      sbxPlan.useOsSandbox && sbxPlan.sandboxConfig
        ? wrapInSandbox(this.bin, args, {
            tool: this.spec.key,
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
    const env = agentEnv({ ...spec.env, ...sbxPlan.cacheEnv, ...(sbx ? { TMPDIR: sbx.tmpDir } : {}) });
    const proc = sbx ? spawnAgent(sbx.bin, sbx.args, { cwd: spec.cwd, env, raw }) : spawnAgent(this.bin, args, { cwd: spec.cwd, env, raw });
    const logUnexpectedStdinError = (err: unknown): void => {
      this.debugRaw?.('out', `[stdin-error] ${err instanceof Error ? err.message : String(err)}`);
    };
    attachSafeStdinErrorHandler(proc.child.stdin, logUnexpectedStdinError);

    const pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
    let nextId = 0;

    const turn: AcpTurn = {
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
        writeStdinLineSafely(proc, `${line}\n`, logUnexpectedStdinError);
      },
    };
    this.turns.set(spec.turnId, turn);

    const call = (method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = timeoutMs
          ? setTimeout(() => {
              pending.delete(id);
              reject(new Error(`${this.spec.key} ACP 请求 ${method} 超时`));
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
        if (msg.error) p.reject(new Error(`${this.spec.key} ACP 错误 ${msg.error.code}：${msg.error.message}`));
        else p.resolve(msg.result ?? {});
        return;
      }
      if (msg.method === 'session/update') {
        const update = (msg.params?.update ?? {}) as Record<string, unknown>;
        const ev = translateUpdate(update, mcpNames, this.spec.key);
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
        const { toolName, input } = normalizeDomesticAcpTool(toolCall, mcpNames, this.spec.key);
        queue.push({ type: 'approval_required', request: { approvalId, toolName, input } });
        return;
      }
      if (msg.id !== undefined && msg.method !== undefined) {
        turn.send({ id: msg.id, error: { code: -32601, message: `XKeel 不支持 ${msg.method}` } });
      }
    });

    const finish = (ev: AgentEvent): void => {
      if (queue.isClosed) return;
      queue.push(ev);
      queue.close();
    };

    void proc.exited.then(({ code, signal }) => {
      for (const p of pending.values()) p.reject(new Error(`${this.spec.key} 进程已退出`));
      pending.clear();
      for (const reply of turn.approvals.values()) reply({ behavior: 'deny', message: '轮次已结束' });
      turn.approvals.clear();
      finish({
        type: 'failed',
        error: turn.cancelled ? '轮次已取消' : `${this.spec.key} 进程退出（code=${code ?? 'null'}，signal=${signal ?? 'null'}）：${proc.stderrTail().slice(-500)}`,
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
        if (typeof r.sessionId !== 'string') throw new Error(`${this.spec.key} ACP session/new 未返回 sessionId`);
        sessionId = r.sessionId;
      }
      turn.sessionId = sessionId;
      queue.push({ type: 'session_started', sessionId });
      if (spec.model) {
        // 部分国产 ACP 服务端未实现 session/set_model 时忽略 -32601，不中断任务
        await call('session/set_model', { sessionId, modelId: spec.model }, t).catch((e: unknown) => {
          if (!(e instanceof Error && /(-32601|not found|unsupported)/i.test(e.message))) throw e;
        });
      }

      let lastTokens = 0;
      const prompt = async (text: string): Promise<string> => {
        const r = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, null);
        const u = (r.usage ?? {}) as Record<string, unknown>;
        const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
        const optNum = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
        const cacheReadTokens = optNum(u.cachedReadTokens);
        const cacheWriteTokens = optNum(u.cachedWriteTokens);
        const thoughtTokens = optNum(u.thoughtTokens);
        const inputTokens = num(u.inputTokens) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
        const outputTokens = num(u.outputTokens) + (thoughtTokens ?? 0);
        lastTokens = inputTokens + outputTokens;
        if (lastTokens > 0) {
          queue.push({
            type: 'usage',
            inputTokens,
            outputTokens,
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
            ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
          });
        }
        return String(r.stopReason ?? '');
      };

      let stop = await prompt(spec.prompt);
      if (stop === 'end_turn' && lastTokens === 0 && AUTH_ERROR.test(finalText)) {
        finish({ type: 'failed', error: `${this.spec.label} 尚未完成鉴权，请在终端先完成登录：${finalText.trim().slice(0, 240)}` });
        return;
      }
      for (let n = 0; n < MAX_CONTINUATIONS && stop === 'end_turn' && turn.denials.length && !turn.cancelled; n++) {
        const reasons = turn.denials.splice(0);
        stop = await prompt(continuationPrompt(reasons));
      }
      let result = spec.mode === 'employee' && stop === 'end_turn' ? extractTaskResult(finalText) : null;
      if (spec.mode === 'employee' && stop === 'end_turn' && !result && !turn.cancelled) {
        finalText = '';
        stop = await prompt(RESULT_FOLLOW_UP);
        result = stop === 'end_turn' ? extractTaskResult(finalText) : null;
      }
      if (stop === 'end_turn') {
        finish({ type: 'completed', result, finalText });
      } else {
        finish({ type: 'failed', error: turn.cancelled || stop === 'cancelled' ? '轮次已取消' : `${this.spec.key} 轮次异常结束（stopReason=${stop}）` });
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
      t.send({ method: 'session/cancel', params: { sessionId: t.sessionId } });
      await Promise.race([t.runDone, new Promise((r) => setTimeout(r, CANCEL_GRACE_MS))]);
    }
    await t.proc.kill();
  }

  async close(): Promise<void> {
    await Promise.all([...this.turns.keys()].map((id) => this.cancel(id)));
  }
}

function translateUpdate(update: Record<string, unknown>, mcpNames: readonly string[], adapterKey: string): AgentEvent | null {
  const content = (update.content ?? {}) as { type?: unknown; text?: unknown };
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return typeof content.text === 'string' ? { type: 'text_delta', text: content.text } : null;
    case 'agent_thought_chunk':
      return typeof content.text === 'string' ? { type: 'thinking', text: content.text } : null;
    case 'tool_call': {
      const { toolName, input } = normalizeDomesticAcpTool(update, mcpNames, adapterKey);
      return { type: 'tool_call', toolName, input };
    }
    default:
      return null;
  }
}
