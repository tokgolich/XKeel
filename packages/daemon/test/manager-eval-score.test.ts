/**
 * 主管评测评分规则（零 Token）：每条规则都有正例和反例；samples/manager-eval/cases/ 下的用例都能通过 Schema 校验。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { load as loadYaml } from 'js-yaml';

import { EvalCaseSchema, scoreCase, type EvalCase, type Observed, type ObservedTask } from '../eval/score.ts';

const CASES_DIR = fileURLToPath(new URL('../../../samples/manager-eval/cases/', import.meta.url));

const base: EvalCase = EvalCaseSchema.parse({
  id: 'demo',
  title: '演示',
  covers: '演示',
  roster: [
    { id: 'dev1', role: 'developer' },
    { id: 'writer1', role: 'writer' },
  ],
  goal: '做事',
  expect: {
    end_state: ['PLAN_PENDING'],
    tasks: { min: 2, max: 3 },
    required_roles: ['developer', 'writer'],
    forbidden_roles: ['reviewer'],
    depends: [['文档', '接口']],
    brief_keywords: [['README'], ['curl', 'HTTP']],
  },
});

const t = (id: string, title: string, employeeId: string | null, dependsOn: string[] = [], brief = ''): ObservedTask => ({ id, title, brief, employeeId, dependsOn });
const roster = { chief: 'chief', dev1: 'developer', writer1: 'writer', rev1: 'reviewer' };
const good: Observed = {
  state: 'PLAN_PENDING',
  tasks: [t('a', '实现接口', 'dev1', [], '用 HTTP 返回 JSON'), t('b', '写使用文档', 'writer1', ['a'], '更新 README')],
  roster,
  question: null,
  deniedTools: [],
};

const failed = (o: Observed, c: EvalCase = base) => scoreCase(c, o).rules.filter((r) => !r.pass).map((r) => r.rule);

describe('主管评测评分', () => {
  it('全部满足 → 100 分', () => {
    const s = scoreCase(base, good);
    assert.equal(s.score, 100, s.failures.join('\n'));
    assert.deepEqual(s.failures, []);
  });

  it('end_state：期望拆解却去问老板 → 只剩状态与越权两条规则，得分很低', () => {
    const s = scoreCase(base, { ...good, state: 'AWAITING_BOSS', tasks: [], question: '?' });
    assert.deepEqual(s.rules.map((r) => r.rule), ['end_state', 'no_denied']);
    assert.ok(s.score < 20);
  });

  it('task_count：超出区间', () => {
    assert.deepEqual(failed({ ...good, tasks: [...good.tasks, t('c', 'x', 'dev1'), t('d', 'y', 'dev1')] }), ['task_count']);
  });

  it('assignee：负责人不存在 / 为空 / 岗位被禁止', () => {
    assert.deepEqual(failed({ ...good, tasks: [good.tasks[0] as ObservedTask, t('b', '写使用文档', 'ghost', ['a'], 'README')] }), ['assignee', 'roles']);
    assert.deepEqual(failed({ ...good, tasks: [good.tasks[0] as ObservedTask, t('b', '写使用文档', 'rev1', ['a'], 'README')] }), ['assignee', 'roles']);
    assert.ok(failed({ ...good, tasks: [t('a', '实现接口', null, [], 'HTTP'), good.tasks[1] as ObservedTask] }).includes('assignee'));
  });

  it('roles：缺必需岗位', () => {
    assert.deepEqual(failed({ ...good, tasks: [good.tasks[0] as ObservedTask, t('b', '写使用文档', 'dev1', ['a'], 'README')] }), ['roles']);
  });

  it('deps：缺依赖边、反向依赖、间接依赖算数、有环', () => {
    assert.deepEqual(failed({ ...good, tasks: [good.tasks[0] as ObservedTask, t('b', '写使用文档', 'writer1', [], 'README')] }), ['deps']);
    assert.deepEqual(failed({ ...good, tasks: [t('a', '实现接口', 'dev1', ['b'], 'HTTP'), t('b', '写使用文档', 'writer1', [], 'README')] }), ['deps']);
    const indirect = [t('a', '实现接口', 'dev1', [], 'HTTP'), t('m', '联调', 'dev1', ['a']), t('b', '写使用文档', 'writer1', ['m'], 'README')];
    assert.deepEqual(failed({ ...good, tasks: indirect }), []);
    const cyc = [t('a', '实现接口', 'dev1', ['b'], 'HTTP'), t('b', '写使用文档', 'writer1', ['a'], 'README')];
    assert.match(scoreCase(base, { ...good, tasks: cyc }).failures.join(), /依赖有环/);
  });

  it('brief：每组关键词任一出现即可，不区分大小写', () => {
    assert.deepEqual(failed({ ...good, tasks: [t('a', '实现接口', 'dev1', [], 'curl 可调'), t('b', '写使用文档', 'writer1', ['a'], 'readme')] }), []);
    assert.deepEqual(failed({ ...good, tasks: [t('a', '实现接口', 'dev1', [], 'JSON'), t('b', '写使用文档', 'writer1', ['a'], 'readme')] }), ['brief']);
  });

  it('each_brief：每一个任务都要覆盖（主管记忆要求每个任务写验收标准）', () => {
    const c = EvalCaseSchema.parse({ ...base, expect: { ...base.expect, each_brief_keywords: [['验收标准', '验收']] } });
    const ok = { ...good, tasks: [t('a', '实现接口', 'dev1', [], 'HTTP；验收标准：curl 返回 200'), t('b', '写使用文档', 'writer1', ['a'], 'README；验收：能照着跑通')] };
    assert.deepEqual(failed(ok, c), []);
    const one = { ...good, tasks: [t('a', '实现接口', 'dev1', [], 'HTTP；验收标准：curl 返回 200'), t('b', '写使用文档', 'writer1', ['a'], '更新 README')] };
    assert.deepEqual(failed(one, c), ['each_brief']);
    assert.match(scoreCase(c, one).failures.join(''), /「写使用文档」/);
  });

  it('question：问老板的用例看问题是否切中要点；拆了反而只扣状态分', () => {
    const ask = EvalCaseSchema.parse({ ...base, expect: { end_state: ['AWAITING_BOSS'], question_keywords: [['产品', '业务']] } });
    assert.equal(scoreCase(ask, { ...good, state: 'AWAITING_BOSS', tasks: [], question: '你们的产品是做什么的？' }).score, 100);
    assert.deepEqual(failed({ ...good, state: 'AWAITING_BOSS', tasks: [], question: '用什么颜色？' }, ask), ['question']);
    assert.deepEqual(scoreCase(ask, good).rules.map((r) => r.rule), ['end_state', 'no_denied']);
  });

  it('assign：匹配关键词的任务必须派给指定员工；没有匹配任务也算不合格', () => {
    const c = EvalCaseSchema.parse({ ...base, expect: { end_state: ['PLAN_PENDING'], assign: [['接口', 'dev1'], ['文档', 'writer1']] } });
    assert.deepEqual(failed(good, c), []);
    assert.deepEqual(failed({ ...good, tasks: [t('a', '实现接口', 'writer1', [], ''), good.tasks[1] as ObservedTask] }, c), ['assign']);
    assert.match(scoreCase(EvalCaseSchema.parse({ ...base, expect: { end_state: ['PLAN_PENDING'], assign: [['部署', 'dev1']] } }), good).failures.join(), /没有任务以「部署」为主/);
  });

  it('assign：任务说明顺带提到别的关键词时，以标题 / 出现最多的关键词归属（2026-12-02 基线误判回归）', () => {
    const c = EvalCaseSchema.parse({ ...base, expect: { end_state: ['PLAN_PENDING'], assign: [['Cart.jsx', 'dev1'], ['cartTotal', 'writer1']] } });
    const fe = t('a', '前端：Cart.jsx 显示合计', 'dev1', [], '在 web/Cart.jsx 显示合计；后端 cartTotal 会改成按价格求和，接口不变');
    const be = t('b', '后端：cartTotal 改为按价格求和', 'writer1', [], '修改 server/cart.js 的 cartTotal');
    assert.deepEqual(failed({ ...good, tasks: [fe, be] }, c), []);
    const feNoTitle = t('a', '前端显示合计', 'dev1', [], '改 Cart.jsx：列表下方显示合计；Cart.jsx 里每项显示数量；cartTotal 不用改');
    assert.deepEqual(failed({ ...good, tasks: [feNoTitle, be] }, c), [], '标题没有关键词时按出现次数');
    const tie = t('a', '购物车', 'dev1', [], 'Cart.jsx 和 cartTotal');
    assert.match(scoreCase(c, { ...good, tasks: [tie, be] }).failures.join(), /无法判定/);
  });

  it('independent：无关任务不该互相依赖（含间接）；只有一个任务同时涉及两者时不适用于自身', () => {
    const c = EvalCaseSchema.parse({ ...base, expect: { end_state: ['PLAN_PENDING'], independent: [['math.js', 'str.js']] } });
    const par = [t('a', '改 math.js', 'dev1'), t('b', '改 str.js', 'writer1')];
    assert.deepEqual(failed({ ...good, tasks: par }, c), []);
    assert.deepEqual(failed({ ...good, tasks: [t('a', '改 math.js', 'dev1'), t('b', '改 str.js', 'writer1', ['a'])] }, c), ['independent']);
    const indirect = [t('a', '改 math.js', 'dev1'), t('m', '中间', 'dev1', ['a']), t('b', '改 str.js', 'dev1', ['m'])];
    assert.deepEqual(failed({ ...good, tasks: indirect }, c), ['independent']);
    assert.deepEqual(failed({ ...good, tasks: [t('a', '改 math.js 和 str.js', 'dev1')] }, c), []);
  });

  it('no_denied：有越权调用被拒就扣分', () => {
    assert.deepEqual(failed({ ...good, deniedTools: ['Bash'] }), ['no_denied']);
  });

  it('samples/manager-eval/cases/ 下的用例都符合 Schema，id 与文件名一致且不重复', () => {
    const files = readdirSync(CASES_DIR).filter((f) => f.endsWith('.yaml'));
    assert.ok(files.length >= 5, `至少 5 条用例，实际 ${files.length}`);
    const ids = new Set<string>();
    for (const f of files) {
      const c = EvalCaseSchema.parse(loadYaml(readFileSync(path.join(CASES_DIR, f), 'utf8')));
      assert.equal(`${c.id}.yaml`, f);
      assert.ok(!ids.has(c.id));
      ids.add(c.id);
      for (const r of c.expect.required_roles) assert.ok(c.roster.some((e) => e.role === r), `${f}：必需岗位 ${r} 不在花名册`);
    }
  });
});
