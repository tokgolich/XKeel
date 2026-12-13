/**
 * 底部全局状态条（多 Bot 聊天工作台设计 §2、§4.1）：SSE 状态、适配器在线 / 熔断（可恢复）、并发槽占用、今日用量、主题三档切换。
 */
import { useContext, useState } from 'react';

import { apiPost } from '../lib/api.ts';
import { nextMode, THEME_LABEL } from '../lib/theme.ts';
import type { Overview } from '../lib/types.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { go, useAction, useTheme } from './hooks.tsx';
import { IconMonitor, IconMoon, IconPalette, IconPlug, IconShieldCheck, IconSun } from './Icons.tsx';
import { McpBridgeModal } from './McpBridgeModal.tsx';
import { fmtCost, fmtTokens } from './Usage.tsx';

export function StatusBar(props: { overview: Overview; sse: 'connecting' | 'open' | 'reconnecting' }) {
  const o = props.overview;
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [mode, setMode] = useTheme();
  const [mcpOpen, setMcpOpen] = useState(false);
  return (
    <footer className="statusbar">
      <span className={`sse sse-${props.sse}`} data-testid="sse-status">
        <span className={`dot ${props.sse === 'open' ? 'idle' : props.sse === 'reconnecting' ? 'offline' : ''}`} aria-hidden="true" />
        {props.sse === 'open' ? '实时' : props.sse === 'reconnecting' ? '连接断开，正在重连…' : '连接中…'}
      </span>
      <span className="sandbox-pill" title="员工进程默认运行在 OS 级零信任沙箱与风控审批防线内">
        <IconShieldCheck size={12} />
        零信任沙箱
      </span>
      <span className="adapters">
        {o.adapters.map((a) => (
          <span key={a.type} className={`adapter ${a.online ? 'on' : 'off'}`} title={a.consecutiveFailures ? `连续失败 ${a.consecutiveFailures} 次` : '在线'}>
            {a.type}
            {a.online ? null : (
              <button type="button" className="link" disabled={!canWrite || pending} onClick={() => void run(() => apiPost(`/api/adapters/${encodeURIComponent(a.type)}/reset`, {}), ['overview'])}>
                已熔断，恢复
              </button>
            )}
          </span>
        ))}
      </span>
      <span className="tabular" data-testid="concurrency" title="全局并发槽占用（主管 / 员工 / 对话轮次共用）">
        并发 {o.concurrency.used}/{o.concurrency.limit}
      </span>
      <button type="button" className="link usage-today tabular" data-testid="usage-today" title="今天（本机时区）所有 Agent 轮次的用量，点开看明细" onClick={() => go({ view: 'usage' })}>
        今天 {fmtTokens(o.usageToday.inputTokens + o.usageToday.outputTokens)} Token · {fmtCost(o.usageToday)}
      </button>
      {error ? <ErrorBox message={error} /> : null}
      {canWrite ? (
        <button type="button" className="link mcp-bridge-btn" data-testid="mcp-bridge-open" title="生成 WorkBuddy / Cursor / Trae / 华为云码道 IDE 零命令行接入的 MCP 配置" onClick={() => setMcpOpen(true)}>
          <IconPlug size={12} />
          MCP 接入
        </button>
      ) : null}
      <button type="button" className="link theme-toggle" data-testid="theme-toggle" title="切换主题：Clay 黏土奶油 → 浅色 → 深色 → 跟随系统" onClick={() => setMode(nextMode(mode))}>
        {mode === 'clay' ? <IconPalette size={12} /> : mode === 'dark' ? <IconMoon size={12} /> : mode === 'light' ? <IconSun size={12} /> : <IconMonitor size={12} />}
        主题：{THEME_LABEL[mode]}
      </button>
      {canWrite ? <McpBridgeModal open={mcpOpen} onClose={() => setMcpOpen(false)} /> : null}
    </footer>
  );
}
