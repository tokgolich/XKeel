/**
 * 结构化提问（docs/20261203-结构化提问选项设计.md）：契约校验、规范化、答复文字与知识库条目。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseTaskResult, TASK_RESULT_JSON_SCHEMA } from '../src/adapters/task-result.ts';
import { checkAnswers, describeQuestions, formatAnswers, knowledgeOfAnswers, questionOfBossAsk, questionsOfResult } from '../src/company/questions.ts';

const base = { status: 'needs_input', summary: '需要澄清', changed_files: [], verification_notes: '' } as const;
const PAY = {
  question: '新支付按钮怎么上线？',
  options: [
    { label: '放在开关后面', detail: '可随时关闭' },
    { label: '直接全量上线', detail: '最简单' },
  ],
  recommended: 0,
  why_recommended: '风险可控',
};

describe('TaskResult.open_questions 契约', () => {
  it('字符串（旧格式）与带选项的对象都合法，可以混用', () => {
    const r = parseTaskResult({ ...base, open_questions: ['部署端口？', PAY, { question: '开放式对象' }] });
    assert.ok(r);
    assert.equal(r.open_questions.length, 3);
  });

  it('越界推荐、单个选项、超过 6 个、label 重复、多余字段、只有推荐理由：一律校验失败', () => {
    const bad = [
      { ...PAY, recommended: 2 },
      { ...PAY, options: [{ label: '唯一' }] },
      { ...PAY, options: Array.from({ length: 7 }, (_, i) => ({ label: `方案${i}` })), recommended: 0 },
      { ...PAY, options: [{ label: 'A' }, { label: 'A' }] },
      { ...PAY, extra: 1 },
      { question: 'q', options: [{ label: 'A' }, { label: 'B' }], why_recommended: '没给 recommended' },
      { question: 'q', recommended: 0 },
      { question: '', options: [{ label: 'A' }, { label: 'B' }] },
    ];
    for (const q of bad) assert.equal(parseTaskResult({ ...base, open_questions: [q] }), null, JSON.stringify(q));
  });

  it('claude --json-schema 用的 JSON Schema 带上了对象形式（anyOf）', () => {
    const s = JSON.parse(TASK_RESULT_JSON_SCHEMA);
    const items = s.properties.open_questions.items;
    assert.equal(items.anyOf.length, 2);
    assert.deepEqual(items.anyOf[1].required, ['question']);
  });
});

describe('规范化与答复', () => {
  const qs = questionsOfResult({ ...base, open_questions: [PAY, '还要不要 iOS？'] });

  it('questionsOfResult：字符串 → 开放式问题；没有问题时用 summary 兜底；形状不对的丢弃', () => {
    assert.deepEqual(qs[1], { question: '还要不要 iOS？', options: [], recommended: null, whyRecommended: null, recommender: '员工' });
    assert.equal(qs[0]?.recommended, 0);
    assert.deepEqual(questionsOfResult({ summary: '只写了 summary', open_questions: [] }).map((q) => q.question), ['只写了 summary']);
    assert.deepEqual(questionsOfResult({ open_questions: [{ question: 'x', recommended: 9 }, 42] }), []);
    assert.deepEqual(questionsOfResult(null), []);
  });

  it('formatAnswers：确定性文字；推荐项标注推荐人；未答的标出来；其他说明追加在最后', () => {
    assert.equal(
      formatAnswers(qs, [{ index: 0, option: 0, text: '下周再全量' }], '老板', '辛苦了'),
      '问题 1：新支付按钮怎么上线？\n老板选择：放在开关后面（员工推荐）\n补充：下周再全量\n\n问题 2：还要不要 iOS？\n老板未答复\n\n其他说明：辛苦了',
    );
    assert.equal(
      formatAnswers(qs, [{ index: 1, option: null, text: '先不做' }, { index: 0, option: 1 }], '主管'),
      '问题 1：新支付按钮怎么上线？\n主管选择：直接全量上线\n\n问题 2：还要不要 iOS？\n主管答复：先不做',
    );
  });

  it('checkAnswers：序号越界、选项越界、重复、自己写却为空、没有问题 → 拒绝', () => {
    assert.throws(() => checkAnswers(qs, [{ index: 2, option: 0 }]), /序号 2 越界/);
    assert.throws(() => checkAnswers(qs, [{ index: 0, option: 2 }]), /选项序号 2 越界/);
    assert.throws(() => checkAnswers(qs, [{ index: 1, option: 0 }]), /选项序号 0 越界（共 0 个选项）/);
    assert.throws(() => checkAnswers(qs, [{ index: 0, option: 0 }, { index: 0, option: 1 }]), /重复/);
    assert.throws(() => checkAnswers(qs, [{ index: 1, option: null }]), /不能为空/);
    assert.throws(() => checkAnswers([], [{ index: 0, option: null, text: 'x' }]), /没有待答复的问题/);
  });

  it('knowledgeOfAnswers：每个已答复的问题一条，写明全部方案、选择以及是否采纳推荐', () => {
    const k = knowledgeOfAnswers(qs, [{ index: 0, option: 1, text: '赶时间' }, { index: 1, option: null, text: '先不做' }], '任务「支付」');
    assert.equal(k.length, 2);
    assert.equal(k[0]?.question, '新支付按钮怎么上线？');
    assert.equal(k[0]?.answer, '可选方案：\n1. 放在开关后面：可随时关闭（Bot 推荐）\n2. 直接全量上线：最简单\n\n用户选择：直接全量上线，没有采纳 Bot 推荐\n理由 / 补充：赶时间\n\n来源：任务「支付」');
    assert.equal(k[1]?.answer, '用户答复：先不做\n\n来源：任务「支付」');
  });

  it('ask_boss 的问题：推荐人是主管；越界推荐当作没有推荐', () => {
    const q = questionOfBossAsk({ question: '先做哪个？', options: ['官网', '小程序'], recommended: 1 });
    assert.equal(formatAnswers(q, [{ index: 0, option: 1 }], '老板'), '问题 1：先做哪个？\n老板选择：小程序（主管推荐）');
    assert.equal(questionOfBossAsk({ question: 'q', options: ['a'], recommended: 3 })[0]?.recommended, null);
    assert.deepEqual(questionOfBossAsk(null), []);
  });

  it('describeQuestions：给主管看的编号与 answers 的序号一致（从 0 开始）', () => {
    assert.equal(
      describeQuestions(qs),
      '[0] 新支付按钮怎么上线？\n    (0) 放在开关后面：可随时关闭 ← 员工推荐\n    (1) 直接全量上线：最简单\n    推荐理由：风险可控\n[1] 还要不要 iOS？\n    （开放式问题）',
    );
  });
});
