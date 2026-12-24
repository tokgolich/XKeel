/**
 * 本机 Agent 工具探测与适配器注册：键名就是员工配置里的 `adapter` 字段（claude / agy / codex）。
 * 只注册“已安装且已登录”的工具；探测结果只含版本与登录态，不含任何账号信息。
 */
import type { AgentRuntimeAdapter, ExecutionMode, ProbeResult } from '@xkeel/core';

import { DOMESTIC_ACP_SPECS, GenericAcpAdapter } from './acp-domestic-adapter.ts';
import { agentSandboxAvailable, agentSandboxDisabledByEnv, MULTI_MODE_TOOLS, type OsSandboxConfig } from './agent-sandbox.ts';
import { AgyAcpAdapter } from './agy-acp-adapter.ts';
import { ClaudeAdapter } from './claude-adapter.ts';
import { CodexAdapter } from './codex-adapter.ts';
import type { RawLog } from '../runtime/raw-log.ts';

/** 仅三家主力适配器支持三档执行模式；国产 ACP 及未声明支持多档的适配器锁定 guarded */
export const MULTI_MODE_ADAPTERS: ReadonlySet<string> = new Set(MULTI_MODE_TOOLS);

/** 查询指定适配器是否允许以指定执行模式启动（国产 ACP 强制锁定 guarded） */
export function adapterSupportsExecutionMode(adapterKey: string, mode: ExecutionMode): boolean {
  if (mode === 'guarded') return true;
  return MULTI_MODE_ADAPTERS.has(adapterKey);
}

/** 默认探测的工具；其余适配器保留代码但入口已下线，只能用 XKEEL_ADAPTERS 显式启用 */
export const DEFAULT_TOOLS: readonly string[] = ['claude', 'agy', 'codex'];

export interface DetectedTool {
  readonly key: string;
  readonly probe: ProbeResult;
  /** 工具已装好但 XKeel 这边缺件（如审批 Hook 脚本缺失）：不注册、不能当总控 */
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
  /** 只启用这些键（来自 XKEEL_ADAPTERS），不传则探测 DEFAULT_TOOLS */
  only?: readonly string[];
  /** Agent 进程 OS 沙箱：传额外禁读目录（Daemon 运行态目录等）启用；null 关闭（XKEEL_AGENT_SANDBOX=off） */
  osSandbox: OsSandboxConfig | null;
  /** 原始事件日志（XKEEL_RAW_LOG=off 时传 null） */
  rawLog?: RawLog | null;
}): Promise<{ adapters: Map<string, ManagedAdapter>; tools: DetectedTool[]; sandboxed: boolean }> {
  const osSandbox = opts.osSandbox && !agentSandboxDisabledByEnv() && agentSandboxAvailable() ? opts.osSandbox : null;
  const rawLog = opts.rawLog?.enabled ? opts.rawLog : null;
  const candidates: Array<[string, ManagedAdapter]> = [
    ['claude', new ClaudeAdapter({ hookTimeoutSec: Math.ceil(opts.approvalWaitMs / 1000) + 120, osSandbox, rawLog })],
    ['agy', new AgyAcpAdapter({ osSandbox, rawLog })],
    ['codex', new CodexAdapter({ osSandbox, rawLog })],
    ...DOMESTIC_ACP_SPECS.map((spec): [string, ManagedAdapter] => [spec.key, new GenericAcpAdapter(spec, { osSandbox, rawLog })]),
  ];
  const selected = candidates.filter(([k]) => (opts.only ?? DEFAULT_TOOLS).includes(k));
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
