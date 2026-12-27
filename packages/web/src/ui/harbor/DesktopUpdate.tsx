/**
 * 桌面端更新：检查新版本、应用内下载并重启更新；不能在应用内更新时给出手动步骤。
 * - 浏览器直连模式（window.__XKEEL_HOST__ 缺省或旧宿主无更新方法）返回 null，零报错；
 * - 监听桌面壳派发的 `xkeel:update-state` 事件，实时刷新新版本胶囊；
 * - 下载、取消、重启、打开发布页都是无参调用，不向壳传入网页可控的版本或 URL；
 * - 支持侧栏底脚紧凑样式（variant="sidebar"）与设置「连接与诊断」详情样式（variant="settings"）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  downloadPercent,
  formatVersionTag,
  getHostPlatform,
  hasHostInstaller,
  hasHostUpdater,
  host,
  hostError,
  isHostUpdateState,
  type HostInstallBlocked,
  type HostInstallerBridge,
  type HostInstallState,
  type HostPlatform,
  type HostUpdaterBridge,
  type HostUpdateState,
} from '../../lib/host.ts';
import { ErrorBox } from '../common.tsx';
import { IconAlertTriangle, IconExternalLink, IconRefresh, IconRocket, IconSparkles } from '../Icons.tsx';
import { captureFocus, restoreFocus, type CapturedFocus } from './shell-context.tsx';

export interface DesktopUpdateNotice {
  readonly tone: 'ok' | 'err' | 'muted';
  readonly text: string;
}

export interface DesktopUpdateController {
  readonly bridge: HostUpdaterBridge | null;
  readonly state: HostUpdateState | null;
  readonly checking: boolean;
  readonly isAvailable: boolean;
  readonly versionTag: string;
  readonly latestTag: string | null;
  readonly notice: DesktopUpdateNotice | null;
  readonly checkNow: () => void;
}

/** 订阅桌面壳更新状态并提供手动检查方法（非桌面壳或旧宿主返回 bridge: null） */
export function useDesktopUpdate(): DesktopUpdateController {
  const desktopHost = host();
  const bridge = hasHostUpdater(desktopHost) ? desktopHost : null;

  const [state, setState] = useState<HostUpdateState | null>(() =>
    bridge
      ? {
          status: 'idle',
          currentVersion: bridge.version,
          latestVersion: null,
          releaseUrl: null,
          publishedDate: null,
          checkedAt: null,
          error: null,
        }
      : null,
  );
  const [checkingLocal, setCheckingLocal] = useState(false);
  const [notice, setNotice] = useState<DesktopUpdateNotice | null>(null);

  useEffect(() => {
    if (!bridge) return;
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

  const checkNow = useCallback(() => {
    if (!bridge || checkingLocal) return;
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
  }, [bridge, checkingLocal]);

  const versionTag = formatVersionTag(state?.currentVersion || bridge?.version || '0.0.0');
  const isAvailable = Boolean(bridge && state?.status === 'available' && state.latestVersion);
  const latestTag = state?.latestVersion ? formatVersionTag(state.latestVersion) : null;
  const checking = checkingLocal || state?.status === 'checking';

  return { bridge, state, checking, isAvailable, versionTag, latestTag, notice, checkNow };
}

const BLOCKED_TEXT: Readonly<Record<HostInstallBlocked, string>> = {
  translocated: 'macOS 正让 XKeel 从临时位置运行，暂时不能在应用内更新。先退出 XKeel，在 Finder 里把它拖进「应用程序」（已经在里面的，先拖到桌面再拖回来），重新打开后就可以。这次也可以手动更新：',
  read_only: 'XKeel 所在的位置不能写入（例如直接从安装包里打开）。把它移到可以写入的位置（macOS 用「应用程序」），重新打开后就能在应用内更新。这次也可以手动更新：',
  package_manager: '用 .deb 安装的版本需要手动更新：',
  dev: '开发模式不能在应用内更新。',
};

const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** 侧栏与设置页入口上的简短状态 */
function installLabel(install: HostInstallState | undefined, latestTag: string): string {
  switch (install?.phase) {
    case 'downloading': {
      const pct = downloadPercent(install);
      return pct === null ? '下载更新中…' : `下载更新中 ${pct}%`;
    }
    case 'ready':
      return `${latestTag} 已下载 · 重启更新`;
    case 'installing':
      return '正在安装更新…';
    case 'failed':
      return '更新失败 · 查看';
    default:
      return `新版本 ${latestTag} · 更新`;
  }
}

/** 能否在应用内更新；弹窗与设置页共用同一判断 */
function inAppUpdate(bridge: HostUpdaterBridge, state: HostUpdateState): { readonly bridge: HostInstallerBridge; readonly install: HostInstallState } | null {
  return hasHostInstaller(bridge) && state.install && !state.install.blocked ? { bridge, install: state.install } : null;
}

function InstallPanel(props: { readonly install: HostInstallState }) {
  const { phase, downloaded, total, error } = props.install;
  if (phase === 'downloading') {
    const pct = downloadPercent(props.install);
    return (
      <div className="hb-update-steps-box" data-testid="update-progress">
        <progress className="hb-update-progress" aria-label="下载进度" max={100} value={pct ?? undefined} />
        <div className="hb-fine hb-tabular">
          {pct === null ? `已下载 ${mb(downloaded)}` : `正在下载 ${pct}%（${mb(downloaded)} / ${mb(total ?? 0)}）`}
        </div>
        <div className="hb-fine">可以关闭这个窗口继续使用，下载不会中断。</div>
      </div>
    );
  }
  if (phase === 'ready' || phase === 'installing') {
    return (
      <div className="hb-update-steps-box" data-testid="update-ready" role="status">
        <strong>{phase === 'ready' ? '已下载并通过校验' : '正在安装，马上重新打开…'}</strong>
        <div className="hb-fine">重启时会停止后台服务并换成新版，数据和对话都会保留。有 Bot 在工作时会先问你。</div>
      </div>
    );
  }
  return (
    <div className="hb-update-steps-box">
      <div className="hb-fine">下载时可以继续使用。下载完由你决定什么时候重启，数据和对话都会保留。</div>
      {phase === 'failed' ? <ErrorBox message={error ?? '更新失败，可以重试或前往 GitHub 下载'} /> : null}
    </div>
  );
}

export function UpdateGuideModal(props: {
  readonly open: boolean;
  readonly state: HostUpdateState;
  readonly bridge: HostUpdaterBridge;
  readonly onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const focusRef = useRef<CapturedFocus | null>(null);
  const [opening, setOpening] = useState(false);
  const [acting, setActing] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    props.onClose();
    const saved = focusRef.current;
    focusRef.current = null;
    if (saved) {
      requestAnimationFrame(() => {
        restoreFocus(saved);
      });
    }
  }, [props]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (props.open && !dlg.open) {
      focusRef.current = captureFocus();
      setOpenError(null);
      dlg.showModal();
    } else if (!props.open && dlg.open) {
      dlg.close();
    }
  }, [props.open]);

  if (!props.open || !props.state.latestVersion) {
    return <dialog ref={ref} className="xkharbor-modal hb-modal" />;
  }

  const currentTag = formatVersionTag(props.state.currentVersion);
  const latestTag = formatVersionTag(props.state.latestVersion);
  const platform: HostPlatform | null = getHostPlatform();

  const track = (setBusy: (busy: boolean) => void, action: () => Promise<void>) => {
    setBusy(true);
    setOpenError(null);
    void action()
      .catch((e: unknown) => setOpenError(hostError(e)))
      .finally(() => setBusy(false));
  };
  const run = (action: () => Promise<void>) => track(setActing, action);
  // 安全边界：都不带参数，由桌面壳侧决定受信版本与 URL
  const openDownload = () => track(setOpening, () => props.bridge.openUpdatePage());
  const install = props.state.install;
  const inApp = inAppUpdate(props.bridge, props.state);
  const blockedText = install?.blocked ? BLOCKED_TEXT[install.blocked] : null;

  return (
    <dialog
      ref={ref}
      className="xkharbor-modal hb-modal"
      data-testid="desktop-update-modal"
      aria-label="发现 XKeel 新版本"
      onCancel={(e) => {
        e.preventDefault();
        handleClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) handleClose();
      }}
    >
      <div className="hb-stack" style={{ gap: 0 }} data-testid="update-guide-modal">
        <div className="hb-modal-head">
          <div className="hb-row" style={{ gap: 8 }}>
            <IconRocket size={16} style={{ color: 'var(--hb-green)' }} />
            <strong>发现 XKeel 新版本</strong>
          </div>
          <button type="button" className="hb-btn hb-btn-quiet" onClick={handleClose}>
            关闭
          </button>
        </div>

        <div className="hb-modal-body hb-stack">
          <div className="hb-update-version-card">
            <div className="hb-row" style={{ gap: 8 }}>
              <span className="hb-badge tone-dim hb-tabular">当前 {currentTag}</span>
              <span className="hb-dim" aria-hidden="true">
                →
              </span>
              <span className="hb-badge tone-green hb-tabular">新版本 {latestTag}</span>
            </div>
            {props.state.publishedDate ? (
              <span className="hb-fine hb-tabular">发布日期：{props.state.publishedDate}</span>
            ) : null}
          </div>

          {inApp ? <InstallPanel install={inApp.install} /> : null}

          {inApp ? null : (
          <>
          <div className="hb-update-steps-box">
            {blockedText ? <div data-testid="update-blocked">{blockedText}</div> : null}
            <div className="hb-fine">覆盖升级步骤（不会静默中断正在工作的 Bot）：</div>
            {platform === 'macos' ? (
              <ol className="hb-update-steps">
                <li>
                  <strong>下载 DMG</strong>：前往 GitHub 官方 Release 页面下载对应架构安装包（<code>.dmg</code>）与校验文件（<code>SHA256SUMS</code>）。
                </li>
                <li>
                  <strong>退出 XKeel</strong>：在菜单栏托盘中点击「退出 XKeel」，确保本机 Daemon 安全停止。
                </li>
                <li>
                  <strong>拖入应用程序覆盖</strong>：打开 DMG 将 <code>XKeel.app</code> 拖入「应用程序」覆盖旧版本（数据库会在启动迁移前自动备份）。
                </li>
              </ol>
            ) : platform === 'linux' ? (
              <ol className="hb-update-steps">
                <li>
                  <strong>下载 Linux 安装包</strong>：前往 GitHub 官方 Release 页面下载对应架构的 <code>.AppImage</code> 或 <code>.deb</code> 安装包与 <code>SHA256SUMS</code>。
                </li>
                <li>
                  <strong>退出 XKeel</strong>：在系统托盘菜单中点击「退出 XKeel」，确保本机 Daemon 安全停止。
                </li>
                <li>
                  <strong>覆盖替换安装</strong>：替换旧的 <code>.AppImage</code>（确认具有可执行权限）或用包管理器安装新 <code>.deb</code>（数据库会在启动迁移前自动备份）。
                </li>
              </ol>
            ) : platform === 'windows' ? (
              <ol className="hb-update-steps">
                <li>
                  <strong>下载 Windows 安装程序</strong>：前往 GitHub 官方 Release 页面下载 <code>-setup.exe</code> 安装程序与校验文件（<code>SHA256SUMS</code>）。
                </li>
                <li>
                  <strong>退出 XKeel</strong>：在系统托盘中右键点击「退出 XKeel」，确保本机 Daemon 安全停止。
                </li>
                <li>
                  <strong>运行安装程序覆盖</strong>：双击运行新版本 <code>-setup.exe</code> 按向导覆盖安装（数据库会在启动迁移前自动备份）。
                </li>
              </ol>
            ) : (
              <ol className="hb-update-steps">
                <li>
                  <strong>下载对应平台安装包</strong>：前往 GitHub 官方 Release 页面下载适配当前系统与架构的安装包及校验文件（<code>SHA256SUMS</code>）。
                </li>
                <li>
                  <strong>退出 XKeel</strong>：在系统托盘菜单中点击「退出 XKeel」，确保本机 Daemon 安全停止。
                </li>
                <li>
                  <strong>覆盖安装新版本</strong>：按系统提示运行安装包覆盖旧版本（数据库会在启动迁移前自动备份）。
                </li>
              </ol>
            )}
          </div>

          <div className="hb-update-adhoc">
            <IconAlertTriangle size={15} />
            <span>
              {platform === 'macos'
                ? '当前安装包采用免费 ad-hoc 签名；覆盖升级后首次打开如遇 macOS 提示“无法验证开发者”，请前往「系统设置 → 隐私与安全性」点击「仍要打开」。'
                : platform === 'windows'
                  ? '当前安装包未购买付费 EV 代码签名；升级后首次运行如遇 Windows SmartScreen 提示“Windows 已保护你的电脑”，请先核验 SHA256SUMS，确认无误后点击「更多信息 → 仍要运行」。'
                  : platform === 'linux'
                    ? '安装前请使用 sha256sum -c SHA256SUMS 核验安装包完整性；如使用 AppImage，请确认文件具备可执行权限且系统支持 FUSE。'
                    : '升级前请核验 SHA256SUMS 完整性；未签名安装包首次打开如遇系统安全提示（macOS Gatekeeper / Windows SmartScreen），确认校验一致后再按系统指引放行。'}
            </span>
          </div>
          </>
          )}

          {openError ? <ErrorBox message={openError} /> : null}
        </div>

        <div className="hb-modal-foot">
          {inApp ? (
            <>
              {/* 放在左侧：和「下载并更新」错开，双击不会误取消 */}
              {inApp.install.phase === 'downloading' ? (
                <button type="button" className="hb-btn hb-btn-outline" onClick={() => run(() => inApp.bridge.cancelUpdateDownload())}>
                  取消下载
                </button>
              ) : null}
              <button type="button" className="hb-btn hb-btn-quiet" data-testid="update-guide-download" onClick={openDownload}>
                <IconExternalLink size={14} />
                {inApp.install.phase === 'failed' ? '前往 GitHub 下载' : '查看更新内容'}
              </button>
              {inApp.install.phase === 'downloading' ? null : inApp.install.phase === 'ready' || inApp.install.phase === 'installing' ? (
                <button
                  type="button"
                  className="hb-btn hb-btn-primary"
                  disabled={acting || inApp.install.phase === 'installing'}
                  onClick={() => run(() => inApp.bridge.installUpdateAndRestart())}
                >
                  重启完成更新
                </button>
              ) : (
                <button type="button" className="hb-btn hb-btn-primary" disabled={acting} onClick={() => run(() => inApp.bridge.startUpdateDownload())}>
                  {inApp.install.phase === 'failed' ? '重试' : '下载并更新'}
                </button>
              )}
            </>
          ) : (
            <>
              <button type="button" className="hb-btn hb-btn-outline" onClick={handleClose}>
                稍后
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                data-testid="update-guide-download"
                disabled={opening}
                onClick={openDownload}
              >
                <IconExternalLink size={14} />
                {opening ? '正在打开…' : '前往 GitHub 下载'}
              </button>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}

export interface DesktopUpdateProps {
  /** sidebar：侧栏底脚紧凑样式；settings：设置「连接与诊断」页详情卡片样式 */
  readonly variant?: 'sidebar' | 'settings';
  /** 侧栏折叠态（仅在 variant="sidebar" 时压缩文字只保留图标与无障碍提示） */
  readonly folded?: boolean;
}

export function DesktopUpdate(props: DesktopUpdateProps) {
  const variant = props.variant ?? 'sidebar';
  const { bridge, state, checking, isAvailable, versionTag, latestTag, notice, checkNow } = useDesktopUpdate();
  const [modalOpen, setModalOpen] = useState(false);
  const phase = state?.install?.phase;
  const firstPhase = useRef<string | null>(null);

  // 安装失败后页面会重新载入：只在载入时就是失败状态才主动说明，下载失败不打断用户。
  // 托盘和系统通知也从这里打开弹窗。只由侧栏实例负责，已有更新弹窗时不再叠一个
  useEffect(() => {
    // 桌面壳第一次返回之前是占位状态，没有 install
    if (variant !== 'sidebar' || !phase || firstPhase.current) return;
    firstPhase.current = phase;
    if (phase === 'failed') setModalOpen(true);
  }, [variant, phase]);
  useEffect(() => {
    if (variant !== 'sidebar') return;
    const open = () => {
      if (!document.querySelector('[data-testid="desktop-update-modal"][open]')) setModalOpen(true);
    };
    window.addEventListener('xkeel:open-update', open);
    return () => window.removeEventListener('xkeel:open-update', open);
  }, [variant]);

  if (!bridge || !state) return null;

  const platform = getHostPlatform();
  const packageHint =
    platform === 'macos'
      ? 'DMG 安装包'
      : platform === 'linux'
        ? 'AppImage / DEB 安装包'
        : platform === 'windows'
          ? 'Windows 安装程序'
          : '对应平台安装包';
  const prefix = variant === 'settings' ? 'settings-desktop-update' : 'desktop-update';

  if (variant === 'settings') {
    return (
      <div className="hb-update-settings" data-testid={prefix}>
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>桌面端版本 · {versionTag}</strong>
            <small>
              {isAvailable && latestTag
                ? `发现新版本 ${latestTag}${state.publishedDate ? `（${state.publishedDate} 发布）` : ''}，${inAppUpdate(bridge, state) ? '可在应用内更新' : `可下载 ${packageHint} 覆盖升级`}`
                : state.status === 'disabled'
                  ? '已通过环境变量 XKEEL_UPDATE_CHECK 禁用自动更新检查'
                  : state.error
                    ? `上次检查失败：${state.error}`
                    : state.checkedAt
                      ? `上次检查：${state.checkedAt}`
                      : '点击检查 GitHub 官方最新桌面安装包版本'}
            </small>
          </div>
          <div className="hb-wrap" style={{ gap: 8 }}>
            {isAvailable && latestTag ? (
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                data-testid={`${prefix}-btn`}
                onClick={() => setModalOpen(true)}
              >
                <IconSparkles size={14} />
                {state.install ? installLabel(state.install, latestTag) : `新版本 ${latestTag} · 查看升级指引`}
              </button>
            ) : null}
            <button
              type="button"
              className="hb-btn hb-btn-outline"
              data-testid={isAvailable ? `${prefix}-recheck` : `${prefix}-btn`}
              disabled={checking}
              onClick={checkNow}
            >
              <IconRefresh size={14} className={checking ? 'hb-spin' : undefined} />
              {checking ? '检查更新中…' : '检查更新'}
            </button>
          </div>
        </div>
        {notice ? (
          <div className={`hb-update-feedback tone-${notice.tone}`} data-testid={`${prefix}-feedback`} role="status">
            {notice.text}
          </div>
        ) : null}
        <UpdateGuideModal
          open={modalOpen && isAvailable}
          state={state}
          bridge={bridge}
          onClose={() => setModalOpen(false)}
        />
      </div>
    );
  }

  // variant === 'sidebar'（侧栏底脚紧凑样式）
  return (
    <div className="hb-update-sidebar" data-testid={prefix}>
      {isAvailable && latestTag ? (
        <button
          type="button"
          className="hb-btn hb-update-pill"
          data-testid={`${prefix}-btn`}
          aria-label={installLabel(state.install, latestTag)}
          title={`发现新版本 ${latestTag}，点击查看`}
          onClick={() => setModalOpen(true)}
        >
          <IconSparkles size={14} />
          {props.folded ? null : <span className="hb-update-label hb-clip hb-tabular">{installLabel(state.install, latestTag)}</span>}
        </button>
      ) : (
        <button
          type="button"
          className="hb-btn hb-update-version hb-tabular"
          data-testid={`${prefix}-btn`}
          disabled={checking}
          aria-label={checking ? '检查更新中' : `桌面端版本 ${versionTag}，点击检查更新`}
          title={
            state.status === 'disabled'
              ? '已通过环境变量 XKEEL_UPDATE_CHECK 禁用更新检查'
              : state.error
                ? `${state.error}（点击重试）`
                : '点击检查桌面端新版本'
          }
          onClick={checkNow}
        >
          <IconRefresh size={14} className={checking ? 'hb-spin' : undefined} />
          {props.folded ? null : <span className="hb-update-label hb-clip">{checking ? '检查更新中…' : versionTag}</span>}
        </button>
      )}
      {notice && !props.folded ? (
        <span
          className={`hb-update-feedback tone-${notice.tone} hb-clip`}
          data-testid={`${prefix}-feedback`}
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
    </div>
  );
}

/** 别名导出，兼容 design.md 中 DesktopUpdateControl 命名 */
export const DesktopUpdateControl = DesktopUpdate;
