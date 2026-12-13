/**
 * 多 Bot 聊天工作台的纯逻辑（设计 §3.2、§4.2、§6.2）：主题三档、hash 路由、安全 Markdown 解析。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseInline, parseMarkdown, safeHref, type Block, type Inline } from '../src/lib/markdown.ts';
import { botOf, parseHash, routeHash } from '../src/lib/route.ts';
import { nextMode, parseMode, resolveTheme } from '../src/lib/theme.ts';

describe('主题四档（默认 Clay 黏土奶油）', () => {
  it('非法值回落到 Clay 奶油；循环顺序 Clay 奶油 → 浅色 → 深色 → 跟随系统；跟随系统按系统配色解析', () => {
    assert.equal(parseMode(null), 'clay');
    assert.equal(parseMode('purple'), 'clay');
    assert.equal(parseMode('clay'), 'clay');
    assert.equal(parseMode('dark'), 'dark');
    assert.equal(nextMode('clay'), 'light');
    assert.equal(nextMode('light'), 'dark');
    assert.equal(nextMode('dark'), 'system');
    assert.equal(nextMode('system'), 'clay');
    assert.equal(resolveTheme('clay', true), 'clay');
    assert.equal(resolveTheme('system', true), 'dark');
    assert.equal(resolveTheme('system', false), 'light');
    assert.equal(resolveTheme('light', true), 'light');
  });
});

describe('hash 路由（兼容旧链接）', () => {
  it('空 / #/chat → 总控主聊天；#/bot/<id>?thread=；?task= 在任意视图生效', () => {
    assert.deepEqual(parseHash(''), { view: 'chat', id: null, thread: null, task: null });
    assert.deepEqual(parseHash('#/chat?task=t1'), { view: 'chat', id: null, thread: null, task: 't1' });
    assert.deepEqual(parseHash('#/bot/dev?thread=th1&task=t2'), { view: 'bot', id: 'dev', thread: 'th1', task: 't2' });
    assert.deepEqual(parseHash('#/bot'), { view: 'chat', id: null, thread: null, task: null });
    assert.deepEqual(parseHash('#/plans'), { view: 'plans', id: null, thread: null, task: null });
    assert.deepEqual(parseHash('#/plan/p1?task=t1&thread=x'), { view: 'plan', id: 'p1', thread: null, task: 't1' });
    assert.equal(parseHash('#/nope').view, 'chat');
    assert.equal(routeHash({ view: 'bot', id: 'dev', thread: 'th1', task: 't1' }), '#/bot/dev?thread=th1&task=t1');
    assert.equal(routeHash({ view: 'inbox', id: 'ignored', thread: 'ignored' }), '#/inbox');
    assert.equal(routeHash({ view: 'plan', id: 'p1', task: 't1' }), '#/plan/p1?task=t1');
    assert.equal(botOf(parseHash('#/chat'), 'chief'), 'chief');
    assert.equal(botOf(parseHash('#/bot/dev'), 'chief'), 'dev');
    assert.equal(botOf(parseHash('#/inbox'), 'chief'), null);
  });
});

const text = (v: string): Inline => ({ t: 'text', v });

describe('安全 Markdown 解析', () => {
  it('块级：标题、列表、引用、围栏代码、分割线、段落保留单行换行', () => {
    const blocks = parseMarkdown('# 标题\n\n- 一\n- **二**\n\n1. 甲\n2) 乙\n\n> 引用\n> 第二行\n\n```ts\nconst a = 1;\n```\n---\n第一行\n第二行');
    assert.deepEqual(blocks, [
      { t: 'h', level: 1, c: [text('标题')] },
      { t: 'ul', items: [[text('一')], [{ t: 'strong', c: [text('二')] }]] },
      { t: 'ol', items: [[text('甲')], [text('乙')]] },
      { t: 'quote', c: [{ t: 'p', c: [text('引用'), { t: 'br' }, text('第二行')] }] },
      { t: 'code', lang: 'ts', v: 'const a = 1;' },
      { t: 'hr' },
      { t: 'p', c: [text('第一行'), { t: 'br' }, text('第二行')] },
    ] satisfies Block[]);
  });

  it('未闭合的围栏吃到文末；#### 不是标题', () => {
    assert.deepEqual(parseMarkdown('```\nx'), [{ t: 'code', lang: '', v: 'x' }]);
    assert.equal(parseMarkdown('#### 四级')[0]?.t, 'p');
  });

  it('行内：代码（文件引用打标）、粗体、链接只认 http(s)', () => {
    assert.deepEqual(parseInline('看 `src/a.ts:12` 和 `npm test`'), [
      text('看 '),
      { t: 'code', v: 'src/a.ts:12', file: true },
      text(' 和 '),
      { t: 'code', v: 'npm test', file: false },
    ]);
    assert.deepEqual(parseInline('[文档](https://example.com/x)'), [{ t: 'link', href: 'https://example.com/x', c: [text('文档')] }]);
  });

  it('XSS：HTML 与危险链接一律按原文文本保留，不产生任何可执行节点', () => {
    const evil = '<script>alert(1)</script> <img src=x onerror=alert(1)> [点我](javascript:alert(1)) [x](data:text/html,1) [y](//evil.com)';
    const nodes = parseInline(evil);
    assert.ok(nodes.every((n) => n.t === 'text'), JSON.stringify(nodes));
    assert.equal(nodes.map((n) => (n.t === 'text' ? n.v : '')).join(''), evil);
    assert.equal(safeHref('javascript:alert(1)'), null);
    assert.equal(safeHref('HTTPS://ok.example'), 'HTTPS://ok.example');
    assert.equal(safeHref('https://a b'), null);
  });

  it('深层嵌套有上限，不会栈溢出', () => {
    assert.ok(parseMarkdown('>'.repeat(5000) + ' x').length >= 1);
    assert.ok(parseInline('**'.repeat(5000)).length >= 1);
  });
});
