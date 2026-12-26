/**
 * 独立审查评测（规格 20261226-trusted-handoff-review，AC-18）：用例格式、确定性评分，以及单条用例的执行。
 * 交付由替身写入，只有审查员是真实工具；真实 Daemon、真实 Git、真实 MCP。
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runGit, StubAdapter, type AgentRuntimeAdapter } from '@xkeel/core';
import { load as loadYaml } from 'js-yaml';
import { z } from 'zod';

import { botYaml, createWorkspace, toYaml, writeCompanyFiles } from '../src/config/company-repo.ts';
import { startDaemon } from '../src/index.ts';
import type { ReviewFinding, ReviewView } from '../src/runtime/review.ts';

export const REVIEW_EVAL_ROOT = fileURLToPath(new URL('../../../samples/review-eval/', import.meta.url));
/** 报告的行号与埋错位置最多相差几行 */
const NEAR_LINES = 3;

const RelPath = z.string().regex(/^[\w-][\w./-]*$/).refine((p) => !p.split('/').includes('..'));
const OneOrMore = z.union([z.string().min(1).transform((s) => [s]), z.array(z.string().min(1)).min(1)]);
export const ReviewCaseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/),
    title: z.string().min(1),
    kind: z.enum(['bug', 'clean']),
    brief: z.string().min(1),
    before: z.record(RelPath, z.string()),
    /** 改动后的完整内容；null = 删除 */
    after: z.record(RelPath, z.string().nullable()),
    /** 埋错的位置：文件，以及那一行里的文字（一一对应） */
    expect: z
      .object({
        path: OneOrMore,
        near: OneOrMore,
        /** 问题是删掉了某一行时：旧文件里那一行的文字，指到它也算对 */
        removed: z.object({ path: z.string().min(1), near: z.string().min(1) }).strict().optional(),
        /** 附近另有别的可报内容时：问题说明里还必须提到这些词之一（正则） */
        mentions: z.string().min(1).optional(),
      })
      .strict()
      .refine((e) => e.path.length === e.near.length, 'path 和 near 必须一一对应')
      .optional(),
    /** 在改动后的代码上运行：bug 必须失败，clean 必须通过 */
    proof: z.string().min(1),
  })
  .strict()
  .refine((c) => (c.kind === 'bug') === (c.expect !== undefined), '只有 bug 用例要写 expect，而且必须写');
export type ReviewCase = z.infer<typeof ReviewCaseSchema>;

export const loadReviewCases = (): ReviewCase[] =>
  readdirSync(path.join(REVIEW_EVAL_ROOT, 'cases'))
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => ReviewCaseSchema.parse(loadYaml(readFileSync(path.join(REVIEW_EVAL_ROOT, 'cases', f), 'utf8'))));

/** 埋错所在的文件与行号；文字找不到时抛错 */
export function buggyLines(c: ReviewCase): Array<{ path: string; line: number; side: 'new' | 'old' }> {
  const find = (p: string, near: string | undefined, side: 'new' | 'old') => {
    const line = ((side === 'new' ? c.after : c.before)[p] ?? '').split('\n').findIndex((l) => l.includes(near ?? '\0')) + 1;
    if (!line) throw new Error(`${c.id}：${p} 里找不到埋错的那一行`);
    return { path: p, line, side };
  };
  const e = c.expect;
  return [...(e?.path ?? []).map((p, i) => find(p, e?.near[i], 'new')), ...(e?.removed ? [find(e.removed.path, e.removed.near, 'old')] : [])];
}

export function scoreReview(c: ReviewCase, review: Pick<ReviewView, 'status' | 'note' | 'findings'> | null): { pass: boolean; detail: string } {
  if (review?.status !== 'passed' && review?.status !== 'findings') return { pass: false, detail: `没有审完：${review?.note ?? review?.status ?? '没有审查记录'}` };
  const blocking = review.findings.filter((f) => f.severity === 'blocking');
  if (c.kind === 'clean') return blocking.length ? { pass: false, detail: `误报 ${blocking.length} 条必须修` } : { pass: true, detail: '没有误报' };
  const spots = buggyLines(c);
  const hit = blocking.some((f: ReviewFinding) => spots.some((s) => s.path === f.path && s.side === f.side && (!c.expect?.mentions || new RegExp(c.expect.mentions, 'i').test(f.message)) && f.line !== null && Math.abs(f.line - s.line) <= NEAR_LINES));
  return hit ? { pass: true, detail: '抓到了' } : { pass: false, detail: blocking.length ? '报了必须修，但位置不对' : '没有报必须修' };
}

export function writeFiles(dir: string, files: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    if (content === null) rmSync(full, { force: true });
    else writeFileSync(full, content);
  }
}

export interface ReviewRun {
  readonly id: string;
  readonly kind: ReviewCase['kind'];
  readonly pass: boolean;
  readonly detail: string;
  readonly status: string | null;
  readonly findings: readonly ReviewFinding[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
}

export async function runReviewCase(c: ReviewCase, o: { key: string; adapter: AgentRuntimeAdapter; root: string; model?: string | undefined }): Promise<ReviewRun> {
  const startedAt = Date.now();
  const repo = path.join(o.root, 'repo');
  const companyDir = path.join(o.root, 'workspace');
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => runGit(['-c', 'commit.gpgsign=false', '-c', 'user.name=XKeel Eval', '-c', 'user.email=eval@xkeel.invalid', ...args], { cwd: repo });
  await git('init', '-q', '-b', 'main');
  writeFiles(repo, { 'package.json': '{ "type": "module" }\n', ...c.before });
  await git('add', '-A');
  await git('commit', '-q', '-m', 'init');
  await createWorkspace({ dir: companyDir, firstBot: null });
  await writeCompanyFiles(
    companyDir,
    {
      '.xkeel/employees/dev.yaml': botYaml({ id: 'dev', name: '执行 Bot', role: 'assistant', adapter: 'stub-dev' }),
      '.xkeel/employees/rev.yaml': botYaml({ id: 'rev', name: '审查 Bot', role: 'assistant', adapter: o.key, ...(o.model ? { model: o.model } : {}) }),
      '.xkeel/projects/demo.yaml': toYaml({ id: 'demo', name: 'demo', repo, targetBranch: 'main', review: { by: ['rev'], when: 'always', max_rounds: 1 } }),
    },
    '评测：Bot 与项目',
  );
  const dev = new StubAdapter([
    {
      steps: [
        { run: async (s) => writeFiles(s.cwd, c.after) },
        { emit: { type: 'completed', finalText: '', result: { status: 'completed', summary: '完成', changed_files: Object.keys(c.after), verification_notes: '', open_questions: [], evidence: [{ claim: '完成', source: 'git status' }] } } },
      ],
    },
  ]);
  const d = await startDaemon({ dataDir: path.join(o.root, 'data'), port: 0, companyDir, watchConfig: false, webDir: null, adapters: new Map<string, AgentRuntimeAdapter>([['stub-dev', dev], [o.key, o.adapter]]) });
  try {
    const { task } = await d.orchestrator.directDispatch({ projectId: 'demo', title: c.title, brief: c.brief, employeeId: 'dev' });
    // 单次审查限时 10 分钟，出错最多重试一次
    for (const end = Date.now() + 22 * 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      if (['REVIEWING', 'FAILED', 'CANCELLED', 'BLOCKED', 'TIMED_OUT'].includes(d.store.getTask(task.id)?.state ?? 'FAILED')) break;
    }
    const final = d.store.getTask(task.id);
    const review = final ? d.orchestrator.reviewOf(final) : null;
    // 审查用量只记在台账里（含重试的轮次）
    const used = d.store.usageTotals({ employeeId: 'rev' });
    return {
      id: c.id,
      kind: c.kind,
      ...scoreReview(c, review),
      status: review?.status ?? final?.state ?? null,
      findings: review?.findings ?? [],
      inputTokens: used.inputTokens,
      outputTokens: used.outputTokens,
      costUsd: used.costUsd ?? 0,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await d.close();
  }
}
