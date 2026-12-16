/**
 * 向导模式（公司模型修订 §3）：还没有公司时 Daemon 只开放这些接口，全部要求老板会话。
 *   GET  /api/setup  → 默认公司目录 + 本机工具检测结果（版本 / 是否登录 / 能否当总控），不含任何账号信息
 *   POST /api/setup  → 建公司并任命总控；成功后 Daemon 原地切换到正常模式
 * 其余 /api/* 一律返回 409 setup_required。
 */
import path from 'node:path';

import type { Hono } from 'hono';
import { z } from 'zod';

import type { Sessions } from '../auth/sessions.ts';
import type { DetectedTool } from '../adapters/registry.ts';
import { CommandInvalidError } from '../runtime/orchestrator.ts';
import { securedApp, type AppEnv } from './app.ts';
import { mountStatic } from './static.ts';

export const SetupBody = z
  .object({
    /** 公司目录（绝对路径），不填用默认值 */
    dir: z.string().refine((p) => path.isAbsolute(p), '必须是绝对路径').optional(),
    name: z.string().trim().min(1).max(100),
    mission: z.string().trim().min(1).max(500),
    chief: z
      .object({
        name: z.string().trim().min(1).max(100).default('总控'),
        adapter: z.string().min(1).max(50),
        model: z.string().trim().min(1).max(100).optional(),
      })
      .strict(),
  })
  .strict();
export type SetupInput = z.infer<typeof SetupBody>;

/** 能当总控 = 已安装、已登录、能动态注入 MCP（公司 MCP 是总控唯一的写通道），且 XKeel 侧不缺件 */
export function chiefEligible(t: DetectedTool): boolean {
  return t.probe.installed && t.probe.loggedIn && t.probe.capabilities.mcp && !t.unusable;
}

/** 安装 / 登录提示：只给命令，由老板自己去终端执行，XKeel 不经手凭据 */
const HINTS: Record<string, { install: string; login: string }> = {
  madao: { install: '安装华为云码道（CodeArts Agent CLI），或设 XKEEL_MADAO_BIN 指定路径', login: 'codearts（登录华为云账号或配置 ModelArts API Key）' },
  codebuddy: { install: 'npm install -g @tencent-ai/codebuddy-code', login: 'codebuddy（首次运行按提示登录腾讯账号，与 WorkBuddy 同源）' },
  qoder: { install: '安装阿里 Qoder CLI（qodercli）并加入 PATH', login: 'qodercli（首次运行按提示登录阿里账号）' },
  qwen: { install: 'npm install -g @qwen-code/qwen-code', login: 'qwen（或配置 DASHSCOPE_API_KEY / 华为云 ModelArts 兼容端点）' },
  kimi: { install: 'uv tool install kimi-cli（或按 Moonshot 官方指引安装 kimi）', login: 'kimi（或配置 KIMI_API_KEY / MOONSHOT_API_KEY）' },
  claude: { install: 'npm install -g @anthropic-ai/claude-code', login: 'claude（首次运行按提示登录）' },
  agy: { install: '安装 Antigravity 后在设置中启用命令行工具 agy', login: 'agy（首次运行按提示登录）' },
  codex: { install: 'npm install -g @openai/codex', login: 'codex login（或在 ~/.codex/config.toml 配置自定义上游渠道）' },
};

const TOOL_META: Record<string, { label: string; vendor: string; region: 'domestic' | 'global'; protocol: string }> = {
  madao: { label: '华为云 码道 CLI', vendor: '华为云', region: 'domestic', protocol: 'ACP' },
  codebuddy: { label: '腾讯 CodeBuddy (WorkBuddy CLI)', vendor: '腾讯云', region: 'domestic', protocol: 'ACP' },
  qoder: { label: '阿里 Qoder CLI', vendor: '阿里巴巴', region: 'domestic', protocol: 'ACP' },
  qwen: { label: '通义 Qwen Code', vendor: '阿里云通义', region: 'domestic', protocol: 'ACP' },
  kimi: { label: '月之暗面 Kimi CLI', vendor: '月之暗面', region: 'domestic', protocol: 'ACP' },
  claude: { label: 'Claude Code', vendor: 'Anthropic', region: 'global', protocol: 'CLI+Hook' },
  agy: { label: 'Antigravity', vendor: 'Google', region: 'global', protocol: 'ACP' },
  codex: { label: 'Codex CLI', vendor: 'OpenAI', region: 'global', protocol: 'AppServer' },
};

export function createSetupApp(deps: {
  port: number;
  sessions: Sessions;
  defaultDir: string;
  tools: readonly DetectedTool[];
  onCreate: (input: SetupInput & { dir: string }) => Promise<void>;
  webDir?: string | null;
}): Hono<AppEnv> {
  const { app, need } = securedApp(deps.port, deps.sessions);
  app.get('/api/setup', need('cli_or_boss'), (c) =>
    c.json({
      mode: 'setup',
      defaultDir: deps.defaultDir,
      companyDir: deps.defaultDir,
      port: deps.port,
      tools: deps.tools.map((t) => ({
        key: t.key,
        installed: t.probe.installed,
        loggedIn: t.probe.loggedIn,
        version: t.probe.version,
        canBeChief: chiefEligible(t),
        ...(TOOL_META[t.key] ?? {}),
        ...(HINTS[t.key] ? { hint: HINTS[t.key] } : {}),
      })),
    }),
  );
  let creating = false;
  app.post('/api/setup', need('boss'), async (c) => {
    const body = SetupBody.parse(await c.req.json());
    const tool = deps.tools.find((t) => t.key === body.chief.adapter);
    if (!tool || !chiefEligible(tool)) throw new CommandInvalidError(`「${body.chief.adapter}」不能担任总控（需要已安装、已登录且支持 MCP）`);
    if (creating) return c.json({ error: 'conflict', message: '正在创建公司' }, 409);
    creating = true;
    try {
      await deps.onCreate({ ...body, dir: body.dir ?? deps.defaultDir });
    } catch (e) {
      if (e instanceof CommandInvalidError) throw e;
      throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
    } finally {
      creating = false;
    }
    return c.json({ ok: true }, 201);
  });
  app.all('/api/*', need('read'), (c) => c.json({ error: 'setup_required', message: '还没有公司，请先完成创建向导' }, 409));
  app.all('/mcp', (c) => c.json({ error: 'setup_required' }, 409));
  mountStatic(app, deps.webDir ?? null);
  return app;
}
