/**
 * 外部桌面客户端 MCP 一键接入弹窗：
 * 面向 WorkBuddy.app / 华为云码道 IDE / Trae / Cursor / Claude Desktop / Cherry Studio 等非命令行桌面端，
 * 展示实时 `/mcp/client` 配置 JSON、一键复制、凭据轮换与零信任权限边界说明。
 */
import { useEffect, useRef, useState } from 'react';

import { apiGet, apiPost } from '../lib/api.ts';
import { ErrorBox } from './common.tsx';
import { IconPlug, IconShieldCheck } from './Icons.tsx';
import { captureFocus, restoreFocus, useOptionalHarborShell, type CapturedFocus } from './harbor/shell-context.tsx';
import '../styles/harbor-chat-settings.css';

interface McpClientConfig {
  readonly endpoint: string;
  readonly token: string;
  readonly tools: ReadonlyArray<{ name: string; mode: 'read' | 'propose' | 'work'; summary: string }>;
  readonly configSnippet: Record<string, unknown>;
}

const DESKTOP_CLIENTS = ['腾讯 WorkBuddy.app', '华为云码道 IDE', '字节 Trae', 'Cursor', 'Claude Desktop', 'Cherry Studio'];

export function McpBridgeModal(props: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const focusRef = useRef<CapturedFocus | null>(null);
  const harborShell = useOptionalHarborShell();
  const [data, setData] = useState<McpClientConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle');

  const closeWithFocus = () => {
    if (ref.current?.open) ref.current.close();
    props.onClose();
    const saved = focusRef.current;
    focusRef.current = null;
    if (saved) requestAnimationFrame(() => restoreFocus(saved));
  };

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (props.open && !dlg.open) {
      focusRef.current = captureFocus();
      dlg.showModal();
      setLoading(true);
      setError(null);
      void apiGet<McpClientConfig>('/api/mcp-client')
        .then((res) => setData(res))
        .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
        .finally(() => setLoading(false));
    } else if (!props.open && dlg.open) {
      dlg.close();
    }
  }, [props.open]);

  const dialogClass = harborShell ? 'palette mcp-modal xkharbor-modal hb-mcp-modal' : 'palette mcp-modal';
  if (!props.open) return <dialog ref={ref} className={dialogClass} />;

  const snippet = data ? JSON.stringify(data.configSnippet, null, 2) : '';

  const copyConfig = () => {
    if (!snippet) return;
    if (!navigator.clipboard?.writeText) {
      setCopied('fail');
      setTimeout(() => setCopied('idle'), 2000);
      return;
    }
    void navigator.clipboard.writeText(snippet).then(
      () => {
        setCopied('ok');
        setTimeout(() => setCopied('idle'), 1800);
      },
      () => {
        setCopied('fail');
        setTimeout(() => setCopied('idle'), 2000);
      },
    );
  };

  const rotate = () => {
    setRotating(true);
    setError(null);
    void apiPost<McpClientConfig>('/api/mcp-client/rotate', {})
      .then((res) => setData(res))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setRotating(false));
  };

  return (
    <dialog
      ref={ref}
      className={dialogClass}
      data-testid="mcp-bridge-modal"
      onCancel={(e) => {
        e.preventDefault();
        closeWithFocus();
      }}
      onClick={(e) => {
        if (e.target === ref.current) closeWithFocus();
      }}
    >
      <div className="mcp-modal-head">
        <div className="row" style={{ margin: 0 }}>
          <IconPlug size={17} />
          <strong>桌面客户端 MCP 接入（零命令行）</strong>
        </div>
        <button type="button" className="ghost small" onClick={closeWithFocus}>关闭</button>
      </div>
      <div className="mcp-modal-body">
        <div className="small muted">不习惯用命令行？把下方配置粘贴到任意支持 HTTP MCP 的桌面客户端，即可在聊天里直接协同 XKeel 一人公司：</div>
        <div className="tags">
          {DESKTOP_CLIENTS.map((c) => (
            <span key={c} className="tag-mini accent">{c}</span>
          ))}
        </div>

        {loading ? <div className="muted small">正在读取本机 MCP 接入配置…</div> : null}
        {error ? <ErrorBox message={error} /> : null}

        {data ? (
          <>
            <div className="mcp-snippet-box">
              <div className="codeblock-head">
                <span>mcp.json · Streamable HTTP ({data.endpoint})</span>
                <div className="row" style={{ margin: 0, gap: 6 }}>
                  <button type="button" className="ghost small" disabled={rotating} onClick={rotate}>
                    {rotating ? '轮换中…' : '轮换凭据'}
                  </button>
                  <button type="button" className="primary small" onClick={copyConfig}>
                    {copied === 'ok' ? '已复制 ✓' : copied === 'fail' ? '复制失败' : '一键复制配置'}
                  </button>
                </div>
              </div>
              <pre className="json" style={{ margin: 0, border: 'none', borderRadius: 0 }}>{snippet}</pre>
            </div>

            <div className="mcp-tools-list">
              <h4 style={{ marginTop: 4 }}>对外暴露的安全工具（共 {data.tools.length} 项）</h4>
              <ul className="plain">
                {data.tools.map((t) => (
                  <li key={t.name} className="mcp-tool-row">
                    <code>{t.name}</code>
                    <span className={`tag-mini ${t.mode === 'read' ? '' : 'accent'}`}>
                      {t.mode === 'propose' ? '需老板审批' : t.mode === 'work' ? 'DAG 协作' : '只读'}
                    </span>
                    <span className="small muted">{t.summary}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="mcp-security-note">
              <IconShieldCheck size={14} />
              <span>零信任安全红线：外部 MCP 凭据仅存内存且随时可轮换；高危命令审批（如 rm -rf）与合入主分支仅限老板在 XKeel 控制台操作，绝不对外开放。</span>
            </div>
          </>
        ) : null}
      </div>
    </dialog>
  );
}
