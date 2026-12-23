/**
 * 本机工具目录：展示信息、安装 / 登录提示，以及「能不能直接拿来当 Bot」的判定与首选顺序。
 * 只给命令，由用户自己去终端执行；XKeel 不经手任何第三方账号凭据。
 */
import type { DetectedTool } from './registry.ts';

const HINTS: Record<string, { install: string; login: string }> = {
  madao: { install: '安装华为云码道（CodeArts Agent CLI），或设 XKEEL_MADAO_BIN 指定路径', login: 'codearts（登录华为云账号或配置 ModelArts API Key）' },
  codebuddy: { install: 'npm install -g @tencent-ai/codebuddy-code', login: 'codebuddy（首次运行按提示登录腾讯账号，与 WorkBuddy 同源）' },
  qoder: { install: '安装阿里 Qoder CLI（qodercli）并加入 PATH', login: 'qodercli（首次运行按提示登录阿里账号）' },
  qwen: { install: 'npm install -g @qwen-code/qwen-code', login: 'qwen（或配置 DASHSCOPE_API_KEY / 华为云 ModelArts 兼容端点）' },
  kimi: { install: 'uv tool install kimi-cli（或按 Moonshot 官方指引安装 kimi）', login: 'kimi（或配置 KIMI_API_KEY / MOONSHOT_API_KEY）' },
  claude: { install: 'npm install -g @anthropic-ai/claude-code', login: 'claude（首次运行按提示登录）' },
  agy: { install: '安装 Antigravity 后在设置中启用命令行工具 agy', login: 'agy（首次运行按提示登录）' },
  codex: { install: 'npm install -g @openai/codex', login: 'codex login（或在 ~/.codex/config.toml 配置自定义上游渠道）' },
};

const TOOL_META: Record<string, { label: string; vendor: string; region: 'domestic' | 'global'; protocol: string }> = {
  madao: { label: '华为云 码道 CLI', vendor: '华为云', region: 'domestic', protocol: 'ACP' },
  codebuddy: { label: '腾讯 CodeBuddy (WorkBuddy CLI)', vendor: '腾讯云', region: 'domestic', protocol: 'ACP' },
  qoder: { label: '阿里 Qoder CLI', vendor: '阿里巴巴', region: 'domestic', protocol: 'ACP' },
  qwen: { label: '通义 Qwen Code', vendor: '阿里云通义', region: 'domestic', protocol: 'ACP' },
  kimi: { label: '月之暗面 Kimi CLI', vendor: '月之暗面', region: 'domestic', protocol: 'ACP' },
  claude: { label: 'Claude Code', vendor: 'Anthropic', region: 'global', protocol: 'CLI+Hook' },
  agy: { label: 'Antigravity', vendor: 'Google', region: 'global', protocol: 'ACP' },
  codex: { label: 'Codex CLI', vendor: 'OpenAI', region: 'global', protocol: 'AppServer' },
};

/** 自动创建 Bot 时用的短名字 */
const BOT_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
  madao: '码道',
  codebuddy: 'CodeBuddy',
  qoder: 'Qoder',
  qwen: 'Qwen',
  kimi: 'Kimi',
};

/** 首个 Bot 的工具优先级（规格 Q2）；其余按探测登记顺序 */
const PREFERRED: readonly string[] = ['claude', 'codex', 'agy'];

export interface ToolView {
  readonly key: string;
  readonly installed: boolean;
  readonly loggedIn: boolean;
  readonly version: string | null;
  /** 现在就能对话和派活 */
  readonly available: boolean;
  readonly unusable?: string;
  readonly label?: string;
  readonly vendor?: string;
  readonly region?: 'domestic' | 'global';
  readonly protocol?: string;
  readonly hint?: { readonly install: string; readonly login: string };
}

export interface FirstBot {
  readonly name: string;
  readonly adapter: string;
}

/** 可用 = 已安装、已登录、能动态注入 MCP，且 XKeel 侧不缺件 */
export function chatEligible(t: DetectedTool): boolean {
  return t.probe.installed && t.probe.loggedIn && t.probe.capabilities.mcp && !t.unusable;
}

export function toolView(t: DetectedTool): ToolView {
  return {
    key: t.key,
    installed: t.probe.installed,
    loggedIn: t.probe.loggedIn,
    version: t.probe.version ?? null,
    available: chatEligible(t),
    ...(t.unusable ? { unusable: t.unusable } : {}),
    ...(TOOL_META[t.key] ?? {}),
    ...(HINTS[t.key] ? { hint: HINTS[t.key] as { install: string; login: string } } : {}),
  };
}

export const botNameOf = (adapter: string): string => BOT_NAMES[adapter] ?? adapter;

/** 按优先级挑出首个 Bot 用的工具；一个都不可用时返回 null */
export function pickFirstBot(availableKeys: readonly string[]): FirstBot | null {
  const key = PREFERRED.find((k) => availableKeys.includes(k)) ?? availableKeys[0];
  return key ? { name: botNameOf(key), adapter: key } : null;
}

/** 安装 / 登录提示的纯文本（命令行用） */
export const toolHints = (keys: readonly string[]): string =>
  keys.map((k) => `  - ${TOOL_META[k]?.label ?? k}：${HINTS[k]?.install ?? '见官方文档'}；登录：${HINTS[k]?.login ?? '见官方文档'}`).join('\n');
