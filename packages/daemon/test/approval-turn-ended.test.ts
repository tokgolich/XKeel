/** 等待用户审批期间，工具自己结束了这一轮：任务不能停在「待审批」，也不能在用户点击之后变成没有进程的「运行中」 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { StubAdapter, type StubScript } from '@xkeel/core';

import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { makeCompany } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-approval-ended-'));
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const ask = { emit: { type: 'approval_required', request: { approvalId: 'a', toolName: 'Bash', input: { command: 'rm -rf "$TMP"/x*' } } } };
const done = { emit: { type: 'completed', finalText: '好了', result: { status: 'completed', summary: '好了', changed_files: [], verification_notes: '', open_questions: [], evidence: [{ claim: '好了', source: 'git status' }] } } };

async function run(name: string, last: object, want: string) {
  const dir = path.join(root, name);
  const { companyDir } = makeCompany(dir);
  const dev = new StubAdapter([{ steps: [{ run: async (s: { cwd: string }) => writeFileSync(path.join(s.cwd, 'a.txt'), 'x') }, ask, last] } as unknown as StubScript, { steps: [done] } as unknown as StubScript]);
  // 审批上限远大于测试时间：状态必须由轮次结束推动，而不是等审批到时
  const d = await startDaemon({ dataDir: path.join(dir, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters: new Map([['stub-mgr', new StubAdapter([])], ['stub-dev', dev]]), limits: { approvalWaitMs: 600_000 } });
  daemons.push(d);
  const { task } = await d.orchestrator.directDispatch({ projectId: 'demo', title: '任务', brief: '写文件', employeeId: 'dev' });
  const state = () => d.store.getTask(task.id)?.state;
  for (const end = Date.now() + 5_000; state() !== want; await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) assert.fail(`应为 ${want}，实际停在 ${state()}`);
  assert.equal(d.store.getApproval(`${task.id}:a`)?.status, 'expired', '审批不再等用户');
  return { d, dev, id: task.id };
}

describe('等审批时轮次已结束', () => {
  it('正常交卷：照常进入验收，改动保留', async () => {
    const { d, id } = await run('completed', done, 'REVIEWING');
    assert.deepEqual(d.store.getTask(id)?.diffFiles?.map((f) => f.path), ['a.txt']);
  });
  it('工具崩溃：任务失败并可重试', async () => {
    const { d, dev, id } = await run('failed', { emit: { type: 'failed', error: '进程退出' } }, 'FAILED');
    await d.orchestrator.bossTaskEvent(id, 'RETRY');
    for (const end = Date.now() + 5_000; dev.startedTurns.length < 2; await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, '重试要真的启动新一轮');
  });
  it('被限流：进入限流等待', () => run('limited', { emit: { type: 'rate_limited', retryAfterMs: 60_000 } }, 'RATE_LIMITED').then(() => undefined));
  it('事件流直接断开：按失败处理', () => run('eof', { run: async () => undefined }, 'FAILED').then(() => undefined));
});
