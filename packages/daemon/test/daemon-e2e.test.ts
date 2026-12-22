/**
 * 端到端：真实启动 Daemon（Node http 适配层 + 真实 SQLite 文件），走一遍
 * 一次性登录 → 写操作 → SSE 补齐历史 + 接收实时事件 → 重启后数据仍在 → 只读密钥文件权限。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { makeCompany } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-e2e-'));
// 运行态目录与公司目录必须互不包含（公司模型修订 §3）
const dataDir = path.join(root, 'data');
const { companyDir } = makeCompany(path.join(root, 'fixture'));
const opts = { dataDir, port: 0, companyDir, watchConfig: false, limits: { managerDebounceMs: 60_000 } };
const running: RunningDaemon[] = [];
after(async () => {
  for (const d of running) await d.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

async function login(d: RunningDaemon): Promise<string> {
  const res = await fetch(d.loginUrl, { redirect: 'manual' });
  assert.equal(res.status, 303);
  const cookie = res.headers.get('set-cookie') ?? '';
  return cookie.split(';')[0] as string;
}

/** 读取 SSE，直到收到满足条件的事件数量或超时 */
async function readSse(url: string, headers: Record<string, string>, count: number, onOpen?: () => Promise<void>): Promise<Array<{ id: string; event: string; data: any }>> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const out: Array<{ id: string; event: string; data: any }> = [];
  let buf = '';
  const timeout = setTimeout(() => controller.abort(), 5000);
  let opened = false;
  try {
    while (out.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const fields: Record<string, string> = Object.fromEntries(
          block
            .split('\n')
            .filter((l) => l && !l.startsWith(':'))
            .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]),
        );
        if (fields.data) out.push({ id: fields.id ?? '', event: fields.event ?? '', data: JSON.parse(fields.data) });
      }
      if (!opened && onOpen) {
        opened = true;
        await onOpen();
      }
    }
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
  return out;
}

describe('Daemon 端到端', () => {
  it('登录 → 写入 → SSE 补齐 + 实时推送 → 重启后数据仍在', async () => {
    const d = await startDaemon(opts);
    running.push(d);
    const base = `http://127.0.0.1:${d.port}`;

    // 只读密钥文件权限 0600（POSIX）
    if (process.platform !== 'win32') {
      assert.equal(statSync(d.readKeyFile).mode & 0o777, 0o600);
    }
    const readKey = readFileSync(d.readKeyFile, 'utf8').trim();

    const cookie = await login(d);
    const write = (p: string, body: unknown) =>
      fetch(base + p, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const created = (await (await write('/api/plans', { projectId: 'demo', title: '端到端', goal: '验证数据流' })).json()) as any;
    const planId = created.plan.id as string;

    // SSE：用只读密钥订阅，先收到历史（daemon.started + plan.created），连接后再触发一次实时转移
    const events = await readSse(`${base}/api/events?after_seq=0`, { authorization: `Bearer ${readKey}` }, 3, async () => {
      const r = await write(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
      assert.equal(r.status, 200);
    });
    assert.deepEqual(events.map((e) => e.event), ['daemon.started', 'plan.created', 'plan.transition']);
    assert.deepEqual(events.map((e) => Number(e.id)), [1, 2, 3], 'seq 连续递增');
    assert.equal(events[2]?.data.payload.to, 'PLANNING');

    // Last-Event-ID 断线续传：只收到之后的事件
    const resumed = await readSse(`${base}/api/events`, { authorization: `Bearer ${readKey}`, 'last-event-id': '2' }, 1);
    assert.equal(resumed[0]?.event, 'plan.transition');

    await d.close();
    running.pop();

    // 重启：数据仍在；旧会话与旧只读密钥全部失效（都只在内存 / 每次启动重新生成）
    const d2 = await startDaemon(opts);
    running.push(d2);
    const base2 = `http://127.0.0.1:${d2.port}`;
    assert.equal((await fetch(`${base2}/api/plans`, { headers: { authorization: `Bearer ${readKey}` } })).status, 401, '旧只读密钥应失效');
    const newKey = readFileSync(d2.readKeyFile, 'utf8').trim();
    const plans = (await (await fetch(`${base2}/api/plans`, { headers: { authorization: `Bearer ${newKey}` } })).json()) as any;
    assert.equal(plans.plans[0].id, planId);
    assert.equal(plans.plans[0].state, 'PLANNING');
  });

  it('只监听 127.0.0.1', async () => {
    const d = await startDaemon(opts);
    running.push(d);
    // 用非回环地址访问不到（若本机无其他网卡地址则跳过该断言）
    const { networkInterfaces } = await import('node:os');
    const external = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (external) {
      await assert.rejects(fetch(`http://${external}:${d.port}/api/health`, { signal: AbortSignal.timeout(2000) }));
    }
    assert.equal((await fetch(`http://127.0.0.1:${d.port}/api/health`)).status, 200);
  });

  it('超大请求体返回 413', async () => {
    const d = await startDaemon(opts);
    running.push(d);
    const base = `http://127.0.0.1:${d.port}`;
    const cookie = await login(d);
    const res = await fetch(`${base}/api/plans`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'demo', title: 't', goal: 'x'.repeat(2 * 1024 * 1024) }),
    });
    assert.equal(res.status, 413);
  });
});
