/**
 * Harbor 可折叠左侧导航栏（对齐 design/harbor/index.html 定稿，零演练/M2 假页面入口）：
 * - 顶部桌面壳拖动区（保留 28px 交通灯留白 + 折叠按钮）
 * - 品牌帆船徽标 + 搜索与跳转 ⌘K
 * - 常驻导航 6 项（工作台 / 收件箱[含计数] / 项目与任务 / 协作编排 / 运行调度 / 交付中心）
 * - 可折叠「资源」组（团队 / 知识库 / 自动化 / 用量 / 工具与模型 / 执行权限）
 * - 可折叠且可双态切换「常用对话 / 最近项目」组（无沙箱项目贴红标）
 * - 底脚：服务连接状态、T013 DesktopUpdate、活动记录、设置 ⌘,、公司账号卡
 */
import type { ReactNode } from 'react';

import type { ResourceNavKey } from '../../lib/harbor-prefs.ts';
import { defaultBotId } from '../../lib/bots.ts';
import { botOf, navGroupForView, type Route, type View } from '../../lib/route.ts';
import { frozenPlansCountOf, type ProjectsTrustSummary } from '../../lib/trust.ts';
import type { Overview } from '../../lib/types.ts';
import { go } from '../hooks.tsx';
import {
  avatarTone,
  IconBlocks,
  IconBookOpen,
  IconCalendarClock,
  IconChart,
  IconChevronDown,
  IconChevronRight,
  IconCircleDot,
  IconDashboard,
  IconFolder,
  IconHarborLogo,
  IconHistory,
  IconInbox,
  IconLayers,
  IconPackageCheck,
  IconPanelLeft,
  IconPanelLeftOpen,
  IconPlus,
  IconSearch,
  IconSettings,
  IconShieldCheck,
  IconUsers,
  IconWorkflow,
  IconX,
  IconZap,
} from '../Icons.tsx';
import { DesktopUpdate } from './DesktopUpdate.tsx';
import { COMPANY_SETTINGS_TAB, DIAGNOSTICS_SETTINGS_TAB, useHarborShell } from './shell-context.tsx';

interface PrimaryNavSpec {
  readonly view: View;
  readonly label: string;
  readonly testId: string;
  readonly icon: ReactNode;
}

const PRIMARY_NAV: readonly PrimaryNavSpec[] = [
  { view: 'home', label: '工作台', testId: 'nav-home', icon: <IconDashboard size={16} /> },
  { view: 'inbox', label: '收件箱', testId: 'inbox-count', icon: <IconInbox size={16} /> },
  { view: 'projects', label: '项目与任务', testId: 'nav-projects', icon: <IconLayers size={16} /> },
  { view: 'flow', label: '协作编排', testId: 'nav-flow', icon: <IconWorkflow size={16} /> },
  { view: 'schedule', label: '运行调度', testId: 'nav-schedule', icon: <IconCalendarClock size={16} /> },
  { view: 'files', label: '交付中心', testId: 'nav-files', icon: <IconPackageCheck size={16} /> },
];

interface ResourceNavSpec {
  readonly key: ResourceNavKey;
  readonly view: View;
  readonly label: string;
  readonly testId: string;
  readonly icon: ReactNode;
}

const RESOURCE_NAV_MAP: Readonly<Record<ResourceNavKey, ResourceNavSpec>> = {
  team: { key: 'team', view: 'team', label: '团队', testId: 'nav-team', icon: <IconUsers size={16} /> },
  kb: { key: 'kb', view: 'kb', label: '知识库', testId: 'nav-kb', icon: <IconBookOpen size={16} /> },
  auto: { key: 'auto', view: 'automations', label: '自动化', testId: 'nav-automations', icon: <IconZap size={16} /> },
  usage: { key: 'usage', view: 'usage', label: '用量', testId: 'nav-usage', icon: <IconChart size={16} /> },
  tools: { key: 'tools', view: 'tools', label: '工具与模型', testId: 'nav-tools', icon: <IconBlocks size={16} /> },
  trust: { key: 'trust', view: 'trust', label: '执行权限', testId: 'nav-trust', icon: <IconShieldCheck size={16} /> },
};

export interface HarborSidebarProps {
  readonly overview: Overview;
  readonly route: Route;
  readonly trustSummary: ProjectsTrustSummary;
  readonly sse: 'connecting' | 'open' | 'reconnecting';
  /** 移动端抽屉渲染时为 true（强制展开全宽，点击项自动关闭抽屉） */
  readonly inDrawer?: boolean;
}

export function HarborSidebar(props: HarborSidebarProps) {
  const { overview: o, route, trustSummary, sse, inDrawer = false } = props;
  const shell = useHarborShell();
  const { prefs, updatePref, toggleSidebar, openSettings, openPalette, openCreate, setMobileNavOpen, settingsOpen } = shell;

  const folded = inDrawer ? false : shell.sidebarFolded;
  const activeGroup = navGroupForView(route.view);
  const activeBotId = botOf(route, defaultBotId(o));
  const chiefId = o.chief?.id ?? null;
  const employees = [...o.employees].sort((a, b) => (a.id === chiefId ? -1 : b.id === chiefId ? 1 : 0));
  const frozenCount = frozenPlansCountOf(o);
  const inboxTotal = o.inboxCount.total;
  const inboxUrgent = o.inboxCount.approvals > 0 || frozenCount > 0;
  const hasTrustAlert = trustSummary.unsandboxed.length > 0 || trustSummary.unknown.length > 0 || frozenCount > 0;

  const navigate = (target: Parameters<typeof go>[0]) => {
    go(target);
    if (inDrawer) setMobileNavOpen(false);
  };

  const sseLabel = sse === 'open' ? '实时 · 本机服务正常' : sse === 'reconnecting' ? '连接断开，正在重连…' : '正在连接本机服务…';
  const sseSpotClass = sse === 'open' ? '' : sse === 'reconnecting' ? 'is-hot' : 'is-gold';

  return (
    <aside
      className={`hb-side ${inDrawer ? 'hb-drawer-side' : ''}`}
      aria-label="主导航"
      data-testid={inDrawer ? 'harbor-sidebar-drawer' : 'harbor-sidebar'}
    >
      {/* 顶部 macOS 交通灯留白 + 窗口拖拽区 + 折叠/关闭钮 */}
      <div className="hb-side-head sidebar-head" data-tauri-drag-region="">
        {inDrawer ? (
          <button
            type="button"
            className="hb-btn hb-btn-sq"
            aria-label="关闭导航抽屉"
            onClick={() => setMobileNavOpen(false)}
          >
            <IconX size={16} />
          </button>
        ) : (
          <button
            type="button"
            className="hb-btn hb-btn-sq"
            data-testid="sidebar-fold-btn"
            aria-label={folded ? '展开导航' : '折叠侧栏'}
            title={folded ? '展开导航' : '折叠侧栏'}
            onClick={toggleSidebar}
          >
            {folded ? <IconPanelLeftOpen size={16} /> : <IconPanelLeft size={16} />}
          </button>
        )}
      </div>

      {/* 品牌区 */}
      <div className="hb-brand" title={o.company.mission ?? o.company.name}>
        <span className="hb-logo" aria-hidden="true">
          <IconHarborLogo size={19} />
        </span>
        <span className="hb-brand-text hb-clip">XKeel</span>
        {o.access !== 'boss' ? <span className="hb-brand-badge">只读</span> : null}
      </div>

      {/* 搜索与跳转 ⌘K */}
      <button
        type="button"
        className="hb-btn hb-search-btn"
        data-testid={inDrawer ? 'drawer-open-palette' : 'open-palette'}
        aria-label="搜索与跳转"
        onClick={openPalette}
      >
        <IconSearch size={14} />
        <span className="hb-search-text hb-fill hb-clip">搜索与跳转</span>
        <kbd>⌘K</kbd>
      </button>

      {/* 可滚动导航区 */}
      <div className="hb-navscroll">
        {/* 常驻导航 6 项 */}
        {PRIMARY_NAV.map((item) => {
          const isChosen = activeGroup === item.view;
          const isInbox = item.view === 'inbox';
          const ariaLabel = isInbox && inboxTotal > 0 ? `${item.label} · ${inboxTotal} 项待办` : item.label;
          return (
            <button
              key={item.view}
              type="button"
              className={`hb-btn hb-navitem ${isChosen ? 'is-chosen' : ''}`}
              data-testid={inDrawer ? `drawer-${item.testId}` : item.testId}
              aria-label={ariaLabel}
              aria-current={isChosen ? 'page' : undefined}
              onClick={() => navigate({ view: item.view })}
            >
              {item.icon}
              <span className="hb-nav-label hb-fill hb-clip">{item.label}</span>
              {isInbox && inboxTotal > 0 ? (
                <span className={`hb-count hb-tabular ${inboxUrgent ? 'is-hot' : ''}`}>{inboxTotal}</span>
              ) : null}
            </button>
          );
        })}

        {/* 可折叠「资源」组 */}
        <div className="hb-group">
          <button
            type="button"
            className="hb-btn hb-group-head"
            aria-expanded={!prefs.resCollapsed}
            onClick={() => updatePref('resCollapsed', !prefs.resCollapsed)}
          >
            {prefs.resCollapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
            <span>资源</span>
          </button>
        </div>
        {!prefs.resCollapsed
          ? prefs.navOrder.map((key) => {
              const spec = RESOURCE_NAV_MAP[key];
              const isChosen = activeGroup === spec.key || activeGroup === spec.view;
              return (
                <button
                  key={spec.key}
                  type="button"
                  className={`hb-btn hb-navitem ${isChosen ? 'is-chosen' : ''}`}
                  data-testid={inDrawer ? `drawer-${spec.testId}` : spec.testId}
                  aria-label={spec.label}
                  aria-current={isChosen ? 'page' : undefined}
                  onClick={() => navigate({ view: spec.view })}
                >
                  {spec.icon}
                  <span className="hb-nav-label hb-fill hb-clip">{spec.label}</span>
                  {spec.key === 'auto' && o.automations.tripped > 0 ? (
                    <span className="hb-count is-hot hb-tabular" title="有定时自动化已熔断">
                      {o.automations.tripped}
                    </span>
                  ) : null}
                  {spec.key === 'trust' && hasTrustAlert ? (
                    <span
                      className="hb-dotcount"
                      title={
                        frozenCount > 0
                          ? `存在 ${frozenCount} 个安全冻结计划`
                          : trustSummary.unsandboxed.length > 0
                            ? `${trustSummary.unsandboxed.length} 个项目处于无沙箱模式`
                            : '存在项目权限状态未知'
                      }
                    >
                      <IconCircleDot size={13} />
                    </span>
                  ) : null}
                </button>
              );
            })
          : null}

        {/* 可折叠且双态切换「常用对话 / 最近项目」组 */}
        <div className="hb-group">
          <button
            type="button"
            className="hb-btn hb-group-head"
            aria-expanded={!prefs.railCollapsed}
            onClick={() => updatePref('railCollapsed', !prefs.railCollapsed)}
          >
            {prefs.railCollapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
            <span>{prefs.railMode === 'projects' ? '最近项目' : '常用对话'}</span>
          </button>
          <div className="hb-group-actions">
            <button
              type="button"
              className="hb-btn hb-btn-sq"
              data-testid={inDrawer ? 'drawer-sidebar-rail-toggle' : 'sidebar-rail-toggle'}
              aria-label={prefs.railMode === 'projects' ? '切换至常用对话' : '切换至最近项目'}
              title={prefs.railMode === 'projects' ? '切换至常用对话' : '切换至最近项目'}
              onClick={() => updatePref('railMode', prefs.railMode === 'projects' ? 'chats' : 'projects')}
            >
              {prefs.railMode === 'projects' ? <IconUsers size={13} /> : <IconFolder size={13} />}
            </button>
            {o.access === 'boss' ? (
              <button
                type="button"
                className="hb-btn hb-btn-sq"
                aria-label={prefs.railMode === 'projects' ? '新建项目' : '添加 Bot'}
                title={prefs.railMode === 'projects' ? '新建项目' : '添加 Bot'}
                onClick={() => openCreate(prefs.railMode === 'projects' ? 'project' : 'hire')}
              >
                <IconPlus size={13} />
              </button>
            ) : null}
          </div>
        </div>

        {!prefs.railCollapsed ? (
          prefs.railMode === 'projects' ? (
            o.projects.length === 0 ? (
              <div className="hb-fine" style={{ padding: '6px 10px' }}>
                暂无项目
              </div>
            ) : (
              o.projects.slice(0, 8).map((p) => {
                const trust = trustSummary.views.get(p.id);
                const trustErr = trustSummary.errors.get(p.id);
                const isChosen = route.view === 'project' && route.id === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`hb-btn hb-navitem ${isChosen ? 'is-chosen' : ''}`}
                    data-testid={inDrawer ? `drawer-sidebar-project-${p.id}` : `sidebar-project-${p.id}`}
                    aria-label={p.name}
                    aria-current={isChosen ? 'page' : undefined}
                    onClick={() => navigate({ view: 'project', id: p.id })}
                  >
                    <IconFolder size={15} />
                    <span className="hb-nav-label hb-fill hb-clip">{p.name}</span>
                    {trust?.isUnsandboxed ? (
                      <span
                        className="hb-badge tone-hot"
                        data-testid={inDrawer ? `drawer-sidebar-unsandboxed-${p.id}` : `sidebar-unsandboxed-${p.id}`}
                        title={`无沙箱模式生效中${trust.remainingLabel ? ` · 剩 ${trust.remainingLabel}` : ''}`}
                      >
                        无沙箱
                      </span>
                    ) : trustErr ? (
                      <span className="hb-badge tone-gold" title={`权限状态未知：${trustErr}`}>
                        未知
                      </span>
                    ) : null}
                  </button>
                );
              })
            )
          ) : employees.length === 0 ? (
            <div className="hb-fine" style={{ padding: '6px 10px' }}>
              还没有 Bot
            </div>
          ) : (
            employees.slice(0, 8).map((e) => {
              const isChief = e.id === chiefId;
              const isChosen = activeBotId === e.id;
              const presenceClass = e.chatBusy || e.status === 'busy' ? 'is-busy' : e.status === 'offline' ? 'is-offline' : '';
              return (
                <button
                  key={e.id}
                  type="button"
                  className={`hb-btn hb-navitem hb-person ${isChosen ? 'is-chosen' : ''}`}
                  data-testid={inDrawer ? `drawer-bot-${e.id}` : `bot-${e.id}`}
                  aria-label={`${e.name} · ${isChief ? '协调 Agent' : e.roleName}`}
                  aria-current={isChosen ? 'page' : undefined}
                  onClick={() => navigate(isChief ? { view: 'chat' } : { view: 'bot', id: e.id })}
                >
                  <span className={`hb-av ${avatarTone(e.id, isChief)}`} aria-hidden="true">
                    {e.name.slice(0, 1)}
                    <span className={`hb-presence ${presenceClass}`} />
                  </span>
                  <span className="hb-person-meta">
                    <span className="hb-clip">{e.name}</span>
                    <span className="hb-person-role">{isChief ? '协调 Agent' : e.roleName}</span>
                  </span>
                  {e.attentionCount > 0 ? (
                    <span className="hb-dotcount" title={`${e.attentionCount} 项待处理`}>
                      <IconCircleDot size={13} />
                    </span>
                  ) : null}
                </button>
              );
            })
          )
        ) : null}
      </div>

      {/* 侧栏底脚：服务状态 / T013 桌面端更新 / 活动记录 / 设置 / 公司账号卡 */}
      <div className="hb-sidefoot">
        <button
          type="button"
          className={`hb-btn hb-health ${sse === 'reconnecting' ? 'is-lost' : ''}`}
          data-testid={inDrawer ? 'drawer-sse-status' : 'sse-status'}
          aria-label={sseLabel}
          title={`${sseLabel} · 点击查看连接与诊断`}
          onClick={() => openSettings(DIAGNOSTICS_SETTINGS_TAB)}
        >
          <span className={`hb-spot ${sseSpotClass}`} aria-hidden="true" />
          <span className="hb-health-text hb-fill hb-clip">{sseLabel}</span>
          <IconChevronRight size={13} className="hb-health-caret" />
        </button>

        {/* T013 桌面端轻量更新入口（浏览器模式自动返回 null） */}
        {!inDrawer ? <DesktopUpdate variant="sidebar" folded={folded} /> : null}

        <button
          type="button"
          className={`hb-btn hb-navitem ${activeGroup === 'activity' ? 'is-chosen' : ''}`}
          data-testid={inDrawer ? 'drawer-nav-activity' : 'nav-activity'}
          aria-label="活动记录"
          aria-current={activeGroup === 'activity' ? 'page' : undefined}
          onClick={() => navigate({ view: 'activity' })}
        >
          <IconHistory size={16} />
          <span className="hb-nav-label hb-fill hb-clip">活动记录</span>
        </button>

        <button
          type="button"
          className={`hb-btn hb-navitem hb-gear ${settingsOpen ? 'is-chosen' : ''}`}
          data-testid={inDrawer ? 'drawer-open-settings' : 'open-settings'}
          aria-label="设置"
          onClick={() => openSettings(0)}
        >
          <IconSettings size={16} />
          <span className="hb-nav-label hb-fill hb-clip">设置</span>
          <kbd>⌘,</kbd>
        </button>

        <button
          type="button"
          className="hb-btn hb-account"
          data-testid={inDrawer ? 'drawer-company-card' : 'company-card'}
          aria-label={`工作区设置 · ${o.company.name}`}
          title={o.company.mission ?? o.company.name}
          onClick={() => openSettings(COMPANY_SETTINGS_TAB)}
        >
          <span className="hb-av tone-chief" aria-hidden="true">
            {o.company.name.slice(0, 1) || 'X'}
          </span>
          <span className="hb-account-text">
            <strong className="hb-clip">{o.company.name}</strong>
            <small className="hb-clip">{o.access === 'boss' ? '本机工作区' : '只读访客'}</small>
          </span>
          <IconChevronRight size={13} className="hb-account-caret" />
        </button>
      </div>
    </aside>
  );
}
