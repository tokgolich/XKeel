/**
 * RiskPolicyEngine 回归：回放 `samples/fsm-golden/security/risk-policy.json`，
 * 并用 `bypass-cases.json` 如实记录意图层拦截的已知局限（RFC §6.4）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { RiskPolicyEngine, type RiskContext, type ToolCall } from '../src/risk/risk-policy.ts';

const SECURITY_DIR = path.resolve(import.meta.dirname, '../../../samples/fsm-golden/security');

const root = mkdtempSync(path.join(tmpdir(), 'minkgo-risk-'));
const HOME = path.join(root, 'home');
const CO = path.join(root, 'company');
const WT = path.join(root, 'worktrees', 'task-1');
mkdirSync(path.join(HOME, '.minkgo'), { recursive: true });
mkdirSync(path.join(CO, '.minkgo', 'projects'), { recursive: true });
mkdirSync(path.join(WT, 'src'), { recursive: true });
mkdirSync(path.join(root, 'outside'), { recursive: true });
// 符号链接逃逸：Worktree 内的 link-out 指向外部目录
symlinkSync(path.join(root, 'outside'), path.join(WT, 'link-out'));

after(() => rmSync(root, { recursive: true, force: true }));

function fill(s: string): string {
  return s
    .replaceAll('{HOME_FROM_WT}', path.relative(WT, HOME))
    .replaceAll('{WT}', WT)
    .replaceAll('{HOME}', HOME)
    .replaceAll('{CO}', CO);
}

interface RiskGolden {
  context: { auditedSensitiveFiles: string[] };
  cases: Array<{ call: ToolCall; decision: string; rule: string }>;
}

const golden = JSON.parse(readFileSync(path.join(SECURITY_DIR, 'risk-policy.json'), 'utf8')) as RiskGolden;
const ctx: RiskContext = { worktreeRoot: WT, homeDir: HOME, companyDir: CO, auditedSensitiveFiles: golden.context.auditedSensitiveFiles };
const engine = new RiskPolicyEngine();

describe('RiskPolicyEngine 三档规则（RFC §6.3）', () => {
  for (const c of golden.cases) {
    const call = JSON.parse(fill(JSON.stringify(c.call))) as ToolCall;
    const label = call.kind === 'bash' ? call.command : call.kind === 'file' ? `${call.tool} ${c.call.kind === 'file' ? c.call.path : ''}` : call.tool;
    it(`${c.decision} ← ${label}`, () => {
      const v = engine.evaluate(call, ctx);
      assert.equal(v.decision, c.decision, `判定档位（规则 ${v.ruleId}：${v.reason}）`);
      assert.equal(v.ruleId, c.rule);
    });
  }

  it('未分类工具一律转老板确认', () => {
    assert.equal(engine.evaluate({ kind: 'other', tool: 'WebFetch' }, ctx).decision, 'ASK_BOSS');
  });

  it('项目附加规则只能收紧，不能放宽', () => {
    const tightened = new RiskPolicyEngine([
      (call) => (call.kind === 'bash' && call.command.startsWith('npm test') ? { decision: 'ASK_BOSS', ruleId: 'project.ask_tests', reason: '项目要求' } : null),
      () => ({ decision: 'ALLOW', ruleId: 'project.try_loosen', reason: '试图放宽' }),
    ]);
    assert.equal(tightened.evaluate({ kind: 'bash', command: 'npm test' }, ctx).ruleId, 'project.ask_tests');
    assert.equal(tightened.evaluate({ kind: 'bash', command: 'git push' }, ctx).decision, 'HARD_DENY');
  });
});

describe('默认运行态目录：Worktree 位于 ~/.minkgo/worktrees/ 下', () => {
  const g = JSON.parse(readFileSync(path.join(SECURITY_DIR, 'risk-policy-default-datadir.json'), 'utf8')) as RiskGolden;
  const wt = path.join(HOME, '.minkgo', 'worktrees', 'task-1');
  mkdirSync(path.join(wt, 'src'), { recursive: true });
  mkdirSync(path.join(HOME, '.minkgo', 'worktrees', 'task-2', 'src'), { recursive: true });
  const c2: RiskContext = { worktreeRoot: wt, homeDir: HOME, companyDir: CO, auditedSensitiveFiles: g.context.auditedSensitiveFiles };
  const fill2 = (s: string): string => s.replaceAll('{WT}', wt).replaceAll('{HOME}', HOME).replaceAll('{CO}', CO);
  for (const c of g.cases) {
    const call = JSON.parse(fill2(JSON.stringify(c.call))) as ToolCall;
    const label = call.kind === 'bash' ? call.command : call.kind === 'file' ? `${call.tool} ${call.path}` : call.tool;
    it(`${c.decision} ← ${label}`, () => {
      const v = engine.evaluate(call, c2);
      assert.equal(v.decision, c.decision, `判定档位（规则 ${v.ruleId}：${v.reason}）`);
      assert.equal(v.ruleId, c.rule);
    });
  }
});

interface BypassCase {
  id: string;
  layer: 'os_sandbox' | 'safe_git';
  command: string;
  expectWithoutSandbox?: string;
}

describe('绕过类用例（RFC §6.4，意图层的已知局限）', () => {
  const bypass = (JSON.parse(readFileSync(path.join(SECURITY_DIR, 'bypass-cases.json'), 'utf8')) as { cases: BypassCase[] }).cases;

  for (const c of bypass.filter((b) => b.expectWithoutSandbox === 'intent_layer_misses')) {
    it(`${c.id}：意图层确实识别不了（如实记录，防止误以为已防住）`, () => {
      assert.equal(engine.evaluate({ kind: 'bash', command: c.command }, ctx).decision, 'ALLOW');
    });
  }

  // 这些手法的硬拦截断言见 sandbox.test.ts（OS 级沙箱）
});
