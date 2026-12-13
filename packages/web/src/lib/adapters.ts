/**
 * Agent 运行载体元数据：统一区分本机 CLI/ACP Agent 与外部 IDE/桌面端 MCP Agent。
 */

export interface CliAdapterOption {
  readonly id: string;
  readonly label: string;
  readonly group: 'domestic' | 'global';
  readonly hint: string;
}

export interface IdeMcpOption {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly badge: string;
  readonly hint: string;
}

export const CLI_ADAPTER_OPTIONS: readonly CliAdapterOption[] = [
  { id: 'madao', label: '华为云 码道 CLI', group: 'domestic', hint: '国产 · ACP 协议 · OS 沙箱' },
  { id: 'codebuddy', label: '腾讯 CodeBuddy CLI', group: 'domestic', hint: '国产 · WorkBuddy 同源 CLI' },
  { id: 'qoder', label: '阿里 Qoder CLI', group: 'domestic', hint: '国产 · ACP 协议 · OS 沙箱' },
  { id: 'qwen', label: '通义 Qwen Code', group: 'domestic', hint: '国产 · 阿里通义开源 CLI' },
  { id: 'kimi', label: '月之暗面 Kimi CLI', group: 'domestic', hint: '国产 · 长上下文 ACP CLI' },
  { id: 'claude', label: 'Claude Code', group: 'global', hint: '国际 · Anthropic 官方 CLI' },
  { id: 'agy', label: 'Antigravity', group: 'global', hint: '国际 · Google ACP 引擎' },
  { id: 'codex', label: 'Codex CLI', group: 'global', hint: '国际 · OpenAI 官方 CLI' },
];

export const IDE_MCP_OPTIONS: readonly IdeMcpOption[] = [
  { id: 'mcp-workbuddy', label: '腾讯 WorkBuddy.app', shortLabel: 'WorkBuddy', badge: '桌面端', hint: '零命令行 · 直接粘贴 mcp.json' },
  { id: 'mcp-madao-ide', label: '华为云 码道 IDE', shortLabel: '码道 IDE', badge: '国产 IDE', hint: '华为云码道插件 / 桌面客户端' },
  { id: 'mcp-trae', label: '字节 Trae IDE', shortLabel: 'Trae IDE', badge: '国产 IDE', hint: '字节 AI IDE 原生 HTTP MCP' },
  { id: 'mcp-cursor', label: 'Cursor IDE', shortLabel: 'Cursor', badge: 'AI IDE', hint: 'Cursor MCP Settings 一键接入' },
  { id: 'mcp-claude-desktop', label: 'Claude Desktop', shortLabel: 'Claude 桌面', badge: '桌面端', hint: 'Anthropic 桌面端 HTTP MCP' },
  { id: 'mcp-custom', label: '其他 MCP 客户端', shortLabel: '自定义 MCP', badge: '通用', hint: 'Cherry Studio / Windsurf / Cline' },
];

export const isMcpAdapter = (adapter: string): boolean => adapter.startsWith('mcp-');

export function adapterLabel(adapter: string): string {
  const ide = IDE_MCP_OPTIONS.find((x) => x.id === adapter);
  if (ide) return `${ide.shortLabel} · MCP`;
  const cli = CLI_ADAPTER_OPTIONS.find((x) => x.id === adapter);
  if (cli) return cli.label;
  return isMcpAdapter(adapter) ? `${adapter.slice(4)} · MCP` : adapter;
}
