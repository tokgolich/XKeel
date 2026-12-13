/**
 * 本机 Agent 工具探测与适配器注册：键名就是员工配置里的 `adapter` 字段（claude / agy / codex）。
 * 只注册“已安装且已登录”的工具；探测结果只含版本与登录态，不含任何账号信息。
 */
import type { AgentRuntimeAdapter, ProbeResult } from '@minkgo/core';

import { DOMESTIC_ACP_SPECS, GenericAcpAdapter } from './acp-domestic-adapter.ts';
import { agentSandboxAvailable } from './agent-sandbox.ts';
import { AgyAcpAdapter } from './agy-acp-adapter.ts';
import { ClaudeAdapter } from './claude-adapter.ts';
import { CodexAdapter } from './codex-adapter.ts';
import type { RawLog } from '../runtime/raw-log.ts';

export interface DetectedTool {
  readonly key: string;
  readonly probe: ProbeResult;
  /** 工具已装好但 MinkGo 这边缺件（如审批 Hook 脚本缺失）：不注册、不能当总控 */
  readonly unusable?: string;
}

export interface ManagedAdapter extends AgentRuntimeAdapter {
  close(): Promise<void>;
  /** 自检：返回原因表示本适配器不可用（不在 core 契约里，只是 Daemon 侧的装配检查） */
  unusableReason?(): string | null;
}

export async function detectAdapters(opts: {
  /** Daemon 审批等待上限（毫秒）；Claude Hook 的等待上限在此基础上加 2 分钟余量 */
  approvalWaitMs: number;
  /** 只启用这些键（来自 MINKGO_ADAPTERS），不传则全部探测 */
  only?: readonly string[];
  /** Agent 进程 OS 沙箱：传额外禁读目录（Daemon 运行态目录）启用；null 关闭（MINKGO_AGENT_SANDBOX=off） */
  osSandbox: { protectDirs: readonly string[] } | null;
  /** 原始事件日志（MINKGO_RAW_LOG=off 时传 null） */
  rawLog?: RawLog | null;
}): Promise<{ adapters: Map<string, ManagedAdapter>; tools: DetectedTool[]; sandboxed: boolean }> {
  const osSandbox = opts.osSandbox && agentSandboxAvailable() ? opts.osSandbox : null;
  const rawLog = opts.rawLog?.enabled ? opts.rawLog : null;
  const candidates: Array<[string, ManagedAdapter]> = [
    ['claude', new ClaudeAdapter({ hookTimeoutSec: Math.ceil(opts.approvalWaitMs / 1000) + 120, osSandbox, rawLog })],
    ['agy', new AgyAcpAdapter({ osSandbox, rawLog })],
    ['codex', new CodexAdapter({ osSandbox, rawLog })],
    ...DOMESTIC_ACP_SPECS.map((spec): [string, ManagedAdapter] => [spec.key, new GenericAcpAdapter(spec, { osSandbox, rawLog })]),
  ];
  const selected = candidates.filter(([k]) => !opts.only || opts.only.includes(k));
  const tools: DetectedTool[] = await Promise.all(
    selected.map(async ([key, a]) => {
      const unusable = a.unusableReason?.() ?? null;
      return { key, probe: await a.probe(), ...(unusable ? { unusable } : {}) };
    }),
  );
  const adapters = new Map<string, ManagedAdapter>();
  for (const [key, a] of selected) {
    const t = tools.find((x) => x.key === key);
    if (t?.probe.installed && t.probe.loggedIn && !t.unusable) adapters.set(key, a);
  }
  return { adapters, tools, sandboxed: osSandbox !== null };
}
