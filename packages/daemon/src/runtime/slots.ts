/**
 * 两级并发槽（RFC §4.4）：全局上限（计入主管轮次）+ 每种适配器上限。
 * 纯计数器，排队与公平性由调度器决定。
 */
export class SlotPool {
  private globalUsed = 0;
  private readonly perAdapterUsed = new Map<string, number>();
  private readonly limits: () => { global: number; perAdapter: (adapter: string) => number };

  constructor(limits: () => { global: number; perAdapter: (adapter: string) => number }) {
    this.limits = limits;
  }

  tryAcquire(adapter: string): boolean {
    const l = this.limits();
    const used = this.perAdapterUsed.get(adapter) ?? 0;
    if (this.globalUsed >= l.global || used >= l.perAdapter(adapter)) return false;
    this.globalUsed++;
    this.perAdapterUsed.set(adapter, used + 1);
    return true;
  }

  release(adapter: string): void {
    const used = this.perAdapterUsed.get(adapter) ?? 0;
    if (used <= 0 || this.globalUsed <= 0) throw new Error(`并发槽计数异常：重复释放 ${adapter}`);
    this.globalUsed--;
    this.perAdapterUsed.set(adapter, used - 1);
  }

  get inUse(): { global: number; perAdapter: Record<string, number> } {
    return { global: this.globalUsed, perAdapter: Object.fromEntries(this.perAdapterUsed) };
  }
}
