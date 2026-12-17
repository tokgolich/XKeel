/**
 * 用量台账计量器（第 7 批，RFC §4.3「用量台账」；M1.5 P0 扩展可选本地审计追踪）：
 * 开始时登记 running 行，usage 事件逐次累加，收尾时写入耗时与结果；end() 可重复调用。
 * `trackAudit` 为 false（默认 `off` 档）时不创建 ToolCallTracker、不落盘缓存细分与工具汇总，零额外开销。
 */
import type { AgentEvent } from '@xkeel/core';

import type { Store, UsageStart } from '../db/store.ts';
import { ToolCallTracker } from './audit.ts';

type Forced = 'timeout' | 'cancelled' | 'failed';

export class UsageMeter {
  private forced: Forced | null = null;
  private completed = false;
  private ended = false;
  private readonly trackAudit: boolean;
  private readonly tools: ToolCallTracker | null;

  private readonly store: Store;
  readonly start: UsageStart;

  constructor(store: Store, start: UsageStart, opts?: { readonly trackAudit?: boolean; readonly now?: () => number }) {
    this.store = store;
    this.start = start;
    this.trackAudit = Boolean(opts?.trackAudit ?? start.audit);
    this.tools = this.trackAudit ? new ToolCallTracker(opts?.now) : null;
    const { audit: _ignored, ...base } = start;
    store.startUsage(this.trackAudit ? start : base);
  }

  observe(ev: AgentEvent): void {
    if (this.ended) return;
    if (ev.type === 'usage') {
      const breakdown = this.trackAudit
        ? {
            cacheReadTokens: ev.cacheReadTokens,
            cacheWriteTokens: ev.cacheWriteTokens,
            thoughtTokens: ev.thoughtTokens,
          }
        : undefined;
      this.store.addUsage(this.start.turnId, ev.inputTokens, ev.outputTokens, ev.costUsd, breakdown);
    } else if (ev.type === 'tool_call' && this.tools) {
      this.tools.observeToolCall(ev.toolName, ev.input);
    } else if (ev.type === 'completed') {
      this.completed = true;
    } else if (ev.type === 'failed') {
      this.forced ??= 'failed';
    }
  }

  /** 记录一次被拒绝或异常的工具调用（仅审计开启时生效） */
  observeToolError(): void {
    if (this.ended || !this.tools) return;
    this.tools.observeToolError();
  }

  /** 标记非正常结束的原因；先到先得（例如超时触发的取消仍记为 timeout） */
  mark(reason: Forced): void {
    this.forced ??= reason;
  }

  /** 收尾：交卷了记 completed；否则取标记的原因；什么都没有（事件流提前结束 / 适配器异常）记 failed */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    const outcome = this.completed ? 'completed' : (this.forced ?? 'failed');
    if (this.tools) {
      this.store.endUsage(this.start.turnId, outcome, this.tools.summarize());
    } else {
      this.store.endUsage(this.start.turnId, outcome);
    }
  }
}
