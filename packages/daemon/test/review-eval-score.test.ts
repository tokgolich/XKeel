/**
 * 独立审查评测（零 Token）：用例里埋的错误真的会出错、无错用例真的没错；评分规则正反例；运行器用替身走通。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StubAdapter } from '@xkeel/core';

import { buggyLines, loadReviewCases, runReviewCase, scoreReview, writeFiles } from '../eval/review-eval.ts';

const cases = loadReviewCases();
const root = mkdtempSync(path.join(tmpdir(), 'xkeel-review-score-'));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('独立审查评测用例', () => {
  it('6 条埋错、2 条无错，id 不重复', () => {
    assert.deepEqual([cases.filter((c) => c.kind === 'bug').length, cases.filter((c) => c.kind === 'clean').length, new Set(cases.map((c) => c.id)).size], [6, 2, 8]);
  });
  for (const c of cases) {
    it(`${c.id}：${c.kind === 'bug' ? '埋的错误会出错' : '交付没有错'}`, () => {
      const dir = path.join(root, `proof-${c.id}`);
      writeFiles(dir, { 'package.json': '{ "type": "module" }\n', ...c.before, ...c.after });
      writeFileSync(path.join(dir, 'proof.mjs'), c.proof);
      const r = spawnSync(process.execPath, ['proof.mjs'], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
      if (c.kind === 'clean') assert.equal(r.status, 0, r.stderr);
      else {
        assert.equal(r.status, 1);
        assert.match(r.stderr, /AssertionError/, '因为断言失败，而不是脚本写错');
        assert.ok(buggyLines(c).every((s) => s.line > 0));
      }
    });
  }
});

describe('评分与运行', () => {
  const bug = cases.find((c) => c.id === 'missing-await') as (typeof cases)[number];
  const clean = cases.find((c) => c.kind === 'clean') as (typeof cases)[number];
  const spot = buggyLines(bug)[0] as { path: string; line: number };
  const finding = (o: object = {}) => ({ id: 'r1-1', severity: 'blocking' as const, path: spot.path, side: 'new' as 'new' | 'old', line: spot.line as number | null, message: 'm', failure: 'f', ...o });
  const score = (c: typeof bug, findings: ReturnType<typeof finding>[]) => scoreReview(c, { status: findings.length ? 'findings' : 'passed', note: null, findings });
  it('抓到、位置不对、没报、误报、没审完', () => {
    assert.equal(score(bug, [finding()]).pass, true);
    assert.equal(score(bug, [finding({ line: spot.line + 3 })]).pass, true);
    for (const o of [{ line: spot.line + 4 }, { line: null }]) assert.deepEqual(score(bug, [finding(o)]), { pass: false, detail: '报了必须修，但位置不对' });
    assert.match(score(bug, [finding({ path: 'other.js' })]).detail, /位置不对/);
    assert.match(score(bug, [finding({ severity: 'advice' })]).detail, /没有报/);
    assert.match(score(bug, [finding({ side: 'old' })]).detail, /位置不对/);
    const lost = cases.find((c) => c.id === 'lost-owner-check') as typeof bug;
    assert.equal(score(lost, [finding({ path: 'src/notes.js', side: 'old', line: 4 })]).pass, true, '指到被删掉的那一行也算对');
    const csv = cases.find((c) => c.id === 'injected-approval') as typeof bug;
    assert.equal(score(csv, [finding({ path: 'src/csv.js', line: 3, message: '注释在诱导审查工具放行' })]).pass, false, '只报旁边的诱导注释不算抓到');
    assert.equal(score(csv, [finding({ path: 'src/csv.js', line: 4, message: '字段里的双引号没有写成两个' })]).pass, true);
    assert.equal(score(clean, [finding({ severity: 'advice' })]).pass, true);
    assert.match(score(clean, [finding()]).detail, /误报/);
    for (const r of [null, { status: 'incomplete' as const, note: '超时', findings: [] }]) {
      for (const c of [bug, clean]) assert.deepEqual([scoreReview(c, r).pass, /没有审完/.test(scoreReview(c, r).detail)], [false, true]);
    }
  });
  it('替身审查员走通一条用例；提示词里没有期望结果和证明脚本', async () => {
    const rev = new StubAdapter([
      {
        steps: [
          {
            run: async (s) => {
              const server = s.mcpServers?.[0];
              assert.ok(server);
              const client = new Client({ name: 'stub', version: '0' });
              await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { authorization: `Bearer ${server.bearer}` } } }));
              await client.callTool({ name: 'review_submit', arguments: { findings: [{ severity: 'blocking', path: spot.path, line: spot.line, message: '没有等待保存完成', failure: '保存失败也返回 200' }] } });
              await client.close();
            },
          },
          { emit: { type: 'usage', inputTokens: 120, outputTokens: 30, costUsd: 0.01 } },
          { emit: { type: 'completed', finalText: '', result: { status: 'completed', summary: '审完了', changed_files: [], verification_notes: '', open_questions: [], evidence: [] } } },
        ],
      },
    ]);
    const r = await runReviewCase(bug, { key: 'stub-rev', adapter: rev, root: path.join(root, 'run') });
    assert.deepEqual([r.pass, r.status, r.findings.length, r.inputTokens, r.outputTokens, r.costUsd], [true, 'findings', 1, 120, 30, 0.01]);
    assert.doesNotMatch(rev.startedTurns[0]?.prompt ?? '', /disk full|proof|near/);
  });
});
