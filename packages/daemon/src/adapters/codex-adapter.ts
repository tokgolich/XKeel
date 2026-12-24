/**
 * CodexAdapter（RFC §7.3-4，app-server 路线；第 6 批设计 §3，Spike 结论见摸底报告 §6.6）：
 * `codex app-server`（stdio JSON-RPC，v2 协议）。
 *
 * - 每个轮次起一个 app-server 进程：initialize → thread/start 或 thread/resume（MCP 与 Bearer 经 `config` 从 stdin 传入，
 *   不进命令行、不进环境变量）→ turn/start；轮次结束即回收进程，续接靠持久化的 threadId。
 * - `approvalPolicy: "untrusted"`：每条命令、每次文件修改都发服务端请求，转成统一的 `approval_required` 交 Daemon 风控。
 *   Codex 自己解析出的纯读取动作（commandActions 全为 read / listFiles / search）拆成 Read / Glob / Grep 分别判定，
 *   其余命令按 Bash 判定；一次请求拆成多个审批时，全部放行才 accept。从不回答 acceptForSession。
 * - 沙箱：macOS 不允许嵌套 sandbox-exec（Spike S1）。启用 XKeel 外层沙箱时内层用 `danger-full-access`，由外层兜底；
 *   未启用时用 Codex 原生沙箱（主管 read-only，员工 workspace-write）。
 * - 不加载老板自己的 MCP / 插件 / 应用 / 浏览器与电脑控制（Spike S5）。
 * - `outputSchema` 在部分上游渠道下不生效（Spike S2'），员工 TaskResult 从最终文本提取，与 agy 一致。
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  AdapterCapabilities,
  AdapterModelEffortOption,
  AdapterModelOption,
  AgentEvent,
  AgentRuntimeAdapter,
  ApprovalDecision,
  ProbeResult,
  QuestionAnswers,
  ToolQuestion,
  TurnHandle,
  TurnSpec,
} from '@xkeel/core';

import { isOsSandboxConfiguredAndAvailable, resolveTurnSandboxPlan, wrapInSandbox, type OsSandboxConfig } from './agent-sandbox.ts';
import { agentEnv, chatEnv, EventQueue, onLines, runQuick, spawnAgent, type AgentProcess } from './process.ts';
import type { RawLog } from '../runtime/raw-log.ts';
import { extractTaskResult } from './task-result.ts';

export const CODEX_CAPABILITIES: AdapterCapabilities = {
  streamEvents: true,
  resume: true,
  structuredOutput: false,
  midTurnInput: false,
  approvalCallback: true,
  mcp: true,
  sandbox: false,
};

const MAX_CONTINUATIONS = 3;
const CANCEL_GRACE_MS = 1500;

/** 关闭的 Codex 功能：插件 / 应用会带入老板自己的 MCP 与浏览器、电脑控制，XKeel 轮次不需要 */
const DISABLED_FEATURES = [
  'plugins',
  'apps',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'hooks',
  'image_generation',
  'in_app_browser',
  'goals',
  'tool_suggest',
  'remote_plugin',
  'skill_mcp_dependency_install',
];

function continuationPrompt(reasons: readonly string[]): string {
  return `以下操作已被 XKeel 安全策略拒绝：\n${reasons.map((r) => `- ${r}`).join('\n')}\n不要重试或换方式绕过这些操作。请用允许的方式继续完成原来的任务。`;
}

const RESULT_FOLLOW_UP =
  '请不要再执行任何命令。根据你目前的工作情况，只输出一个 TaskResult JSON 代码块：' +
  '{"status":"completed"|"needs_input"|"blocked","summary":"…","changed_files":[…],"verification_notes":"…","open_questions":[…]}';

/** 老板 Codex 配置里的 MCP 服务器名（只取名字，逐个禁用；不读取、不记录任何取值） */
export function configuredMcpServers(codexHome: string): string[] {
  let text: string;
  try {
    text = readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const m of text.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))(?:\.[^\]]*)?\]/gm)) names.add((m[1] ?? m[2]) as string);
  return [...names];
}

/** app-server 启动参数：禁用老板自己的 MCP 服务器与相关功能，子命令看不到 XKEEL_* 环境变量 */
export function codexServerArgs(mcpToDisable: readonly string[]): string[] {
  return [
    'app-server',
    ...mcpToDisable.filter((n) => /^[A-Za-z0-9_-]+$/.test(n)).flatMap((n) => ['-c', `mcp_servers.${n}.enabled=false`]),
    ...DISABLED_FEATURES.flatMap((f) => ['--disable', f]),
    '-c',
    'notify=[]',
    '-c',
    'shell_environment_policy.exclude=["XKEEL_*"]',
  ];
}

/** 简单的 POSIX shell 单词反引用（只处理整串为一个单词的情况，失败返回 null） */
function unquoteWord(s: string): string | null {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i] as string;
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      out += s.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      let closed = false;
      while (i < s.length) {
        const d = s[i] as string;
        if (d === '\\' && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1] as string)) {
          out += s[i + 1];
          i += 2;
        } else if (d === '"') {
          closed = true;
          i++;
          break;
        } else {
          out += d;
          i++;
        }
      }
      if (!closed) return null;
    } else if (c === '\\' && i + 1 < s.length) {
      out += s[i + 1];
      i += 2;
    } else if (/\s/.test(c)) {
      return null;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** 读取命令行首段可执行文件与剩余参数（支持双引号包裹含空格路径） */
function splitLeadingToken(input: string): { readonly token: string; readonly rest: string } | null {
  const s = input.trimStart();
  if (!s) return null;
  if (s[0] === '"') {
    const end = s.indexOf('"', 1);
    if (end < 0) return null;
    return { token: s.slice(1, end), rest: s.slice(end + 1) };
  }
  let i = 0;
  while (i < s.length && !/\s/.test(s[i] as string)) i++;
  return { token: s.slice(0, i), rest: s.slice(i) };
}

function shellBasenameLower(bin: string): string {
  const trimmed = bin.replace(/^['"]|['"]$/g, '');
  const parts = trimmed.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

/** 解包 cmd / cmd.exe 的 `/c` 或 `/k` 负载；未闭合引号或无法安全拆解时保留原文 */
function unwrapCmdCommand(restAfterBin: string, original: string): string {
  let cursor = restAfterBin;
  let hasSlashS = false;
  let foundExecFlag = false;

  for (;;) {
    const next = splitLeadingToken(cursor);
    if (!next) break;
    const lower = next.token.toLowerCase();
    if (lower === '/c' || lower === '/k') {
      cursor = next.rest;
      foundExecFlag = true;
      break;
    }
    if (/^\/(?:[daqsuef]|v:(?:on|off)|e:(?:on|off)|f:(?:on|off))$/i.test(lower)) {
      if (lower === '/s') hasSlashS = true;
      cursor = next.rest;
      continue;
    }
    return original;
  }

  if (!foundExecFlag) return original;
  const payload = cursor.trim();
  if (!payload) return original;

  if (!payload.startsWith('"')) return payload;

  // 带 /s 时，cmd.exe 规范直接剥离最外层一对双引号（如 /d /s /c ""C:\Program Files\git.exe" push"）
  if (hasSlashS) {
    if (payload.length >= 2 && payload.endsWith('"')) {
      return payload.slice(1, -1);
    }
    return original;
  }

  // 不带 /s：仅当最外层双引号严格覆盖整个 payload 时才剥离（避免误剥 `"echo hi" && rm -rf /`）
  let i = 1;
  while (i < payload.length) {
    if (payload[i] === '"') {
      if (i === payload.length - 1) {
        return payload.slice(1, -1);
      }
      // 引号在中间闭合，后方还有链式命令或额外参数：直接保留整个 payload 原文供风控全量审阅
      return payload;
    }
    i++;
  }
  // 未闭合双引号：保留原文
  return original;
}

const PS_FLAG_ONLY = new Set([
  'noprofile',
  'nop',
  'noninteractive',
  'noni',
  'nologo',
  'nol',
  'noexit',
  'noe',
  'sta',
  'mta',
  'login',
  'l',
]);

const PS_VALUE_OPTIONS = new Set([
  'executionpolicy',
  'ep',
  'ex',
  'windowstyle',
  'w',
  'inputformat',
  'if',
  'outputformat',
  'of',
  'workingdirectory',
  'wd',
  'configurationname',
  'settingsfile',
  'version',
  'v',
]);

/** 反引用 PowerShell 单/双引号整串参数（仅当整串为单一闭合引号串时解包；中间闭合后仍有内容时返回原 payload；未闭合返回 null） */
function unquotePowerShellPayload(payload: string): string | null {
  if (!payload) return null;
  const first = payload[0];
  if (first === "'") {
    let out = '';
    let i = 1;
    while (i < payload.length) {
      if (payload[i] === "'") {
        if (payload[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        if (i === payload.length - 1) return out;
        // 中间闭合后仍有后续脚本（如 'echo a'; rm -rf /），保留整个 payload 不丢后段
        return payload;
      }
      out += payload[i];
      i++;
    }
    return null;
  }
  if (first === '"') {
    let out = '';
    let i = 1;
    while (i < payload.length) {
      const ch = payload[i] as string;
      if (ch === '`' && i + 1 < payload.length) {
        const next = payload[i + 1] as string;
        if (next === '"' || next === '`' || next === '$') {
          out += next;
          i += 2;
          continue;
        }
      }
      if (ch === '\\' && payload[i + 1] === '"') {
        // 识别 Windows 盘符根结尾（如 "Remove-Item -Recurse C:\"），避免把闭合双引号误当成转义
        if (i + 1 === payload.length - 1 && /(?:^|[\s':])[A-Za-z]:$/.test(out)) {
          out += '\\';
          return out;
        }
        out += '"';
        i += 2;
        continue;
      }
      if (ch === '"') {
        if (i === payload.length - 1) return out;
        // 中间闭合后仍有后续语句（如 "echo a"; Remove-Item ...），保留整个 payload 不丢后段
        return payload;
      }
      out += ch;
      i++;
    }
    return null;
  }
  return payload;
}

/** 解包 powershell / powershell.exe / pwsh / pwsh.exe 的 `-Command` / `-c` 包装（不解包 `-EncodedCommand`，留给风控拦截） */
function unwrapPowerShellCommand(restAfterBin: string, original: string): string {
  let cursor = restAfterBin;
  let foundCommandFlag = false;

  for (;;) {
    const next = splitLeadingToken(cursor);
    if (!next) break;
    const rawTok = next.token;
    if (!rawTok.startsWith('-') && !rawTok.startsWith('/')) {
      return original;
    }
    const stripped = rawTok.slice(1);
    const sepIdx = stripped.search(/[:=]/);
    const name = (sepIdx >= 0 ? stripped.slice(0, sepIdx) : stripped).toLowerCase();
    const inlineVal = sepIdx >= 0 ? stripped.slice(sepIdx + 1) : null;

    if (name === 'command' || name === 'c') {
      cursor = inlineVal !== null ? `${inlineVal}${next.rest}` : next.rest;
      foundCommandFlag = true;
      break;
    }
    if (PS_FLAG_ONLY.has(name)) {
      cursor = next.rest;
      continue;
    }
    if (PS_VALUE_OPTIONS.has(name)) {
      cursor = next.rest;
      if (inlineVal === null) {
        const val = splitLeadingToken(cursor);
        if (!val) return original;
        cursor = val.rest;
      }
      continue;
    }
    // 遇到 -EncodedCommand / -enc / -File / 未知参数时保留原文交给风控规则处理
    return original;
  }

  if (!foundCommandFlag) return original;
  const payload = cursor.trim();
  if (!payload || payload === '-') return original;
  return unquotePowerShellPayload(payload) ?? original;
}

/**
 * Codex 会把命令包成 `/bin/zsh -lc '<脚本>'`、`cmd.exe /d /s /c "..."` 或 `powershell -NoProfile -Command "..."`；
 * 风控按解包后的内部脚本判定（否则 `git push` 等规则匹配不到段首）。无法安全解包或遇到 `-EncodedCommand` 时保留原文。
 */
export function unwrapShellCommand(command: string): string {
  const m = /^\s*(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+([\s\S]+?)\s*$/.exec(command);
  if (m) return unquoteWord(m[1] as string) ?? command;

  const head = splitLeadingToken(command);
  if (!head) return command;
  const base = shellBasenameLower(head.token);
  if (base === 'cmd' || base === 'cmd.exe') {
    return unwrapCmdCommand(head.rest, command);
  }
  if (base === 'powershell' || base === 'powershell.exe' || base === 'pwsh' || base === 'pwsh.exe') {
    return unwrapPowerShellCommand(head.rest, command);
  }
  return command;
}

/** 这些写法可能执行任意代码或外发数据：即使 Codex 解析为“读取”，也按 Bash 整体判定 */
const NOT_PURE_READ_RE =
  /[>`]|\$\(|<\(|\b(?:curl|wget|nc|ncat|ssh|scp|rsync|ftp|telnet|python3?|node|deno|bun|perl|ruby|php|osascript|open|xargs|eval|source|sudo|iwr|irm|invoke-webrequest|invoke-restmethod|certutil|bitsadmin|start-process|powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|wsl(?:\.exe)?)\b|\s-(?:exec|execdir|delete|ok|fprint)\b/i;

export interface CodexCommandAction {
  readonly type?: unknown;
  readonly path?: unknown;
  readonly command?: unknown;
}

/**
 * 命令审批 → 交给风控的工具调用列表。
 * 纯读取命令拆成每个动作一个 Read / Glob / Grep（路径按命令 cwd 解析成绝对路径），其余整体按 Bash。
 */
export function commandToolCalls(
  command: string,
  actions: readonly CodexCommandAction[] | null | undefined,
  cwd: string,
): Array<{ toolName: string; input: Record<string, unknown> }> {
  const script = unwrapShellCommand(command);
  const list = actions ?? [];
  const pureRead =
    list.length > 0 &&
    !NOT_PURE_READ_RE.test(script) &&
    list.every((a) => (a.type === 'read' && typeof a.path === 'string') || a.type === 'listFiles' || a.type === 'search');
  if (!pureRead) return [{ toolName: 'Bash', input: { command: script } }];
  return list.map((a) => {
    const p = typeof a.path === 'string' && a.path ? path.resolve(cwd, a.path) : cwd;
    const toolName = a.type === 'read' ? 'Read' : a.type === 'listFiles' ? 'Glob' : 'Grep';
    return { toolName, input: toolName === 'Read' ? { file_path: p, command: script } : { path: p, command: script } };
  });
}

interface RpcMessage {
  jsonrpc?: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, any>;
  result?: Record<string, any>;
  error?: { code: number; message: string };
}

interface CodexTurn {
  readonly proc: AgentProcess;
  readonly queue: EventQueue<AgentEvent>;
  readonly approvals: Map<string, (d: ApprovalDecision) => void>;
  readonly questions: Map<string, (a: QuestionAnswers | null) => void>;
  threadId: string | null;
  /** 正在进行的 Codex turn id（用于 turn/interrupt） */
  activeTurnId: string | null;
  cancelled: boolean;
  denials: string[];
  runDone: Promise<void>;
  send(msg: RpcMessage): void;
}

export interface CodexAdapterOptions {
  readonly bin?: string;
  /** Codex 配置目录（默认 $CODEX_HOME 或 ~/.codex）：只用来读出要禁用的 MCP 服务器名 */
  readonly codexHome?: string;
  readonly rpcTimeoutMs?: number;
  /** 用 OS 沙箱包裹 app-server 进程（null 表示不包裹，此时用 Codex 原生沙箱） */
  readonly osSandbox?: OsSandboxConfig | null;
  /** 排错用：原始协议收发（含 MCP 凭据，严禁在生产中接到日志） */
  readonly debugRaw?: (direction: 'in' | 'out', line: string) => void;
  /** 原始事件日志（第 7 批）：每轮一个脱敏后的 JSONL 文件；不传则不记录 */
  readonly rawLog?: RawLog | null;
}

const RATE_LIMIT_ERRORS = new Set(['usageLimitExceeded', 'rateLimitExceeded']);
const BILLING_FATAL_ERRORS = new Set(['apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'sessionBudgetExceeded']);

export class CodexAdapter implements AgentRuntimeAdapter {
  readonly adapterType = 'codex';
  private readonly bin: string;
  private readonly codexHome: string;
  private readonly rpcTimeoutMs: number;
  private readonly osSandbox: OsSandboxConfig | null;
  private readonly debugRaw: ((direction: 'in' | 'out', line: string) => void) | undefined;
  private readonly rawLog: RawLog | null;
  private readonly turns = new Map<string, CodexTurn>();
  /** 线程 id → 「本会话都允许」的操作；每轮是新进程，Codex 自己的会话缓存带不过来 */
  private readonly sessionGrants = new Map<string, Set<string>>();

  constructor(opts: CodexAdapterOptions = {}) {
    this.bin = opts.bin ?? 'codex';
    this.codexHome = opts.codexHome ?? process.env.CODEX_HOME ?? path.join(homedir(), '.codex');
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 60_000;
    this.osSandbox = opts.osSandbox ?? null;
    this.debugRaw = opts.debugRaw;
    this.rawLog = opts.rawLog ?? null;
  }

  private get capabilities(): AdapterCapabilities {
    return { ...CODEX_CAPABILITIES, sandbox: isOsSandboxConfiguredAndAvailable(this.osSandbox) };
  }

  private cachedModels: readonly AdapterModelOption[] | null = null;

  private env(extra: Readonly<Record<string, string>>): Record<string, string> {
    return agentEnv({ ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}), ...extra });
  }

  private formatCodexEffortLabel(id: string): string {
    const map: Readonly<Record<string, string>> = {
      none: 'None',
      minimal: 'Minimal',
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'Extra High',
      max: 'Max',
      ultra: 'Ultra',
    };
    return map[id.toLowerCase()] ?? id;
  }

  private parseCodexModels(raw: unknown): AdapterModelOption[] {
    if (!Array.isArray(raw)) return [];
    const out: AdapterModelOption[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const m = item as Record<string, unknown>;
      if (m.hidden === true || m.visibility === 'hide') continue;
      const id = typeof m.id === 'string' ? m.id : typeof m.model === 'string' ? m.model : typeof m.slug === 'string' ? m.slug : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = typeof m.displayName === 'string' && m.displayName.trim()
        ? m.displayName.trim()
        : typeof m.display_name === 'string' && m.display_name.trim()
          ? m.display_name.trim()
          : id;
      const isDefault = m.isDefault === true || m.is_default === true;
      const rawEfforts = Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts
        : Array.isArray(m.supported_reasoning_efforts)
          ? m.supported_reasoning_efforts
          : [];
      const efforts: AdapterModelEffortOption[] = [];
      const seenEff = new Set<string>();
      for (const e of rawEfforts) {
        const effId =
          typeof e === 'string'
            ? e
            : e && typeof e === 'object'
              ? typeof (e as Record<string, unknown>).reasoningEffort === 'string'
                ? ((e as Record<string, unknown>).reasoningEffort as string)
                : typeof (e as Record<string, unknown>).effort === 'string'
                  ? ((e as Record<string, unknown>).effort as string)
                  : ''
              : '';
        if (effId && !seenEff.has(effId)) {
          seenEff.add(effId);
          efforts.push({ id: effId, label: this.formatCodexEffortLabel(effId) });
        }
      }
      const defEff =
        typeof m.defaultReasoningEffort === 'string'
          ? m.defaultReasoningEffort
          : typeof m.default_reasoning_effort === 'string'
            ? m.default_reasoning_effort
            : undefined;
      out.push({
        id,
        label,
        ...(isDefault ? { isDefault: true } : {}),
        ...(efforts.length ? { efforts, ...(defEff ? { defaultEffort: defEff } : {}), effortTitle: '推理强度（Reasoning Effort）' } : {}),
      });
    }
    return out;
  }

  private async fetchModelsFromServer(): Promise<{ ok: boolean; models: AdapterModelOption[] }> {
    const proc = spawnAgent(this.bin, codexServerArgs(configuredMcpServers(this.codexHome)), { cwd: homedir(), env: this.env({}) });
    try {
      const rpc = rpcClient(proc, this.debugRaw);
      await rpc.call('initialize', { clientInfo: { name: 'xkeel', version: '0.1.0' }, capabilities: { experimentalApi: true } }, 30_000);
      rpc.notify('initialized', {});
      const models = await rpc.call('model/list', {}, 30_000);
      const parsed = this.parseCodexModels(models.data);
      return { ok: Array.isArray(models.data) && models.data.length > 0, models: parsed };
    } catch {
      return { ok: false, models: [] };
    } finally {
      await proc.kill(500);
    }
  }

  async listModels(refresh = false): Promise<readonly AdapterModelOption[]> {
    if (!refresh && this.cachedModels !== null) return this.cachedModels;
    const res = await this.fetchModelsFromServer();
    if (res.ok) this.cachedModels = res.models;
    return this.cachedModels ?? [];
  }

  /** 已安装看 `--version`；可用看 app-server 的 `model/list`（Spike S4：自定义上游渠道下 `login status` 不准） */
  async probe(): Promise<ProbeResult> {
    const version = await runQuick(this.bin, ['--version']).catch(() => ({ ok: false, stdout: '' }));
    if (!version.ok) return { installed: false, version: null, loggedIn: false, capabilities: this.capabilities };
    const res = await this.fetchModelsFromServer();
    if (res.ok) this.cachedModels = res.models;
    return { installed: true, version: version.stdout.trim().split(/\s+/).pop() ?? null, loggedIn: res.ok, capabilities: this.capabilities, models: res.models };
  }

  async startTurn(spec: TurnSpec): Promise<TurnHandle> {
    const sbxPlan = resolveTurnSandboxPlan({ tool: 'codex', spec, osSandbox: this.osSandbox, supportsMultiMode: true });
    const queue = new EventQueue<AgentEvent>();
    const mcpNames = (spec.mcpServers ?? []).map((s) => s.name);
    const ownMcp = configuredMcpServers(this.codexHome).filter((n) => !mcpNames.includes(n));
    const chat = spec.mode === 'chat';
    // 对话与用户自己启动时一致；其余模式关掉用户的 MCP、通知和部分功能
    const args = chat ? ['app-server'] : codexServerArgs(ownMcp);
    const sbx =
      sbxPlan.useOsSandbox && sbxPlan.sandboxConfig
        ? wrapInSandbox(this.bin, args, {
            tool: 'codex',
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
    const env = chat ? chatEnv(spec.env) : this.env({ ...spec.env, ...sbxPlan.cacheEnv, ...(sbx ? { TMPDIR: sbx.tmpDir } : {}) });
    const proc = sbx ? spawnAgent(sbx.bin, sbx.args, { cwd: spec.cwd, env, raw }) : spawnAgent(this.bin, args, { cwd: spec.cwd, env, raw });
    const rpc = rpcClient(proc, this.debugRaw);

    const turn: CodexTurn = {
      proc,
      queue,
      approvals: new Map(),
      questions: new Map(),
      threadId: null,
      activeTurnId: null,
      cancelled: false,
      denials: [],
      runDone: Promise.resolve(),
      send: rpc.send,
    };
    this.turns.set(spec.turnId, turn);

    const finish = (ev: AgentEvent): void => {
      if (queue.isClosed) return;
      queue.push(ev);
      queue.close();
    };

    // turn/completed 通知与 turn/start 响应的先后不定：完成的 turn 按 id 记下，等待方按 id 取
    const completedTurns = new Map<string, Record<string, any>>();
    let turnWaiter: { id: string; resolve: (t: Record<string, any>) => void; reject: (e: Error) => void } | null = null;
    let messages: string[] = [];
    let usage: { input: number; output: number; cacheRead: number | undefined; thought: number | undefined } = {
      input: 0,
      output: 0,
      cacheRead: undefined,
      thought: undefined,
    };
    let lastError: string | null = null;
    /** itemId → 文件修改路径（fileChange 审批请求里只有 itemId） */
    const fileChanges = new Map<string, string[]>();

    rpc.onNotify((method, p) => {
      switch (method) {
        case 'item/started': {
          const it = p.item ?? {};
          if (it.type === 'commandExecution' && typeof it.command === 'string') {
            queue.push({ type: 'tool_call', toolName: 'Bash', input: { command: unwrapShellCommand(it.command) } });
          } else if (it.type === 'fileChange') {
            const paths = (Array.isArray(it.changes) ? it.changes : []).map((c: { path?: unknown }) => c.path).filter((x: unknown): x is string => typeof x === 'string');
            fileChanges.set(String(it.id), paths);
            queue.push({ type: 'tool_call', toolName: 'Edit', input: { file_paths: paths } });
          } else if (it.type === 'mcpToolCall') {
            queue.push({ type: 'tool_call', toolName: `mcp__${String(it.server)}__${String(it.tool)}`, input: it.arguments ?? {} });
          }
          return;
        }
        case 'item/agentMessage/delta':
          if (typeof p.delta === 'string') queue.push({ type: 'text_delta', text: p.delta });
          return;
        case 'item/completed': {
          const it = p.item ?? {};
          if (it.type === 'agentMessage' && typeof it.text === 'string') messages.push(it.text);
          return;
        }
        case 'thread/tokenUsage/updated': {
          const last = p.tokenUsage?.last ?? {};
          usage.input += typeof last.inputTokens === 'number' ? last.inputTokens : 0;
          usage.output += typeof last.outputTokens === 'number' ? last.outputTokens : 0;
          if (typeof last.cachedInputTokens === 'number') usage.cacheRead = (usage.cacheRead ?? 0) + last.cachedInputTokens;
          if (typeof last.reasoningOutputTokens === 'number') usage.thought = (usage.thought ?? 0) + last.reasoningOutputTokens;
          return;
        }
        case 'error': {
          const info = p.error?.codexErrorInfo;
          if (!p.willRetry && typeof info === 'string' && BILLING_FATAL_ERRORS.has(info)) {
            lastError = `[billing_fatal] codex 消费上限/账单错误（${info}）：${String(p.error?.message ?? '消费上限已达到')}`;
          } else if (!p.willRetry && typeof info === 'string' && RATE_LIMIT_ERRORS.has(info)) {
            queue.push({ type: 'rate_limited', retryAfterMs: null });
            lastError = String(p.error?.message ?? info);
          } else if (!p.willRetry) {
            lastError = String(p.error?.message ?? '未知错误');
          }
          return;
        }
        case 'turn/completed': {
          const id = String(p.turn?.id ?? '');
          if (turnWaiter?.id === id) {
            const w = turnWaiter;
            turnWaiter = null;
            w.resolve(p.turn);
          } else {
            completedTurns.set(id, p.turn ?? {});
          }
          return;
        }
        default:
          return;
      }
    });

    rpc.onRequest((id, method, p) => {
      const reply = (result: Record<string, unknown>): void => rpc.send({ id, result });
      if (chat) return this.onChatRequest({ turn, spec, id, method, p, reply, files: fileChanges.get(String(p.itemId)) ?? [] });
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        const calls =
          method === 'item/commandExecution/requestApproval'
            ? commandToolCalls(String(p.command ?? ''), p.commandActions, typeof p.cwd === 'string' ? p.cwd : spec.cwd)
            : (fileChanges.get(String(p.itemId)) ?? []).map((fp) => ({ toolName: 'Edit', input: { file_path: fp } as Record<string, unknown> }));
        if (calls.length === 0) calls.push({ toolName: 'codex:fileChange', input: { reason: p.reason ?? null } });
        if (turn.cancelled) return reply({ decision: 'decline' });
        let remaining = calls.length;
        const denied: string[] = [];
        calls.forEach((c, k) => {
          const approvalId = `${String(p.itemId ?? 'item')}:${String(id)}:${k}`;
          turn.approvals.set(approvalId, (d) => {
            if (d.behavior === 'deny') denied.push(`${c.toolName} ${String(c.input.command ?? c.input.file_path ?? '')}：${d.message}`.trim());
            if (--remaining > 0) return;
            if (denied.length) turn.denials.push(...denied);
            reply({ decision: denied.length ? 'decline' : 'accept' });
          });
          queue.push({ type: 'approval_required', request: { approvalId, toolName: c.toolName, input: c.input } });
        });
        return;
      }
      if (method === 'item/permissions/requestApproval') {
        // 申请额外权限（越出沙箱的读写 / 联网）：一律不给
        turn.denials.push(`申请额外权限：${String(p.reason ?? '')}`);
        return reply({ permissions: {} });
      }
      if (method === 'execCommandApproval' || method === 'applyPatchApproval') return reply({ decision: 'denied' });
      rpc.send({ id, error: { code: -32601, message: `XKeel 不支持 ${method}` } });
    });

    void proc.exited.then(({ code, signal }) => {
      rpc.failAll(new Error('codex app-server 已退出'));
      turnWaiter?.reject(new Error('codex app-server 已退出'));
      turnWaiter = null;
      for (const r of turn.approvals.values()) r({ behavior: 'deny', message: '轮次已结束' });
      turn.approvals.clear();
      finish({
        type: 'failed',
        error: turn.cancelled ? '轮次已取消' : `codex 进程退出（code=${code ?? 'null'}，signal=${signal ?? 'null'}）：${proc.stderrTail().slice(-500)}`,
      });
      this.turns.delete(spec.turnId);
      sbx?.dispose();
    });

    const run = async (): Promise<void> => {
      const t = this.rpcTimeoutMs;
      await rpc.call('initialize', { clientInfo: { name: 'xkeel', version: '0.1.0' }, capabilities: { experimentalApi: true } }, t);
      rpc.notify('initialized', {});
      const mcpServers = Object.fromEntries(
        (spec.mcpServers ?? []).map((s) => [s.name, { url: s.url, http_headers: { Authorization: `Bearer ${s.bearer}` }, default_tools_approval_mode: 'approve' }]),
      );
      // 外层 OS 沙箱开时内层 danger-full-access 防嵌套；unsandboxed 档（仅员工）关闭外层且内层 danger-full-access，
      // 但 approvalPolicy 始终维持 untrusted 以完整保留宿主风控回调（HARD_DENY 不可跳过）
      const codexSandbox = sbx
        ? 'danger-full-access'
        : spec.mode === 'manager'
          ? 'read-only'
          : sbxPlan.effectiveMode === 'unsandboxed'
            ? 'danger-full-access'
            : 'workspace-write';
      const threadParams = {
        cwd: spec.cwd,
        // 对话：ask 不传，沿用用户 config.toml；full 对应原生的跳过权限
        ...(!chat ? { approvalPolicy: 'untrusted', sandbox: codexSandbox } : spec.chatPermission === 'full' ? { approvalPolicy: 'never', sandbox: 'danger-full-access' } : {}),
        config: { ...(chat ? Object.fromEntries(Object.entries(mcpServers).map(([k, v]) => [`mcp_servers.${k}`, v])) : { mcp_servers: mcpServers }), ...(spec.effort ? { model_reasoning_effort: spec.effort } : {}) },
        ...(spec.model ? { model: spec.model } : {}),
      };
      let threadId: string;
      if (spec.sessionId) {
        await rpc.call('thread/resume', { threadId: spec.sessionId, ...threadParams }, t);
        threadId = spec.sessionId;
      } else {
        const r = await rpc.call('thread/start', threadParams, t);
        if (typeof r.thread?.id !== 'string') throw new Error('thread/start 未返回 thread.id');
        threadId = r.thread.id;
      }
      turn.threadId = threadId;
      queue.push({ type: 'session_started', sessionId: threadId });

      const prompt = async (text: string): Promise<string> => {
        messages = [];
        usage = { input: 0, output: 0, cacheRead: undefined, thought: undefined };
        lastError = null;
        const r = await rpc.call('turn/start', { threadId, input: [{ type: 'text', text }] }, t);
        if (typeof r.turn?.id !== 'string') throw new Error('turn/start 未返回 turn.id');
        const id: string = r.turn.id;
        turn.activeTurnId = id;
        if (turn.cancelled) rpc.notifyInterrupt(threadId, id);
        const early = completedTurns.get(id);
        completedTurns.delete(id);
        const ended = early ?? (await new Promise<Record<string, any>>((resolve, reject) => (turnWaiter = { id, resolve, reject })));
        turn.activeTurnId = null;
        queue.push({
          type: 'usage',
          inputTokens: usage.input,
          outputTokens: usage.output,
          ...(usage.cacheRead !== undefined ? { cacheReadTokens: usage.cacheRead } : {}),
          ...(usage.thought !== undefined ? { thoughtTokens: usage.thought } : {}),
        });
        const currentError = lastError as string | null;
        if (ended.status === 'failed' && !currentError?.startsWith('[billing_fatal]')) {
          lastError = String(ended.error?.message ?? currentError ?? '未知错误');
        }
        return String(ended.status ?? '');
      };

      let status = await prompt(spec.prompt);
      for (let n = 0; !chat && n < MAX_CONTINUATIONS && status === 'completed' && turn.denials.length && !turn.cancelled; n++) {
        status = await prompt(continuationPrompt(turn.denials.splice(0)));
      }
      const textOf = (): string => messages.join('\n\n');
      let finalText = textOf();
      let result = spec.mode === 'employee' && status === 'completed' ? extractTaskResult(finalText) : null;
      if (spec.mode === 'employee' && status === 'completed' && !result && !turn.cancelled) {
        status = await prompt(RESULT_FOLLOW_UP);
        finalText = textOf();
        result = status === 'completed' ? extractTaskResult(finalText) : null;
      }
      if (status === 'completed') finish({ type: 'completed', result, finalText });
      else finish({ type: 'failed', error: turn.cancelled || status === 'interrupted' ? '轮次已取消' : `codex 轮次失败：${lastError ?? status}` });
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

  async respondQuestion(questionId: string, answers: QuestionAnswers | null): Promise<void> {
    for (const t of this.turns.values()) {
      const reply = t.questions.get(questionId);
      if (reply) {
        t.questions.delete(questionId);
        reply(answers);
        return;
      }
    }
  }

  /** 对话中 Codex 主动发来的请求：授权与提问转给用户，其余明确拒绝，不让它一直等 */
  private onChatRequest(r: {
    turn: CodexTurn;
    spec: TurnSpec;
    id: number | string;
    method: string;
    p: Record<string, any>;
    reply: (result: Record<string, unknown>) => void;
    files: readonly string[];
  }): void {
    const { turn, spec, method, p, reply } = r;
    const key = `${String(p.itemId ?? 'item')}:${String(r.id)}`;
    const ask = (toolName: string, input: Record<string, unknown>, answer: (d: ApprovalDecision) => void, grant?: string): void => {
      if (turn.cancelled) return answer({ behavior: 'deny', message: '轮次已取消' });
      const granted = this.sessionGrants.get(turn.threadId ?? '');
      if (spec.chatPermission === 'full' || (grant !== undefined && granted?.has(grant))) return answer({ behavior: 'allow' });
      turn.approvals.set(key, (d) => {
        if (d.behavior === 'allow' && d.scope === 'session' && grant !== undefined && turn.threadId) {
          this.sessionGrants.set(turn.threadId, new Set([...(this.sessionGrants.get(turn.threadId) ?? []), grant]));
        }
        answer(d);
      });
      turn.queue.push({ type: 'approval_required', request: { approvalId: key, toolName, input, canAllowSession: grant !== undefined } });
    };
    const decide = (d: ApprovalDecision): void => reply({ decision: d.behavior === 'deny' ? 'decline' : d.scope === 'session' ? 'acceptForSession' : 'accept' });
    const reason = typeof p.reason === 'string' && p.reason ? { reason: p.reason } : {};
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const command = unwrapShellCommand(String(p.command ?? ''));
        const network = p.networkApprovalContext ? { network: p.networkApprovalContext } : {};
        const cwd = typeof p.cwd === 'string' ? p.cwd : spec.cwd;
        return ask('Bash', { command, cwd, ...reason, ...network }, decide, JSON.stringify(['command', cwd, command, p.networkApprovalContext ?? null]));
      }
      case 'item/fileChange/requestApproval':
        return ask('Edit', { file_paths: r.files, ...reason }, decide, r.files.length ? JSON.stringify(['files', [...r.files].sort()]) : undefined);
      case 'item/permissions/requestApproval':
        return ask(
          'codex:permissions',
          { permissions: p.permissions ?? {}, ...reason },
          (d) => reply(d.behavior === 'deny' ? { permissions: {}, scope: 'turn' } : { permissions: p.permissions ?? {}, scope: d.scope === 'session' ? 'session' : 'turn' }),
          JSON.stringify(['permissions', p.permissions ?? null]),
        );
      case 'mcpServer/elicitation/request': {
        // 没有表单字段的是「是否允许调用这个 MCP 工具」；要填表或打开网页的暂不支持
        const fields = p.requestedSchema?.properties;
        const plain = p.mode !== 'url' && (!fields || Object.keys(fields).length === 0);
        if (!plain) return reply({ action: 'decline', content: null, _meta: null });
        return ask(`mcp:${String(p.serverName)}`, { message: String(p.message ?? '') }, (d) =>
          reply(d.behavior === 'deny' ? { action: 'decline', content: null, _meta: null } : { action: 'accept', content: {}, _meta: null }),
        );
      }
      case 'item/tool/requestUserInput': {
        const list = (Array.isArray(p.questions) ? p.questions : []) as Array<Record<string, any>>;
        if (turn.cancelled || !list.length) return reply({ answers: {} });
        const questions: ToolQuestion[] = list.map((q) => ({
          id: String(q.id),
          question: String(q.question ?? ''),
          options: ((Array.isArray(q.options) ? q.options : []) as Array<Record<string, unknown>>).map((o) => ({
            label: String(o.label ?? ''),
            ...(typeof o.description === 'string' && o.description ? { detail: o.description } : {}),
          })),
          multiSelect: false,
          ...(q.isSecret === true ? { secret: true } : {}),
        }));
        turn.questions.set(key, (a) => reply({ answers: Object.fromEntries(Object.entries(a ?? {}).map(([k, v]) => [k, { answers: [...v] }])) }));
        turn.queue.push({ type: 'question_required', questionId: key, questions });
        return;
      }
      default:
        turn.send({ id: r.id, error: { code: -32601, message: `XKeel 不支持 ${method}` } });
    }
  }

  async cancel(turnId: string): Promise<void> {
    const t = this.turns.get(turnId);
    if (!t) return;
    t.cancelled = true;
    for (const reply of t.approvals.values()) reply({ behavior: 'deny', message: '轮次已取消' });
    t.approvals.clear();
    for (const reply of t.questions.values()) reply(null);
    t.questions.clear();
    if (t.threadId && t.activeTurnId) {
      // 先按协议打断，给 Codex 收尾（保存线程，便于之后续接），再回收进程组
      t.send({ id: `interrupt-${Date.now()}`, method: 'turn/interrupt', params: { threadId: t.threadId, turnId: t.activeTurnId } });
      await Promise.race([t.runDone, new Promise((r) => setTimeout(r, CANCEL_GRACE_MS))]);
    }
    await t.proc.kill();
  }

  async close(): Promise<void> {
    await Promise.all([...this.turns.keys()].map((id) => this.cancel(id)));
  }
}

type NotifyHandler = (method: string, params: Record<string, any>) => void;

/** stdio JSON-RPC 客户端（NDJSON） */
function rpcClient(proc: AgentProcess, debugRaw?: (direction: 'in' | 'out', line: string) => void) {
  const pending = new Map<number, { resolve: (r: Record<string, any>) => void; reject: (e: Error) => void }>();
  let nextId = 0;
  let notifyHandler: NotifyHandler = () => {};
  let requestHandler: (id: number | string, method: string, params: Record<string, any>) => void = () => {};
  const send = (msg: RpcMessage): void => {
    if (!proc.child.stdin.writable) return;
    const line = JSON.stringify({ jsonrpc: '2.0', ...msg });
    debugRaw?.('out', line);
    proc.raw?.write('out', line);
    proc.child.stdin.write(`${line}\n`);
  };
  onLines(proc.child.stdout, (line) => {
    debugRaw?.('in', line);
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
      if (!p) return;
      pending.delete(msg.id as number);
      if (msg.error) p.reject(new Error(`codex 错误 ${msg.error.code}：${msg.error.message}`));
      else p.resolve(msg.result ?? {});
    } else if (msg.id !== undefined && msg.method !== undefined) {
      requestHandler(msg.id, msg.method, msg.params ?? {});
    } else if (msg.method !== undefined) {
      notifyHandler(msg.method, msg.params ?? {});
    }
  });
  const client = {
    send,
    call(method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<Record<string, any>> {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = timeoutMs
          ? setTimeout(() => {
              pending.delete(id);
              reject(new Error(`codex 请求 ${method} 超时`));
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
        send({ id, method, params });
      });
    },
    notify(method: string, params: Record<string, unknown>): void {
      send({ method, params });
    },
    notifyInterrupt(threadId: string, turnId: string): void {
      send({ id: `interrupt-${Date.now()}`, method: 'turn/interrupt', params: { threadId, turnId } });
    },
    onNotify(h: NotifyHandler): void {
      notifyHandler = h;
    },
    onRequest(h: (id: number | string, method: string, params: Record<string, any>) => void): void {
      requestHandler = h;
    },
    failAll(e: Error): void {
      for (const p of pending.values()) p.reject(e);
      pending.clear();
    },
  };
  return client;
}
