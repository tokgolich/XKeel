/**
 * 统一适配层契约 —— 对应 RFC v1.0 §7.1 / §7.2（含 M1 逐轮执行档位与独立缓存增量）。
 * 内核只依赖本契约，绝不耦合任何具体 Agent 工具。
 */
import type { ExecutionMode } from '../risk/risk-policy.ts';

export interface AdapterCapabilities {
  /** 结构化实时事件流 */
  readonly streamEvents: boolean;
  /** 跨轮次会话续接 */
  readonly resume: boolean;
  /** 原生 JSON Schema 最终产出 */
  readonly structuredOutput: boolean;
  /** 运行中流式追加输入 */
  readonly midTurnInput: boolean;
  /** 工具执行前同步双向审批回调 */
  readonly approvalCallback: boolean;
  /** 动态注入带鉴权 HTTP MCP */
  readonly mcp: boolean;
  /** 原生沙箱 / OS 级沙箱经 probe 实测生效（§6.4） */
  readonly sandbox: boolean;
}

export interface AdapterModelEffortOption {
  /** 推理强度值（如 low / medium / high / xhigh / max / none / ultra）或变体标识 */
  readonly id: string;
  /** 展示名称（如 Low / Medium / High / Extra High / Max） */
  readonly label: string;
  /** 若该 Agent 用不同 modelId 对应不同强度（如 agy 的 gemini-4-neon-high），填实际传给引擎的 modelId */
  readonly modelId?: string;
}

export interface AdapterModelOption {
  readonly id: string;
  readonly label: string;
  readonly isDefault?: boolean;
  /** 选用值是别名时，它当前对应的完整模型 ID（用来认出按完整 ID 保存的旧配置） */
  readonly resolvedId?: string;
  /** 较旧的模型，界面收进「更多模型」 */
  readonly more?: boolean;
  /** 该模型支持的推理强度或变体（来自该 Agent 真实能力探测） */
  readonly efforts?: readonly AdapterModelEffortOption[];
  /** 该模型的默认推理强度 id */
  readonly defaultEffort?: string;
  /** 二级菜单标题，默认「推理强度」 */
  readonly effortTitle?: string;
}

export interface ProbeResult {
  readonly installed: boolean;
  readonly version: string | null;
  readonly loggedIn: boolean;
  readonly capabilities: AdapterCapabilities;
  readonly models?: readonly AdapterModelOption[];
}

export interface McpServerSpec {
  readonly name: string;
  readonly url: string;
  /** 轮次级短期 Bearer 凭据；只在内存中传递，严禁写入日志 */
  readonly bearer: string;
}

export interface TurnSpec {
  readonly turnId: string;
  /** 任务 Worktree 或主管只读目录 */
  readonly cwd: string;
  /** 白名单构造后的环境变量 */
  readonly env: Readonly<Record<string, string>>;
  readonly prompt: string;
  /** 存在时续接原会话 */
  readonly sessionId?: string;
  readonly mcpServers?: readonly McpServerSpec[];
  /** manager：只读；employee：后台任务；chat：用户在场的对话，按工具原生方式运行（ADR-0004） */
  readonly mode: 'manager' | 'employee' | 'chat';
  /** 仅 chat：ask 沿用工具自己的权限规则并转达询问；full 对应工具原生的跳过权限模式。缺省 ask */
  readonly chatPermission?: 'ask' | 'full';
  /** 员工配置中的模型（不填则用工具默认模型） */
  readonly model?: string;
  /** 员工配置中的推理强度（如 low / medium / high / xhigh / max；由具体 Agent 适配器映射） */
  readonly effort?: string;
  /** 墙钟超时（毫秒），由 Daemon 统一执行 kill(-pgid) */
  readonly wallClockMs: number;
  /** 本轮实际生效的执行档位；mode === 'manager' 时适配器必须忽略并锁死为只读 + OS 沙箱 */
  readonly executionMode?: ExecutionMode;
  /** 项目手动配置的额外沙箱白名单（仅启用 OS 沙箱时生效，已过受保护路径校验） */
  readonly sandboxExtraPaths?: { readonly read?: readonly string[]; readonly write?: readonly string[] };
  /** 按项目与信任档位隔离的独立缓存目录（绝对路径），由沙箱放行并经环境变量注入 */
  readonly projectCacheDir?: string;
  /** 是否允许本轮写入 raw-log 原始事件帧（fail-closed：缺省 false，仅显式传 true 且挂载 rawLog 时落盘） */
  readonly recordRawLog?: boolean;
}

/**
 * 员工提问（结构化提问选项设计）：字符串为开放式问题（旧格式）；对象可带 2~6 个选项与员工推荐项。
 * 选项文字属于不可信数据，老板选中只是一条答复，不触发任何操作。
 */
export type OpenQuestion =
  | string
  | {
      readonly question: string;
      readonly options?: ReadonlyArray<{ readonly label: string; readonly detail?: string | undefined }> | undefined;
      /** options 的下标 */
      readonly recommended?: number | undefined;
      readonly why_recommended?: string | undefined;
    };

/** TaskResult 契约（RFC §7.2） */
export interface TaskResult {
  readonly status: 'completed' | 'needs_input' | 'blocked';
  readonly summary: string;
  readonly changed_files: readonly string[];
  readonly verification_notes: string;
  readonly open_questions: readonly OpenQuestion[];
  /** 结论与依据（公司模型修订 §7.2）：source 为链接、`文件:行号` 或执行过的命令；Daemon 会核对其中的文件是否存在 */
  readonly evidence?: ReadonlyArray<{ readonly claim: string; readonly source: string }>;
}

export interface ApprovalRequest {
  readonly approvalId: string;
  readonly toolName: string;
  readonly input: unknown;
  /** 工具支持「本会话都允许」（仅 chat） */
  readonly canAllowSession?: boolean;
}

/** 工具在运行中向用户提的问题（仅 chat）；文字属于不可信数据 */
export interface ToolQuestion {
  readonly id: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly detail?: string }>;
  readonly multiSelect: boolean;
  /** 不得记录或回显答案 */
  readonly secret?: boolean;
}

/** 问题 id → 用户的答案（选项文字或自由填写） */
export type QuestionAnswers = Readonly<Record<string, readonly string[]>>;

export type AgentEvent =
  | { readonly type: 'session_started'; readonly sessionId: string }
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'tool_call'; readonly toolName: string; readonly input: unknown }
  | { readonly type: 'approval_required'; readonly request: ApprovalRequest }
  | { readonly type: 'question_required'; readonly questionId: string; readonly questions: readonly ToolQuestion[] }
  | { readonly type: 'rate_limited'; readonly retryAfterMs: number | null }
  | {
      readonly type: 'usage';
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly costUsd?: number;
      /** 缓存命中读取 Token（属于 inputTokens 子集；适配器未上报时省略） */
      readonly cacheReadTokens?: number;
      /** 缓存写入创建 Token（属于 inputTokens 子集；适配器未上报时省略） */
      readonly cacheWriteTokens?: number;
      /** 推理/思考链 Token（属于 outputTokens 子集；适配器未上报时省略） */
      readonly thoughtTokens?: number;
    }
  | { readonly type: 'completed'; readonly result: TaskResult | null; readonly finalText: string }
  | { readonly type: 'failed'; readonly error: string };

export type ApprovalDecision = { readonly behavior: 'allow'; readonly scope?: 'once' | 'session' } | { readonly behavior: 'deny'; readonly message: string };

export interface TurnHandle {
  readonly turnId: string;
  /** 事件流；在 completed / failed 后结束 */
  readonly events: AsyncIterable<AgentEvent>;
}

export interface AgentRuntimeAdapter {
  readonly adapterType: string;
  probe(): Promise<ProbeResult>;
  listModels?(refresh?: boolean): Promise<readonly AdapterModelOption[]>;
  startTurn(spec: TurnSpec): Promise<TurnHandle>;
  respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void>;
  /** 回答 question_required；null 表示用户不回答 */
  respondQuestion?(questionId: string, answers: QuestionAnswers | null): Promise<void>;
  cancel(turnId: string): Promise<void>;
}

/** 按能力自动降级铁律（RFC §7.1） */
export function canServeAsManager(caps: AdapterCapabilities): boolean {
  return caps.mcp;
}

/** approvalCallback=false 的员工只能运行在强沙箱或只读工具集下，禁止开放任意 Bash */
export function mayGrantUnrestrictedBash(caps: AdapterCapabilities): boolean {
  return caps.approvalCallback;
}

/** 不支持运行中输入时，老板插嘴统一降级为 cancel + resume */
export function interruptStrategy(caps: AdapterCapabilities): 'mid_turn_input' | 'cancel_and_resume' {
  return caps.midTurnInput ? 'mid_turn_input' : 'cancel_and_resume';
}
