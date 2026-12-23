/**
 * 选择本机仓库（规格 20261223-bot-first-workspace AC-13）：自动补齐、复用、拒绝受保护目录；命令行登记走同一套检查。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { StubAdapter } from '@xkeel/core';

import { requestUnixSocket } from '../src/cli/client.ts';
import { createWorkspace } from '../src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { git, makeRepo } from './helpers.ts';

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.close().catch(() => undefined);
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function boot() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'xkeel-registry-')));
  roots.push(root);
  const companyDir = path.join(root, 'company');
  await createWorkspace({ dir: companyDir, firstBot: { name: 'Claude', adapter: 'claude' } });
  const d = await startDaemon({ dataDir: path.join(root, 'data'), companyDir, port: 0, watchConfig: false, webDir: null, adapters: new Map([['claude', new StubAdapter([])]]) });
  daemons.push(d);
  const base = `http://127.0.0.1:${d.port}`;
  const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
  const pick = async (repo: string) => {
    const r = await fetch(`${base}/api/projects/from-repo`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base }, body: JSON.stringify({ repo }) });
    return { status: r.status, json: (await r.json()) as any };
  };
  return { root, companyDir, d, pick };
}

describe('POST /api/projects/from-repo', () => {
  it('补齐名称、ID 与目标分支；子目录和软链归到同一个仓库；重复或同时选择都复用', async () => {
    const t = await boot();
    const repo = makeRepo(path.join(t.root, 'My App'));
    git(repo, 'branch', '-m', 'main', 'trunk');
    const first = await t.pick(repo);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const { id, name, targetBranch, kind, manager, executionMode } = first.json.project;
    assert.deepEqual({ id, name, targetBranch, kind, manager, executionMode }, { id: 'my-app', name: 'My App', targetBranch: 'trunk', kind: 'external', manager: null, executionMode: 'guarded' });

    mkdirSync(path.join(repo, 'src'));
    const link = path.join(t.root, 'link');
    symlinkSync(repo, link, 'junction');
    for (const p of [repo, path.join(repo, 'src'), link]) {
      const again = await t.pick(p);
      assert.deepEqual([again.status, again.json.created, again.json.project.id], [200, false, 'my-app'], p);
    }

    const same = makeRepo(path.join(t.root, 'elsewhere', 'my-app'));
    const both = await Promise.all([t.pick(same), t.pick(same)]);
    assert.deepEqual(both.map((r) => r.json.created).sort(), [false, true]);
    assert.match(both[0]?.json.project.id, /^my-app-[0-9a-f]{6}$/);
    assert.equal(t.d.config.snapshot.projects.size, 2);
  });

  it('不是仓库、没有提交、受保护或与工作区重叠的目录都拒绝，并说明原因', async () => {
    const t = await boot();
    const plain = path.join(t.root, 'plain');
    const empty = path.join(t.root, 'empty');
    mkdirSync(plain);
    mkdirSync(empty);
    git(empty, 'init', '-q');
    for (const [repo, why] of [
      [plain, /不是有效的 Git 仓库/],
      [empty, /还没有任何提交/],
      [path.join(t.root, 'missing'), /不存在/],
      ['relative/dir', /绝对路径/],
      [homedir(), /主目录/],
      [path.parse(t.root).root, /根目录/],
      [t.companyDir, /不能互相包含/],
      [t.root, /不能互相包含/],
      [path.join(t.root, 'data'), /不能互相包含/],
    ] as const) {
      const r = await t.pick(repo);
      assert.equal(r.status, 400, repo);
      assert.match(r.json.message, why);
    }
    assert.equal(t.d.config.snapshot.projects.size, 0);
  });

  it('命令行登记与界面选择认的是同一个项目，也同样拒绝主目录', { skip: process.platform === 'win32' && '命名管道另有测试' }, async () => {
    const t = await boot();
    const repo = makeRepo(path.join(t.root, 'app'));
    const cli = (target: string) =>
      requestUnixSocket(t.d.cliSocketPath as string, '/api/cli/bootstrap-project', { method: 'POST', body: { repo: target } });
    assert.equal((await t.pick(repo)).status, 201);
    const r = await cli(repo);
    assert.equal(r.status, 200);
    assert.equal(t.d.config.snapshot.projects.size, 1);
    assert.equal((await cli(homedir())).status, 400);
  });
});
