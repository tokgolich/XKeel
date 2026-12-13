/**
 * 表驱动状态机引擎。
 *
 * 每条规则对应 RFC §4.1 / §4.2 转移表中的一行，带唯一 `id`：
 * `samples/fsm-golden/` 中的回归用例会校验每条规则都被至少一个用例覆盖。
 * 引擎是纯函数：只计算新状态与副作用标签（effects），副作用由 Daemon 执行。
 */

export interface Rule<S extends string, E extends { type: string }, C, F extends string> {
  /** 规则唯一标识（与 RFC 转移表行对应，供覆盖率校验） */
  readonly id: string;
  readonly from: readonly S[];
  readonly event: E['type'];
  /** 守卫：返回 false 时本规则不匹配，继续尝试下一条 */
  readonly guard?: (ctx: C, event: E) => boolean;
  readonly to: S | ((ctx: C, event: E) => S);
  /** 上下文更新（纯函数） */
  readonly update?: (ctx: C, event: E) => C;
  readonly effects?: readonly F[] | ((ctx: C, event: E) => readonly F[]);
}

export interface Snapshot<S extends string, C> {
  readonly state: S;
  readonly ctx: C;
}

export interface StepResult<S extends string, C, F extends string> {
  readonly snapshot: Snapshot<S, C>;
  readonly effects: readonly F[];
  readonly ruleId: string;
}

export class IllegalTransitionError extends Error {
  readonly state: string;
  readonly eventType: string;

  constructor(state: string, eventType: string) {
    super(`非法状态转移：状态 ${state} 不接受事件 ${eventType}`);
    this.name = 'IllegalTransitionError';
    this.state = state;
    this.eventType = eventType;
  }
}

export function step<S extends string, E extends { type: string }, C, F extends string>(
  rules: readonly Rule<S, E, C, F>[],
  snapshot: Snapshot<S, C>,
  event: E,
): StepResult<S, C, F> {
  for (const rule of rules) {
    if (rule.event !== event.type) continue;
    if (!rule.from.includes(snapshot.state)) continue;
    if (rule.guard && !rule.guard(snapshot.ctx, event)) continue;

    const to = typeof rule.to === 'function' ? rule.to(snapshot.ctx, event) : rule.to;
    const ctx = rule.update ? rule.update(snapshot.ctx, event) : snapshot.ctx;
    const effects = typeof rule.effects === 'function' ? rule.effects(snapshot.ctx, event) : (rule.effects ?? []);
    return { snapshot: { state: to, ctx }, effects, ruleId: rule.id };
  }
  throw new IllegalTransitionError(snapshot.state, event.type);
}

/** 校验规则 id 唯一（模块加载时调用，防止表维护出错） */
export function assertUniqueRuleIds(rules: readonly { id: string }[]): void {
  const seen = new Set<string>();
  for (const r of rules) {
    if (seen.has(r.id)) throw new Error(`状态机规则 id 重复：${r.id}`);
    seen.add(r.id);
  }
}
