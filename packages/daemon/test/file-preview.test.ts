/** 成品预览：真实 Daemon + 真实 Git，工具用替身 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { StubAdapter, type StubScript } from '@xkeel/core';

import { mentionedPaths } from '../src/company/file-preview.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { makeCompany } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';

async function boot(make: (dirs: { repo: string; outside: string }) => StubScript[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-files-'));
  roots.push(root);
  const { companyDir, repo } = makeCompany(root);
  utimesSync(path.join(repo, 'README.md'), 1, 1); // 原来就有的文件
  const outside = path.join(root, 'outside');
  mkdirSync(outside);
  const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters: new Map([['stub-mgr', new StubAdapter([])], ['stub-dev', new StubAdapter(make({ repo, outside }))]]), limits: { managerDebounceMs: 60_000 } });
  daemons.push(d);
  const base = `http://127.0.0.1:${d.port}`;
  const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
  const post = async (p: string, body: unknown) => (await (await fetch(base + p, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as any;
  const get = (what: 'info' | 'raw', q: Record<string, string>, headers: Record<string, string> = { cookie }) => fetch(`${base}/api/files/${what}?${new URLSearchParams(q)}`, { headers });
  const until = async <T>(fn: () => T): Promise<NonNullable<T>> => {
    for (const end = Date.now() + 15_000; ; await new Promise((r) => setTimeout(r, 20))) {
      const v = fn();
      if (v) return v as NonNullable<T>;
      if (Date.now() > end) throw new Error('等待超时');
    }
  };
  const chat = async () => {
    const id = (await post('/api/employees/dev/threads', { projectId: 'demo' })).thread.id as string;
    await post(`/api/threads/${id}/messages`, { text: '画一张' });
    const m = await until(() => d.store.listThreadMessages(id).find((x) => x.role === 'employee' || (x.role === 'system' && /没有完成/.test(x.content))));
    return { id, m };
  };
  return { d, repo, outside, cookie, get, post, until, chat, root };
}
const talk = (files: Record<string, string | Buffer>, text: string): StubScript =>
  ({ steps: [{ run: async () => Object.entries(files).forEach(([f, c]) => writeFileSync(f, c)) }, { emit: { type: 'completed', result: null, finalText: text } }] }) as StubScript;

describe('成品预览', () => {
  it('对话：用命令生成的文件也会列出来，成品排前面；原来就有的不算', async () => {
    const b = await boot(({ repo, outside }) => [talk({ [`${repo}/a.txt`]: 'x', [`${repo}/图 1.svg`]: SVG, [`${repo}/.env`]: 'K=1', [`${outside}/shot.png`]: 'png' }, `好了，看 \`README.md\` 和 ${outside}/shot.png`)]);
    const { m } = await b.chat();
    assert.deepEqual(m.meta?.outputs?.map((f) => path.basename(f)), ['shot.png', '图 1.svg', 'a.txt']);
  });

  it('项目里的文件能看；类型和隔离策略正确；支持按范围读取', async () => {
    const b = await boot(({ repo }) => [talk({ [`${repo}/a.svg`]: SVG, [`${repo}/p.html`]: '<script>1</script>', [`${repo}/v.mp4`]: '0123456789', [`${repo}/n.md`]: '# hi', [`${repo}/z.bin`]: Buffer.from([1, 0, 2]), [`${repo}/empty.txt`]: '' }, 'ok')]);
    const { id: thread } = await b.chat();
    const raw = (p: string) => b.get('raw', { thread, path: p });
    const svg = await raw('a.svg');
    assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
    assert.match(svg.headers.get('content-security-policy') ?? '', /; sandbox$/);
    assert.equal(await svg.text(), SVG);
    const html = await raw(path.join(b.repo, 'p.html'));
    assert.match(html.headers.get('content-security-policy') ?? '', /sandbox allow-scripts$/, '脚本能跑，但不是同源');
    await html.text();
    for (const [f, kind] of [['a.svg', 'image'], ['p.html', 'html'], ['v.mp4', 'video'], ['n.md', 'markdown'], ['z.bin', 'other'], ['empty.txt', 'text']] as const) assert.equal(((await (await b.get('info', { thread, path: f })).json()) as any).kind, kind);
    assert.equal(await (await raw('empty.txt')).text(), '');
    const range = async (r: string) => {
      const x = await b.get('raw', { thread, path: 'v.mp4' }, { cookie: b.cookie, range: r });
      return [x.status, x.headers.get('content-range'), await x.text()];
    };
    assert.deepEqual(await range('bytes=2-4'), [206, 'bytes 2-4/10', '234']);
    assert.deepEqual(await range('bytes=-3'), [206, 'bytes 7-9/10', '789']);
    assert.deepEqual(await range('bytes=8-'), [206, 'bytes 8-9/10', '89']);
    assert.deepEqual(await range('bytes=20-'), [416, 'bytes */10', '']);
  });

  it('不能看：没提到的目录外文件、跳出项目的软链接、凭据、文件夹；不在的文件说明原因', async () => {
    const b = await boot(({ outside }) => [talk({ [`${outside}/ok.png`]: 'p', [`${outside}/other.png`]: 'p', [`${outside}/secret.txt`]: 's' }, `[图](file://${outside}/ok.png)、[字](${outside}/secret.txt)、[没了](${outside}/gone.png)`)]);
    const { id: thread } = await b.chat();
    symlinkSync(path.join(b.outside, 'secret.txt'), path.join(b.repo, 'link.txt'));
    symlinkSync(path.join(b.outside, 'secret.txt'), path.join(b.outside, 'fake.png'));
    writeFileSync(path.join(b.repo, '.env'), 'K=1');
    writeFileSync(path.join(b.repo, 'server.key'), 'k');
    const st = async (p: string) => (await b.get('info', { thread, path: p })).status;
    assert.equal(await st(`${b.outside}/ok.png`), 200, 'Bot 提到的成品');
    for (const p of [`${b.outside}/other.png`, `${b.outside}/secret.txt`, `${b.outside}/fake.png`, 'link.txt', '../outside/other.png', '.env', 'server.key', '.git/config', '/etc/passwd', '/etc/nope']) assert.equal(await st(p), 400, p);
    assert.equal(await st('nope.svg'), 409);
    assert.equal(await st(`${b.outside}/gone.png`), 409);
    assert.equal(await st('.git'), 400);
  });

  it('只有浏览器里的用户本人能看', async () => {
    const b = await boot(({ repo }) => [talk({ [`${repo}/v.mp4`]: '0123456789' }, 'ok')]);
    const { id: thread } = await b.chat();
    const q = { thread, path: 'v.mp4' };
    assert.equal((await b.get('raw', q, {})).status, 401);
    assert.equal((await b.get('raw', q, { authorization: `Bearer ${readFileSync(path.join(b.root, 'data', 'daemon.token'), 'utf8').trim()}` })).status, 403);
    assert.equal((await b.get('raw', { ...q, task: 'x' })).status, 400);
  });

  it('任务：看独立目录里的交付', async () => {
    const b = await boot(() => [
      {
        steps: [
          { run: async (spec) => writeFileSync(path.join(spec.cwd, 'logo.svg'), SVG) },
          { emit: { type: 'completed', finalText: '', result: { status: 'completed', summary: '好了', changed_files: ['logo.svg'], verification_notes: '', open_questions: [] } } },
        ],
      } as StubScript,
    ]);
    const { task } = await b.post('/api/direct-dispatch', { projectId: 'demo', title: '画', brief: '画', employeeId: 'dev' });
    await b.until(() => b.d.store.getTask(task.id)?.state === 'REVIEWING');
    const r = await b.get('raw', { task: task.id, path: 'logo.svg' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), SVG);
    assert.equal((await b.get('raw', { task: task.id, path: '../../x.svg' })).status, 400);
  });

  it('从回复里找路径', () => {
    assert.deepEqual(mentionedPaths('[a](file:///x/%E5%9B%BE.svg) [w](https://a.com/x.png) `src/a.ts:12` 在 /tmp/b.png，[s](</a b/c.png>)').sort(), ['/a b/c.png', '/tmp/b.png', '/x/图.svg', 'src/a.ts'].sort());
    assert.deepEqual(mentionedPaths('看 C:\\out\\shot.png 和 D:/x/b.svg'), ['C:\\out\\shot.png', 'D:/x/b.svg'], 'Windows 路径');
  });
});
