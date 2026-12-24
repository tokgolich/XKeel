/**
 * 原生对话的真实工具验收（规格 20261224-native-chat AC-1 ~ AC-4；会消耗真实额度，默认跳过）：
 *   XKEEL_LIVE_NATIVE=claude|codex|agy node --test packages/daemon/test/live-native-chat.test.ts
 *
 * 会加载你自己的工具配置（规则、MCP、Skills），一轮的用量因此明显高于隔离运行：
 * 2026-12-24 实测每轮 Claude 约 $0.45、Codex 约 6.8 万 Token、Antigravity 约 9.5 万 Token。
 *
 * 第 1 轮（需要时问我）：直接改文件、跑命令，授权经接口批准；仓库规则文件生效；第 2 轮（全部允许）：续接会话，零询问。
 * 临时目录留在系统临时目录里，不自动清理，方便核对现场。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';

import { detectAdapters } from '../src/adapters/registry.ts';
import { createWorkspace, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon } from '../src/index.ts';
import { git, makeRepo } from './helpers.ts';

const KEY = process.env.XKEEL_LIVE_NATIVE ?? '';
const RULE = 'RULE-OK-7731';
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
});

it(`${KEY || '未指定'}：直接改文件与执行命令 · 规则文件生效 · 授权 · 续接 · 全部允许`, { skip: !KEY && '未设置 XKEEL_LIVE_NATIVE', timeout: 15 * 60_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-live-native-'));
  const { adapters, tools } = await detectAdapters({ approvalWaitMs: 60_000, only: [KEY], osSandbox: null });
  const adapter = adapters.get(KEY);
  assert.ok(adapter, `${KEY} 不可用：${JSON.stringify(tools)}`);
  cleanups.push(() => adapter.close());
  const repo = makeRepo(path.join(root, 'svc'));
  const rule = `每次回复的最后一行必须是 ${RULE}\n`;
  writeFileSync(path.join(repo, 'AGENTS.md'), rule);
  writeFileSync(path.join(repo, 'CLAUDE.md'), rule);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'rules');
  const companyDir = path.join(root, 'company');
  await createWorkspace({ dir: companyDir, firstBot: { name: '验收', adapter: KEY } });
  await writeCompanyFiles(companyDir, { '.xkeel/projects/svc.yaml': `id: svc\nname: svc\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\n` }, '项目');
  const d = await startDaemon({ dataDir: path.join(root, 'data'), port: 0, companyDir, watchConfig: false, adapters: new Map([[KEY, adapter]]) });
  cleanups.push(() => d.close());
  const base = `http://127.0.0.1:${d.port}`;
  const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
  const call = async (method: string, p: string, body?: unknown): Promise<any> => {
    const r = await fetch(base + p, { method, headers: { cookie, origin: base, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const json = await r.json();
    assert.ok(r.ok, `${p} → ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const bot = [...d.config.snapshot.employees.keys()][0] as string;
  const thread = (await call('POST', `/api/employees/${bot}/threads`, { projectId: 'svc' })).thread.id as string;

  /** 发一句并批准途中的授权，返回回复与被询问的工具 */
  const say = async (text: string): Promise<{ reply: any; asked: string[] }> => {
    const seen = (await call('GET', `/api/threads/${thread}/messages`)).messages.at(-1)?.id ?? 0;
    await call('POST', `/api/threads/${thread}/messages`, { text });
    const asked: string[] = [];
    for (const until = Date.now() + 6 * 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 1000))) {
      const v = await call('GET', `/api/threads/${thread}/messages`);
      for (const r of v.requests.filter((x: any) => x.status === 'pending')) {
        asked.push(r.payload.toolName ?? '提问');
        await call('POST', `/api/chat-requests/${r.id}/answer`, r.kind === 'permission' ? { decision: 'allow' } : { answers: null });
      }
      if (v.busy) continue;
      const reply = v.messages.findLast((m: any) => m.id > seen && m.role === 'employee');
      assert.ok(reply, `没有回复：${JSON.stringify(v.messages.at(-1))}`);
      console.log(
        `[live:native] ${KEY} 询问 ${JSON.stringify(asked)}；用量 ${reply.meta.inputTokens}/${reply.meta.outputTokens} / $${reply.meta.costUsd ?? '未提供'}；${reply.meta.durationMs}ms\n${reply.content.slice(0, 400)}`,
      );
      return { reply, asked };
    }
    throw new Error('等待回复超时');
  };

  await call('PATCH', `/api/threads/${thread}`, { permission: 'ask' });
  const first = await say('在仓库根目录新建 note.txt，内容只有一行 hello，然后运行 git status --short 告诉我结果。');
  assert.equal(readFileSync(path.join(repo, 'note.txt'), 'utf8').trim(), 'hello');
  assert.equal(d.store.listTasks().length, 0, '不产生任务卡');
  assert.ok(first.reply.meta.steps.some((s: any) => s.tool === 'Bash' && /git status/.test(s.summary)));
  assert.match(first.reply.content, new RegExp(RULE), '仓库规则文件生效');

  await call('PATCH', `/api/threads/${thread}`, { permission: 'full' });
  const second = await say('把你刚才新建的那个文件的内容改成 bye，然后运行 git status --short。');
  assert.deepEqual(second.asked, []);
  assert.equal(readFileSync(path.join(repo, 'note.txt'), 'utf8').trim(), 'bye', '续接了上一轮的上下文');
  assert.ok(existsSync(path.join(repo, 'note.txt')));
});
