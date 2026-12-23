/**
 * 目录冲突模式：工作区平时由 Daemon 自动准备好，只有默认目录被别的文件占用或不可写时才进入这里，让用户换一个目录。
 *   GET  /api/setup  → 当前目录与不能使用的原因
 *   POST /api/setup  → { dir }：在新目录准备工作区，成功后 Daemon 原地切换到正常模式
 * 其余 /api/* 一律返回 409 setup_required。
 */
import path from 'node:path';

import type { Hono } from 'hono';
import { z } from 'zod';

import type { Sessions } from '../auth/sessions.ts';
import { WorkspaceInitError } from '../config/company-repo.ts';
import { CommandInvalidError } from '../runtime/orchestrator.ts';
import { securedApp, type AppEnv } from './app.ts';
import { mountStatic } from './static.ts';

export const SetupBody = z.object({ dir: z.string().trim().refine((p) => path.isAbsolute(p), '必须是绝对路径') }).strict();

export function createSetupApp(deps: {
  port: number;
  sessions: Sessions;
  defaultDir: string;
  problem: WorkspaceInitError;
  onCreate: (dir: string) => Promise<void>;
  webDir?: string | null;
}): Hono<AppEnv> {
  const { app, need } = securedApp(deps.port, deps.sessions);
  app.get('/api/setup', need('read'), (c) =>
    c.json({ mode: 'setup', reason: deps.problem.reason, message: deps.problem.message, defaultDir: deps.defaultDir, companyDir: deps.defaultDir, port: deps.port }),
  );
  let creating = false;
  app.post('/api/setup', need('boss'), async (c) => {
    const { dir } = SetupBody.parse(await c.req.json());
    if (creating) return c.json({ error: 'conflict', message: '正在准备工作区' }, 409);
    creating = true;
    try {
      await deps.onCreate(dir);
    } catch (e) {
      if (e instanceof WorkspaceInitError) return c.json({ error: e.reason, message: e.message }, 409);
      throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
    } finally {
      creating = false;
    }
    return c.json({ ok: true }, 201);
  });
  app.all('/api/*', need('read'), (c) => c.json({ error: 'setup_required', message: '还没有可用的工作区，请先选择一个目录' }, 409));
  app.all('/mcp', (c) => c.json({ error: 'setup_required' }, 409));
  mountStatic(app, deps.webDir ?? null);
  return app;
}
