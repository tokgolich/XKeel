/**
 * 控制台纯逻辑：请求缓存、SSE 解析、事件 → 失效规则、收件箱排序、状态 → 操作。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { planActions, taskActions } from '../src/lib/actions.ts';
import { QueryCache } from '../src/lib/cache.ts';
import { buildInbox } from '../src/lib/inbox.ts';
import { harborInvalidationsFor, invalidationsFor } from '../src/lib/invalidate.ts';
import { noteText } from '../src/lib/questions.ts';
import { parseSse } from '../src/lib/sse.ts';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('QueryCache', () => {
  it('加载中 → 成功；失效后重拉期间保留旧数据；失败时保留旧数据并给出错误', async () => {
    const c = new QueryCache();
    let n = 0;
    let fail = false;
    c.ensure('plan:1', async () => {
      if (fail) throw new Error('炸了');
      return ++n;
    });
    assert.equal(c.get('plan:1')?.status, 'loading');
    await tick();
    assert.deepEqual(c.get('plan:1'), { status: 'ok', data: 1, refreshing: false });
    c.invalidate('plan');
    assert.deepEqual(c.get('plan:1'), { status: 'ok', data: 1, refreshing: true });
    await tick();
    assert.equal((c.get('plan:1') as any).data, 2);
    fail = true;
    c.invalidate('plan:1');
    await tick();
    assert.deepEqual(c.get('plan:1'), { status: 'error', error: '炸了', data: 2 });
  });

  it('拉取中又被失效：结束后再拉一次；前缀只匹配整段', async () => {
    const c = new QueryCache();
    let n = 0;
    let release!: () => void;
    c.ensure('chat', () => new Promise<number>((r) => (release = () => r(++n))));
    c.ensure('chatter', async () => 99);
    c.invalidate('chat');
    release();
    await tick();
    await tick();
    release();
    await tick();
    assert.equal((c.get('chat') as any).data, 2);
    let calls = 0;
    c.ensure('planx', async () => ++calls);
    await tick();
    c.invalidate('plan');
    await tick();
    assert.equal(calls, 1, 'plan 不应匹配 planx');
  });

  it('订阅在每次变化时触发', async () => {
    const c = new QueryCache();
    let hits = 0;
    const off = c.subscribe('x', () => hits++);
    c.ensure('x', async () => 1);
    await tick();
    assert.equal(hits, 2);
    off();
    c.invalidate('x');
    await tick();
    assert.equal(hits, 2);
  });
});

describe('SSE 解析', () => {
  it('跨块拼接、CRLF、多行 data、注释与心跳', () => {
    const a = parseSse('id: 1\nevent: plan.created\ndata: {"seq":1}\n\nid: 2\nev');
    assert.deepEqual(a.events, [{ id: '1', event: 'plan.created', data: '{"seq":1}' }]);
    const b = parseSse(`${a.rest}ent: x\r\ndata: a\r\ndata: b\r\n\r\n: ping\n\n`);
    assert.deepEqual(b.events, [{ id: '2', event: 'x', data: 'a\nb' }]);
    assert.equal(b.rest, '');
  });
});

describe('事件 → 失效', () => {
  const ev = (type: string, entityType: string, entityId = 'e1', payload: unknown = {}) => ({ seq: 1, type, entityType, entityId, payload });
  it('对话、提议、计划、任务、配置各自刷新相关数据', () => {
    // v5 起总控对话也是线程：按 threadId 刷新会话，按 employeeId 刷新会话列表
    assert.deepEqual(invalidationsFor(ev('chat.message', 'system', 'chat', { threadId: 'th1' })), ['thread:th1']);
    assert.deepEqual(invalidationsFor(ev('thread.message', 'system', 'th1', { threadId: 'th1', employeeId: 'dev' })).sort(), ['overview', 'thread:th1', 'threads:dev']);
    assert.deepEqual(invalidationsFor(ev('thread.updated', 'system', 'th1', { threadId: 'th1', employeeId: 'dev' })).sort(), ['thread:th1', 'threads:dev']);
    assert.deepEqual(invalidationsFor(ev('employee_chat.turn_ended', 'system', 'dev', { threadId: 'th1', employeeId: 'dev' })).sort(), ['overview', 'thread:th1', 'threads:dev', 'usage', 'workspace:dev']);
    assert.deepEqual(invalidationsFor(ev('knowledge.created', 'system', 'knowledge', { threadId: 'th1' })).sort(), ['thread:th1', 'workspace']);
    assert.deepEqual(invalidationsFor(ev('task_draft.updated', 'system', 'th1', { draftId: 'd1', threadId: 'th1', status: 'started' })), ['thread:th1']);
    for (const t of ['task.scope_checked', 'task.scope_exception', 'task.review_finished', 'task.review_dismissed']) {
      const keys = harborInvalidationsFor(ev(t, 'task', 't1'));
      for (const k of ['inbox', 'overview', 'task:t1', 'deliverables']) assert.ok(keys.includes(k), `${t} → ${k}`);
    }
    assert.ok(invalidationsFor(ev('config.reloaded', 'system')).includes('task-draft'), '项目设置变了，任务卡上的模式要重算');
    assert.ok(invalidationsFor(ev('trust.revoked', 'system', 'demo', { projectId: 'demo' })).includes('task-draft'));
    assert.deepEqual(invalidationsFor(ev('proposal.decided', 'system')).sort(), ['inbox', 'overview', 'proposals']);
    assert.deepEqual(invalidationsFor(ev('proposal.created', 'system')).sort(), ['inbox', 'overview', 'proposals'], '新提议也要刷新顶部计数');
    assert.deepEqual(invalidationsFor(ev('plan.transition', 'plan', 'p1')).sort(), ['inbox', 'overview', 'plan:p1']);
    assert.deepEqual(invalidationsFor(ev('agent.usage', 'plan', 'p1')).sort(), ['overview', 'plan:p1', 'usage'], '用量变化刷新用量页与顶部今日合计');
    assert.deepEqual(invalidationsFor(ev('chief.turn_ended', 'system', 'chief', { threadId: 'th0', employeeId: 'chief' })).sort(), ['overview', 'thread:th0', 'threads:chief', 'usage']);
    assert.ok(invalidationsFor(ev('plan.manager_turn_ended', 'plan', 'p1')).includes('usage'));
    const t = invalidationsFor(ev('task.transition', 'task', 't1', { planId: 'p9' }));
    for (const k of ['task:t1', 'plan:p9', 'plan', 'inbox', 'overview', 'workspace']) assert.ok(t.includes(k), k);
    assert.ok(invalidationsFor(ev('config.reloaded', 'system')).includes('overview'));
    assert.ok(invalidationsFor(ev('company.created', 'system')).includes('setup'));
  });
});

describe('收件箱排序', () => {
  const plan = (id: string, state: string, at: string) => ({ id, state, title: id, updatedAt: at }) as any;
  const task = (id: string, state: string, at: string, reviewer = 'manager') => ({ id, planId: 'p1', state, title: id, updatedAt: at, ctx: { reviewer } }) as any;
  it('高危审批最前，其次问题、提议、计划审批、验收、其他；同类按时间先后', () => {
    const items = buildInbox({
      plans: [plan('gate', 'PLAN_PENDING', '1'), plan('ready', 'READY_FOR_BOSS', '1'), plan('ask', 'AWAITING_BOSS', '3')],
      tasks: [task('fail', 'FAILED', '0'), task('q', 'NEEDS_INPUT', '2'), task('ap2', 'APPROVAL_PENDING', '9'), task('ap1', 'APPROVAL_PENDING', '5'), task('rev', 'REVIEWING', '1', 'boss')],
      proposals: [{ id: 'h', kind: 'hire', createdAt: '1' } as any],
    });
    assert.deepEqual(
      items.map((i) => i.key),
      ['task:ap1', 'task:ap2', 'task:q', 'plan:ask', 'proposal:h', 'plan:gate', 'plan:ready', 'task:rev', 'task:fail'],
    );
  });
});

describe('状态 → 操作', () => {
  it('只给出 FSM 允许的老板事件', () => {
    assert.deepEqual(planActions('PLAN_PENDING').map((a) => a.event), ['PLAN_APPROVED', 'REPLAN_REQUESTED', 'BOSS_CANCEL']);
    assert.deepEqual(planActions('MERGED'), []);
    assert.equal(planActions('AWAITING_BOSS')[0]?.kb, true);
    assert.deepEqual(taskActions('APPROVAL_PENDING', 'manager').map((a) => a.event), ['APPROVAL_ALLOWED', 'APPROVAL_DENIED']);
    assert.deepEqual(taskActions('COMPLETED', 'manager'), []);
    assert.equal(taskActions('NEEDS_INPUT', 'manager')[0]?.kb, true);
    assert.deepEqual(taskActions('REVIEWING', 'manager'), [], '主管验收中的任务老板不插手');
  });
});

describe('任务指示的显示文字', () => {
  it('只换系统加的称呼，用户写的内容不动', () => {
    assert.equal(noteText('老板：给老板写的公司介绍'), '给老板写的公司介绍');
    assert.equal(noteText('老板审核反馈：员工手册再改改'), '审核反馈：员工手册再改改');
    assert.equal(
      noteText('主管代答（依据：kb:1）：问题 1：用哪个？\n主管选择：甲（员工推荐）'),
      '主控 Bot 代答（依据：kb:1）：问题 1：用哪个？\n主控 Bot 选择：甲（Bot 推荐）',
    );
    assert.equal(noteText('老板：问题 1：用哪个？\n老板选择：甲（主管推荐）'), '问题 1：用哪个？\n你的选择：甲（主控 Bot 推荐）');
  });
});
