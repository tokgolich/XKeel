/**
 * SSE 读取（fetch 流式，而不是 EventSource）：Daemon 的事件名就是事件类型，EventSource 无法通配监听；
 * 断线后用 after_seq 续传。
 */
export interface SseEvent {
  readonly seq: number;
  readonly type: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly payload: unknown;
}

/** 增量解析 SSE 文本：返回完整的事件与剩余缓冲 */
export function parseSse(buffer: string): { events: Array<{ id: string; event: string; data: string }>; rest: string } {
  const events: Array<{ id: string; event: string; data: string }> = [];
  const normalized = buffer.replaceAll('\r\n', '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  for (const block of blocks) {
    let id = '';
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'id') id = value;
      else if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length) events.push({ id, event, data: data.join('\n') });
  }
  return { events, rest };
}

export interface SseHandle {
  close(): void;
}

/** 连接 /api/events；onEvent 收到每个事件，onStatus 报告连接状态；断线指数退避重连（上限 10 秒） */
export function connectEvents(opts: {
  afterSeq: number;
  onEvent: (e: SseEvent) => void;
  onStatus: (s: 'open' | 'reconnecting') => void;
  /** 断线重连成功时调用（可能漏了事件之外的变化，交给调用方全量刷新） */
  onReconnected: () => void;
}): SseHandle {
  let closed = false;
  let lastSeq = opts.afterSeq;
  let controller: AbortController | null = null;
  let attempt = 0;

  const run = async (): Promise<void> => {
    while (!closed) {
      controller = new AbortController();
      try {
        const res = await fetch(`/api/events?after_seq=${lastSeq}`, { signal: controller.signal, credentials: 'same-origin' });
        if (!res.ok || !res.body) throw new Error(`SSE ${res.status}`);
        opts.onStatus('open');
        if (attempt > 0) opts.onReconnected();
        attempt = 0;
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const parsed = parseSse(buf + value);
          buf = parsed.rest;
          for (const e of parsed.events) {
            try {
              const ev = JSON.parse(e.data) as SseEvent;
              if (typeof ev.seq === 'number' && ev.seq > lastSeq) lastSeq = ev.seq;
              opts.onEvent(ev);
            } catch {
              // 心跳或非 JSON 数据：忽略
            }
          }
        }
      } catch {
        // 断线：下面退避重连
      }
      if (closed) return;
      opts.onStatus('reconnecting');
      attempt++;
      await new Promise((r) => setTimeout(r, Math.min(10_000, 500 * 2 ** Math.min(attempt, 5))));
    }
  };
  void run();
  return {
    close() {
      closed = true;
      controller?.abort();
    },
  };
}
