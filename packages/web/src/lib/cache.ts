/**
 * 极简请求缓存（Web 控制台设计 §3）：按 key 缓存、失效后重新拉取、订阅变化。
 * 不做乐观更新：界面数据一律以接口返回为准。
 */
export type Entry<T> = { status: 'loading' } | { status: 'ok'; data: T; refreshing: boolean } | { status: 'error'; error: string; data?: T };

type Listener = () => void;

export class QueryCache {
  private readonly entries = new Map<string, Entry<unknown>>();
  private readonly fetchers = new Map<string, () => Promise<unknown>>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly listeners = new Map<string, Set<Listener>>();
  /** 拉取期间又被失效：结束后再拉一次，保证拿到最新数据 */
  private readonly stale = new Set<string>();

  get<T>(key: string): Entry<T> | undefined {
    return this.entries.get(key) as Entry<T> | undefined;
  }

  subscribe(key: string, fn: Listener): () => void {
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }

  private emit(key: string): void {
    for (const fn of this.listeners.get(key) ?? []) fn();
  }

  private set(key: string, e: Entry<unknown>): void {
    this.entries.set(key, e);
    this.emit(key);
  }

  /** 登记拉取函数并在没有数据时拉取 */
  ensure<T>(key: string, fetcher: () => Promise<T>): void {
    this.fetchers.set(key, fetcher);
    if (!this.entries.has(key)) void this.load(key);
  }

  load(key: string): Promise<void> {
    const fetcher = this.fetchers.get(key);
    if (!fetcher) return Promise.resolve();
    const running = this.inflight.get(key);
    if (running) {
      this.stale.add(key);
      return running;
    }
    const prev = this.entries.get(key);
    if (prev?.status === 'ok') this.set(key, { ...prev, refreshing: true });
    else if (!prev || prev.status === 'error') this.set(key, prev?.status === 'error' && prev.data !== undefined ? { status: 'ok', data: prev.data, refreshing: true } : { status: 'loading' });
    const p = fetcher()
      .then(
        (data) => this.set(key, { status: 'ok', data, refreshing: false }),
        (err: unknown) => {
          const old = this.entries.get(key);
          const data = old && old.status === 'ok' ? old.data : undefined;
          this.set(key, { status: 'error', error: err instanceof Error ? err.message : String(err), ...(data !== undefined ? { data } : {}) });
        },
      )
      .finally(() => {
        this.inflight.delete(key);
        if (this.stale.delete(key)) void this.load(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  /** 让 key 等于 prefix 或以 `prefix:` 开头的缓存失效（已登记拉取函数的立即重拉） */
  invalidate(prefix: string): void {
    for (const key of this.fetchers.keys()) {
      if (key === prefix || key.startsWith(`${prefix}:`)) void this.load(key);
    }
  }

  invalidateAll(): void {
    for (const key of this.fetchers.keys()) void this.load(key);
  }
}
