/**
 * ClaudeAdapter（RFC §7.3-2）：`claude -p --output-format stream-json`。
 *
 * - 主管模式：内置工具只给 Read / Glob / Grep，`dontAsk` + `--permission-prompts none`，
 *   只挂载 xkeel MCP（`--strict-mcp-config`），物理只读；
 * - 员工模式：PreToolUse Hook 拦截每一次工具调用（含只读），转交 Daemon 的 RiskPolicyEngine 判定，
 *   需要老板拍板时 Hook 挂起等待；Hook 本身异常则拒绝（fail closed）；
 *   `dontAsk` + `--permission-prompts none` 兜底：没经过 Hook 放行、又需要授权的调用一律拒绝。
 * - 对话模式（chat，ADR-0004）：按原生方式启动，加载用户自己的设置、规则文件、Skills 与 MCP；权限请求和提问走
 *   stream-json 控制协议（`--permission-prompt-tool stdio`），不经过 Hook 与风控。
 * - 主管与员工模式只加载 `--settings` 注入的配置（`--setting-sources ""`），用户 / 项目里的 settings 与 Hook 不生效。
 * - 增量信息一律放在 user message（规避 `--system-prompt-snapshot`），续接用 `--resume`。
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  stripWindowsVerbatimPrefix,
  type AdapterCapabilities,
  type AdapterModelEffortOption,
  type AdapterModelOption,
  type AgentEvent,
  type AgentRuntimeAdapter,
  type ApprovalDecision,
  type ProbeResult,
  type QuestionAnswers,
  type ToolQuestion,
  type TurnHandle,
  type TurnSpec,
} from '@xkeel/core';

import { isOsSandboxConfiguredAndAvailable, resolveTurnSandboxPlan, wrapInSandbox, type OsSandboxConfig } from './agent-sandbox.ts';
import { HookBridge, type HookVerdict } from './hook-bridge.ts';
import { agentEnv, chatEnv, EventQueue, makeTurnDir, onLines, runQuick, spawnAgent, type AgentProcess } from './process.ts';
import type { RawLog } from '../runtime/raw-log.ts';
import { extractTaskResult, parseTaskResult, TASK_RESULT_JSON_SCHEMA } from './task-result.ts';

export const CLAUDE_CAPABILITIES: AdapterCapabilities = {
  streamEvents: true,
  resume: true,
  structuredOutput: true,
  midTurnInput: false,
  approvalCallback: true,
  mcp: true,
  sandbox: false,
};

/**
 * Hook 脚本与当前模块同目录、同扩展名（Phase 3c §6.2）：源码运行是 adapters/claude-hook.ts；
 * 打包后本模块并入 daemon/main.mjs，对应 daemon/claude-hook.mjs。
 */
export function hookScriptFor(moduleUrl: string): string {
  const file = fileURLToPath(moduleUrl);
  return path.join(path.dirname(file), `claude-hook${path.extname(file) || '.ts'}`);
}
export const CLAUDE_HOOK_SCRIPT = hookScriptFor(import.meta.url);

const HOOK_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
/** Windows Hook 命令禁止出现的双引号与 Shell 注入元字符（防止 cmd.exe / Git Bash 二次解析或变量展开） */
const WIN_HOOK_FORBIDDEN_META_RE = /["`$%!&|<>^;]/;
const SAFE_UNQUOTED_WIN_TOKEN_RE = /^[A-Za-z0-9_./:@=+-]+$/;
const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

function formatPosixHookArg(arg: string): string {
  if (HOOK_CONTROL_CHAR_RE.test(arg)) {
    throw new Error(`Claude Hook 参数包含非法控制字符：${JSON.stringify(arg)}`);
  }
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function formatWindowsHookArg(rawArg: string, index: number): string {
  const arg = stripWindowsVerbatimPrefix(rawArg);
  if (HOOK_CONTROL_CHAR_RE.test(arg) || WIN_HOOK_FORBIDDEN_META_RE.test(arg)) {
    throw new Error(`Windows Claude Hook 参数包含非法控制字符或 Shell 元字符：${JSON.stringify(rawArg)}`);
  }
  if (arg === '') return '""';

  let normalized = arg;
  if (index === 0) {
    // 可执行文件保留单反斜杠以同时兼容 cmd.exe 与 Git Bash，仅折叠非法连续反斜杠（保留 UNC 开头 \\）
    const isUnc = normalized.startsWith('\\\\');
    const body = isUnc ? normalized.slice(2) : normalized;
    normalized = (isUnc ? '\\\\' : '') + body.replace(/\\{2,}/g, '\\');
  } else if (WIN_DRIVE_PATH_RE.test(normalized)) {
    // 非首参的 Windows 盘符路径（脚本与 token 文件路径）统一使用正斜杠，彻底避免被 Git Bash / cmd.exe 二次转义
    normalized = normalized.replaceAll('\\', '/').replace(/\/{2,}/g, '/');
  } else if (normalized.startsWith('\\\\')) {
    // 非首参 UNC 路径转为 //server/share/...，避免双反斜杠在 POSIX Shell 中被折叠
    normalized = '//' + normalized.slice(2).replaceAll('\\', '/').replace(/\/{2,}/g, '/');
  } else if (normalized.includes('\\')) {
    normalized = normalized.replaceAll('\\', '/').replace(/\/{2,}/g, '/');
  }

  // 尾部反斜杠会转义闭合双引号，拒绝（非盘符根情形）
  if (normalized.endsWith('\\')) {
    throw new Error(`Windows Claude Hook 参数不得以反斜杠结尾：${JSON.stringify(rawArg)}`);
  }

  if (SAFE_UNQUOTED_WIN_TOKEN_RE.test(normalized)) {
    return normalized;
  }
  return `"${normalized}"`;
}

/**
 * 跨平台构造 Claude Code PreToolUse Hook 命令行字符串（AC-5 / design.md §3.3）：
 * - POSIX：严格单引号安全引用（内部 `'` 转 `'\''`），零变量展开与命令注入风险；
 * - Windows：杜绝 `JSON.stringify` 产生的双反斜杠破坏，剥离 `\\?\` 前缀、脚本/文件参数转为 `/`、
 *   含空格或单引号路径使用双引号安全包裹，并拒绝任何控制字符或 Shell 注入元字符。
 */
export function formatHookCommand(argv: readonly string[], platform: NodeJS.Platform = process.platform): string {
  if (argv.length === 0) {
    throw new Error('Claude Hook 命令参数列表不能为空');
  }
  if (platform === 'win32') {
    return argv.map((arg, idx) => formatWindowsHookArg(arg, idx)).join(' ');
  }
  return argv.map((arg) => formatPosixHookArg(arg)).join(' ');
}

/** 员工可用的内置工具；未列出的（如子 Agent、Notebook）一律不开放 */
export const CLAUDE_EMPLOYEE_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Glob', 'Grep', 'TodoWrite', 'WebFetch', 'WebSearch'];
/** 经 Hook 转交 Daemon 判定的工具（TodoWrite 只改 Agent 自己的待办清单，不拦） */
const EMPLOYEE_HOOK_MATCHER = 'Bash|Read|Edit|Write|MultiEdit|Glob|Grep|WebFetch|WebSearch|NotebookEdit|Task|mcp__.*';
const MANAGER_TOOLS = ['Read', 'Glob', 'Grep'];

export interface ClaudeAdapterOptions {
  readonly bin?: string;
  /** Hook 等待审批的上限（秒），须大于 Daemon 的审批等待上限，确保先由 Daemon 主动答复 */
  readonly hookTimeoutSec: number;
  readonly bridge?: HookBridge;
  /** 用 OS 沙箱包裹 claude 进程（null 表示不包裹）；protectDirs 为额外禁读目录（Daemon 运行态目录等） */
  readonly osSandbox?: OsSandboxConfig | null;
  /** 原始事件日志（第 7 批）：每轮一个脱敏后的 JSONL 文件；不传则不记录 */
  readonly rawLog?: RawLog | null;
  /** PreToolUse Hook 脚本；默认 CLAUDE_HOOK_SCRIPT（测试可替换） */
  readonly hookScript?: string;
}

interface ClaudeTurn {
  readonly proc: AgentProcess;
  readonly queue: EventQueue<AgentEvent>;
  readonly approvals: Map<string, (d: ApprovalDecision) => void>;
  readonly questions: Map<string, (a: QuestionAnswers | null) => void>;
  cancelled: boolean;
}

interface ClaudeModelInfo {
  readonly value: string;
  readonly resolved: string;
  readonly label: string;
  readonly more: boolean;
  readonly efforts: readonly string[];
}

const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_TTL_MS = 60 * 60_000;
const EFFORT_LABELS: Readonly<Record<string, string>> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' };

/** 解析握手回包里的 models；没有可用条目时返回 null（旧版 Claude Code 不带这一项） */
function parseClaudeModels(raw: unknown): readonly ClaudeModelInfo[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ClaudeModelInfo[] = [];
  for (const item of raw as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (typeof m.value !== 'string' || !m.value || typeof m.displayName !== 'string' || !m.displayName) continue;
    out.push({
      value: m.value,
      resolved: typeof m.resolvedModel === 'string' && m.resolvedModel ? m.resolvedModel : m.value,
      label: m.displayName,
      more: m.overflow === true,
      efforts: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter((e): e is string => typeof e === 'string') : [],
    });
  }
  return out.some((m) => m.value !== 'default') ? out : null;
}

export class ClaudeAdapter implements AgentRuntimeAdapter {
  readonly adapterType = 'claude';
  private readonly bin: string;
  private readonly hookTimeoutSec: number;
  private readonly bridge: HookBridge;
  private readonly ownsBridge: boolean;
  private readonly osSandbox: OsSandboxConfig | null;
  private readonly rawLog: RawLog | null;
  private readonly hookScript: string;
  private readonly turns = new Map<string, ClaudeTurn>();
  /** 会话 id → 「本会话都允许」的规则；每轮是新进程，续接时要重新带上 */
  private readonly sessionGrants = new Map<string, PermissionUpdate[]>();

  constructor(opts: ClaudeAdapterOptions) {
    this.bin = opts.bin ?? 'claude';
    this.hookTimeoutSec = opts.hookTimeoutSec;
    this.bridge = opts.bridge ?? new HookBridge();
    this.ownsBridge = !opts.bridge;
    this.osSandbox = opts.osSandbox ?? null;
    this.rawLog = opts.rawLog ?? null;
    this.hookScript = opts.hookScript ?? CLAUDE_HOOK_SCRIPT;
  }

  /** Hook 是审批拦截的一环：脚本缺失（安装包不完整）时整个适配器不可用，绝不在没有 Hook 的情况下运行 claude */
  unusableReason(): string | null {
    return existsSync(this.hookScript) ? null : `审批 Hook 脚本缺失（${path.basename(this.hookScript)}），安装包可能不完整，请重新安装 XKeel`;
  }

  private get capabilities(): AdapterCapabilities {
    return { ...CLAUDE_CAPABILITIES, sandbox: isOsSandboxConfiguredAndAvailable(this.osSandbox) };
  }

  private cachedApiProvider: string | null = null;

  /** 上次向 Claude Code 读到的模型列表（null 表示还没读到） */
  private cachedCatalog: { readonly at: number; readonly models: readonly ClaudeModelInfo[] } | null = null;

  /** 没读到官方列表时的兜底名称：只写认得出的版本号，别名不猜版本 */
  private formatClaudeLabel(id: string): string {
    const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-.](\d{1,2})(?!\d))?(?:-\d{8})?(.*)$/i.exec(id);
    const family = m?.[1] ?? (/^(?:opus|sonnet|haiku|fable)$/.test(id) ? id : null);
    if (!family) return id;
    const name = family[0]!.toUpperCase() + family.slice(1).toLowerCase();
    return m ? `${name} ${m[2]}${m[3] ? `.${m[3]}` : ''}${m[4]!.replace(/-/g, ' ')}` : name;
  }

  /**
   * 向 Claude Code 读取它自己 `/model` 菜单里的模型列表：只做启动握手，不发消息，不消耗额度。
   * 关掉用户的 Hook 与 MCP，不留会话记录；回包里的账号信息一律丢弃。
   */
  private async fetchCatalog(): Promise<readonly ClaudeModelInfo[] | null> {
    const tmp = makeTurnDir('claude');
    let proc: AgentProcess | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const settings = path.join(tmp.dir, 'settings.json');
      writeFileSync(settings, JSON.stringify({ disableAllHooks: true }), { mode: 0o600 });
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--settings', settings];
      const p = (proc = spawnAgent(this.bin, args, { cwd: tmp.dir, env: chatEnv({}) }));
      p.child.stdin.on('error', () => undefined);
      return await new Promise<readonly ClaudeModelInfo[] | null>((resolve) => {
        timer = setTimeout(() => resolve(null), CATALOG_TIMEOUT_MS);
        void p.exited.then(() => resolve(null));
        onLines(p.child.stdout, (line) => {
          try {
            const msg = JSON.parse(line) as { type?: unknown; response?: { response?: { models?: unknown } } };
            if (msg.type === 'control_response') resolve(parseClaudeModels(msg.response?.response?.models));
          } catch {
            // 非 JSON 行忽略
          }
        });
        p.child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`);
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      await proc?.kill(500);
      tmp.dispose();
    }
  }

  /** Claude Code 会自己升级，所以缓存过期后重新读；读取失败时保留上次的结果 */
  private async refreshCatalog(force: boolean): Promise<void> {
    if (!force && this.cachedCatalog && Date.now() - this.cachedCatalog.at < CATALOG_TTL_MS) return;
    const models = await this.fetchCatalog();
    if (models) this.cachedCatalog = { at: Date.now(), models };
  }

  private effortsForClaudeModel(id: string): readonly AdapterModelEffortOption[] {
    if (/haiku/i.test(id)) {
      return [
        { id: 'low', label: 'Low' },
        { id: 'medium', label: 'Medium' },
        { id: 'high', label: 'High' },
      ];
    }
    return [
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium' },
      { id: 'high', label: 'High' },
      { id: 'xhigh', label: 'Extra High' },
      { id: 'max', label: 'Max' },
    ];
  }

  /**
   * 模型列表：以 Claude Code 自己给出的为准，再补用户配置里的；没读到时才从本机配置与使用记录推断。
   * 只读非敏感的模型配置（绝不触碰凭据字段）：
   * - 直连 Anthropic 官方（firstParty 且未设 ANTHROPIC_BASE_URL）时，严格过滤掉历史第三方路由前缀模型（如 vendor/model）；
   * - 仅在用户实际启用自定义 ANTHROPIC_BASE_URL 网关时，才纳入自定义渠道模型。
   */
  private discoverLocalModels(apiProvider: string | null): AdapterModelOption[] {
    const dir = path.join(homedir(), '.claude');
    let settings: {
      model?: unknown;
      availableModels?: unknown;
      effortLevel?: unknown;
      env?: Record<string, unknown>;
    } = {};
    try {
      const settingsPath = path.join(dir, 'settings.json');
      if (existsSync(settingsPath)) {
        settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as typeof settings;
      }
    } catch {
      // 忽略损坏的本地配置文件
    }

    const env = settings.env ?? {};
    const hasCustomBaseUrl = Boolean(
      (typeof env.ANTHROPIC_BASE_URL === 'string' && env.ANTHROPIC_BASE_URL.trim()) ||
      (process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_BASE_URL.trim()),
    );
    const directOfficial = !hasCustomBaseUrl && apiProvider !== 'thirdParty';
    const rawEffort = typeof settings.effortLevel === 'string' ? settings.effortLevel.trim().toLowerCase() : '';
    const defaultEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(rawEffort) ? rawEffort : 'medium';

    const out: AdapterModelOption[] = [];
    const seen = new Set<string>();
    const push = (m: { id: string; label: string; efforts: readonly AdapterModelEffortOption[]; isDefault: boolean; resolvedId?: string; more?: boolean }) => {
      seen.add(m.id);
      const effDefault = m.efforts.some((e) => e.id === defaultEffort) ? defaultEffort : 'medium';
      out.push({
        id: m.id,
        label: m.label,
        ...(m.isDefault ? { isDefault: true } : {}),
        ...(m.resolvedId && m.resolvedId !== m.id ? { resolvedId: m.resolvedId } : {}),
        ...(m.more ? { more: true } : {}),
        ...(m.efforts.length ? { efforts: m.efforts, defaultEffort: effDefault, effortTitle: '推理强度（--effort）' } : {}),
      });
    };
    const add = (id: string, isDefault = false) => {
      const clean = id.trim();
      if (!clean || seen.has(clean)) return;
      // 直连官方时剔除第三方路由前缀（如 xuedingtoken/...、derouter-ai/...）
      if (directOfficial && clean.includes('/')) return;
      push({ id: clean, label: this.formatClaudeLabel(clean), efforts: this.effortsForClaudeModel(clean), isDefault });
    };

    const catalog = this.cachedCatalog?.models;
    if (catalog) {
      const listed = catalog.filter((m) => m.value !== 'default');
      const configured = typeof settings.model === 'string' ? settings.model.trim() : '';
      const wanted = configured && configured !== 'default' ? configured : (catalog.find((m) => m.value === 'default')?.resolved ?? '');
      const current = listed.find((m) => m.value === wanted) ?? listed.find((m) => m.resolved === wanted);
      if (!current && wanted) add(wanted, true);
      for (const m of listed) {
        if (seen.has(m.value)) continue;
        push({
          id: m.value,
          label: m.label,
          efforts: m.efforts.map((e) => ({ id: e, label: EFFORT_LABELS[e] ?? e })),
          isDefault: m === current,
          resolvedId: m.resolved,
          more: m.more,
        });
        seen.add(m.resolved);
      }
      if (directOfficial) return out;
    }

    if (typeof settings.model === 'string' && settings.model.trim()) add(settings.model, !catalog);
    if (Array.isArray(settings.availableModels)) {
      for (const item of settings.availableModels) {
        if (typeof item === 'string') add(item);
      }
    }
    for (const k of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL']) {
      const v = env[k];
      if (typeof v === 'string') add(v);
    }
    if (!directOfficial && typeof env.CLAUDE_CODE_MODEL_CAPABILITIES === 'string') {
      for (const entry of env.CLAUDE_CODE_MODEL_CAPABILITIES.split(';')) {
        const id = entry.split('=')[0]?.trim();
        if (id) add(id);
      }
    }
    try {
      const statsPath = path.join(dir, 'stats-cache.json');
      if (existsSync(statsPath)) {
        const st = JSON.parse(readFileSync(statsPath, 'utf8')) as { modelUsage?: Record<string, unknown> };
        for (const id of Object.keys(st.modelUsage ?? {})) {
          if (directOfficial && !/^claude-(opus|sonnet|haiku)-/i.test(id)) continue;
          add(id);
        }
      }
    } catch {
      // 忽略统计缓存异常
    }
    if (catalog) return out;
    // Claude Code 原生内置短别名
    add('opus');
    add('sonnet');
    add('haiku');
    return out;
  }

  async listModels(refresh = false): Promise<readonly AdapterModelOption[]> {
    const catalog = this.refreshCatalog(refresh);
    if (refresh || this.cachedApiProvider === null) {
      const auth = await runQuick(this.bin, ['auth', 'status']).catch(() => ({ ok: false, stdout: '' }));
      try {
        const parsed = JSON.parse(auth.stdout) as { apiProvider?: unknown };
        this.cachedApiProvider = typeof parsed.apiProvider === 'string' ? parsed.apiProvider : null;
      } catch {
        // 保留现状
      }
    }
    await catalog;
    return this.discoverLocalModels(this.cachedApiProvider);
  }

  async probe(): Promise<ProbeResult> {
    const version = await runQuick(this.bin, ['--version']).catch(() => ({ ok: false, stdout: '' }));
    if (!version.ok) return { installed: false, version: null, loggedIn: false, capabilities: this.capabilities };
    // 只取 loggedIn 与 apiProvider（直连官方判定），其余账号信息一律丢弃，不进日志
    const auth = await runQuick(this.bin, ['auth', 'status']).catch(() => ({ ok: false, stdout: '' }));
    let loggedIn = false;
    let apiProvider: string | null = null;
    try {
      const parsed = JSON.parse(auth.stdout) as { loggedIn?: unknown; apiProvider?: unknown };
      loggedIn = parsed.loggedIn === true;
      apiProvider = typeof parsed.apiProvider === 'string' ? parsed.apiProvider : null;
    } catch {
      loggedIn = false;
    }
    this.cachedApiProvider = apiProvider;
    if (loggedIn) await this.refreshCatalog(false);
    const models = loggedIn ? this.discoverLocalModels(apiProvider) : [];
    return { installed: true, version: version.stdout.trim().split(/\s+/)[0] ?? null, loggedIn, capabilities: this.capabilities, models };
  }

  async startTurn(spec: TurnSpec): Promise<TurnHandle> {
    if (spec.mode === 'chat') return this.startChat(spec);
    const unusable = this.unusableReason();
    if (unusable) throw new Error(unusable);
    const sbxPlan = resolveTurnSandboxPlan({ tool: 'claude', spec, osSandbox: this.osSandbox, supportsMultiMode: true });
    const queue = new EventQueue<AgentEvent>();
    const approvals = new Map<string, (d: ApprovalDecision) => void>();
    const tmp = makeTurnDir('claude');

    const hook = await this.bridge.register((call) => {
      const t = this.turns.get(spec.turnId);
      if (!t || t.cancelled) return Promise.resolve<HookVerdict>({ allow: false, reason: '轮次已结束' });
      const approvalId = randomUUID();
      return new Promise<HookVerdict>((resolve) => {
        approvals.set(approvalId, (d) => resolve(d.behavior === 'allow' ? { allow: true } : { allow: false, reason: d.message }));
        queue.push({ type: 'approval_required', request: { approvalId, toolName: call.toolName, input: call.input } });
      });
    });

    const secret = (name: string, content: string): string => {
      const file = path.join(tmp.dir, name);
      writeFileSync(file, content, { mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(file, 0o600);
      return file;
    };
    let sbx: ReturnType<typeof wrapInSandbox> | null = null;
    let args: string[];
    try {
      const tokenFile = secret('hook.token', hook.token);
      const hookCommand = formatHookCommand([process.execPath, this.hookScript, hook.url, tokenFile]);
      const settingsFile = secret(
        'settings.json',
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: spec.mode === 'manager' ? MANAGER_TOOLS.join('|') : EMPLOYEE_HOOK_MATCHER,
                hooks: [{ type: 'command', command: hookCommand, timeout: this.hookTimeoutSec }],
              },
            ],
          },
        }),
      );

      args = ['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--settings', settingsFile];
      if (spec.model) args.push('--model', spec.model);
      if (spec.effort) args.push('--effort', spec.effort);
      if (spec.sessionId) args.push('--resume', spec.sessionId);
      // 全档（含 unsandboxed）均保留 PreToolUse Hook 审批桥与 dontAsk，绝不传 --dangerously-skip-permissions
      args.push('--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--strict-mcp-config');
      if (spec.mode === 'manager') {
        const servers: Record<string, unknown> = {};
        for (const s of spec.mcpServers ?? []) servers[s.name] = { type: 'http', url: s.url, headers: { Authorization: `Bearer ${s.bearer}` } };
        const mcpFile = secret('mcp.json', JSON.stringify({ mcpServers: servers }));
        args.push('--tools', MANAGER_TOOLS.join(','), '--mcp-config', mcpFile);
        args.push('--allowedTools', ...MANAGER_TOOLS, ...(spec.mcpServers ?? []).map((s) => `mcp__${s.name}__*`));
      } else {
        args.push('--tools', CLAUDE_EMPLOYEE_TOOLS.join(','), '--json-schema', TASK_RESULT_JSON_SCHEMA);
      }
      // `--allowedTools` 是可变长参数，prompt 前必须加 `--`
      args.push('--', spec.prompt);

      sbx =
        sbxPlan.useOsSandbox && sbxPlan.sandboxConfig
          ? wrapInSandbox(this.bin, args, {
              tool: 'claude',
              cwd: spec.cwd,
              readOnly: sbxPlan.readOnly,
              protectDirs: sbxPlan.sandboxConfig.protectDirs,
              turnConfigDirs: [tmp.dir],
              ...(sbxPlan.sandboxConfig.dataDir ? { dataDir: sbxPlan.sandboxConfig.dataDir } : {}),
              ...(sbxPlan.projectCacheDir ? { projectCacheDir: sbxPlan.projectCacheDir } : {}),
              ...(sbxPlan.extraReadPaths ? { extraReadPaths: sbxPlan.extraReadPaths } : {}),
              ...(sbxPlan.extraWritePaths ? { extraWritePaths: sbxPlan.extraWritePaths } : {}),
            })
          : null;
    } catch (e) {
      hook.unregister();
      tmp.dispose();
      sbx?.dispose();
      throw e;
    }
    // Claude 的 prompt 走命令行参数、MCP 凭据在 0600 配置文件里：原始日志只记 stdout / stderr
    const raw = spec.recordRawLog === true ? (this.rawLog?.open(spec.turnId, (spec.mcpServers ?? []).map((m) => m.bearer)) ?? null) : null;
    // CLAUDE_CODE_TMPDIR：Claude 的 Bash 工具把 cwd 跟踪文件写到 `$CLAUDE_CODE_TMPDIR/claude-<id>-cwd`（缺省 /tmp），
    // 指向本轮临时目录后沙箱里不再报 operation not permitted（2026-12-03 实测，见 Web 控制台设计 §7）
    // CLAUDE_CODE_DISABLE_AUTO_MEMORY：员工 / 主管的上下文由 XKeel 管，不让 Claude 往 ~/.claude/projects/*/memory 写记忆（2026-12-03）
    const env = agentEnv({
      ...spec.env,
      ...sbxPlan.cacheEnv,
      ...(sbx ? { TMPDIR: sbx.tmpDir, CLAUDE_CODE_TMPDIR: sbx.tmpDir } : {}),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
    const proc = sbx ? spawnAgent(sbx.bin, sbx.args, { cwd: spec.cwd, env, raw }) : spawnAgent(this.bin, args, { cwd: spec.cwd, env, raw });
    proc.child.stdin.end();
    const turn: ClaudeTurn = { proc, queue, approvals, questions: new Map(), cancelled: false };
    this.turns.set(spec.turnId, turn);

    let finished = false;
    let lastText = '';
    onLines(proc.child.stdout, (line) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      for (const ev of translate(msg, (t) => (lastText = t), () => lastText)) {
        if (ev.type === 'completed' || ev.type === 'failed') finished = true;
        queue.push(ev);
      }
    });

    void proc.exited.then(({ code, signal }) => {
      if (!finished) {
        queue.push({
          type: 'failed',
          error: turn.cancelled ? '轮次已取消' : `claude 进程退出（code=${code ?? 'null'}，signal=${signal ?? 'null'}）：${proc.stderrTail().slice(-500)}`,
        });
      }
      for (const resolve of approvals.values()) resolve({ behavior: 'deny', message: '轮次已结束' });
      approvals.clear();
      queue.close();
      hook.unregister();
      tmp.dispose();
      sbx?.dispose();
      this.turns.delete(spec.turnId);
    });

    return { turnId: spec.turnId, events: queue };
  }

  async respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
    for (const t of this.turns.values()) {
      const resolve = t.approvals.get(approvalId);
      if (resolve) {
        t.approvals.delete(approvalId);
        resolve(decision);
        return;
      }
    }
  }

  async respondQuestion(questionId: string, answers: QuestionAnswers | null): Promise<void> {
    for (const t of this.turns.values()) {
      const resolve = t.questions.get(questionId);
      if (resolve) {
        t.questions.delete(questionId);
        resolve(answers);
        return;
      }
    }
  }

  private async startChat(spec: TurnSpec): Promise<TurnHandle> {
    resolveTurnSandboxPlan({ tool: 'claude', spec, osSandbox: null, supportsMultiMode: true });
    const queue = new EventQueue<AgentEvent>();
    const tmp = makeTurnDir('claude');
    const grants = [...((spec.sessionId && this.sessionGrants.get(spec.sessionId)) || [])];
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio'];
    if (spec.model) args.push('--model', spec.model);
    if (spec.effort) args.push('--effort', spec.effort);
    if (spec.sessionId) args.push('--resume', spec.sessionId);
    if (spec.chatPermission === 'full') args.push('--permission-mode', 'bypassPermissions');
    else if (grants.some((g) => g.type === 'setMode')) args.push('--permission-mode', 'acceptEdits');
    const dirs = grants.flatMap((g) => (g.type === 'addDirectories' ? g.directories : []));
    if (dirs.length) args.push('--add-dir', ...dirs);
    const servers = spec.mcpServers ?? [];
    const rules = grants.flatMap((g) => (g.type === 'addRules' ? g.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)) : []));
    const allowed = [...servers.map((s) => `mcp__${s.name}__*`), ...rules];
    if (allowed.length) args.push('--allowedTools', ...allowed);
    let proc: AgentProcess;
    try {
      if (servers.length) {
        const file = path.join(tmp.dir, 'mcp.json');
        const mcpServers = Object.fromEntries(servers.map((s) => [s.name, { type: 'http', url: s.url, headers: { Authorization: `Bearer ${s.bearer}` } }]));
        writeFileSync(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
        args.push('--mcp-config', file);
      }
      const raw = spec.recordRawLog === true ? (this.rawLog?.open(spec.turnId, servers.map((m) => m.bearer)) ?? null) : null;
      proc = spawnAgent(this.bin, args, { cwd: spec.cwd, env: chatEnv(spec.env), raw });
    } catch (e) {
      tmp.dispose();
      throw e;
    }
    const turn: ClaudeTurn = { proc, queue, approvals: new Map(), questions: new Map(), cancelled: false };
    this.turns.set(spec.turnId, turn);
    // 进程已退出时写入会报 EPIPE；真正的失败原因由下面的退出处理上报
    proc.child.stdin.on('error', () => undefined);
    const send = (msg: unknown): void => {
      if (proc.child.stdin.writable) proc.child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    let sessionId = spec.sessionId ?? null;
    let finished = false;
    let lastText = '';
    const onControl = (requestId: string, req: Record<string, unknown>): void => {
      const input = (req.input ?? {}) as Record<string, unknown>;
      const reply = (response: Record<string, unknown>): void => send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
      if (req.subtype !== 'can_use_tool' || typeof req.tool_name !== 'string') {
        send({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `XKeel 不支持 ${String(req.subtype)}` } });
        return;
      }
      if (turn.cancelled) return reply({ behavior: 'deny', message: '轮次已取消' });
      const questions = req.tool_name === 'AskUserQuestion' ? claudeQuestions(input) : null;
      if (questions) {
        turn.questions.set(requestId, (a) =>
          reply(
            a
              ? { behavior: 'allow', updatedInput: { ...input, answers: Object.fromEntries(questions.map((q) => [q.question, (a[q.id] ?? []).join(', ')])) } }
              : { behavior: 'deny', message: '用户没有回答这个问题' },
          ),
        );
        queue.push({ type: 'question_required', questionId: requestId, questions });
        return;
      }
      if (spec.chatPermission === 'full') return reply({ behavior: 'allow', updatedInput: input });
      const updates = sessionUpdates(req.permission_suggestions);
      turn.approvals.set(requestId, (d) => {
        if (d.behavior === 'deny') return reply({ behavior: 'deny', message: d.message });
        const remember = d.scope === 'session' ? updates : [];
        if (remember.length && sessionId) this.sessionGrants.set(sessionId, [...(this.sessionGrants.get(sessionId) ?? []), ...remember]);
        reply({ behavior: 'allow', updatedInput: input, ...(remember.length ? { updatedPermissions: remember } : {}) });
      });
      queue.push({ type: 'approval_required', request: { approvalId: requestId, toolName: req.tool_name, input, canAllowSession: updates.length > 0 } });
    };
    onLines(proc.child.stdout, (line) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === 'control_request') return onControl(String(msg.request_id), (msg.request ?? {}) as Record<string, unknown>);
      for (const ev of translate(msg, (t) => (lastText = t), () => lastText)) {
        if (ev.type === 'session_started') sessionId = ev.sessionId;
        if (ev.type === 'completed' || ev.type === 'failed') {
          finished = true;
          proc.child.stdin.end();
        }
        queue.push(ev.type === 'completed' ? { ...ev, result: null } : ev);
      }
    });
    void proc.exited.then(({ code, signal }) => {
      if (!finished) {
        queue.push({
          type: 'failed',
          error: turn.cancelled ? '轮次已取消' : `claude 进程退出（code=${code ?? 'null'}，signal=${signal ?? 'null'}）：${proc.stderrTail().slice(-500)}`,
        });
      }
      turn.approvals.clear();
      turn.questions.clear();
      queue.close();
      tmp.dispose();
      this.turns.delete(spec.turnId);
    });
    send({ type: 'user', message: { role: 'user', content: spec.prompt } });
    return { turnId: spec.turnId, events: queue };
  }

  async cancel(turnId: string): Promise<void> {
    const t = this.turns.get(turnId);
    if (!t) return;
    t.cancelled = true;
    for (const resolve of t.approvals.values()) resolve({ behavior: 'deny', message: '轮次已取消' });
    t.approvals.clear();
    for (const resolve of t.questions.values()) resolve(null);
    t.questions.clear();
    await t.proc.kill();
  }

  async close(): Promise<void> {
    await Promise.all([...this.turns.keys()].map((id) => this.cancel(id)));
    if (this.ownsBridge) await this.bridge.close();
  }
}

type PermissionUpdate =
  | { readonly type: 'addRules'; readonly rules: ReadonlyArray<{ readonly toolName: string; readonly ruleContent?: string }>; readonly behavior: 'allow'; readonly destination: 'session' }
  | { readonly type: 'addDirectories'; readonly directories: readonly string[]; readonly destination: 'session' }
  | { readonly type: 'setMode'; readonly mode: 'acceptEdits'; readonly destination: 'session' };

/**
 * 「本会话都允许」要应用的规则：取自 Claude 的建议，但一律只放进本会话，不写用户的设置文件。
 * 有具体规则时只用规则和目录；只有切换模式的建议（如编辑文件）时才切到 acceptEdits。
 */
export function sessionUpdates(suggestions: unknown): PermissionUpdate[] {
  const out: PermissionUpdate[] = [];
  for (const s of (Array.isArray(suggestions) ? suggestions : []) as Array<Record<string, unknown>>) {
    if (s?.type === 'addRules' && s.behavior === 'allow' && Array.isArray(s.rules)) {
      out.push({ type: 'addRules', rules: s.rules as Array<{ toolName: string; ruleContent?: string }>, behavior: 'allow', destination: 'session' });
    } else if (s?.type === 'addDirectories' && Array.isArray(s.directories)) {
      out.push({ type: 'addDirectories', directories: s.directories as string[], destination: 'session' });
    } else if (s?.type === 'setMode' && s.mode === 'acceptEdits') {
      out.push({ type: 'setMode', mode: 'acceptEdits', destination: 'session' });
    }
  }
  return out.some((u) => u.type === 'addRules') ? out.filter((u) => u.type !== 'setMode') : out;
}

/** AskUserQuestion 的输入 → 统一的问题；格式不认识时返回 null，按普通授权处理 */
function claudeQuestions(input: Record<string, unknown>): ToolQuestion[] | null {
  if (!Array.isArray(input.questions) || !input.questions.length) return null;
  const out: ToolQuestion[] = [];
  for (const [i, q] of (input.questions as Array<Record<string, unknown>>).entries()) {
    if (typeof q?.question !== 'string') return null;
    const options = (Array.isArray(q.options) ? q.options : []) as Array<{ label?: unknown; description?: unknown }>;
    out.push({
      id: `q${i}`,
      question: q.question,
      options: options.flatMap((o) => (typeof o.label === 'string' ? [{ label: o.label, ...(typeof o.description === 'string' ? { detail: o.description } : {}) }] : [])),
      multiSelect: q.multiSelect === true,
    });
  }
  return out;
}

/** stream-json 一行 → 0~N 个统一事件 */
export function translate(msg: Record<string, unknown>, setText: (t: string) => void, getText: () => string): AgentEvent[] {
  const out: AgentEvent[] = [];
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init' && typeof msg.session_id === 'string') out.push({ type: 'session_started', sessionId: msg.session_id });
      break;
    case 'assistant': {
      const content = ((msg.message as { content?: unknown } | undefined)?.content ?? []) as Array<Record<string, unknown>>;
      for (const c of Array.isArray(content) ? content : []) {
        if (c.type === 'text' && typeof c.text === 'string') {
          setText(c.text);
          out.push({ type: 'text_delta', text: c.text });
        } else if (c.type === 'thinking' && typeof c.thinking === 'string') {
          out.push({ type: 'thinking', text: c.thinking });
        } else if (c.type === 'tool_use' && typeof c.name === 'string') {
          out.push({ type: 'tool_call', toolName: c.name, input: c.input ?? {} });
        }
      }
      break;
    }
    case 'rate_limit_event': {
      // 正常请求也会带上额度信息，只有被拒绝时才算限流
      const info = (msg.rate_limit_info ?? {}) as { status?: unknown; resetsAt?: unknown };
      if (info.status === 'rejected') {
        const resetsAt = typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : null;
        out.push({ type: 'rate_limited', retryAfterMs: resetsAt ? Math.max(0, resetsAt - Date.now()) : null });
      }
      break;
    }
    case 'result': {
      const usage = (msg.usage ?? {}) as Record<string, unknown>;
      const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
      const optNum = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
      const cacheReadTokens = optNum(usage.cache_read_input_tokens);
      const cacheWriteTokens = optNum(usage.cache_creation_input_tokens);
      const cost = typeof msg.total_cost_usd === 'number' ? { costUsd: msg.total_cost_usd } : {};
      out.push({
        type: 'usage',
        inputTokens: num(usage.input_tokens) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
        outputTokens: num(usage.output_tokens),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...cost,
      });
      const finalText = typeof msg.result === 'string' ? msg.result : getText();
      if (msg.is_error === true || msg.subtype !== 'success') {
        out.push({ type: 'failed', error: `claude 轮次失败（${String(msg.subtype)}）：${finalText.slice(0, 500)}` });
      } else {
        out.push({ type: 'completed', result: parseTaskResult(msg.structured_output) ?? extractTaskResult(finalText), finalText });
      }
      break;
    }
    default:
      break;
  }
  return out;
}
