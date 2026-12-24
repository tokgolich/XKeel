import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

import type { Entry, QueryCache } from '../lib/cache.ts';
import { getHarborPrefs } from '../lib/harbor-prefs.ts';
import { comboOf } from '../lib/shortcuts.ts';
import { parseHash, routeHash, type Route, type View } from '../lib/route.ts';
import { getMode, setMode, subscribeTheme, type ThemeMode } from '../lib/theme.ts';

const CacheCtx = createContext<QueryCache | null>(null);

export function CacheProvider(props: { cache: QueryCache; children: ReactNode }) {
  return <CacheCtx.Provider value={props.cache}>{props.children}</CacheCtx.Provider>;
}

export function useCache(): QueryCache {
  const c = useContext(CacheCtx);
  if (!c) throw new Error('缺少 CacheProvider');
  return c;
}

const LOADING: Entry<never> = { status: 'loading' };

/** 订阅一个缓存条目；首次使用时登记拉取函数（key 决定身份，fetcher 只在 key 变化时更新） */
export function useQuery<T>(key: string, fetcher: () => Promise<T>): Entry<T> {
  const cache = useCache();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    cache.ensure(key, fetcher);
  }, [cache, key]);
  const subscribe = useCallback((cb: () => void) => cache.subscribe(key, cb), [cache, key]);
  return useSyncExternalStore(subscribe, () => cache.get<T>(key) ?? LOADING);
}

/** 写操作：请求期间 pending，失败把服务端原因留在 error 里（不吞异常），成功后失效相关缓存 */
export function useAction() {
  const cache = useCache();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    async <T,>(fn: () => Promise<T>, invalidate: readonly string[] = []): Promise<T | undefined> => {
      setPending(true);
      setError(null);
      try {
        const r = await fn();
        for (const k of invalidate) cache.invalidate(k);
        return r;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return undefined;
      } finally {
        setPending(false);
      }
    },
    [cache],
  );
  return { run, pending, error, clearError: () => setError(null) };
}

export type { Route } from '../lib/route.ts';

export function useRoute(): Route {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return parseHash(hash);
}

export function go(r: { view: View; id?: string | null; thread?: string | null; task?: string | null }): void {
  window.location.hash = routeHash(r);
}

/** 当前主题偏好（跟随系统 / 浅色 / 深色）及切换函数 */
export function useTheme(): [ThemeMode, (m: ThemeMode) => void] {
  const mode = useSyncExternalStore(subscribeTheme, getMode);
  return [mode, setMode];
}

/** 持久化到 localStorage 的布尔开关（如右栏检查器展开状态） */
export function useStoredFlag(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(() => {
    try {
      const s = localStorage.getItem(key);
      return s === null ? initial : s === '1';
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (next: boolean) => {
      setV(next);
      try {
        localStorage.setItem(key, next ? '1' : '0');
      } catch {
        // 隐私模式等写不进去：只在本页生效
      }
    },
    [key],
  );
  return [v, set];
}

/** 命令面板的全局快捷键（默认 ⌘K / Ctrl+K，可在设置里改） */
export function useCommandHotkey(onTrigger: () => void): void {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (!e.isComposing && comboOf(e) === getHarborPrefs().paletteKey) {
        e.preventDefault();
        onTrigger();
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [onTrigger]);
}
