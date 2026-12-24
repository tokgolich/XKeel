/**
 * 成品预览接口：只接受浏览器会话（只读密钥、命令行和 Agent 都拿不到文件内容）。
 * 内容由 Bot 生成，按不可信处理：网页在隔离环境里运行，碰不到 XKeel 的登录状态和接口。
 */
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';

import { mentionedPaths, resolvePreview, type PreviewFile } from '../company/file-preview.ts';
import { personalProject } from '../company/project-registry.ts';
import { CommandRejectedError } from '../runtime/orchestrator.ts';
import type { AppDeps, AppEnv, RequiredAuth } from './app.ts';

const Query = z.object({ thread: z.string().min(1).max(100).optional(), task: z.string().min(1).max(100).optional(), path: z.string().min(1).max(4000) }).refine((q) => Boolean(q.thread) !== Boolean(q.task), 'thread 与 task 二选一');
/** 文字类文件最多显示这么多 */
const TEXT_MAX = 1024 * 1024;

const SANDBOX = "default-src 'none'; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; font-src data: https:; style-src 'unsafe-inline' https:";
const csp = (kind: PreviewFile['kind']): string =>
  kind === 'html'
    ? `${SANDBOX}; script-src 'unsafe-inline' 'unsafe-eval' blob: https:; worker-src blob:; frame-ancestors 'self'; sandbox allow-scripts`
    : kind === 'pdf'
      ? "default-src 'self'; frame-ancestors 'self'" // 浏览器自带的 PDF 阅读器在 sandbox 里打不开
      : `${SANDBOX}; frame-ancestors 'none'; sandbox`;

export function mountFileRoutes(app: Hono<AppEnv>, deps: AppDeps, need: (level: RequiredAuth) => MiddlewareHandler<AppEnv>): void {
  const find = (c: Context<AppEnv>): PreviewFile => {
    const q = Query.parse(c.req.query());
    const projects = deps.config.snapshot.projects;
    if (q.task) {
      const task = deps.store.getTask(q.task);
      if (!task) throw new CommandRejectedError('任务不存在');
      const repo = projects.get(deps.store.getPlan(task.planId)?.projectId ?? '')?.repo;
      const roots = [task.worktreePath, repo].filter((r): r is string => Boolean(r));
      // 任务目录清理后，从已合并的仓库里找
      for (const base of roots) {
        try {
          return resolvePreview({ requested: q.path, base, roots: [base] });
        } catch (e) {
          if (!(e instanceof CommandRejectedError) || base === roots.at(-1)) throw e;
        }
      }
      throw new CommandRejectedError('任务的工作目录不在了');
    }
    const thread = deps.store.getThread(q.thread as string);
    if (!thread) throw new CommandRejectedError('对话不存在');
    const base = (thread.projectId ? projects.get(thread.projectId) : personalProject(deps.config, deps.store))?.repo ?? null;
    return resolvePreview({
      requested: q.path,
      base,
      roots: [...projects.values()].map((p) => p.repo),
      mentioned: (abs) => deps.store.recentThreadMessages(thread.id, 500).some((m) => m.role !== 'boss' && (m.meta?.outputs?.includes(abs) || mentionedPaths(m.content).some((p) => path.isAbsolute(p) && path.resolve(p) === abs))),
    });
  };

  app.get('/api/files/info', need('boss'), (c) => {
    const f = find(c);
    return c.json({ path: f.path, name: f.name, kind: f.kind, size: f.size, truncated: (f.kind === 'text' || f.kind === 'markdown') && f.size > TEXT_MAX });
  });

  app.get('/api/files/raw', need('boss'), (c) => {
    const f = find(c);
    const headers: Record<string, string> = {
      'content-type': f.type,
      'content-security-policy': csp(f.kind),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': 'private, no-store',
      ...(f.kind === 'other' ? { 'content-disposition': 'attachment' } : {}),
    };
    const total = f.kind === 'text' || f.kind === 'markdown' ? Math.min(f.size, TEXT_MAX) : f.size;
    // 视频和音频拖动进度要按范围读取
    const m = /^bytes=(\d*)-(\d*)$/.exec(c.req.header('range') ?? '');
    let [start, end] = [0, total - 1];
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(total - Number(m[2]), 0);
      if (m[1] && m[2]) end = Math.min(Number(m[2]), end);
      if (start > end) return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${total}` } });
      headers['content-range'] = `bytes ${start}-${end}/${total}`;
    }
    headers['accept-ranges'] = 'bytes';
    headers['content-length'] = String(Math.max(end - start + 1, 0));
    const body = total === 0 ? null : (Readable.toWeb(createReadStream(f.path, { start, end })) as ReadableStream<Uint8Array>);
    return new Response(body, { status: headers['content-range'] ? 206 : 200, headers });
  });
}
