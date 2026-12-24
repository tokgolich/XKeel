/**
 * Harbor 控制台纯 UI 偏好（localStorage `xkeel_*` 键）：
 * 仅存储界面偏好（侧栏折叠、常用对话/最近项目切换、海岸插画、交接动效、紧凑列表、发送键、导航顺序、默认启动页），
 * 不存放任何业务真相数据；在隐私模式或无 localStorage 环境下安全降级为内存态。
 */
import { useCallback, useSyncExternalStore } from 'react';

import { DEFAULT_SHORTCUTS, parseShortcut } from './shortcuts.ts';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type RailMode = 'chats' | 'projects';
export type SendKeyMode = 'cmd_enter' | 'enter';
export type StartViewMode = 'home' | 'inbox' | 'chat' | 'flow' | 'projects';

export const PRIMARY_NAV_KEYS = ['home', 'inbox', 'projects', 'flow', 'schedule', 'files'] as const;
export const RESOURCE_NAV_KEYS = ['team', 'kb', 'auto'] as const;
export const HARBOR_NAV_KEYS = [...PRIMARY_NAV_KEYS, ...RESOURCE_NAV_KEYS] as const;

export type PrimaryNavKey = (typeof PRIMARY_NAV_KEYS)[number];
export type ResourceNavKey = (typeof RESOURCE_NAV_KEYS)[number];
export type HarborNavKey = (typeof HARBOR_NAV_KEYS)[number];

export const HARBOR_PREF_KEYS = {
  sidebarFolded: 'xkeel_harbor_sidebar_folded',
  railMode: 'xkeel_harbor_rail_mode',
  resCollapsed: 'xkeel_harbor_res_collapsed',
  railCollapsed: 'xkeel_harbor_rail_collapsed',
  land: 'xkeel_harbor_land',
  motion: 'xkeel_harbor_motion',
  compact: 'xkeel_harbor_compact',
  sendKey: 'xkeel_harbor_send_key',
  startView: 'xkeel_harbor_start_view',
  navOrder: 'xkeel_harbor_nav_order',
  paletteKey: 'xkeel_harbor_key_palette',
  settingsKey: 'xkeel_harbor_key_settings',
} as const;

export interface HarborPrefs {
  readonly sidebarFolded: boolean;
  readonly railMode: RailMode;
  readonly resCollapsed: boolean;
  readonly railCollapsed: boolean;
  /** 工作台海岸插画 Banner 开关 */
  readonly land: boolean;
  /** 协作图流动与交接动效开关 */
  readonly motion: boolean;
  /** 紧凑列表密度开关 */
  readonly compact: boolean;
  /** 对话框发送快捷键模式 */
  readonly sendKey: SendKeyMode;
  /** 空 Hash 时默认启动页 */
  readonly startView: StartViewMode;
  /** 资源组导航顺序（缺的按默认顺序补齐，已移走的忽略） */
  readonly navOrder: readonly ResourceNavKey[];
  /** 全局快捷键（格式见 shortcuts.ts） */
  readonly paletteKey: string;
  readonly settingsKey: string;
}

export const DEFAULT_HARBOR_PREFS: HarborPrefs = {
  sidebarFolded: false,
  railMode: 'chats',
  resCollapsed: false,
  railCollapsed: false,
  land: true,
  motion: true,
  compact: false,
  sendKey: 'cmd_enter',
  startView: 'home',
  navOrder: [...RESOURCE_NAV_KEYS],
  ...DEFAULT_SHORTCUTS,
};

const RESOURCE_NAV_SET: ReadonlySet<string> = new Set(RESOURCE_NAV_KEYS);
const START_VIEW_SET: ReadonlySet<string> = new Set<StartViewMode>(['home', 'inbox', 'chat', 'flow', 'projects']);

function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function safeGet(store: StorageLike | null, key: string): string | null {
  if (!store) return null;
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(store: StorageLike | null, key: string, value: string): void {
  if (!store) return;
  try {
    store.setItem(key, value);
  } catch {
    // 隐私模式或配额不足时忽略写盘，保留内存态
  }
}

function safeRemove(store: StorageLike | null, key: string): void {
  if (!store) return;
  try {
    store.removeItem(key);
  } catch {
    // 忽略移除失败
  }
}

function parseBool(raw: string | null, fallback: boolean): boolean {
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return fallback;
}

/** 规范化资源导航顺序：去重、忽略未知键、按默认顺序补齐缺失项 */
export function normalizeNavOrder(raw: unknown): readonly ResourceNavKey[] {
  const out: ResourceNavKey[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && RESOURCE_NAV_SET.has(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item as ResourceNavKey);
      }
    }
  }
  for (const key of RESOURCE_NAV_KEYS) {
    if (!seen.has(key)) out.push(key);
  }
  return out;
}

function parseNavOrder(raw: string | null): readonly ResourceNavKey[] {
  if (!raw) return [...RESOURCE_NAV_KEYS];
  try {
    return normalizeNavOrder(JSON.parse(raw));
  } catch {
    return [...RESOURCE_NAV_KEYS];
  }
}

/** 从指定存储（默认浏览器 localStorage）读取全部 Harbor 偏好 */
export function readHarborPrefs(store: StorageLike | null = browserStorage()): HarborPrefs {
  const railRaw = safeGet(store, HARBOR_PREF_KEYS.railMode);
  const sendKeyRaw = safeGet(store, HARBOR_PREF_KEYS.sendKey);
  const startRaw = safeGet(store, HARBOR_PREF_KEYS.startView);
  return {
    sidebarFolded: parseBool(safeGet(store, HARBOR_PREF_KEYS.sidebarFolded), DEFAULT_HARBOR_PREFS.sidebarFolded),
    railMode: railRaw === 'projects' ? 'projects' : 'chats',
    resCollapsed: parseBool(safeGet(store, HARBOR_PREF_KEYS.resCollapsed), DEFAULT_HARBOR_PREFS.resCollapsed),
    railCollapsed: parseBool(safeGet(store, HARBOR_PREF_KEYS.railCollapsed), DEFAULT_HARBOR_PREFS.railCollapsed),
    land: parseBool(safeGet(store, HARBOR_PREF_KEYS.land), DEFAULT_HARBOR_PREFS.land),
    motion: parseBool(safeGet(store, HARBOR_PREF_KEYS.motion), DEFAULT_HARBOR_PREFS.motion),
    compact: parseBool(safeGet(store, HARBOR_PREF_KEYS.compact), DEFAULT_HARBOR_PREFS.compact),
    sendKey: sendKeyRaw === 'enter' ? 'enter' : 'cmd_enter',
    startView: startRaw && START_VIEW_SET.has(startRaw) ? (startRaw as StartViewMode) : DEFAULT_HARBOR_PREFS.startView,
    navOrder: parseNavOrder(safeGet(store, HARBOR_PREF_KEYS.navOrder)),
    paletteKey: parseShortcut(safeGet(store, HARBOR_PREF_KEYS.paletteKey), 'paletteKey'),
    settingsKey: parseShortcut(safeGet(store, HARBOR_PREF_KEYS.settingsKey), 'settingsKey'),
  };
}

/** 写入单项 Harbor 偏好到存储并返回最新快照 */
export function writeHarborPref<K extends keyof HarborPrefs>(
  key: K,
  value: HarborPrefs[K],
  store: StorageLike | null = browserStorage(),
): HarborPrefs {
  const storageKey = HARBOR_PREF_KEYS[key];
  if (typeof value === 'boolean') {
    safeSet(store, storageKey, value ? '1' : '0');
  } else if (key === 'navOrder') {
    safeSet(store, storageKey, JSON.stringify(normalizeNavOrder(value)));
  } else {
    safeSet(store, storageKey, String(value));
  }
  return readHarborPrefs(store);
}

/** 清除全部 Harbor 偏好恢复默认 */
export function resetHarborPrefs(store: StorageLike | null = browserStorage()): HarborPrefs {
  for (const k of Object.values(HARBOR_PREF_KEYS)) safeRemove(store, k);
  return { ...DEFAULT_HARBOR_PREFS, navOrder: [...RESOURCE_NAV_KEYS] };
}

/* ── 进程内单例同步存储（供多组件共享实时响应） ── */

let cachedPrefs: HarborPrefs | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function getHarborPrefs(): HarborPrefs {
  if (!cachedPrefs) cachedPrefs = readHarborPrefs();
  return cachedPrefs;
}

export function setHarborPref<K extends keyof HarborPrefs>(key: K, value: HarborPrefs[K]): HarborPrefs {
  const current = getHarborPrefs();
  const normalizedValue = key === 'navOrder' ? (normalizeNavOrder(value) as HarborPrefs[K]) : value;
  const next: HarborPrefs = { ...current, [key]: normalizedValue };
  cachedPrefs = next;
  writeHarborPref(key, normalizedValue);
  emit();
  return next;
}

export function clearHarborPrefs(): HarborPrefs {
  cachedPrefs = resetHarborPrefs();
  emit();
  return cachedPrefs;
}

export function subscribeHarborPrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** React Hook：订阅并更新 Harbor UI 偏好 */
export function useHarborPrefs(): readonly [
  HarborPrefs,
  <K extends keyof HarborPrefs>(key: K, value: HarborPrefs[K]) => void,
  () => void,
] {
  const prefs = useSyncExternalStore(subscribeHarborPrefs, getHarborPrefs, () => DEFAULT_HARBOR_PREFS);
  const updatePref = useCallback(<K extends keyof HarborPrefs>(key: K, value: HarborPrefs[K]) => {
    setHarborPref(key, value);
  }, []);
  const reset = useCallback(() => {
    clearHarborPrefs();
  }, []);
  return [prefs, updatePref, reset] as const;
}
