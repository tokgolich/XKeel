import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { canServeAsManager, interruptStrategy, mayGrantUnrestrictedBash, type AgentEvent, type TurnSpec } from '../src/adapters/contract.ts';
import { STUB_CAPABILITIES, StubAdapter } from '../src/adapters/stub-adapter.ts';

const spec = (turnId: string): TurnSpec => ({ turnId, cwd: '/tmp/wt', env: {}, prompt: 'x', mode: 'employee', wallClockMs: 1000 });

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe('StubAdapter（零 Token 替身）', () => {
  it('按脚本吐出事件并结束', async () => {
    const stub = new StubAdapter([
      {
        steps: [
          { emit: { type: 'session_started', sessionId: 's1' } },
          { emit: { type: 'completed', finalText: 'done', result: { status: 'completed', summary: 'ok', changed_files: ['a.ts'], verification_notes: '', open_questions: [] } } },
        ],
      },
    ]);
    const events = await collect((await stub.startTurn(spec('t1'))).events);
    assert.deepEqual(events.map((e) => e.type), ['session_started', 'completed']);
    assert.equal(stub.startedTurns[0]?.turnId, 't1');
  });

  it('审批回调：按老板答复走不同分支', async () => {
    const script = {
      steps: [
        { emit: { type: 'approval_required', request: { approvalId: 'a1', toolName: 'Bash', input: { command: 'curl -X POST x' } } } } as const,
        {
          awaitApproval: 'a1',
          onAllow: [{ emit: { type: 'text_delta', text: 'allowed' } } as const],
          onDeny: [{ emit: { type: 'failed', error: 'denied' } } as const],
        },
      ],
    };
    const stub = new StubAdapter([script, script]);

    const run = async (behavior: 'allow' | 'deny'): Promise<string[]> => {
      const handle = await stub.startTurn(spec(behavior));
      const it = handle.events[Symbol.asyncIterator]();
      const first = await it.next();
      assert.equal(first.value?.type, 'approval_required');
      const nextP = it.next();
      await stub.respondApproval('a1', behavior === 'allow' ? { behavior } : { behavior, message: 'no' });
      const second = await nextP;
      return [first.value?.type, second.value?.type];
    };
    assert.deepEqual(await run('allow'), ['approval_required', 'text_delta']);
    assert.deepEqual(await run('deny'), ['approval_required', 'failed']);
  });

  it('宿主先答复、后拉取事件也不会丢失审批答复', async () => {
    const stub = new StubAdapter([
      {
        steps: [
          { emit: { type: 'approval_required', request: { approvalId: 'early', toolName: 'Bash', input: {} } } },
          { awaitApproval: 'early', onAllow: [{ emit: { type: 'text_delta', text: 'ok' } }], onDeny: [] },
        ],
      },
    ]);
    const it = (await stub.startTurn(spec('e'))).events[Symbol.asyncIterator]();
    assert.equal((await it.next()).value?.type, 'approval_required');
    await stub.respondApproval('early', { behavior: 'allow' });
    assert.equal((await it.next()).value?.type, 'text_delta');
  });

  it('脚本耗尽时明确报错，不静默', async () => {
    await assert.rejects(new StubAdapter([]).startTurn(spec('t')), /没有剩余脚本/);
  });

  it('能力降级铁律（RFC §7.1）', () => {
    assert.equal(canServeAsManager({ ...STUB_CAPABILITIES, mcp: false }), false);
    assert.equal(mayGrantUnrestrictedBash({ ...STUB_CAPABILITIES, approvalCallback: false }), false);
    assert.equal(interruptStrategy(STUB_CAPABILITIES), 'cancel_and_resume');
  });
});
