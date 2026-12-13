/**
 * 进程内事件总线：事件先落 SQLite（获得自增 seq），再广播给 SSE 订阅者。
 * 订阅者断线重连时按 after_seq 从库里补齐，总线本身不保存历史。
 */
export interface StoredEvent {
  readonly seq: number;
  readonly ts: string;
  readonly entityType: 'plan' | 'task' | 'system';
  readonly entityId: string;
  readonly type: string;
  readonly payload: unknown;
}

type Listener = (e: StoredEvent) => void;

export class EventBus {
  private readonly listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(e: StoredEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        // 单个订阅者异常不能影响其他订阅者，但必须留痕，不静默吞掉
        console.error('[minkgo] SSE 订阅者处理事件失败：', err);
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}
