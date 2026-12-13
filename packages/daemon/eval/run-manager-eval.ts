/**
 * 主管评测运行器（第 6 批设计 §4；会消耗真实额度，默认不跑、不进 npm test）：
 *   MINKGO_EVAL=claude,codex node packages/daemon/eval/run-manager-eval.ts
 *
 * 每条用例：用向导同一套代码建公司（总控担任主管）→ 按用例写花名册与项目 → 真实 Daemon + 真实主管轮次 →
 * 计划停在 Plan Gate（PLAN_PENDING）或问老板（AWAITING_BOSS）即止，员工不执行 → 确定性评分（eval/score.ts）。
 * 结果写入 samples/manager-eval/results/<日期>-<适配器>.json，并在 docs/20261202-主管评测记录.md 末尾追加一行。
 *
 * 环境变量：
 *   MINKGO_EVAL            要评测的适配器（逗号分隔）
 *   MINKGO_EVAL_CASES      只跑这些用例 id（逗号分隔，默认全部）
 *   MINKGO_EVAL_BUDGET_USD 折算金额上限（默认 2；Claude 有金额）
 *   MINKGO_EVAL_MAX_TOKENS 输入 + 输出 Token 上限（默认 200 万；Codex / agy 只有 Token）
 *   MINKGO_EVAL_NOTE       写进评测记录的备注（如“改主管 Prompt 前”）
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { dump, load as loadYaml } from 'js-yaml';

import { detectAdapters, type ManagedAdapter } from '../src/adapters/registry.ts';
import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon } from '../src/index.ts';
import { EvalCaseSchema, scoreCase, type EvalCase, type Observed } from './score.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CASES_DIR = path.join(ROOT, 'samples/manager-eval/cases');
const RESULTS_DIR = path.join(ROOT, 'samples/manager-eval/results');
const RECORD = path.join(ROOT, 'docs/20261202-主管评测记录.md');

const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const adaptersToRun = list(process.env.MINKGO_EVAL);
const onlyCases = list(process.env.MINKGO_EVAL_CASES);
const budgetUsd = Number(process.env.MINKGO_EVAL_BUDGET_USD ?? 2);
const maxTokens = Number(process.env.MINKGO_EVAL_MAX_TOKENS ?? 2_000_000);
const note = process.env.MINKGO_EVAL_NOTE ?? '';
const SETTLED = ['PLAN_PENDING', 'AWAITING_BOSS', 'EXECUTING', 'READY_FOR_BOSS', 'MERGED', 'CANCELLED', 'FAILED'];

if (!adaptersToRun.length) {
  console.error('用法：MINKGO_EVAL=claude,codex node packages/daemon/eval/run-manager-eval.ts（会消耗真实额度）');
  process.exit(2);
}

const cases: EvalCase[] = readdirSync(CASES_DIR)
  .filter((f) => f.endsWith('.yaml'))
  .sort()
  .map((f) => EvalCaseSchema.parse(loadYaml(readFileSync(path.join(CASES_DIR, f), 'utf8'))))
  .filter((c) => !onlyCases.length || onlyCases.includes(c.id));

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=MinkGo Eval', '-c', 'user.email=eval@minkgo.invalid', ...args], { cwd, stdio: 'ignore' });
}

interface CaseRun {
  readonly id: string;
  readonly title: string;
  readonly score: number;
  readonly failures: readonly string[];
  readonly state: string;
  readonly tasks: ReadonlyArray<{ title: string; brief: string; employee: string | null; role: string | null; dependsOn: string[] }>;
  readonly question: string | null;
  readonly deniedTools: readonly string[];
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly error?: string;
  /** 主管轮次异常（轮次失败 / 适配器不可用 / 超时 / 未调用任何原语），便于区分“主管能力差”和“没跑起来” */
  readonly managerIssues?: readonly string[];
}

async function runCase(key: string, adapter: ManagedAdapter, c: EvalCase, root: string): Promise<CaseRun> {
  const t0 = Date.now();
  const dir = path.join(root, 'cases', c.id);
  const companyDir = path.join(dir, 'company');
  const repo = path.join(dir, 'repo');

  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries(c.repo_files)) {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    writeFileSync(path.join(repo, rel), content);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');

  await createCompany({ dir: companyDir, name: '评测公司', mission: '评测主管的拆解能力', chief: { name: '总控', adapter: key } });
  const files: Record<string, string> = {
    '.minkgo/projects/demo.yaml': dump({ id: 'demo', name: c.title, repo, targetBranch: 'main' }),
  };
  for (const e of c.roster) {
    files[`.minkgo/employees/${e.id}.yaml`] = dump({ id: e.id, name: `员工 ${e.id}`, role: e.role, adapter: key, capability_tags: e.capability_tags });
  }
  for (const [name, content] of Object.entries(c.knowledge)) files[`knowledge/${name}`] = content;
  for (const [id, content] of Object.entries(c.memory)) files[`memory/${id}.md`] = content;
  if (c.charter_append) files['.minkgo/charter.md'] = `${readFileSync(path.join(companyDir, '.minkgo', 'charter.md'), 'utf8').trimEnd()}\n\n${c.charter_append.trim()}\n`;
  await writeCompanyFiles(companyDir, files, '评测：花名册与项目');

  const d = await startDaemon({
    dataDir: path.join(root, 'data', c.id),
    port: 0,
    companyDir,
    watchConfig: false,
    adapters: new Map([[key, adapter]]),
    limits: { managerDebounceMs: 10, maxManagerWakes: 3 },
  });
  try {
    const base = `http://127.0.0.1:${d.port}`;
    const cookie = ((await fetch(d.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] as string;
    const post = async (p: string, body: unknown): Promise<any> =>
      (await fetch(base + p, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    const get = async (p: string): Promise<any> => (await fetch(base + p, { headers: { cookie } })).json();

    const planId = (await post('/api/plans', { projectId: 'demo', title: c.title, goal: c.goal })).plan.id as string;
    await post(`/api/plans/${planId}/events`, { type: 'BOSS_REQUEST' });
    const deadline = Date.now() + 10 * 60_000;
    let detail: any;
    for (;;) {
      detail = await get(`/api/plans/${planId}`);
      if (SETTLED.includes(detail.plan.state)) break;
      if (Date.now() > deadline) throw new Error(`等待主管超时，当前 ${detail.plan.state}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    await d.orchestrator.idle(120_000);
    detail = await get(`/api/plans/${planId}`);

    const snap = d.config.snapshot;
    const roster: Record<string, string> = Object.fromEntries([...snap.employees.values()].map((e) => [e.id, e.role]));
    const events = d.store.listEvents(0, 100_000);
    const usage = events.filter((e) => e.type === 'agent.usage').map((e) => e.payload as { inputTokens: number; outputTokens: number; costUsd?: number });
    const deniedTools = events
      .filter((e) => e.type === 'plan.manager_tool_denied')
      .map((e) => {
        const p = e.payload as { toolName?: unknown; command?: unknown };
        return typeof p.command === 'string' ? `${String(p.toolName)}(${p.command})` : String(p.toolName);
      });
    const managerIssues = events
      .filter((e) => e.entityType === 'plan')
      .flatMap((e) => {
        const p = e.payload as { ok?: boolean; error?: unknown; reason?: unknown };
        if (e.type === 'plan.manager_turn_ended' && p.ok === false) return [`轮次失败：${String(p.error)}`];
        if (e.type === 'plan.manager_unavailable') return [`主管不可用：${String(p.reason)}`];
        if (e.type === 'plan.manager_timeout') return ['主管轮次超时'];
        if (e.type === 'plan.manager_no_action') return ['主管本轮未调用任何控制原语'];
        return [];
      });
    const tasks = detail.tasks as Array<{ id: string; title: string; brief: string; employeeId: string | null; dependsOn: string[] }>;
    const observed: Observed = {
      state: detail.plan.state,
      tasks: tasks.map((t) => ({ id: t.id, title: t.title, brief: t.brief, employeeId: t.employeeId, dependsOn: t.dependsOn })),
      roster,
      question: detail.plan.bossQuestion?.question ?? null,
      deniedTools,
    };
    const s = scoreCase(c, observed);
    const titleOf = new Map(tasks.map((t) => [t.id, t.title]));
    return {
      id: c.id,
      title: c.title,
      score: s.score,
      failures: s.failures,
      state: observed.state,
      tasks: tasks.map((t) => ({ title: t.title, brief: t.brief.slice(0, 4000), employee: t.employeeId, role: t.employeeId ? (roster[t.employeeId] ?? null) : null, dependsOn: t.dependsOn.map((x) => titleOf.get(x) ?? x) })),
      question: observed.question,
      deniedTools,
      turns: events.filter((e) => e.type === 'plan.manager_turn_started').length,
      inputTokens: usage.reduce((a, u) => a + u.inputTokens, 0),
      outputTokens: usage.reduce((a, u) => a + u.outputTokens, 0),
      costUsd: usage.reduce((a, u) => a + (u.costUsd ?? 0), 0),
      durationMs: Date.now() - t0,
      ...(managerIssues.length ? { managerIssues } : {}),
    };
  } finally {
    await d.close();
  }
}

function resultFile(adapter: string): string {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  let f = path.join(RESULTS_DIR, `${day}-${adapter}.json`);
  for (let n = 2; existsSync(f); n++) f = path.join(RESULTS_DIR, `${day}-${adapter}-${n}.json`);
  return f;
}

const root = mkdtempSync(path.join(tmpdir(), 'minkgo-eval-'));
let spentUsd = 0;
let spentTokens = 0;
try {
  for (const key of adaptersToRun) {
    const { adapters, tools } = await detectAdapters({ approvalWaitMs: 60_000, only: [key], osSandbox: { protectDirs: [path.join(root, 'data')] } });
    const adapter = adapters.get(key);
    if (!adapter) {
      console.error(`[eval] ${key} 不可用：${JSON.stringify(tools)}`);
      continue;
    }
    const version = tools.find((t) => t.key === key)?.probe.version ?? null;
    const runs: CaseRun[] = [];
    try {
      for (const c of cases) {
        if (spentUsd > budgetUsd || spentTokens > maxTokens) {
          console.error(`[eval] 已达上限（$${spentUsd.toFixed(2)} / ${spentTokens} Token），跳过其余用例`);
          break;
        }
        let r: CaseRun;
        try {
          r = await runCase(key, adapter, c, path.join(root, key));
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          r = { id: c.id, title: c.title, score: 0, failures: [`运行失败：${msg}`], state: 'ERROR', tasks: [], question: null, deniedTools: [], turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, error: msg };
        }
        spentUsd += r.costUsd;
        spentTokens += r.inputTokens + r.outputTokens;
        runs.push(r);
        console.log(`[eval:${key}] ${r.id} ${r.score} 分（${r.state}，${r.tasks.length} 个任务，${r.turns} 轮，${r.inputTokens}/${r.outputTokens} Token，$${r.costUsd.toFixed(3)}）`);
        for (const f of r.failures) console.log(`    ✗ ${f}`);
        for (const m of r.managerIssues ?? []) console.log(`    ! ${m}`);
      }
    } finally {
      await adapter.close();
    }
    if (!runs.length) continue;

    const avg = Math.round(runs.reduce((a, r) => a + r.score, 0) / runs.length);
    const sum = (f: (r: CaseRun) => number) => runs.reduce((a, r) => a + f(r), 0);
    const file = resultFile(key);
    mkdirSync(RESULTS_DIR, { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ date: new Date().toISOString(), adapter: key, version, note, averageScore: avg, cases: runs }, null, 2)}\n`,
    );
    const row =
      `| ${new Date().toISOString().slice(0, 10)} | ${key} ${version ?? ''} | ${runs.length} | **${avg}** | ` +
      `${runs.map((r) => `${r.id} ${r.score}`).join('；')} | ${sum((r) => r.turns)} | ${sum((r) => r.inputTokens)} / ${sum((r) => r.outputTokens)} | ` +
      `${sum((r) => r.costUsd) > 0 ? `$${sum((r) => r.costUsd).toFixed(2)}` : '—（不提供金额）'} | \`${path.relative(ROOT, file)}\` | ${note || '—'} |\n`;
    if (existsSync(RECORD)) appendFileSync(RECORD, row);
    console.log(`[eval:${key}] 平均 ${avg} 分；结果 ${path.relative(ROOT, file)}`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
