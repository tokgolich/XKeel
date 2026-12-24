/**
 * Harbor 两列自适应控制台外壳：
 * 组合 HarborSidebar + HarborTopbar + 全局断线锁写条 + 只读横幅 + 安全冻结/无沙箱 .hb-headwarn + 主内容区 + 移动端抽屉遮罩。
 * 自动加载 `harbor-base.css`，并按 `access === 'boss' && sse !== 'reconnecting'` 维护全局 `CanWrite` 写权限锁。
 */
import '../../styles/harbor-base.css';

import type { ReactNode } from 'react';

import type { Route } from '../../lib/route.ts';
import { frozenPlansCountOf } from '../../lib/trust.ts';
import type { Overview } from '../../lib/types.ts';
import { CanWrite } from '../common.tsx';
import { go } from '../hooks.tsx';
import { IconAlertTriangle, IconLock, IconShieldAlert } from '../Icons.tsx';
import { useCachedProjectTrusts } from '../ProjectTrust.tsx';
import { FilePreviewPanel } from '../FilePreview.tsx';
import { HarborSidebar } from './HarborSidebar.tsx';
import { HarborTopbar } from './HarborTopbar.tsx';
import { HarborShellProvider, useHarborShell, useOptionalHarborShell } from './shell-context.tsx';

export interface HarborShellProps {
  readonly overview: Overview;
  readonly route: Route;
  readonly sse: 'connecting' | 'open' | 'reconnecting';
  /** 可选：断线时点击重连/刷新回调 */
  readonly onReconnect?: () => void;
  /** 可选：自定义顶栏标题 */
  readonly pageTitle?: string;
  /** 可选：铺满主区（如对话页或全屏协作画布） */
  readonly fullBleed?: boolean;
  /** 可选：若外部未包 HarborShellProvider，则自动内建提供者并转发这些回调 */
  readonly onOpenPalette?: () => void;
  readonly onOpenTask?: (taskId: string) => void;
  readonly onCloseTask?: () => void;
  readonly children: ReactNode;
}

function HarborShellFrame(props: HarborShellProps) {
  const { overview: o, route, sse, onReconnect, pageTitle, fullBleed = false, children } = props;
  const { sidebarFolded, mobileNavOpen, setMobileNavOpen, prefs, preview } = useHarborShell();
  const trustSummary = useCachedProjectTrusts(o);

  const frozenCount = frozenPlansCountOf(o);
  const unsandboxed = trustSummary.unsandboxed;
  const unknownTrust = trustSummary.unknown;
  const offline = sse === 'reconnecting';
  const isReadOnly = o.access !== 'boss';
  const canWrite = !isReadOnly && !offline;

  // 除 inbox / trust 页外，若存在安全冻结、无沙箱生效或权限拉取异常，展示顶部 .hb-headwarn 警示条
  const suppressHeadWarn = route.view === 'inbox' || route.view === 'trust';
  const showHeadWarn = !suppressHeadWarn && (frozenCount > 0 || unsandboxed.length > 0 || unknownTrust.length > 0);

  return (
    <CanWrite.Provider value={canWrite}>
      <div
        className={`xkharbor ${prefs.compact ? 'is-compact' : ''} ${prefs.motion ? '' : 'no-motion'}`.trim()}
        data-testid="harbor-root"
      >
        <div className={`hb-shell ${sidebarFolded ? 'is-folded' : ''} ${preview ? 'has-preview' : ''}`.trim()}>
          {/* 桌面/平板常驻侧栏 */}
          <HarborSidebar overview={o} route={route} trustSummary={trustSummary} sse={sse} />

          {/* 主内容列 */}
          <div className="hb-main">
            <HarborTopbar overview={o} route={route} sse={sse} {...(pageTitle ? { pageTitle } : {})} />

            {/* 全局断线锁写横幅 */}
            {offline ? (
              <div className="hb-disconnect" role="alert" data-testid="disconnect-banner">
                <span className="hb-row" style={{ gap: 8 }}>
                  <IconAlertTriangle size={15} />
                  <span>与本机 Daemon 的实时连接已中断，正在自动重连… 为防止状态错乱，所有写操作已临时锁定，输入框草稿已保留。</span>
                </span>
                {onReconnect ? (
                  <button type="button" className="hb-btn hb-btn-outline" onClick={onReconnect}>
                    立即重试
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* 全局只读访问横幅 */}
            {isReadOnly ? (
              <div className="hb-readonly-banner" role="status" data-testid="readonly-banner">
                <IconLock size={14} />
                <span>只读访问模式：当前会话仅可查看实时状态与交付记录，所有写操作已禁用。</span>
              </div>
            ) : null}

            {/* 全局安全冻结 / 无沙箱 / 权限未知警示横幅 */}
            {showHeadWarn ? (
              <div
                className={`hb-banner-warn hb-headwarn ${frozenCount === 0 && unsandboxed.length === 0 ? 'tone-gold' : ''}`.trim()}
                role="alert"
                data-testid="harbor-headwarn"
              >
                <span className="hb-row" style={{ gap: 8 }}>
                  <IconShieldAlert size={15} />
                  <span>
                    {frozenCount > 0
                      ? `安全冻结警示：当前有 ${frozenCount} 个计划因主仓异常变更被安全冻结，已阻断派发与合并。`
                      : unsandboxed.length > 0
                        ? `无沙箱模式生效中：${unsandboxed.map((x) => x.projectName).join('、')} 已关闭外层 OS 进程沙箱。`
                        : `执行权限状态未知：${unknownTrust.map((x) => x.projectName).join('、')} 的权限接口返回异常，请先核查。`}
                  </span>
                </span>
                <div className="hb-wrap" style={{ gap: 6 }}>
                  {frozenCount > 0 ? (
                    <button type="button" className="hb-btn hb-btn-danger" onClick={() => go({ view: 'inbox' })}>
                      前往收件箱核查解冻
                    </button>
                  ) : null}
                  {unsandboxed.length > 0 || unknownTrust.length > 0 ? (
                    <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'trust' })}>
                      查看执行权限
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* 页面主滚动视口 */}
            <main className={`hb-page ${fullBleed ? 'is-fullbleed' : ''}`.trim()} id="hb-main-content">
              <div className="hb-page-inner">{children}</div>
            </main>
          </div>
          <FilePreviewPanel />
        </div>

        {/* 窄屏（≤520px）侧栏抽屉与遮罩 */}
        {mobileNavOpen ? (
          <>
            <div
              className="hb-drawer-backdrop"
              data-testid="mobile-drawer-backdrop"
              aria-hidden="true"
              onClick={() => setMobileNavOpen(false)}
            />
            <HarborSidebar overview={o} route={route} trustSummary={trustSummary} sse={sse} inDrawer />
          </>
        ) : null}
      </div>
    </CanWrite.Provider>
  );
}

/** Harbor 外壳入口：若外层已包裹 HarborShellProvider 则直接复用，否则自动挂载提供者 */
export function HarborShell(props: HarborShellProps) {
  const existing = useOptionalHarborShell();
  if (existing) {
    return <HarborShellFrame {...props} />;
  }
  return (
    <HarborShellProvider
      routeTask={props.route.task}
      sseStatus={props.sse}
      {...(props.onOpenPalette ? { onOpenPalette: props.onOpenPalette } : {})}
      {...(props.onOpenTask ? { onOpenTask: props.onOpenTask } : {})}
      {...(props.onCloseTask ? { onCloseTask: props.onCloseTask } : {})}
    >
      <HarborShellFrame {...props} />
    </HarborShellProvider>
  );
}
