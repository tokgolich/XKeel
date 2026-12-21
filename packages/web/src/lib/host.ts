/**
 * 桌面壳 HostBridge（Phase 3 桌面壳设计 §7 + 轻量更新检查）：桌面壳在 Daemon 同源页面上注入 window.__XKEEL_HOST__；
 * 浏览器模式下为 null，界面回到原样（复制路径、新标签页打开链接、不渲染更新控件）。
 * 安全防线在壳侧（只收 taskId / http(s) URL，更新页跳转不接收网页传入 URL），这里只做形状校验。
 */
export type HostUpdateStatus = 'idle' | 'checking' | 'up_to_date' | 'available' | 'error' | 'disabled';

export interface HostUpdateState {
  readonly status: HostUpdateStatus;
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly releaseUrl: string | null;
  readonly publishedDate: string | null;
  readonly checkedAt: string | null;
  readonly error: string | null;
}

export interface HostBridge {
  readonly kind: 'desktop';
  readonly version: string;
  /** 设置里选了 IDE 时为界面名（如 "VS Code"），默认 null */
  readonly ide: string | null;
  revealTask(taskId: string): Promise<void>;
  openTaskInIde(taskId: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  getUpdateState?(): Promise<HostUpdateState>;
  checkForUpdates?(): Promise<HostUpdateState>;
  openUpdatePage?(): Promise<void>;
}

export type HostUpdaterBridge = HostBridge & Required<Pick<HostBridge, 'getUpdateState' | 'checkForUpdates' | 'openUpdatePage'>>;

const UPDATE_STATUSES: ReadonlySet<string> = new Set(['idle', 'checking', 'up_to_date', 'available', 'error', 'disabled']);

export function host(scope: object = globalThis): HostBridge | null {
  const h = (scope as { __XKEEL_HOST__?: unknown }).__XKEEL_HOST__;
  if (!h || typeof h !== 'object') return null;
  const b = h as Partial<Record<keyof HostBridge, unknown>>;
  const requiredFns = [b.revealTask, b.openTaskInIde, b.openExternal].every((f) => typeof f === 'function');
  const optionalFns = [b.getUpdateState, b.checkForUpdates, b.openUpdatePage].every((f) => f === undefined || typeof f === 'function');
  if (b.kind !== 'desktop' || typeof b.version !== 'string' || !(b.ide === null || typeof b.ide === 'string') || !requiredFns || !optionalFns) {
    return null;
  }
  return h as HostBridge;
}

export function hasHostUpdater(h: HostBridge | null): h is HostUpdaterBridge {
  return (
    h !== null &&
    typeof h.getUpdateState === 'function' &&
    typeof h.checkForUpdates === 'function' &&
    typeof h.openUpdatePage === 'function'
  );
}

export function isHostUpdateState(v: unknown): v is HostUpdateState {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<Record<keyof HostUpdateState, unknown>>;
  const nullableStr = (x: unknown) => x === null || typeof x === 'string';
  return (
    typeof s.status === 'string' &&
    UPDATE_STATUSES.has(s.status) &&
    typeof s.currentVersion === 'string' &&
    nullableStr(s.latestVersion) &&
    nullableStr(s.releaseUrl) &&
    nullableStr(s.publishedDate) &&
    nullableStr(s.checkedAt) &&
    nullableStr(s.error)
  );
}

export function formatVersionTag(version: string): string {
  const clean = version.trim().replace(/^v+/i, '');
  return clean ? `v${clean}` : 'v0.0.0';
}

/** 壳返回的错误是字符串；其他形态统一成一句话 */
export function hostError(e: unknown): string {
  return typeof e === 'string' && e ? e : e instanceof Error && e.message ? e.message : '桌面壳没能完成这个操作';
}
