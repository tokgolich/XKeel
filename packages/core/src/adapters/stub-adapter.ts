/**
 * StubAdapter —— 零 Token 的确定性替身（RFC §7.3-3）。
 * 按预置脚本逐个吐出事件，用于驱动调度内核、审批与风控的回归测试。
 */
import type {
  AdapterCapabilities,
  AgentEvent,
  AgentRuntimeAdapter,
  ApprovalDecision,
  ProbeResult,
  TurnHandle,
  TurnSpec,
} from './contract.ts';

export type StubStep =
  | { readonly emit: AgentEvent }
  /** 执行一段测试逻辑（例如用真实 MCP 客户端调用主管原语），可返回要继续吐出的事件 */
  | { readonly run: (spec: TurnSpec) => Promise<readonly AgentEvent[] | void> }
  /** 挂起直到被 cancel（模拟长时间运行，用于超时 / 打断测试） */
  | { readonly hang: true }
  /** 遇到 approval_required 后等待宿主答复，再按答复选择分支 */
  | { readonly awaitApproval: string; readonly onAllow: readonly StubStep[]; readonly onDeny: readonly StubStep[] };

export interface StubScript {
  readonly steps: readonly StubStep[];
}

export const STUB_CAPABILITIES: AdapterCapabilities = {
  streamEvents: true,
  resume: true,
  structuredOutput: true,
  midTurnInput: false,
  approvalCallback: true,
  mcp: true,
  sandbox: false,
};

export class StubAdapter implements AgentRuntimeAdapter {
  readonly adapterType = 'stub';
  /** 记录收到的轮次规格，供测试断言 */
  readonly startedTurns: TurnSpec[] = [];
  readonly cancelledTurns: string[] = [];

  private readonly scripts: StubScript[];
  private readonly capabilities: AdapterCapabilities;
  private readonly pendingApprovals = new Map<string, (d: ApprovalDecision) => void>();

  constructor(scripts: readonly StubScript[], capabilities: AdapterCapabilities = STUB_CAPABILITIES) {
    this.scripts = [...scripts];
    this.capabilities = capabilities;
  }

  async probe(): Promise<ProbeResult> {
    return { installed: true, version: 'stub', loggedIn: true, capabilities: this.capabilities };
  }

  async startTurn(spec: TurnSpec): Promise<TurnHandle> {
    const script = this.scripts.shift();
    if (!script) throw new Error(`StubAdapter 没有剩余脚本可供轮次 ${spec.turnId} 使用`);
    this.startedTurns.push(spec);
    return { turnId: spec.turnId, events: this.play(spec, script.steps) };
  }

  /** 已收到答复、但脚本尚未走到 awaitApproval 的审批（宿主可能先答复再拉取下一个事件） */
  private readonly earlyDecisions = new Map<string, ApprovalDecision>();
  readonly approvalResponses: Array<{ approvalId: string; decision: ApprovalDecision }> = [];

  async respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
    this.approvalResponses.push({ approvalId, decision });
    const resolve = this.pendingApprovals.get(approvalId);
    if (!resolve) {
      this.earlyDecisions.set(approvalId, decision);
      return;
    }
    this.pendingApprovals.delete(approvalId);
    resolve(decision);
  }

  async cancel(turnId: string): Promise<void> {
    this.cancelledTurns.push(turnId);
    this.hangers.get(turnId)?.();
  }

  /** 剩余未消费的脚本数（测试断言用） */
  get remainingScripts(): number {
    return this.scripts.length;
  }

  /** 追加脚本（测试在运行中按需补充） */
  enqueue(...scripts: StubScript[]): void {
    this.scripts.push(...scripts);
  }

  private readonly hangers = new Map<string, () => void>();

  private async *play(spec: TurnSpec, steps: readonly StubStep[]): AsyncGenerator<AgentEvent> {
    const turnId = spec.turnId;
    for (const s of steps) {
      if (this.cancelledTurns.includes(turnId)) return;
      if ('emit' in s) {
        yield s.emit;
        continue;
      }
      if ('run' in s) {
        const more = await s.run(spec);
        for (const e of more ?? []) {
          if (this.cancelledTurns.includes(turnId)) return;
          yield e;
        }
        continue;
      }
      if ('hang' in s) {
        await new Promise<void>((resolve) => this.hangers.set(turnId, resolve));
        this.hangers.delete(turnId);
        return;
      }
      const early = this.earlyDecisions.get(s.awaitApproval);
      this.earlyDecisions.delete(s.awaitApproval);
      const decision =
        early ??
        (await new Promise<ApprovalDecision>((resolve) => {
          this.pendingApprovals.set(s.awaitApproval, resolve);
        }));
      yield* this.play(spec, decision.behavior === 'allow' ? s.onAllow : s.onDeny);
      return;
    }
  }
}
