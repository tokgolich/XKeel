/**
 * Harbor 工具与模型页（T019 / AC-7）：
 * - 展示本机已探测适配器实时状态（在线/熔断、连续失败次数、按引擎槽位占用）；
 * - 支持一键恢复熔断（POST /api/adapters/:type/reset）与点击实时探测可用模型（GET /api/adapters/:type/models）；
 * - 如实说明 5 款国产 ACP 工具在 guarded 受控沙箱的运行边界；
 * - 提供「配置外部 MCP 接入」按钮，直接复用真实 McpBridgeModal（含 mcp.json 复制与凭据轮换）。
 */
import '../../styles/harbor-chat-settings.css';

import { useContext, useState } from 'react';

import { adapterLabel, CLI_ADAPTER_OPTIONS, IDE_MCP_OPTIONS, isMcpAdapter } from '../../lib/adapters.ts';
import { apiGet, apiPost } from '../../lib/api.ts';
import type { AdapterModelOption, Overview } from '../../lib/types.ts';
import { CanWrite, ErrorBox } from '../common.tsx';
import { useAction } from '../hooks.tsx';
import {
  IconActivity,
  IconCpu,
  IconPlug,
  IconRefresh,
  IconShieldCheck,
  IconTerminal,
} from '../Icons.tsx';
import { RedetectButton } from '../ToolSetup.tsx';
import { McpBridgeModal } from '../McpBridgeModal.tsx';
import { DIAGNOSTICS_SETTINGS_TAB, useOptionalHarborShell } from './shell-context.tsx';

export interface ToolsViewProps {
  readonly overview: Overview;
}

interface AdapterModelsResponse {
  readonly adapter: string;
  readonly online: boolean;
  readonly models: readonly AdapterModelOption[];
}

interface ModelsEntry {
  readonly loading: boolean;
  readonly online: boolean | null;
  readonly models: readonly AdapterModelOption[];
  readonly error: string | null;
}

export function ToolsView(props: ToolsViewProps) {
  const { overview: o } = props;
  const canWrite = useContext(CanWrite);
  const harborShell = useOptionalHarborShell();
  const resetAction = useAction();

  const [mcpOpen, setMcpOpen] = useState(false);
  const [expandedAdapter, setExpandedAdapter] = useState<string | null>(null);
  const [modelsMap, setModelsMap] = useState<Record<string, ModelsEntry>>({});
  const [resetTarget, setResetTarget] = useState<string | null>(null);
  const [resetNote, setResetNote] = useState<string | null>(null);

  const adapterByType = new Map(o.adapters.map((a) => [a.type, a]));
  const domesticTools = CLI_ADAPTER_OPTIONS.filter((x) => x.group === 'domestic');
  const mcpEmployees = o.employees.filter((e) => isMcpAdapter(e.adapter));

  const fetchModels = (adapterType: string, refresh = false) => {
    setModelsMap((prev) => ({
      ...prev,
      [adapterType]: {
        loading: true,
        online: prev[adapterType]?.online ?? null,
        models: prev[adapterType]?.models ?? [],
        error: null,
      },
    }));
    void apiGet<AdapterModelsResponse>(`/api/adapters/${encodeURIComponent(adapterType)}/models${refresh ? '?refresh=1' : ''}`)
      .then((res) => {
        setModelsMap((prev) => ({
          ...prev,
          [adapterType]: { loading: false, online: res.online, models: res.models, error: null },
        }));
      })
      .catch((e: unknown) => {
        setModelsMap((prev) => ({
          ...prev,
          [adapterType]: {
            loading: false,
            online: false,
            models: [],
            error: e instanceof Error ? e.message : String(e),
          },
        }));
      });
  };

  const toggleModels = (adapterType: string) => {
    if (expandedAdapter === adapterType) {
      setExpandedAdapter(null);
      return;
    }
    setExpandedAdapter(adapterType);
    if (!modelsMap[adapterType]) {
      fetchModels(adapterType, false);
    }
  };

  const handleReset = (adapterType: string) => {
    if (!canWrite) return;
    setResetTarget(adapterType);
    setResetNote(null);
    void resetAction
      .run(() => apiPost(`/api/adapters/${encodeURIComponent(adapterType)}/reset`, {}), ['overview', 'diagnostics'])
      .then((res) => {
        if (res) setResetNote(`已重置「${adapterLabel(adapterType)}」熔断状态并重新探测本机在线状态。`);
      })
      .finally(() => setResetTarget(null));
  };

  return (
    <div className="hb-tools-view" data-testid="harbor-tools-view">
      <div className="hb-title hb-spread">
        <div>
          <h1>工具与模型</h1>
          <p>本机 CLI / ACP 引擎实时探测状态、可用模型目录与外部 IDE / 桌面客户端 MCP 零命令行接入。</p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          {harborShell ? (
            <button
              type="button"
              className="hb-btn hb-btn-outline"
              onClick={() => harborShell.openSettings(DIAGNOSTICS_SETTINGS_TAB)}
            >
              <IconActivity size={14} />
              连接与诊断
            </button>
          ) : null}
          <RedetectButton
            onDone={(added) => setResetNote(added.length ? `新接入：${added.map(adapterLabel).join('、')}` : '检测完成，没有新增可用的工具。')}
          />
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="tools-open-mcp"
            onClick={() => setMcpOpen(true)}
          >
            <IconPlug size={14} />
            配置外部 MCP 接入
          </button>
        </div>
      </div>

      {resetAction.error ? <ErrorBox message={resetAction.error} /> : null}
      {resetNote ? (
        <div className="hb-info" role="status" style={{ marginBottom: 14 }}>
          {resetNote}
        </div>
      ) : null}

      {/* 1. 本机已探测适配器实时状态 */}
      <section className="hb-section" style={{ marginTop: 0 }}>
        <h2>本机已探测引擎与适配器</h2>
        {o.adapters.length === 0 ? (
          <div className="hb-card hb-empty">
            <IconTerminal size={26} />
            <h3>尚未探测到已注册的本机适配器</h3>
            <p>请确认已在终端安装并登录支持的 CLI 工具，或通过右侧「配置外部 MCP 接入」连接桌面端 IDE。</p>
          </div>
        ) : (
          <div className="hb-card" data-testid="tools-adapter-list">
            {o.adapters.map((a) => {
              const boundEmps = o.employees.filter((e) => e.adapter === a.type);
              const slot = o.concurrency.perAdapter?.[a.type];
              const isExpanded = expandedAdapter === a.type;
              const entry = modelsMap[a.type];
              const isResetting = resetTarget === a.type && resetAction.pending;
              const meta = CLI_ADAPTER_OPTIONS.find((x) => x.id === a.type);
              return (
                <div key={a.type} className="hb-adapter-block" data-testid={`adapter-row-${a.type}`}>
                  <div className="hb-rule">
                    <div className="hb-row hb-fill" style={{ gap: 12 }}>
                      <span
                        className="hb-tile"
                        style={{ ['--tone' as string]: a.online ? 'var(--hb-green)' : 'var(--hb-hot)' }}
                      >
                        <IconCpu size={16} />
                      </span>
                      <div className="hb-fill">
                        <div className="hb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                          <strong>{adapterLabel(a.type)}</strong>
                          <code className="hb-fine">{a.type}</code>
                          <span className={`hb-pill ${a.online ? 'tone-green' : 'tone-hot'}`}>
                            {a.online ? '在线' : '离线 / 已熔断'}
                          </span>
                          {a.consecutiveFailures > 0 ? (
                            <span className="hb-badge tone-hot hb-tabular">连续失败 {a.consecutiveFailures} 次</span>
                          ) : null}
                          {slot ? (
                            <span className="hb-badge tone-dim hb-tabular">
                              槽位 {slot.used} / {slot.limit}
                            </span>
                          ) : null}
                        </div>
                        <small>
                          {meta ? `${meta.hint} · ` : ''}
                          {boundEmps.length > 0 ? `绑定 Bot：${boundEmps.map((e) => e.name).join('、')}` : '当前暂无 Bot 绑定此引擎'}
                        </small>
                      </div>
                    </div>

                    <div className="hb-wrap" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className={`hb-btn hb-btn-outline ${isExpanded ? 'is-chosen' : ''}`}
                        data-testid={`adapter-models-btn-${a.type}`}
                        aria-expanded={isExpanded}
                        onClick={() => toggleModels(a.type)}
                      >
                        {isExpanded ? '收起模型' : '查看可用模型'}
                      </button>
                      <button
                        type="button"
                        className={`hb-btn ${!a.online || a.consecutiveFailures > 0 ? 'hb-btn-primary' : 'hb-btn-outline'}`}
                        data-testid={`adapter-reset-${a.type}`}
                        disabled={!canWrite || resetAction.pending}
                        title={canWrite ? '重置失败计数并重新探测该适配器' : '只读访问或离线状态已锁定写操作'}
                        onClick={() => handleReset(a.type)}
                      >
                        <IconRefresh size={13} className={isResetting ? 'hb-spin' : undefined} />
                        {isResetting ? '恢复中…' : !a.online || a.consecutiveFailures > 0 ? '一键恢复' : '重新检测'}
                      </button>
                    </div>
                  </div>

                  {isExpanded ? (
                    <div className="hb-adapter-models" data-testid={`adapter-models-panel-${a.type}`}>
                      <div className="hb-spread" style={{ marginBottom: 8 }}>
                        <span className="hb-fine">
                          本机真实探测模型目录（<code>GET /api/adapters/{a.type}/models</code>）
                        </span>
                        <button
                          type="button"
                          className="hb-btn hb-btn-quiet"
                          disabled={entry?.loading}
                          onClick={() => fetchModels(a.type, true)}
                        >
                          <IconRefresh size={12} className={entry?.loading ? 'hb-spin' : undefined} />
                          {entry?.loading ? '探测中…' : '强制刷新'}
                        </button>
                      </div>
                      {entry?.loading && entry.models.length === 0 ? (
                        <div className="hb-fine">正在读取本机真实可用模型…</div>
                      ) : entry?.error ? (
                        <ErrorBox message={`读取模型失败：${entry.error}`} onRetry={() => fetchModels(a.type, true)} />
                      ) : entry && entry.models.length > 0 ? (
                        <div className="hb-model-grid">
                          {entry.models.map((m) => (
                            <div key={m.id} className="hb-model-chip">
                              <div className="hb-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                                <strong>{m.label}</strong>
                                {m.isDefault ? <span className="hb-badge tone-green">默认</span> : null}
                              </div>
                              <code className="hb-fine">{m.id}</code>
                              {m.efforts?.length ? (
                                <div className="hb-wrap" style={{ gap: 4, marginTop: 4 }}>
                                  {m.efforts.map((eff) => (
                                    <span key={eff.id} className="hb-badge tone-dim">
                                      {eff.label}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="hb-fine">
                          {entry?.online === false
                            ? '该工具当前未在本机在线，无法读取模型目录。'
                            : '该适配器未上报模型目录，默认由本机 CLI 自身配置决定（可在对话或 Bot 档案中手动填写模型 ID）。'}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. 5 款国产 ACP 工具与 guarded 沙箱边界说明 */}
      <section className="hb-section">
        <h2>国产 CLI / ACP 工具与受控沙箱边界（5 款）</h2>
        <div className="hb-info" style={{ marginBottom: 12 }}>
          <div className="hb-row" style={{ gap: 8, alignItems: 'flex-start' }}>
            <IconShieldCheck size={16} style={{ color: 'var(--hb-green)', flex: 'none', marginTop: 2 }} />
            <div>
              以下 5 款国产 ACP 工具在 XKeel 中运行于 <code>guarded</code> 受控沙箱边界：所有代码任务均隔离在独立 Git Worktree 内执行并套用本机 OS 进程沙箱，禁止越界写盘；涉及删除、发布或跨目录的高危操作仍由你逐次审批；工具登录凭据完全由各自本机 CLI 保管，XKeel 绝不读取或上传。
            </div>
          </div>
        </div>
        <div className="hb-card" data-testid="tools-domestic-acp">
          {domesticTools.map((tool) => {
            const live = adapterByType.get(tool.id);
            return (
              <div key={tool.id} className="hb-rule">
                <div className="hb-fill">
                  <div className="hb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <strong>{tool.label}</strong>
                    <code className="hb-fine">{tool.id}</code>
                    <span className="hb-badge tone-dim">guarded 沙箱</span>
                  </div>
                  <small>{tool.hint}</small>
                </div>
                {live ? (
                  <span className={`hb-pill ${live.online ? 'tone-green' : 'tone-hot'}`}>
                    {live.online ? '本机已探测在线' : `离线 / 失败 ${live.consecutiveFailures} 次`}
                  </span>
                ) : (
                  <span className="hb-badge tone-dim">当前工作区未探测启用</span>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* 3. 外部 IDE / 桌面端 MCP 客户端 */}
      <section className="hb-section">
        <h2>外部 IDE / 桌面客户端（MCP 零命令行接入）</h2>
        <div className="hb-card">
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>本机 Streamable HTTP MCP 网关（/mcp/client）</strong>
              <small>
                支持 {IDE_MCP_OPTIONS.map((x) => x.shortLabel).join('、')} 等客户端直接接入；当前已有 {mcpEmployees.length} 个 Bot 使用 MCP 载体。
                凭据仅存内存且随时可轮换，高危审批与合入主分支仅限你在控制台确认。
              </small>
            </div>
            <button type="button" className="hb-btn hb-btn-outline" onClick={() => setMcpOpen(true)}>
              <IconPlug size={14} />
              查看配置与轮换凭据
            </button>
          </div>
        </div>
      </section>

      <McpBridgeModal open={mcpOpen} onClose={() => setMcpOpen(false)} />
    </div>
  );
}
