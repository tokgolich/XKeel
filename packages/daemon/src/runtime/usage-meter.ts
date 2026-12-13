/**
 * 用量台账计量器（第 7 批，RFC §4.3「用量台账」）：每个 Agent 轮次一个。
 * 开始时登记 running 行，usage 事件逐次累加，收尾时写入耗时与结果；end() 可重复调用。
 */
import type { AgentEvent } from '@minkgo/core';

import type { Store, UsageStart } from '../db/store.ts';

type Forced = 'timeout' | 'cancelled' | 'failed';

export class UsageMeter {
  private forced: Forced | null = null;
  private completed = false;
  private ended = false;

  private readonly store: Store;
  readonly start: UsageStart;

  constructor(store: Store, start: UsageStart) {
    this.store = store;
    this.start = start;
    store.startUsage(start);
  }

  observe(ev: AgentEvent): void {
    if (this.ended) return;
    if (ev.type === 'usage') this.store.addUsage(this.start.turnId, ev.inputTokens, ev.outputTokens, ev.costUsd);
    else if (ev.type === 'completed') this.completed = true;
    else if (ev.type === 'failed') this.forced ??= 'failed';
  }

  /** 标记非正常结束的原因；先到先得（例如超时触发的取消仍记为 timeout） */
  mark(reason: Forced): void {
    this.forced ??= reason;
  }

  /** 收尾：交卷了记 completed；否则取标记的原因；什么都没有（事件流提前结束 / 适配器异常）记 failed */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.store.endUsage(this.start.turnId, this.completed ? 'completed' : (this.forced ?? 'failed'));
  }
}
