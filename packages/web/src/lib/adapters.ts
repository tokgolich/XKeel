/**
 * Bot 可选的本机工具。当前只做 Claude Code、Antigravity、Codex 三款；
 * 已下线入口的工具只保留名称，供老数据里的 Bot 和历史任务显示。
 */

export interface CliAdapterOption {
  readonly id: string;
  readonly label: string;
}

export const CLI_ADAPTER_OPTIONS: readonly CliAdapterOption[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'Antigravity' },
];

const RETIRED_LABELS: Readonly<Record<string, string>> = {
  madao: '华为云 码道 CLI',
  codebuddy: '腾讯 CodeBuddy CLI',
  qoder: '阿里 Qoder CLI',
  qwen: '通义 Qwen Code',
  kimi: '月之暗面 Kimi CLI',
  'mcp-workbuddy': 'WorkBuddy · MCP',
  'mcp-madao-ide': '码道 IDE · MCP',
  'mcp-trae': 'Trae IDE · MCP',
  'mcp-cursor': 'Cursor · MCP',
  'mcp-claude-desktop': 'Claude 桌面 · MCP',
  'mcp-custom': '自定义 MCP · MCP',
};

export const isMcpAdapter = (adapter: string): boolean => adapter.startsWith('mcp-');

export function adapterLabel(adapter: string): string {
  const label = CLI_ADAPTER_OPTIONS.find((x) => x.id === adapter)?.label ?? RETIRED_LABELS[adapter];
  return label ?? (isMcpAdapter(adapter) ? `${adapter.slice(4)} · MCP` : adapter);
}
