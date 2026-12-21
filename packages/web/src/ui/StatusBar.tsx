/**
 * 底部全局状态条（多 Bot 聊天工作台设计 §2、§4.1 + 桌面端轻量更新入口）：
 * SSE 状态、适配器在线 / 熔断（可恢复）、并发槽占用、今日用量、MCP 接入、主题切换，以及桌面壳专属的版本检查与升级指引弹窗。
 */
import { useContext, useEffect, useRef, useState } from 'react';

import { apiPost } from '../lib/api.ts';
import {
  formatVersionTag,
  hasHostUpdater,
  host,
  hostError,
  isHostUpdateState,
  type HostUpdaterBridge,
  type HostUpdateState,
} from '../lib/host.ts';
import { nextMode, THEME_LABEL } from '../lib/theme.ts';
import type { Overview } from '../lib/types.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { go, useAction, useTheme } from './hooks.tsx';
import {
  IconAlertTriangle,
  IconMonitor,
  IconMoon,
  IconPalette,
  IconPlug,
  IconRefresh,
  IconRocket,
  IconSparkles,
  IconSun,
} from './Icons.tsx';
import { McpBridgeModal } from './McpBridgeModal.tsx';
import { StatusBarTrustIndicator } from './ProjectTrust.tsx';
import { fmtCost, fmtTokens } from './Usage.tsx';

function UpdateGuideModal(props: {
  open: boolean;
  state: HostUpdateState;
  bridge: HostUpdaterBridge;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (props.open && !dlg.open) {
      setOpenError(null);
      dlg.showModal();
    } else if (!props.open && dlg.open) {
      dlg.close();
    }
  }, [props.open]);

  if (!props.open || !props.state.latestVersion) {
    return <dialog ref={ref} className="palette update-modal" />;
  }

  const currentTag = formatVersionTag(props.state.currentVersion);
  const latestTag = formatVersionTag(props.state.latestVersion);

  const openDownload = () => {
    setOpening(true);
    setOpenError(null);
    void props.bridge
      .openUpdatePage()
      .catch((e: unknown) => setOpenError(hostError(e)))
      .finally(() => setOpening(false));
  };

  return (
    <dialog
      ref={ref}
      className="palette update-modal"
      data-testid="desktop-update-modal"
      onCancel={(e) => {
        e.preventDefault();
        props.onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) props.onClose();
      }}
    >
      <div className="update-modal-head">
        <div className="row" style={{ margin: 0 }}>
          <IconRocket size={16} />
          <strong>发现 XKeel 新版本</strong>
        </div>
        <button type="button" className="ghost small" onClick={props.onClose}>
          关闭
        </button>
      </div>
      <div className="update-modal-body">
        <div className="update-version-card">
          <div className="update-version-pair">
            <span className="tag-mini tabular">当前 {currentTag}</span>
            <span className="update-version-arrow" aria-hidden="true">
              →
            </span>
            <span className="tag-mini accent tabular">新版本 {latestTag}</span>
          </div>
          {props.state.publishedDate ? (
            <span className="small muted tabular">发布日期：{props.state.publishedDate}</span>
          ) : null}
        </div>

        <div className="update-steps-box">
          <div className="small muted">覆盖升级步骤（不会静默中断正在工作的员工）：</div>
          <ol className="update-steps">
            <li>
              <strong>下载 DMG</strong>：前往 GitHub 官方 Release 页面下载对应版本安装包（<code>.dmg</code>）与校验文件（<code>SHA256SUMS</code>）。
            </li>
            <li>
              <strong>退出 XKeel</strong>：在菜单栏托盘中点击「退出 XKeel」，确保本机 Daemon 安全停止。
            </li>
            <li>
              <strong>拖入应用程序覆盖</strong>：打开 DMG 将 <code>XKeel.app</code> 拖入「应用程序」覆盖旧版本（数据库会在启动迁移前自动备份）。
            </li>
          </ol>
        </div>

        <div className="update-adhoc-note">
          <IconAlertTriangle size={14} />
          <span>
            当前安装包采用免费 ad-hoc 签名；覆盖升级后首次打开如遇 macOS 提示“无法验证开发者”，请前往「系统设置 → 隐私与安全性」点击「仍要打开」。
          </span>
        </div>

        {openError ? <ErrorBox message={openError} /> : null}

        <div className="update-modal-foot">
          <button type="button" className="ghost" onClick={props.onClose}>
            稍后
          </button>
          <button type="button" className="primary" disabled={opening} onClick={openDownload}>
            {opening ? '正在打开…' : '前往 GitHub 下载'}
          </button>
        </div>
      </div>
    </dialog>
  );
}

function DesktopUpdateControl(props: { bridge: HostUpdaterBridge }) {
  const { bridge } = props;
  const [state, setState] = useState<HostUpdateState>(() => ({
    status: 'idle',
    currentVersion: bridge.version,
    latestVersion: null,
    releaseUrl: null,
    publishedDate: null,
    checkedAt: null,
    error: null,
  }));
  const [checkingLocal, setCheckingLocal] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'muted'; text: string } | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    const sync = () => {
      void bridge
        .getUpdateState()
        .then((next) => {
          if (!alive || !isHostUpdateState(next)) return;
          setState(next);
          if (next.status === 'available') {
            setNotice(null);
          }
        })
        .catch(() => undefined);
    };
    sync();
    window.addEventListener('xkeel:update-state', sync);
    return () => {
      alive = false;
      window.removeEventListener('xkeel:update-state', sync);
    };
  }, [bridge]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const checkNow = () => {
    if (checkingLocal) return;
    setCheckingLocal(true);
    setNotice(null);
    void bridge
      .checkForUpdates()
      .then((next) => {
        if (!isHostUpdateState(next)) return;
        setState(next);
        if (next.status === 'up_to_date') {
          setNotice({ tone: 'ok', text: '已是最新' });
        } else if (next.status === 'disabled') {
          setNotice({ tone: 'muted', text: '已禁用更新检查' });
        } else if (next.status === 'error') {
          setNotice({ tone: 'err', text: next.error ?? '检查更新失败' });
        } else if (next.status === 'available') {
          setNotice(null);
        }
      })
      .catch((e: unknown) => {
        setNotice({ tone: 'err', text: hostError(e) });
      })
      .finally(() => setCheckingLocal(false));
  };

  const versionTag = formatVersionTag(state.currentVersion || bridge.version);
  const isAvailable = state.status === 'available' && Boolean(state.latestVersion);
  const isChecking = checkingLocal || state.status === 'checking';

  return (
    <span className="desktop-update" data-testid="desktop-update">
      {isAvailable && state.latestVersion ? (
        <button
          type="button"
          className="update-pill"
          data-testid="desktop-update-btn"
          title={`发现新版本 ${formatVersionTag(state.latestVersion)}，点击查看升级指引`}
          onClick={() => setModalOpen(true)}
        >
          <IconSparkles size={11} />
          新版本 {formatVersionTag(state.latestVersion)} · 更新
        </button>
      ) : (
        <button
          type="button"
          className="link update-version-btn tabular"
          data-testid="desktop-update-btn"
          disabled={isChecking}
          title={
            state.status === 'disabled'
              ? '已通过环境变量 XKEEL_UPDATE_CHECK 禁用更新检查'
              : state.error
                ? `${state.error}（点击重试）`
                : '点击检查桌面端新版本'
          }
          onClick={checkNow}
        >
          <IconRefresh size={11} className={isChecking ? 'spin' : undefined} />
          {isChecking ? '检查更新中…' : versionTag}
        </button>
      )}
      {notice ? (
        <span
          className={`update-feedback tone-${notice.tone}`}
          data-testid="desktop-update-feedback"
          role="status"
          title={notice.text}
        >
          {notice.text}
        </span>
      ) : null}
      <UpdateGuideModal
        open={modalOpen && isAvailable}
        state={state}
        bridge={bridge}
        onClose={() => setModalOpen(false)}
      />
    </span>
  );
}

export function StatusBar(props: { overview: Overview; sse: 'connecting' | 'open' | 'reconnecting' }) {
  const o = props.overview;
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [mode, setMode] = useTheme();
  const [mcpOpen, setMcpOpen] = useState(false);
  const desktopHost = host();
  const updaterBridge = hasHostUpdater(desktopHost) ? desktopHost : null;

  return (
    <footer className="statusbar">
      <span className={`sse sse-${props.sse}`} data-testid="sse-status">
        <span className={`dot ${props.sse === 'open' ? 'idle' : props.sse === 'reconnecting' ? 'offline' : ''}`} aria-hidden="true" />
        {props.sse === 'open' ? '实时' : props.sse === 'reconnecting' ? '连接断开，正在重连…' : '连接中…'}
      </span>
      <StatusBarTrustIndicator overview={o} />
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
      {updaterBridge ? <DesktopUpdateControl bridge={updaterBridge} /> : null}
      {canWrite ? <McpBridgeModal open={mcpOpen} onClose={() => setMcpOpen(false)} /> : null}
    </footer>
  );
}
