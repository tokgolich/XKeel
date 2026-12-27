/**
 * 桌面壳 HostBridge（Phase 3 桌面壳设计 §7 + 轻量更新检查 + 多平台规格 AC-6）：
 * 桌面壳在 Daemon 同源页面上注入 window.__XKEEL_HOST__ 及 documentElement.dataset.platform；
 * 浏览器模式下为 null，界面回到原样（复制路径、新标签页打开链接、不渲染更新控件、文案中性化）。
 * 安全防线在壳侧（只收 taskId / http(s) URL，更新页跳转不接收网页传入 URL），这里只做形状校验。
 */
export type HostPlatform = 'macos' | 'linux' | 'windows';

export type HostUpdateStatus = 'idle' | 'checking' | 'up_to_date' | 'available' | 'error' | 'disabled';

export type HostInstallPhase = 'idle' | 'downloading' | 'ready' | 'installing' | 'failed';
export type HostInstallBlocked = 'translocated' | 'read_only' | 'package_manager' | 'dev';

export interface HostInstallState {
  readonly phase: HostInstallPhase;
  readonly downloaded: number;
  readonly total: number | null;
  /** 不能在应用内更新的原因；可以更新时为 null */
  readonly blocked: HostInstallBlocked | null;
  readonly error: string | null;
}

export interface HostUpdateState {
  readonly status: HostUpdateStatus;
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly releaseUrl: string | null;
  readonly publishedDate: string | null;
  readonly checkedAt: string | null;
  readonly error: string | null;
  /** 应用内更新的进度（v0.4.0 之前的桌面壳没有） */
  readonly install?: HostInstallState;
}

export interface HostBridge {
  readonly kind: 'desktop';
  readonly version: string;
  /** 桌面壳宿主平台（旧版宿主可能缺省） */
  readonly platform?: HostPlatform;
  /** 桌面壳 CPU 架构（如 "arm64" / "x64"，旧版宿主可能缺省） */
  readonly arch?: string;
  /** 设置里选了 IDE 时为界面名（如 "VS Code"），默认 null */
  readonly ide: string | null;
  revealTask(taskId: string): Promise<void>;
  openTaskInIde(taskId: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  getUpdateState?(): Promise<HostUpdateState>;
  checkForUpdates?(): Promise<HostUpdateState>;
  openUpdatePage?(): Promise<void>;
  /** 应用内更新：都不接收参数，版本和下载地址由桌面壳决定（v0.4.0 之前的桌面壳没有） */
  startUpdateDownload?(): Promise<void>;
  cancelUpdateDownload?(): Promise<void>;
  installUpdateAndRestart?(): Promise<void>;
  /** 系统目录选择框；取消返回 null，路径是否可用由 Daemon 判断（旧版宿主没有） */
  pickDirectory?(): Promise<string | null>;
}

export type HostUpdaterBridge = HostBridge & Required<Pick<HostBridge, 'getUpdateState' | 'checkForUpdates' | 'openUpdatePage'>>;
export type HostInstallerBridge = HostUpdaterBridge & Required<Pick<HostBridge, 'startUpdateDownload' | 'cancelUpdateDownload' | 'installUpdateAndRestart'>>;

const HOST_PLATFORMS: ReadonlySet<string> = new Set(['macos', 'linux', 'windows']);
const UPDATE_STATUSES: ReadonlySet<string> = new Set(['idle', 'checking', 'up_to_date', 'available', 'error', 'disabled']);
const INSTALL_PHASES: ReadonlySet<string> = new Set(['idle', 'downloading', 'ready', 'installing', 'failed']);
const INSTALL_BLOCKED: ReadonlySet<string> = new Set(['translocated', 'read_only', 'package_manager', 'dev']);

export function isHostPlatform(v: unknown): v is HostPlatform {
  return typeof v === 'string' && HOST_PLATFORMS.has(v);
}

export function host(scope: object = globalThis): HostBridge | null {
  const h = (scope as { __XKEEL_HOST__?: unknown }).__XKEEL_HOST__;
  if (!h || typeof h !== 'object') return null;
  const b = h as Partial<Record<keyof HostBridge, unknown>>;
  const requiredFns = [b.revealTask, b.openTaskInIde, b.openExternal].every((f) => typeof f === 'function');
  const optionalFns = [
    b.getUpdateState, b.checkForUpdates, b.openUpdatePage, b.startUpdateDownload, b.cancelUpdateDownload, b.installUpdateAndRestart, b.pickDirectory,
  ].every((f) => f === undefined || typeof f === 'function');
  const validPlatform = b.platform === undefined || isHostPlatform(b.platform);
  const validArch = b.arch === undefined || (typeof b.arch === 'string' && b.arch.length > 0);
  if (
    b.kind !== 'desktop' ||
    typeof b.version !== 'string' ||
    !(b.ide === null || typeof b.ide === 'string') ||
    !validPlatform ||
    !validArch ||
    !requiredFns ||
    !optionalFns
  ) {
    return null;
  }
  return h as HostBridge;
}

/** 读取当前桌面壳宿主平台（优先 window.__XKEEL_HOST__.platform，回退 <html data-platform>，浏览器模式返回 null） */
export function getHostPlatform(scope: object = globalThis): HostPlatform | null {
  const h = host(scope);
  if (h?.platform && isHostPlatform(h.platform)) {
    return h.platform;
  }
  const doc = (scope as { document?: { documentElement?: { dataset?: { platform?: unknown } } } }).document;
  const fromDom = doc?.documentElement?.dataset?.platform;
  return isHostPlatform(fromDom) ? fromDom : null;
}

/** 各平台文件管理器展示名（macos → Finder；linux → 文件管理器；windows → 资源管理器） */
export function fileManagerName(platform?: HostPlatform | null): string {
  switch (platform) {
    case 'macos':
      return 'Finder';
    case 'windows':
      return '资源管理器';
    case 'linux':
    default:
      return '文件管理器';
  }
}

/** 工作区定位按钮文案（保持英文 Finder 前后空格与中文自然排版） */
export function revealInFileManagerLabel(platform?: HostPlatform | null): string {
  return platform === 'macos' ? '在 Finder 显示' : `在${fileManagerName(platform)}显示`;
}

/** 各平台过夜防休眠守护名称 */
export function sleepGuardName(platform?: HostPlatform | null): string {
  switch (platform) {
    case 'macos':
      return 'caffeinate';
    case 'linux':
      return 'systemd-inhibit';
    case 'windows':
      return 'Windows 电源防休眠';
    default:
      return '系统防休眠守护';
  }
}

export function hasHostUpdater(h: HostBridge | null): h is HostUpdaterBridge {
  return (
    h !== null &&
    typeof h.getUpdateState === 'function' &&
    typeof h.checkForUpdates === 'function' &&
    typeof h.openUpdatePage === 'function'
  );
}

export function hasHostInstaller(h: HostUpdaterBridge): h is HostInstallerBridge {
  return typeof h.startUpdateDownload === 'function' && typeof h.cancelUpdateDownload === 'function' && typeof h.installUpdateAndRestart === 'function';
}

function isHostInstallState(v: unknown): v is HostInstallState {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<Record<keyof HostInstallState, unknown>>;
  return (
    typeof s.phase === 'string' &&
    INSTALL_PHASES.has(s.phase) &&
    typeof s.downloaded === 'number' &&
    (s.total === null || typeof s.total === 'number') &&
    (s.blocked === null || (typeof s.blocked === 'string' && INSTALL_BLOCKED.has(s.blocked))) &&
    (s.error === null || typeof s.error === 'string')
  );
}

/** 下载进度百分比；总大小未知时返回 null */
export function downloadPercent(s: Pick<HostInstallState, 'downloaded' | 'total'>): number | null {
  if (!s.total || s.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((s.downloaded / s.total) * 100)));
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
    nullableStr(s.error) &&
    (s.install === undefined || isHostInstallState(s.install))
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
