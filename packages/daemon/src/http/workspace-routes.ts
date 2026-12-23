/**
 * 工具检测与协调 Agent 启停。写接口只接受浏览器会话，也不在 cli.sock 白名单里。
 */
import type { Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';

import { disableCoordinator, enableCoordinator } from '../company/bots.ts';
import { CommandInvalidError, CommandRejectedError } from '../runtime/orchestrator.ts';
import type { AppDeps, AppEnv, RequiredAuth } from './app.ts';

const EnableBody = z
  .object({
    adapter: z.string().trim().min(1).max(50),
    name: z.string().trim().min(1).max(100).optional(),
    model: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export function mountWorkspaceRoutes(app: Hono<AppEnv>, deps: AppDeps, need: (level: RequiredAuth) => MiddlewareHandler<AppEnv>): void {
  app.get('/api/tools', need('read'), (c) => c.json({ tools: deps.toolbox.views() }));

  app.post('/api/tools/redetect', need('boss'), async (c) => {
    const { added, createdBotId } = await deps.redetectTools();
    return c.json({ tools: deps.toolbox.views(), added, createdBotId });
  });

  const changed = (action: string, employeeId: string) =>
    deps.store.appendEvent({ entityType: 'system', entityId: employeeId, type: 'config.reloaded', payload: { action, employeeId } });

  app.post('/api/coordinator', need('boss'), async (c) => {
    const body = EnableBody.parse(await c.req.json());
    const id = await deps.config.exclusive(async () => {
      if (!deps.config.snapshot.company.chief && deps.orchestrator.usableAdapter(body.adapter) === null) {
        throw new CommandInvalidError(`工具「${body.adapter}」当前不可用，请先安装并登录`);
      }
      return enableCoordinator(deps.config, body, deps.dataDir);
    });
    changed('enable_coordinator', id);
    const emp = deps.config.snapshot.employees.get(id);
    return c.json({ coordinator: { id, name: emp?.name ?? id, adapter: body.adapter } }, 201);
  });

  app.delete('/api/coordinator', need('boss'), async (c) => {
    const result = await deps.config.exclusive(() =>
      // 持有编排锁：检查与停用之间不会有新计划插进来
      deps.orchestrator.withLock(async () => {
        const chiefId = deps.config.snapshot.company.chief;
        if (!chiefId) throw new CommandRejectedError('协调 Agent 没有启用');
        const work = deps.orchestrator.openWorkOf(chiefId);
        if (work.plans.length || work.tasks.length) return { blocked: work };
        if (deps.chief.employeeBusy(chiefId)) throw new CommandRejectedError('协调 Agent 正在回复，请等它说完再停用');
        return { id: await disableCoordinator(deps.config, deps.dataDir) };
      }),
    );
    if ('blocked' in result) {
      const { plans, tasks } = result.blocked;
      const names = [...plans.map((p) => `计划「${p.title}」`), ...tasks.map((t) => `任务「${t.title}」`)];
      const list = `${names.slice(0, 5).join('、')}${names.length > 5 ? ` 等 ${names.length} 项` : ''}`;
      return c.json({ error: 'coordinator_busy', message: `协调 Agent 还有没结束的工作，请先处理：${list}`, plans, tasks }, 409);
    }
    changed('disable_coordinator', result.id);
    return c.json({ ok: true });
  });
}
