/**
 * 运行中的工具状态：展示探测结果，并支持「重新检测」——装好或登录工具后无需重启 Daemon。
 * 只新增刚变为可用的适配器，绝不移除或替换正在使用的实例（可能有轮次在跑）。
 */
import type { AgentRuntimeAdapter } from '@xkeel/core';

import type { DetectedTool } from './registry.ts';
import { chatEligible, toolView, type ToolView } from './tool-catalog.ts';

export interface DetectionResult {
  readonly adapters: ReadonlyMap<string, AgentRuntimeAdapter & { close?(): Promise<void> }>;
  readonly tools: readonly DetectedTool[];
}

export class Toolbox {
  /** 与 Orchestrator 共用同一个 Map：新增的适配器立即可派发 */
  readonly adapters: Map<string, AgentRuntimeAdapter>;
  private tools: readonly DetectedTool[];
  private readonly detect: (() => Promise<DetectionResult>) | null;
  private inflight: Promise<string[]> | null = null;

  constructor(opts: { adapters: Map<string, AgentRuntimeAdapter>; tools: readonly DetectedTool[]; detect?: () => Promise<DetectionResult> }) {
    this.adapters = opts.adapters;
    this.tools = opts.tools;
    this.detect = opts.detect ?? null;
  }

  views(): ToolView[] {
    const known = this.tools.map(toolView);
    // 直接注入、没有探测记录的适配器视为可用
    const extra = [...this.adapters.keys()]
      .filter((k) => !this.tools.some((t) => t.key === k))
      .map((k): ToolView => ({ key: k, installed: true, loggedIn: true, version: null, available: true }));
    return [...known, ...extra];
  }

  availableKeys(): string[] {
    return this.views()
      .filter((v) => v.available)
      .map((v) => v.key);
  }

  isAvailable(key: string): boolean {
    return this.availableKeys().includes(key);
  }

  /** 重新探测；并发调用共用同一次探测。返回本次新接入的适配器键 */
  redetect(): Promise<string[]> {
    if (!this.detect) return Promise.resolve([]);
    this.inflight ??= this.run(this.detect).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async run(detect: () => Promise<DetectionResult>): Promise<string[]> {
    const next = await detect();
    const added: string[] = [];
    for (const [key, adapter] of next.adapters) {
      const tool = next.tools.find((t) => t.key === key);
      if (!this.adapters.has(key) && (!tool || chatEligible(tool))) {
        this.adapters.set(key, adapter);
        added.push(key);
      } else {
        await adapter.close?.();
      }
    }
    this.tools = next.tools;
    return added;
  }
}
