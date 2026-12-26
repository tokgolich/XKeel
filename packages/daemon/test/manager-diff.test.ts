/**
 * 主控 Bot 查看实际改动（规格 20261226-trusted-handoff-review，AC-4 / AC-5）：真实 MCP + 真实 Git，工具用替身。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter, type StubScript, type TurnSpec } from '@xkeel/core';

import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { git, makeCompany } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Tool = (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string; data: any }>;
const turn = (run: (tool: Tool, spec: TurnSpec) => Promise<void>): StubScript =>
  ({
    steps: [
      {
        run: async (spec) => {
          const server = spec.mcpServers?.[0];
          const client = new Client({ name: 'stub', version: '0' });
          if (server) await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
          try {
            await run(async (name, args = {}) => {
              const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
              const text = r.content[0]?.text ?? '';
              let data: any = null;
              try {
                data = JSON.parse(text);
              } catch {
                /* 错误是纯文本 */
              }
              return { isError: Boolean(r.isError), text, data };
            }, spec);
          } finally {
            await client.close();
          }
        },
      },
      { emit: { type: 'completed', finalText: '好', result: { status: 'completed', summary: '好', changed_files: [], verification_notes: '', open_questions: [], evidence: [{ claim: 'x', source: 'git status' }] } } },
    ],
  }) as StubScript;

const unwrap = (s: string) => JSON.parse(s.split('\n')[1] as string);

describe('主控 Bot 查看实际改动', () => {
  it('AC-4 / AC-5：分段读取、看不了的列出、跨计划拒绝；没看或看后又变不能通过；可以指到行打回', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-mdiff-'));
    roots.push(root);
    const { companyDir } = makeCompany(root);
    const big = Array.from({ length: 900 }, (_, i) => `第 ${i + 1} 行`).join('\n') + '\n';
    let taskId = '';
    let foreign = '';
    const seen: string[] = [];
    const mgr = new StubAdapter([
      turn(async (tool) => {
        const r = await tool('plan_propose', { summary: 's', tasks: [{ key: 'a', title: '甲', brief: 'x', employee: 'dev' }] });
        taskId = r.data.tasks[0].id;
      }),
      turn(async (tool, spec) => {
        assert.match(spec.prompt, /task_diff/);
        const approve = (head?: string) => tool('task_review_decision', { task_id: taskId, decision: 'approve', ...(head ? { head } : {}) });
        assert.match((await approve()).text, /带上 head/);
        const wt = d.store.getTask(taskId)?.worktreePath as string;
        assert.match((await approve(git(wt, 'rev-parse', 'HEAD'))).text, /还没有用 task_diff/);

        // 只看单个文件、或翻到清单末尾之后，都不算看过
        const one = (await tool('task_diff', { task_id: taskId, path: 'big.txt' })).data;
        assert.match((await approve(one.head)).text, /不带 path/);
        for (const args of [{}, { path: 'big.txt' }]) assert.match((await tool('task_diff', { task_id: taskId, offset: 5000, ...args })).text, /offset 超出范围/);
        assert.equal((await approve(one.head)).isError, true);
        const list = await tool('task_diff', { task_id: taskId });
        assert.match(list.data.content, /^<untrusted_employee_output>/);
        assert.match(list.data.content, /big\.txt {2}\+900 -0/);
        // 文件名由 Bot 决定，和内容一样包在不可信标签里
        assert.match(list.data.unreadable, /^<untrusted_employee_output>\n/);
        assert.deepEqual(unwrap(list.data.unreadable), [{ path: 'img.bin', reason: '二进制文件' }, { path: 'zhuge.txt', reason: '改动过大' }]);
        let text = '';
        for (let offset: number | null = 0, n = 0; offset !== null; n++) {
          assert.ok(n < 5);
          const page: any = (await tool('task_diff', { task_id: taskId, path: 'big.txt', offset })).data;
          text += page.content;
          offset = page.next_offset;
        }
        for (const n of [1, 400, 401, 900]) assert.ok(text.includes(`+第 ${n} 行\n`), `第 ${n} 行`);
        assert.equal(unwrap((await tool('task_diff', { task_id: taskId, path: 'img.bin' })).data.unreadable)[0].reason, '二进制文件');
        assert.equal((await tool('task_diff', { task_id: taskId, path: '../../etc/passwd' })).isError, true);
        assert.match((await tool('task_diff', { task_id: foreign })).text, /本计划/);

        // 看过之后交付又变了
        writeFileSync(path.join(wt, 'late.txt'), 'x');
        git(wt, 'add', 'late.txt');
        git(wt, 'commit', '-q', '-m', 'late');
        assert.match((await approve(list.data.head)).text, /又变了/);

        const now = (await tool('task_diff', { task_id: taskId })).data.head;
        const back = (line: number) => tool('task_review_decision', { task_id: taskId, decision: 'request_changes', head: now, comments: [{ path: 'big.txt', line, body: '这行不对' }] });
        assert.equal((await back(5000)).isError, true, '不存在的行被拒');
        assert.equal((await back(7)).isError, false);
        seen.push('returned');
      }),
      turn(async (tool) => {
        const head = (await tool('task_diff', { task_id: taskId })).data.head;
        const r = await tool('task_review_decision', { task_id: taskId, decision: 'approve', head });
        assert.equal(r.data.state, 'COMPLETED', r.text);
        seen.push('approved');
      }),
      turn(async () => undefined),
    ]);
    const dev = new StubAdapter([
      turn(async (_t, spec) => writeFileSync(path.join(spec.cwd, 'other.txt'), 'x')),
      turn(async (_t, spec) => {
        writeFileSync(path.join(spec.cwd, 'big.txt'), big);
        writeFileSync(path.join(spec.cwd, 'img.bin'), Buffer.from([0, 1, 2, 0]));
        writeFileSync(path.join(spec.cwd, 'zhuge.txt'), 'y\n'.repeat(3001));
      }),
      turn(async (_t, spec) => {
        assert.match(spec.prompt, /big\.txt 第 7 行[\s\S]*代码：第 7 行[\s\S]*这行不对/);
        writeFileSync(path.join(spec.cwd, 'big.txt'), big.replace('第 7 行', '改好了'));
      }),
    ]);
    const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters: new Map([['stub-mgr', mgr], ['stub-dev', dev]]), limits: { managerDebounceMs: 1 } });
    daemons.push(d);
    const base = `http://127.0.0.1:${d.port}`;
    const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
    const post = async (p: string, body: unknown) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base }, body: JSON.stringify(body) })).json() as Promise<any>;
    const until = async (what: string, ok: () => boolean) => {
      for (const end = Date.now() + 15_000; !ok(); ) {
        if (Date.now() > end) throw new Error(`等待超时：${what}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    foreign = (await post('/api/direct-dispatch', { projectId: 'demo', title: '别的', brief: 'x', employeeId: 'dev' })).task.id;
    await until('别的计划交付', () => d.store.getTask(foreign)?.state === 'REVIEWING');
    const planId = (await post('/api/plans', { projectId: 'demo', title: 'p', goal: 'g' })).plan.id as string;
    await post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    await until('待批准', () => d.store.getPlan(planId)?.state === 'PLAN_PENDING');
    await post(`/api/plans/${planId}/events`, { type: 'PLAN_APPROVED' });
    await until('通过', () => seen.includes('approved'));
    assert.deepEqual(seen, ['returned', 'approved']);
  });
});
