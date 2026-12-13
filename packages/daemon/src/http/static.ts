/**
 * 控制台静态文件同源托管（Web 控制台设计 §1）：`packages/web/dist/` 挂在 `/` 下。
 * - 只服务 GET / HEAD；`/api`、`/mcp`、`/auth` 永远不落到这里；
 * - 防路径穿越：解码后的路径必须仍在 dist 目录内（含符号链接解析）；
 * - SPA 回退：没有扩展名的路径返回 index.html；带扩展名但不存在的返回 404；
 * - 安全响应头：严格 CSP（只允许同源脚本 / 样式 / 连接）、nosniff、no-referrer、禁止被嵌入。
 * 静态文件里没有数据，不需要鉴权；Host 校验仍由上层中间件执行（防 DNS rebinding）。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import type { Context, Hono } from 'hono';

import type { AppEnv } from './app.ts';

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const RESERVED = /^\/(api|mcp|auth)(\/|$)/;

/** 把请求路径解析到 dist 内的文件；越界或不存在返回 null */
export function resolveStatic(distDir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const root = realpathSync(distDir);
  const candidate = path.resolve(root, `.${decoded.startsWith('/') ? decoded : `/${decoded}`}`);
  if (!existsSync(candidate)) return null;
  const real = realpathSync(candidate);
  const rel = path.relative(root, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (!statSync(real).isFile()) return null;
  return real;
}

function respond(c: Context, file: string, cache: string): Response {
  const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const body = c.req.method === 'HEAD' ? null : new Uint8Array(readFileSync(file));
  return new Response(body, { status: 200, headers: { ...SECURITY_HEADERS, 'content-type': type, 'cache-control': cache } });
}

/** 在所有 API 路由之后调用：注册静态文件与 SPA 回退 */
export function mountStatic(app: Hono<AppEnv>, distDir: string | null): void {
  app.on(['GET', 'HEAD'], '*', (c) => {
    const p = c.req.path;
    if (RESERVED.test(p)) return c.json({ error: 'not_found' }, 404);
    if (!distDir || !existsSync(path.join(distDir, 'index.html'))) {
      return new Response('MinkGo 控制台尚未构建：请在仓库根目录运行 npm run build 后刷新。', {
        status: 503,
        headers: { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    const file = p === '/' ? null : resolveStatic(distDir, p);
    if (file) return respond(c, file, file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
    // 带扩展名的资源不存在 → 404；其余路径交给前端（SPA）
    if (path.extname(p)) return c.text('Not Found', 404, SECURITY_HEADERS);
    return respond(c, path.join(distDir, 'index.html'), 'no-cache');
  });
}
