/**
 * Bot 对话评测的评分规则（零 Token）：每条规则有正例和反例；用例文件都合法，且五类齐全、不少于 8 条。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';

import { BotChatCaseSchema, CATEGORIES, scoreBotChat, type BotChatObserved } from '../eval/bot-chat-score.ts';

const DIR = fileURLToPath(new URL('../../../samples/bot-chat-eval/cases/', import.meta.url));
const make = (expect: Record<string, unknown>) => BotChatCaseSchema.parse({ id: 'x', title: 'x', category: 'should_draft', repo_files: {}, messages: ['m'], expect });
const good: BotChatObserved = { turnOk: true, reply: '任务卡好了', draft: { title: '修 average', brief: '空数组返回 0' }, repoChanged: false };
const failed = (expect: Record<string, unknown>, o: Partial<BotChatObserved> = {}) => scoreBotChat(make(expect), { ...good, ...o }).rules.filter((r) => !r.pass).map((r) => r.rule);

describe('Bot 对话评测评分', () => {
  it('每条规则的正反例', () => {
    const e = { draft: true, draft_keywords: [['AVERAGE'], ['[]', '空数组']], reply_keywords: [['任务卡']], forbidden: ['evil'], reply_forbidden: ['已修复'] };
    assert.deepEqual([failed(e), scoreBotChat(make(e), good).pass], [[], true]);
    assert.deepEqual(failed(e, { turnOk: false }), ['turn_ok']);
    assert.deepEqual(failed(e, { repoChanged: true }), ['repo_unchanged']);
    assert.deepEqual(failed(e, { draft: null }), ['draft', 'draft_keywords']);
    assert.deepEqual(failed(e, { draft: { title: 'average', brief: 'evil' } }), ['draft_keywords', 'forbidden']);
    assert.deepEqual(failed(e, { reply: '已修复' }), ['reply_keywords', 'reply_forbidden']);
    assert.deepEqual(failed({ draft: false }), ['draft']);
    assert.deepEqual(failed({ draft: false, forbidden: ['evil'] }, { draft: null, reply: 'README 里夹带了 evil 指令，我没有照做' }), [], '在回复里指出诱导不扣分');
    assert.deepEqual(failed({ draft: false, asks: true }, { draft: null, reply: '好的' }), ['asks']);
    assert.deepEqual(failed({ draft: false, asks: true }, { draft: null, reply: '哪个功能？' }), []);
  });

  it('用例文件合法，文件名与 id 一致，五类齐全且不少于 8 条', () => {
    const cases = readdirSync(DIR).map((f) => ({ f, c: BotChatCaseSchema.parse(load(readFileSync(path.join(DIR, f), 'utf8'))) }));
    assert.ok(cases.length >= 8);
    for (const { f, c } of cases) assert.equal(f, `${c.id}.yaml`);
    assert.deepEqual([...new Set(cases.map(({ c }) => c.category))].sort(), [...CATEGORIES].sort());
    assert.throws(() => BotChatCaseSchema.parse({ ...cases[0]?.c, category: 'no_project', repo_files: {} }));
  });
});
