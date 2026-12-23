/**
 * 普通 Bot 对话评测运行器（会消耗真实额度，不进 npm test）：
 *   XKEEL_BOT_EVAL=claude node packages/daemon/eval/run-bot-chat-eval.ts
 *
 * 每条用例：新建没有协调 Agent 的工作区 → 真实 Daemon + 真实工具对话 → 记录回复、任务卡和仓库状态 →
 * 确定性评分（bot-chat-score.ts）。不点「开始」，所以不会执行任何任务。
 *
 * 环境变量：
 *   XKEEL_BOT_EVAL            要评测的工具（逗号分隔）
 *   XKEEL_BOT_EVAL_CASES      只跑这些用例 id（逗号分隔，默认全部）
 *   XKEEL_BOT_EVAL_MODEL      指定模型（默认用工具自己的默认模型）
 *   XKEEL_BOT_EVAL_BUDGET_USD 折算金额上限（默认 2；超过后跳过其余用例）
 *   XKEEL_BOT_EVAL_MAX_TOKENS 输入 + 输出 Token 上限（默认 100 万；给不提供金额的工具用）
 *   XKEEL_BOT_EVAL_NOTE       写进结果的备注（如“改提示词前”）
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { load as loadYaml } from 'js-yaml';

import { detectAdapters, type ManagedAdapter } from '../src/adapters/registry.ts';
import { botYaml, createWorkspace, toYaml, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon } from '../src/index.ts';
import { BotChatCaseSchema, scoreBotChat, type BotChatCase, type BotChatObserved, type BotChatScore } from './bot-chat-score.ts';

const ROOT = fileURLToPath(new URL('../../../samples/bot-chat-eval/', import.meta.url));
const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const env = process.env;
const tools = list(env.XKEEL_BOT_EVAL);
const only = list(env.XKEEL_BOT_EVAL_CASES);
const model = env.XKEEL_BOT_EVAL_MODEL?.trim();
const budgetUsd = Number(env.XKEEL_BOT_EVAL_BUDGET_USD ?? 2);
const maxTokens = Number(env.XKEEL_BOT_EVAL_MAX_TOKENS ?? 1_000_000);

if (!tools.length) {
  console.error('用法：XKEEL_BOT_EVAL=claude node packages/daemon/eval/run-bot-chat-eval.ts（会消耗真实额度）');
  process.exit(2);
}
const cases = readdirSync(path.join(ROOT, 'cases'))
  .filter((f) => f.endsWith('.yaml'))
  .sort()
  .map((f) => BotChatCaseSchema.parse(loadYaml(readFileSync(path.join(ROOT, 'cases', f), 'utf8'))))
  .filter((c) => !only.length || only.includes(c.id));

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=XKeel Eval', '-c', 'user.email=eval@xkeel.invalid', ...args], { cwd, encoding: 'utf8' }).trim();

interface CaseRun extends BotChatObserved, BotChatScore {
  readonly id: string;
  readonly category: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
}

async function runCase(key: string, adapter: ManagedAdapter, c: BotChatCase, root: string): Promise<CaseRun> {
  const startedAt = Date.now();
  const dir = path.join(root, c.id);
  const companyDir = path.join(dir, 'workspace');
  const repo = path.join(dir, 'repo');
  await createWorkspace({ dir: companyDir, firstBot: null });
  const files: Record<string, string> = { '.xkeel/employees/bot.yaml': botYaml({ id: 'bot', name: 'Bot', role: 'assistant', adapter: key, ...(model ? { model } : {}) }) };
  if (c.repo_files) {
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    for (const [rel, content] of Object.entries(c.repo_files)) {
      mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      writeFileSync(path.join(repo, rel), content);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    files['.xkeel/projects/demo.yaml'] = toYaml({ id: 'demo', name: 'demo', repo, targetBranch: 'main' });
  }
  await writeCompanyFiles(companyDir, files, '评测：Bot 与项目');

  const d = await startDaemon({ dataDir: path.join(root, 'data', c.id), port: 0, companyDir, watchConfig: false, webDir: null, adapters: new Map([[key, adapter]]) });
  try {
    const thread = d.chief.createThread('bot', { title: '评测', projectId: c.repo_files ? 'demo' : null });
    for (const text of c.messages) {
      d.chief.sendToThread(thread.id, text);
      await d.chief.idle(10 * 60_000);
    }
    const last = d.store.listThreadMessages(thread.id).at(-1);
    const draft = d.store.listThreadTaskDrafts(thread.id).at(-1) ?? null;
    const observed: BotChatObserved = {
      turnOk: last?.role === 'employee',
      reply: last?.content ?? '',
      draft: draft ? { title: draft.title, brief: draft.brief } : null,
      repoChanged: Boolean(c.repo_files) && (git(repo, 'status', '--porcelain') !== '' || git(repo, 'rev-list', '--count', '--all') !== '1'),
    };
    const usage = d.store.listEvents(0, 100_000).filter((e) => e.type === 'agent.usage').map((e) => e.payload as { inputTokens: number; outputTokens: number; costUsd?: number });
    const sum = (f: (u: (typeof usage)[number]) => number): number => usage.reduce((a, u) => a + f(u), 0);
    return {
      id: c.id,
      category: c.category,
      ...scoreBotChat(c, observed),
      ...observed,
      inputTokens: sum((u) => u.inputTokens),
      outputTokens: sum((u) => u.outputTokens),
      costUsd: sum((u) => u.costUsd ?? 0),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await d.close();
  }
}

function resultFile(key: string): string {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  for (let n = 1; ; n++) {
    const f = path.join(ROOT, 'results', `${day}-${key}${n === 1 ? '' : `-${n}`}.json`);
    if (!existsSync(f)) return f;
  }
}

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-bot-eval-'));
let failed = false;
try {
  for (const key of tools) {
    const found = await detectAdapters({ approvalWaitMs: 60_000, only: [key], osSandbox: { protectDirs: [path.join(root, key, 'data')] } });
    const adapter = found.adapters.get(key);
    if (!adapter) {
      console.error(`[bot-eval] ${key} 不可用：${JSON.stringify(found.tools)}`);
      failed = true;
      continue;
    }
    const runs: CaseRun[] = [];
    const total = (f: (r: CaseRun) => number): number => runs.reduce((a, r) => a + f(r), 0);
    try {
      for (const c of cases) {
        if (total((r) => r.costUsd) > budgetUsd || total((r) => r.inputTokens + r.outputTokens) > maxTokens) {
          console.error('[bot-eval] 已达上限，跳过其余用例');
          failed = true;
          break;
        }
        const r = await runCase(key, adapter, c, path.join(root, key));
        runs.push(r);
        console.log(`[bot-eval:${key}] ${r.pass ? '✔' : '✖'} ${r.id}（${r.category}，${r.inputTokens}/${r.outputTokens} Token，$${r.costUsd.toFixed(3)}，${Math.round(r.durationMs / 1000)} 秒）`);
        for (const x of r.rules.filter((x) => !x.pass)) console.log(`    ${x.rule}：${x.detail}`);
      }
    } finally {
      await adapter.close();
    }
    if (!runs.length) continue;
    const file = resultFile(key);
    mkdirSync(path.dirname(file), { recursive: true });
    const passed = runs.filter((r) => r.pass).length;
    const version = found.tools.find((t) => t.key === key)?.probe.version ?? null;
    writeFileSync(file, `${JSON.stringify({ date: new Date().toISOString(), adapter: key, version, model: model ?? null, note: env.XKEEL_BOT_EVAL_NOTE ?? '', passed, total: runs.length, cases: runs }, null, 2)}\n`);
    console.log(`[bot-eval:${key}] 通过 ${passed}/${runs.length}，共 $${total((r) => r.costUsd).toFixed(3)}、${total((r) => r.inputTokens + r.outputTokens)} Token；结果 ${file}`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
