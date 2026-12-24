/**
 * Harbor 壳全局交互上下文：
 * 统一管理设置大弹窗（含打开前焦点捕获与关闭还原）、任务详情弹窗、新建弹窗、侧栏折叠、移动端抽屉与界面偏好。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { FileOwner } from '../../lib/files.ts';
import { useHarborPrefs, type HarborPrefs } from '../../lib/harbor-prefs.ts';
import { comboOf } from '../../lib/shortcuts.ts';
import { parseHarborHash, routeHash } from '../../lib/route.ts';

export type CreateModalKind = 'plan' | 'dispatch' | 'project' | 'hire' | 'night';

export interface SettingsTabMeta {
  readonly index: number;
  readonly key: string;
  readonly label: string;
  readonly group: '通用' | '团队与安全' | '运行与诊断';
}

/** 真实生效的设置分类清单（零无后端假开关、零 M2 规划项） */
export const SETTINGS_TABS: readonly SettingsTabMeta[] = [
  { index: 0, key: 'appearance', label: '外观与交互', group: '通用' },
  { index: 1, key: 'company', label: '工作区', group: '通用' },
  { index: 2, key: 'trust', label: '权限与审批', group: '团队与安全' },
  { index: 3, key: 'concurrency', label: '用量与并发', group: '团队与安全' },
  { index: 4, key: 'audit', label: '审计与留存', group: '运行与诊断' },
  { index: 5, key: 'shortcuts', label: '快捷键', group: '通用' },
  { index: 6, key: 'diagnostics', label: '连接与诊断', group: '运行与诊断' },
  { index: 7, key: 'tools', label: '工具与模型', group: '团队与安全' },
] as const;

export const COMPANY_SETTINGS_TAB = 1;
export const TRUST_SETTINGS_TAB = 2;
export const USAGE_SETTINGS_TAB = 3;
export const DIAGNOSTICS_SETTINGS_TAB = 6;
export const TOOLS_SETTINGS_TAB = 7;

export interface CapturedFocus {
  readonly element: HTMLElement | null;
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
  readonly scrollTop: number;
}

/** 捕获打开弹窗前的焦点元素与文本输入光标位置 */
export function captureFocus(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): CapturedFocus {
  const active = doc?.activeElement;
  if (!active || !(active instanceof HTMLElement)) {
    return { element: null, selectionStart: null, selectionEnd: null, scrollTop: 0 };
  }
  const isTextControl = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;
  if (isTextControl) {
    try {
      selectionStart = active.selectionStart;
      selectionEnd = active.selectionEnd;
    } catch {
      // 非文本类 input（如 checkbox / range）读取 selectionStart 可能抛异常
    }
  }
  return {
    element: active,
    selectionStart,
    selectionEnd,
    scrollTop: active.scrollTop ?? 0,
  };
}

/** 关闭弹窗后还原焦点及文本输入框的光标选区 */
export function restoreFocus(captured: CapturedFocus | null | undefined): boolean {
  const el = captured?.element;
  if (!el || !el.isConnected) return false;
  try {
    el.focus({ preventScroll: true });
    if (
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
      captured.selectionStart !== null &&
      captured.selectionEnd !== null
    ) {
      try {
        el.setSelectionRange(captured.selectionStart, captured.selectionEnd);
      } catch {
        // 忽略不支持选区的输入类型
      }
    }
    if (captured.scrollTop) {
      el.scrollTop = captured.scrollTop;
    }
    return true;
  } catch {
    return false;
  }
}

/** 右侧预览里的文件；backTask 是从哪个任务弹窗点开的 */
export interface FilePreviewTarget {
  readonly owner: FileOwner;
  readonly path: string;
  readonly backTask: string | null;
}

export interface HarborShellContextValue {
  readonly preview: FilePreviewTarget | null;
  readonly openPreview: (owner: FileOwner, path: string) => void;
  readonly closePreview: () => void;
  readonly settingsOpen: boolean;
  readonly settingsTab: number;
  readonly openSettings: (tab?: number) => void;
  readonly closeSettings: () => void;
  readonly taskModalId: string | null;
  readonly openTask: (taskId: string) => void;
  readonly closeTask: () => void;
  readonly createModal: CreateModalKind | null;
  readonly openCreate: (kind?: CreateModalKind) => void;
  readonly closeCreate: () => void;
  readonly sidebarFolded: boolean;
  readonly toggleSidebar: () => void;
  readonly mobileNavOpen: boolean;
  readonly setMobileNavOpen: (open: boolean) => void;
  readonly prefs: HarborPrefs;
  readonly updatePref: <K extends keyof HarborPrefs>(key: K, value: HarborPrefs[K]) => void;
  readonly resetPrefs: () => void;
  readonly openPalette: () => void;
  readonly sseStatus: 'connecting' | 'open' | 'reconnecting';
  readonly offline: boolean;
  readonly captureFocus: typeof captureFocus;
  readonly restoreFocus: typeof restoreFocus;
}

const HarborShellCtx = createContext<HarborShellContextValue | null>(null);

export interface HarborShellProviderProps {
  readonly children: ReactNode;
  /** 可选：来自当前路由的 ?task= 参数 */
  readonly routeTask?: string | null;
  /** 可选：自定义打开/关闭任务详情回调；默认同步 URL ?task= 并维护本地状态 */
  readonly onOpenTask?: (taskId: string) => void;
  readonly onCloseTask?: () => void;
  /** 打开 ⌘K 命令面板回调 */
  readonly onOpenPalette?: () => void;
  /** 当前 SSE 状态，用于驱动 offline 锁写标记 */
  readonly sseStatus?: 'connecting' | 'open' | 'reconnecting';
}

function scheduleRestore(captured: CapturedFocus | null): void {
  if (!captured?.element) return;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      restoreFocus(captured);
    });
  } else {
    restoreFocus(captured);
  }
}

function clampSettingsTab(tab: number | undefined): number {
  if (typeof tab !== 'number' || !Number.isInteger(tab)) return 0;
  return tab >= 0 && tab < SETTINGS_TABS.length ? tab : 0;
}

export function HarborShellProvider(props: HarborShellProviderProps) {
  const [prefs, updatePref, resetPrefs] = useHarborPrefs();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState(0);
  const [localTaskId, setLocalTaskId] = useState<string | null>(null);
  const [createModal, setCreateModal] = useState<CreateModalKind | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const settingsFocusRef = useRef<CapturedFocus | null>(null);
  const createFocusRef = useRef<CapturedFocus | null>(null);
  const taskFocusRef = useRef<CapturedFocus | null>(null);

  const sseStatus = props.sseStatus ?? 'open';
  const offline = sseStatus === 'reconnecting';
  const taskModalId = props.routeTask !== undefined ? props.routeTask : localTaskId;

  const openSettings = useCallback((tab?: number) => {
    setSettingsTab(clampSettingsTab(tab));
    setSettingsOpen((wasOpen) => {
      if (!wasOpen) settingsFocusRef.current = captureFocus();
      return true;
    });
    setMobileNavOpen(false);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    const saved = settingsFocusRef.current;
    settingsFocusRef.current = null;
    scheduleRestore(saved);
  }, []);

  const openCreate = useCallback((kind: CreateModalKind = 'plan') => {
    setCreateModal((prev) => {
      if (prev === null) createFocusRef.current = captureFocus();
      return kind;
    });
    setMobileNavOpen(false);
  }, []);

  const closeCreate = useCallback(() => {
    setCreateModal(null);
    const saved = createFocusRef.current;
    createFocusRef.current = null;
    scheduleRestore(saved);
  }, []);

  const openTask = useCallback(
    (taskId: string) => {
      if (!taskId) return;
      taskFocusRef.current = captureFocus();
      if (props.onOpenTask) {
        props.onOpenTask(taskId);
      } else {
        setLocalTaskId(taskId);
        if (typeof window !== 'undefined') {
          const cur = parseHarborHash(window.location.hash);
          window.location.hash = routeHash({ ...cur, task: taskId });
        }
      }
    },
    [props.onOpenTask],
  );

  const closeTask = useCallback(() => {
    if (props.onCloseTask) {
      props.onCloseTask();
    } else {
      setLocalTaskId(null);
      if (typeof window !== 'undefined') {
        const cur = parseHarborHash(window.location.hash);
        if (cur.task !== null) {
          window.location.hash = routeHash({ ...cur, task: null });
        }
      }
    }
    const saved = taskFocusRef.current;
    taskFocusRef.current = null;
    scheduleRestore(saved);
  }, [props.onCloseTask]);

  const [preview, setPreview] = useState<FilePreviewTarget | null>(null);
  const openPreview = useCallback(
    (owner: FileOwner, path: string) => {
      // 任务弹窗会盖住右侧栏：先关掉，预览里留「返回任务」
      setPreview((prev) => ({ owner, path, backTask: taskModalId ?? (prev && 'task' in owner && prev.backTask === owner.task ? prev.backTask : null) }));
      if (taskModalId) closeTask();
    },
    [taskModalId, closeTask],
  );
  const closePreview = useCallback(() => setPreview(null), []);
  // 换页面或换对话就收起（打开、关闭任务弹窗不算）
  useEffect(() => {
    const page = () => routeHash({ ...parseHarborHash(window.location.hash), task: null });
    let last = page();
    const onHash = () => {
      const now = page();
      if (now !== last) setPreview(null);
      last = now;
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const toggleSidebar = useCallback(() => {
    updatePref('sidebarFolded', !prefs.sidebarFolded);
  }, [prefs.sidebarFolded, updatePref]);

  const openPalette = useCallback(() => {
    setMobileNavOpen(false);
    props.onOpenPalette?.();
  }, [props.onOpenPalette]);

  // 全局快捷键（默认 ⌘, / Ctrl+,，可在设置里改）：打开或关闭设置弹窗；Esc 关闭移动端抽屉
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (comboOf(e) === prefs.settingsKey) {
        e.preventDefault();
        if (settingsOpen) closeSettings();
        else openSettings(0);
        return;
      }
      if (e.key === 'Escape' && mobileNavOpen) {
        e.preventDefault();
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settingsOpen, openSettings, closeSettings, mobileNavOpen, prefs.settingsKey]);

  const value = useMemo<HarborShellContextValue>(
    () => ({
      preview,
      openPreview,
      closePreview,
      settingsOpen,
      settingsTab,
      openSettings,
      closeSettings,
      taskModalId,
      openTask,
      closeTask,
      createModal,
      openCreate,
      closeCreate,
      sidebarFolded: prefs.sidebarFolded,
      toggleSidebar,
      mobileNavOpen,
      setMobileNavOpen,
      prefs,
      updatePref,
      resetPrefs,
      openPalette,
      sseStatus,
      offline,
      captureFocus,
      restoreFocus,
    }),
    [
      preview,
      openPreview,
      closePreview,
      settingsOpen,
      settingsTab,
      openSettings,
      closeSettings,
      taskModalId,
      openTask,
      closeTask,
      createModal,
      openCreate,
      closeCreate,
      prefs,
      toggleSidebar,
      mobileNavOpen,
      updatePref,
      resetPrefs,
      openPalette,
      sseStatus,
      offline,
    ],
  );

  return <HarborShellCtx.Provider value={value}>{props.children}</HarborShellCtx.Provider>;
}

export function useHarborShell(): HarborShellContextValue {
  const ctx = useContext(HarborShellCtx);
  if (!ctx) throw new Error('缺少 HarborShellProvider');
  return ctx;
}

/** 供共享组件（如 CommandPalette）在旧壳与 Harbor 壳下均可安全读取 */
export function useOptionalHarborShell(): HarborShellContextValue | null {
  return useContext(HarborShellCtx);
}
