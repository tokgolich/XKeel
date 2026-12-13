/**
 * 控制台静态托管（Web 控制台设计 §1）：路径穿越、符号链接越界、SPA 回退、保留前缀、安全响应头、未构建提示。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Hono } from 'hono';

import type { AppEnv } from '../src/http/app.ts';
import { mountStatic } from '../src/http/static.ts';

const root = mkdtempSync(path.join(tmpdir(), 'minkgo-static-'));
after(() => rmSync(root, { recursive: true, force: true }));
const dist = path.join(root, 'dist');
mkdirSync(path.join(dist, 'assets'), { recursive: true });
writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>MinkGo</title>');
writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)');
writeFileSync(path.join(root, 'secret.txt'), 'SECRET');
symlinkSync(path.join(root, 'secret.txt'), path.join(dist, 'leak.txt'));

const app = new Hono<AppEnv>();
mountStatic(app, dist);
const get = (p: string, method = 'GET') => app.request(`http://127.0.0.1${p}`, { method });

describe('控制台静态托管', () => {
  it('首页与资源：正确的类型、缓存与安全响应头', async () => {
    const r = await get('/');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/);
    assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.match(r.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    const js = await get('/assets/app.js');
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    assert.match(js.headers.get('cache-control') ?? '', /immutable/);
    assert.equal((await get('/assets/app.js', 'HEAD')).status, 200);
  });

  it('SPA 回退：无扩展名路径返回首页；带扩展名但不存在返回 404', async () => {
    assert.match(await (await get('/inbox')).text(), /MinkGo/);
    assert.equal((await get('/assets/missing.js')).status, 404);
  });

  it('路径穿越与符号链接越界一律拿不到 dist 之外的文件', async () => {
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/leak.txt', '/%00index.html', '/%E0%A4%A']) {
      const r = await get(p);
      assert.equal((await r.text()).includes('SECRET'), false, p);
      assert.notEqual(r.status, 500, p);
    }
  });

  it('/api、/mcp、/auth 不落到静态文件', async () => {
    for (const p of ['/api/unknown', '/mcp', '/auth/x']) {
      const r = await get(p);
      assert.equal(r.status, 404, p);
      assert.match(r.headers.get('content-type') ?? '', /json/);
    }
  });

  it('未构建时返回 503 与构建提示', async () => {
    const bare = new Hono<AppEnv>();
    mountStatic(bare, path.join(root, 'nope'));
    const r = await bare.request('http://127.0.0.1/');
    assert.equal(r.status, 503);
    assert.match(await r.text(), /npm run build/);
  });
});
