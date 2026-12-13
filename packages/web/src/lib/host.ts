/**
 * 桌面壳 HostBridge（Phase 3 桌面壳设计 §7）：桌面壳在 Daemon 同源页面上注入 window.__MINKGO_HOST__；
 * 浏览器模式下为 null，界面回到原样（复制路径、新标签页打开链接）。
 * 安全防线在壳侧（只收 taskId / http(s) URL，路径由壳查 Daemon 并校验），这里只做形状校验。
 */
export interface HostBridge {
  readonly kind: 'desktop';
  readonly version: string;
  /** 设置里选了 IDE 时为界面名（如 "VS Code"），默认 null */
  readonly ide: string | null;
  revealTask(taskId: string): Promise<void>;
  openTaskInIde(taskId: string): Promise<void>;
  openExternal(url: string): Promise<void>;
}

export function host(scope: object = globalThis): HostBridge | null {
  const h = (scope as { __MINKGO_HOST__?: unknown }).__MINKGO_HOST__;
  if (!h || typeof h !== 'object') return null;
  const b = h as Partial<Record<keyof HostBridge, unknown>>;
  const fns = [b.revealTask, b.openTaskInIde, b.openExternal].every((f) => typeof f === 'function');
  if (b.kind !== 'desktop' || typeof b.version !== 'string' || !(b.ide === null || typeof b.ide === 'string') || !fns) return null;
  return h as HostBridge;
}

/** 壳返回的错误是字符串；其他形态统一成一句话 */
export function hostError(e: unknown): string {
  return typeof e === 'string' && e ? e : e instanceof Error && e.message ? e.message : '桌面壳没能完成这个操作';
}
