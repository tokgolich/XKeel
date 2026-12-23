/**
 * Harbor 顶栏（对齐 design/harbor/index.html 定稿，绝不含“演练 lab”或假页面入口）：
 * - 左侧：窄屏汉堡按钮（≤520px）、返回历史按钮、公司名 / 当前页面面包屑；
 * - 右侧：窄屏 phoneStrip（在线状态点 + 收件箱角标 + 搜索图标）、桌面 4 档主题切换（保留 data-testid="theme-toggle"）、
 *   收件箱提醒图标、`+ 新建` 下拉菜单（新建计划 / 直派任务 / 过夜派发 / 新建项目 / 招募员工）。
 */
import { useContext, useEffect, useRef, useState } from 'react';

import { defaultBotId } from '../../lib/bots.ts';
import { VIEW_TITLE, type Route } from '../../lib/route.ts';
import { nextMode, THEME_LABEL } from '../../lib/theme.ts';
import { frozenPlansCountOf } from '../../lib/trust.ts';
import type { Overview } from '../../lib/types.ts';
import { CanWrite } from '../common.tsx';
import { go, useTheme } from '../hooks.tsx';
import {
  IconArrowLeft,
  IconBell,
  IconBuilding,
  IconFolder,
  IconInbox,
  IconMenu,
  IconMonitor,
  IconMoon,
  IconPalette,
  IconPlus,
  IconSearch,
  IconSend,
  IconSun,
  IconUsers,
  IconWorkflow,
} from '../Icons.tsx';
import { DIAGNOSTICS_SETTINGS_TAB, useHarborShell, type CreateModalKind } from './shell-context.tsx';

export interface HarborTopbarProps {
  readonly overview: Overview;
  readonly route: Route;
  readonly sse: 'connecting' | 'open' | 'reconnecting';
  /** 可选自定义页面标题（覆盖由 route 自动推导的标题） */
  readonly pageTitle?: string;
}

function resolvePageTitle(route: Route, overview: Overview, override?: string): string {
  if (override) return override;
  if (route.view === 'project' && route.id) {
    const p = overview.projects.find((x) => x.id === route.id);
    if (p) return p.name;
  }
  if (route.view === 'plan' && route.id) {
    const plan = overview.plans.find((x) => x.id === route.id);
    if (plan) return plan.title;
  }
  if ((route.view === 'bot' || route.view === 'profile') && route.id) {
    const emp = overview.employees.find((x) => x.id === route.id);
    if (emp) return route.view === 'profile' ? `${emp.name} · Bot 档案` : emp.name;
  }
  if (route.view === 'chat' && overview.chief) {
    return `${overview.chief.name} · 协调 Agent 对话`;
  }
  if (route.view === 'chat') {
    const bot = overview.employees.find((e) => e.id === defaultBotId(overview));
    if (bot) return bot.name;
  }
  return VIEW_TITLE[route.view] ?? '工作台';
}

export function HarborTopbar(props: HarborTopbarProps) {
  const { overview: o, route, sse, pageTitle } = props;
  const canWrite = useContext(CanWrite);
  const [themeMode, setThemeMode] = useTheme();
  const { openCreate, openPalette, openSettings, setMobileNavOpen, mobileNavOpen, offline } = useHarborShell();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  const title = resolvePageTitle(route, o, pageTitle);
  const inboxTotal = o.inboxCount.total;
  const inboxHot = o.inboxCount.approvals > 0 || frozenPlansCountOf(o) > 0;
  const canGoBack = route.view !== 'home';

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const triggerCreate = (kind: CreateModalKind) => {
    setMenuOpen(false);
    if (kind === 'night') {
      go({ view: 'night' });
      return;
    }
    openCreate(kind);
  };

  const handleBack = () => {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      go({ view: 'home' });
    }
  };

  const themeIcon =
    themeMode === 'clay' ? (
      <IconPalette size={15} />
    ) : themeMode === 'dark' ? (
      <IconMoon size={15} />
    ) : themeMode === 'light' ? (
      <IconSun size={15} />
    ) : (
      <IconMonitor size={15} />
    );

  return (
    <header className="hb-top" data-testid="harbor-topbar">
      {/* 窄屏（≤520px）汉堡菜单按钮 */}
      <button
        type="button"
        className="hb-btn hb-btn-sq hb-mobile"
        data-testid="mobile-menu-btn"
        aria-label="打开导航菜单"
        aria-expanded={mobileNavOpen}
        onClick={() => setMobileNavOpen(!mobileNavOpen)}
      >
        <IconMenu size={17} />
      </button>

      {/* 返回历史按钮 */}
      {canGoBack ? (
        <button
          type="button"
          className="hb-btn hb-btn-sq"
          data-testid="topbar-back-btn"
          aria-label="返回上一页"
          title="返回上一页"
          onClick={handleBack}
        >
          <IconArrowLeft size={16} />
        </button>
      ) : null}

      {/* 面包屑：公司名 / 当前页 */}
      <button
        type="button"
        className="hb-btn hb-top-crumb-org hb-compact-hide"
        title={`返回工作台 · ${o.company.name}`}
        onClick={() => go({ view: 'home' })}
      >
        <IconBuilding size={14} />
        <span className="hb-clip">{o.company.name}</span>
      </button>
      <span className="hb-dim hb-compact-hide" aria-hidden="true">
        /
      </span>
      <strong className="hb-top-title hb-clip hb-fill" data-testid="topbar-title">
        {title}
      </strong>

      {/* 窄屏 phoneStrip：在线状态点 + 收件箱角标 + 搜索图标 */}
      <div className="hb-phone-strip" data-testid="phone-strip">
        <button
          type="button"
          className="hb-btn hb-btn-sq"
          aria-label={sse === 'reconnecting' ? '连接中断，查看诊断' : '本机在线，查看诊断'}
          onClick={() => openSettings(DIAGNOSTICS_SETTINGS_TAB)}
        >
          <span className={`hb-spot ${sse === 'reconnecting' ? 'is-hot' : sse === 'connecting' ? 'is-gold' : ''}`} />
        </button>
        <button
          type="button"
          className="hb-btn hb-btn-sq hb-phone-inbox"
          aria-label={`收件箱 · ${inboxTotal} 项待办`}
          onClick={() => go({ view: 'inbox' })}
        >
          <IconInbox size={16} />
          {inboxTotal > 0 ? (
            <span className={`hb-phone-inbox-badge hb-tabular ${inboxHot ? 'is-hot' : ''}`}>{inboxTotal}</span>
          ) : null}
        </button>
        <button type="button" className="hb-btn hb-btn-sq" aria-label="搜索与跳转" onClick={openPalette}>
          <IconSearch size={16} />
        </button>
      </div>

      {/* 桌面右侧：主题快速切换（4 档循环，保留 data-testid="theme-toggle"） */}
      <button
        type="button"
        className="hb-btn hb-btn-quiet hb-desktop"
        data-testid="theme-toggle"
        aria-label={`切换主题，当前：${THEME_LABEL[themeMode]}`}
        title={`切换外观：Clay 奶油 → 浅色 → 深色 → 跟随系统（当前：${THEME_LABEL[themeMode]}）`}
        onClick={() => setThemeMode(nextMode(themeMode))}
      >
        {themeIcon}
        <span className="hb-optional">{THEME_LABEL[themeMode]}</span>
      </button>

      {/* 收件箱提醒图标 */}
      <button
        type="button"
        className="hb-btn hb-btn-sq hb-phone-inbox hb-desktop"
        data-testid="topbar-inbox-btn"
        aria-label={`收件箱提醒 · ${inboxTotal} 项待办`}
        title={inboxTotal > 0 ? `收件箱有 ${inboxTotal} 项待处理` : '收件箱已清空'}
        onClick={() => go({ view: 'inbox' })}
      >
        <IconBell size={16} />
        {inboxTotal > 0 ? (
          <span className={`hb-phone-inbox-badge hb-tabular ${inboxHot ? 'is-hot' : ''}`}>{inboxTotal}</span>
        ) : null}
      </button>

      <span className="hb-sep hb-desktop" aria-hidden="true" />

      {/* + 新建下拉菜单 */}
      <div className="hb-create-wrap" ref={menuWrapRef}>
        <button
          type="button"
          className="hb-btn hb-btn-primary"
          data-testid="topbar-create-btn"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={!canWrite || offline}
          title={!canWrite ? '只读访问或离线状态已锁定写操作' : '新建计划、直派任务、过夜派发、项目或添加 Bot'}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <IconPlus size={15} />
          <span>新建</span>
        </button>

        {menuOpen ? (
          <div className="hb-dropdown" role="menu" aria-label="新建菜单" data-testid="topbar-create-menu">
            <button
              type="button"
              role="menuitem"
              className="hb-btn hb-dropdown-item"
              data-testid="create-item-plan"
              onClick={() => triggerCreate('plan')}
            >
              <IconWorkflow size={15} />
              <span>
                <strong>新建计划</strong>
                <small>交由协调 Agent 拆解并编排多任务</small>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="hb-btn hb-dropdown-item"
              data-testid="create-item-dispatch"
              onClick={() => triggerCreate('dispatch')}
            >
              <IconSend size={15} />
              <span>
                <strong>直派任务</strong>
                <small>直接指派一个 Bot 在独立工作区执行</small>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="hb-btn hb-dropdown-item"
              data-testid="create-item-night"
              onClick={() => triggerCreate('night')}
            >
              <IconMoon size={15} />
              <span>
                <strong>过夜派发</strong>
                <small>项目级就绪预检与防休眠续航派活</small>
              </span>
            </button>
            <div className="hb-dropdown-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="hb-btn hb-dropdown-item"
              data-testid="create-item-project"
              onClick={() => triggerCreate('project')}
            >
              <IconFolder size={15} />
              <span>
                <strong>新建项目</strong>
                <small>关联本地仓库或新建托管工作区</small>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="hb-btn hb-dropdown-item"
              data-testid="create-item-hire"
              onClick={() => triggerCreate('hire')}
            >
              <IconUsers size={15} />
              <span>
                <strong>添加 Bot</strong>
                <small>从岗位模板或自定义配置添加 Bot</small>
              </span>
            </button>
          </div>
        ) : null}
      </div>
    </header>
  );
}
