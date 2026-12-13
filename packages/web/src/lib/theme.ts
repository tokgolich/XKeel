/**
 * 四档主题：Clay 黏土奶油（默认）/ 浅色 / 深色 / 跟随系统。
 * 偏好存 localStorage('minkgo_theme')；最终解析结果写到 <html data-theme> 与 color-scheme。
 * 严格 CSP 下不能在 index.html 内联脚本：main.tsx 在渲染前同步调用 initTheme() 避免首屏闪烁。
 */
export type ThemeMode = 'clay' | 'light' | 'dark' | 'system';
export type ResolvedTheme = 'clay' | 'light' | 'dark';

export const THEME_KEY = 'minkgo_theme';
export const DEFAULT_THEME: ThemeMode = 'clay';
export const THEME_MODES: readonly ThemeMode[] = ['clay', 'light', 'dark', 'system'];
export const THEME_LABEL: Readonly<Record<ThemeMode, string>> = {
  clay: 'Clay 奶油',
  light: '浅色',
  dark: '深色',
  system: '跟随系统',
};
const ORDER: readonly ThemeMode[] = THEME_MODES;

export function parseMode(v: string | null | undefined): ThemeMode {
  return v === 'clay' || v === 'light' || v === 'dark' || v === 'system' ? v : DEFAULT_THEME;
}

/** 状态条按钮的循环顺序：Clay 奶油 → 浅色 → 深色 → 跟随系统 → Clay 奶油 */
export function nextMode(m: ThemeMode): ThemeMode {
  return ORDER[(ORDER.indexOf(m) + 1) % ORDER.length] as ThemeMode;
}

export function resolveTheme(mode: ThemeMode, systemDark: boolean): ResolvedTheme {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readMode(): ThemeMode {
  return parseMode(storage()?.getItem(THEME_KEY));
}

const media = (): MediaQueryList | null => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null);

export function applyTheme(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveTheme(mode, media()?.matches ?? false);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved === 'dark' ? 'dark' : 'light';
  }
  return resolved;
}

const listeners = new Set<() => void>();
let current: ThemeMode = DEFAULT_THEME;

export function getMode(): ThemeMode {
  return current;
}

export function setMode(mode: ThemeMode): void {
  current = mode;
  storage()?.setItem(THEME_KEY, mode);
  applyTheme(mode);
  for (const fn of listeners) fn();
}

export function subscribeTheme(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 渲染前调用一次：应用已存偏好，并在“跟随系统”时监听系统配色变化 */
export function initTheme(): void {
  current = readMode();
  applyTheme(current);
  media()?.addEventListener('change', () => {
    if (current === 'system') applyTheme('system');
  });
}
