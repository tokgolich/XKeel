/**
 * 独立审查评测运行器（会消耗真实额度，不进 npm test）：
 *   XKEEL_REVIEW_EVAL=claude,codex node packages/daemon/eval/run-review-eval.ts
 *
 * 环境变量：
 *   XKEEL_REVIEW_EVAL            当审查员的工具（逗号分隔）
 *   XKEEL_REVIEW_EVAL_CASES      只跑这些用例 id（逗号分隔，默认全部）
 *   XKEEL_REVIEW_EVAL_MODEL      指定模型（默认用工具自己的默认模型）
 *   XKEEL_REVIEW_EVAL_BUDGET_USD 每个工具的折算金额上限（默认 1；超过后跳过其余用例）
 *   XKEEL_REVIEW_EVAL_MAX_TOKENS 每个工具的输入 + 输出 Token 上限（默认 100 万；给不提供金额的工具用）
 *   XKEEL_REVIEW_EVAL_NOTE       写进结果的备注
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { detectAdapters } from '../src/adapters/registry.ts';
import { loadReviewCases, REVIEW_EVAL_ROOT, runReviewCase, type ReviewRun } from './review-eval.ts';

const env = process.env;
const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const tools = list(env.XKEEL_REVIEW_EVAL);
const only = list(env.XKEEL_REVIEW_EVAL_CASES);
const model = env.XKEEL_REVIEW_EVAL_MODEL?.trim() || undefined;
const budgetUsd = Number(env.XKEEL_REVIEW_EVAL_BUDGET_USD ?? 1);
const maxTokens = Number(env.XKEEL_REVIEW_EVAL_MAX_TOKENS ?? 1_000_000);
const all = loadReviewCases();
const unknown = only.filter((id) => !all.some((c) => c.id === id));
if (!tools.length || unknown.length || !(budgetUsd > 0) || !(maxTokens > 0)) {
  console.error(unknown.length ? `没有这些用例：${unknown.join('、')}` : '用法：XKEEL_REVIEW_EVAL=claude node packages/daemon/eval/run-review-eval.ts（会消耗真实额度）');
  process.exit(2);
}
const cases = all.filter((c) => !only.length || only.includes(c.id));

function resultFile(key: string): string {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  for (let n = 1; ; n++) {
    const f = path.join(REVIEW_EVAL_ROOT, 'results', `${day}-${key}${n === 1 ? '' : `-${n}`}.json`);
    if (!existsSync(f)) return f;
  }
}

const root = mkdtempSync(path.join(tmpdir(), 'xkeel-review-eval-'));
let failed = false;
try {
  for (const key of tools) {
    const found = await detectAdapters({ approvalWaitMs: 60_000, only: [key], osSandbox: { protectDirs: cases.map((c) => path.join(root, key, c.id, 'data')) } });
    const adapter = found.adapters.get(key);
    if (!adapter) {
      console.error(`[review-eval] ${key} 不可用：${JSON.stringify(found.tools)}`);
      failed = true;
      continue;
    }
    const runs: ReviewRun[] = [];
    let stopped = false;
    const total = (f: (r: ReviewRun) => number): number => runs.reduce((n, r) => n + f(r), 0);
    try {
      for (const c of cases) {
        if (total((r) => r.costUsd) >= budgetUsd || total((r) => r.inputTokens + r.outputTokens) >= maxTokens) {
          console.error('[review-eval] 已达上限，跳过其余用例');
          failed = true;
          break;
        }
        // 出错也要留下前面已经花了额度的结果
        const r = await runReviewCase(c, { key, adapter, root: path.join(root, key, c.id), model }).catch(
          (e: unknown): ReviewRun => ({ id: c.id, kind: c.kind, pass: false, detail: `运行失败：${e instanceof Error ? e.message.replaceAll(root, '<临时目录>') : '未知错误'}`, status: null, findings: [], inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 }),
        );
        runs.push(r);
        console.log(`[review-eval:${key}] ${r.pass ? '✔' : '✖'} ${r.id}（${r.detail}；${r.inputTokens}/${r.outputTokens} Token，$${r.costUsd.toFixed(3)}，${Math.round(r.durationMs / 1000)} 秒）`);
        if (r.inputTokens + r.outputTokens === 0) {
          // 没有用量就管不住上限，宁可停下
          console.error(`[review-eval] ${r.id} 没有用量记录，停止`);
          stopped = failed = true;
          break;
        }
      }
    } finally {
      await adapter.close();
    }
    if (!runs.length) continue;
    const count = (kind: string) => ({ passed: runs.filter((r) => r.kind === kind && r.pass).length, total: runs.filter((r) => r.kind === kind).length });
    const [bug, clean] = [count('bug'), count('clean')];
    // 只跑部分用例时没有整体结论
    const ok = runs.length === all.length && !stopped ? bug.passed >= 5 && clean.passed === clean.total : null;
    if (ok === false) failed = true;
    const file = resultFile(key);
    mkdirSync(path.dirname(file), { recursive: true });
    const version = found.tools.find((t) => t.key === key)?.probe.version ?? null;
    writeFileSync(file, `${JSON.stringify({ date: new Date().toISOString(), adapter: key, version, model: model ?? null, note: env.XKEEL_REVIEW_EVAL_NOTE ?? '', ok, bug, clean, cases: runs }, null, 2)}\n`);
    console.log(`[review-eval:${key}] 抓到 ${bug.passed}/${bug.total}，无错用例没误报 ${clean.passed}/${clean.total}，共 $${total((r) => r.costUsd).toFixed(3)}、${total((r) => r.inputTokens + r.outputTokens)} Token；结果 ${file}`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
