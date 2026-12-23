/**
 * 任务卡与仓库登记接口。只接受浏览器会话：只读密钥和 cli.sock 都不能代替用户点「开始」。
 */
import type { Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';

import { registerRepo } from '../company/project-registry.ts';
import { DraftStaleError, StartDraftBody, startTaskDraft, taskDraftView, visibleDraft } from '../company/task-drafts.ts';
import { CommandRejectedError } from '../runtime/orchestrator.ts';
import type { AppDeps, AppEnv, RequiredAuth } from './app.ts';

const FromRepoBody = z.object({ repo: z.string().trim().min(1).max(4096) }).strict();

export function mountDraftRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  need: (level: RequiredAuth) => MiddlewareHandler<AppEnv>,
  touchTrustGrant: (projectId: string) => Promise<void>,
): void {
  const changed = (id: string, threadId: string, status: string) =>
    deps.store.appendEvent({ entityType: 'system', entityId: threadId, type: 'task_draft.updated', payload: { draftId: id, threadId, status } });

  // 按用户改选的项目 / Bot 重新算一遍卡片（projectId 为空表示个人工作区），界面不自己推断执行模式
  app.get('/api/task-drafts/:id', need('read'), async (c) => {
    const draft = visibleDraft(deps.store, c.req.param('id'));
    const { projectId, employeeId } = c.req.query();
    const choice = { projectId: projectId === undefined ? draft.projectId : projectId || null, employeeId: employeeId || draft.employeeId };
    return c.json({ draft: await taskDraftView(deps, draft, choice) });
  });

  app.post('/api/task-drafts/:id/start', need('boss'), async (c) => {
    const id = c.req.param('id');
    const body = StartDraftBody.parse(await c.req.json());
    try {
      const { plan, task, created } = await startTaskDraft(deps, id, body);
      if (created) {
        // 只有用户在卡上主动选了无沙箱，才算一次使用
        if (body.requestedMode === 'unsandboxed') await touchTrustGrant(plan.projectId);
        changed(id, visibleDraft(deps.store, id).threadId, 'started');
      }
      return c.json({ plan, task }, created ? 201 : 200);
    } catch (e) {
      if (!(e instanceof DraftStaleError)) throw e;
      return c.json({ error: 'draft_stale', message: e.message, draft: await taskDraftView(deps, visibleDraft(deps.store, id), body) }, 409);
    }
  });

  app.post('/api/task-drafts/:id/dismiss', need('boss'), async (c) => {
    const draft = visibleDraft(deps.store, c.req.param('id'));
    if (deps.store.dismissTaskDraft(draft.id)) changed(draft.id, draft.threadId, 'dismissed');
    const now = visibleDraft(deps.store, draft.id);
    if (now.status === 'started') throw new CommandRejectedError('任务已经开始，不能再忽略');
    return c.json({ draft: await taskDraftView(deps, now) });
  });

  app.post('/api/projects/from-repo', need('boss'), async (c) => {
    const { repo } = FromRepoBody.parse(await c.req.json());
    const result = await deps.config.exclusive(() => registerRepo(deps.config, repo, deps.dataDir));
    if (result.created) {
      deps.store.appendEvent({ entityType: 'system', entityId: `project:${result.project.id}`, type: 'config.reloaded', payload: { action: 'register_repo', projectId: result.project.id } });
    }
    return c.json(result, result.created ? 201 : 200);
  });
}
