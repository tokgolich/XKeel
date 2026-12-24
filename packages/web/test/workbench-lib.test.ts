/**
 * 多 Bot 聊天工作台的纯逻辑（设计 §3.2、§4.2、§6.2）：主题三档、hash 路由、安全 Markdown 解析。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { localFile, parseInline, parseMarkdown, safeHref, type Block, type Inline } from '../src/lib/markdown.ts';
import { defaultBotId, quickChatTarget, suggestDir } from '../src/lib/bots.ts';
import type { OverviewEmployee } from '../src/lib/types.ts';
import { botOf, parseHash, routeHash } from '../src/lib/route.ts';
import { DEFAULT_THEME, nextMode, parseMode, resolveTheme, THEME_MODES } from '../src/lib/theme.ts';

describe('主题四档（默认跟随系统 system）', () => {
  it('未设置或非法值回落到 system；循环顺序 system → light → dark → clay → system；跟随系统按系统配色解析', () => {
    assert.equal(DEFAULT_THEME, 'system');
    assert.deepEqual(THEME_MODES, ['system', 'light', 'dark', 'clay']);
    assert.equal(parseMode(null), 'system');
    assert.equal(parseMode(undefined), 'system');
    assert.equal(parseMode(''), 'system');
    assert.equal(parseMode('purple'), 'system');
    assert.equal(parseMode('system'), 'system');
    assert.equal(parseMode('light'), 'light');
    assert.equal(parseMode('dark'), 'dark');
    assert.equal(parseMode('clay'), 'clay');
    assert.equal(nextMode('system'), 'light');
    assert.equal(nextMode('light'), 'dark');
    assert.equal(nextMode('dark'), 'clay');
    assert.equal(nextMode('clay'), 'system');
    assert.equal(resolveTheme('system', true), 'dark');
    assert.equal(resolveTheme('system', false), 'light');
    assert.equal(resolveTheme('light', true), 'light');
    assert.equal(resolveTheme('dark', false), 'dark');
    assert.equal(resolveTheme('clay', true), 'clay');
    assert.equal(resolveTheme('clay', false), 'clay');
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

  it('未闭合的围栏吃到文末；四级及以下标题按三级显示', () => {
    assert.deepEqual(parseMarkdown('```\nx'), [{ t: 'code', lang: '', v: 'x' }]);
    assert.deepEqual(parseMarkdown('#### 四级'), [{ t: 'h', level: 3, c: [text('四级')] }]);
    assert.equal(parseMarkdown('#标签')[0]?.t, 'p');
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

  it('本机文件链接：file://、绝对与相对路径可预览，保留原文；其他协议不认', () => {
    assert.deepEqual(parseInline('[a.svg](file:///x/a.svg)'), [{ t: 'file', path: '/x/a.svg', raw: '[a.svg](file:///x/a.svg)', c: [text('a.svg')] }]);
    assert.equal(localFile('./out/%E5%9B%BE.png'), './out/图.png');
    assert.equal(localFile('src/a.ts:12'), 'src/a.ts');
    assert.equal(localFile('file:///C:/a/b.png'), 'C:/a/b.png');
    for (const bad of ['javascript:x.js', 'file://evil.com/a.png', '//evil.com/a.png', 'data:image/a.png', '#a.b', 'a.php?x=1.png']) assert.equal(localFile(bad), null, bad);
  });

  it('表格：对齐、缺格补空、转义的竖线、紧跟在段落后；只有竖线不算表格', () => {
    const [p, t, after] = parseMarkdown('说明\n| 变量 | 值 |\n| :--- | ---: |\n| `A` | a\\|b |\n| 只有一格 |\n\n后文') as [Block, Extract<Block, { t: 'table' }>, Block];
    assert.equal(p.t, 'p');
    assert.deepEqual(t.align, ['left', 'right']);
    assert.deepEqual(t.head, [[text('变量')], [text('值')]]);
    assert.deepEqual(t.rows, [[[{ t: 'code', v: 'A', file: false }], [text('a|b')]], [[text('只有一格')], []]]);
    assert.equal(after.t, 'p');
    assert.deepEqual(parseMarkdown('a | b\n---|:-:\n1 | 2').map((b) => b.t), ['table']);
    assert.deepEqual(parseMarkdown('a | b\n普通文字').map((b) => b.t), ['p']);
    assert.deepEqual(parseMarkdown('| a | b |\n| --- |').map((b) => b.t), ['p']);
  });

  it('列表：缩进的子列表归到上一项，编号不断；待办勾选', () => {
    assert.deepEqual(parseMarkdown('1. 甲\n   - 子一\n   - 子二\n\n2. 乙'), [{ t: 'ol', items: [[text('甲')], [text('乙')]], subs: { 0: [{ t: 'ul', items: [[text('子一')], [text('子二')]] }] } }]);
    assert.deepEqual(parseMarkdown('3. 从三开始'), [{ t: 'ol', items: [[text('从三开始')]], start: 3 }]);
    assert.deepEqual(parseMarkdown('- [x] 好了\n- [ ] 没好'), [{ t: 'ul', items: [[text('☑ 好了')], [text('☐ 没好')]] }]);
    assert.deepEqual(parseMarkdown('- 一\n\n正文').map((b) => b.t), ['ul', 'p']);
  });

  it('斜体与删除线；乘号、下划线命名和版本号不误判', () => {
    assert.deepEqual(parseInline('*斜* _体_ ~~删~~'), [{ t: 'em', c: [text('斜')] }, text(' '), { t: 'em', c: [text('体')] }, text(' '), { t: 'del', c: [text('删')] }]);
    for (const s of ['2*3*4', 'snake_case_name', 'a * b * c', '~5 ~~ 6']) assert.deepEqual(parseInline(s), [text(s)]);
    assert.deepEqual(parseInline('`0.10`'), [{ t: 'code', v: '0.10', file: false }]);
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
    const t0 = Date.now();
    for (const s of ['- a\n' + '\n'.repeat(20_000), Array.from({ length: 300 }, (_, i) => ' '.repeat(i * 2) + '- x').join('\n'), '*a '.repeat(5000), '|'.repeat(5000) + '\n' + '|-'.repeat(5000)]) parseMarkdown(s);
    assert.ok(Date.now() - t0 < 2000, '异常内容不会卡住页面');
  });
});

describe('没有协调 Agent 时的默认对话对象', () => {
  const bot = (id: string, adapter = 'claude', lastActivityAt: string | null = null) => ({ id, adapter, lastActivityAt }) as unknown as OverviewEmployee;
  const bots = [bot('ide', 'mcp-cursor', '2026-12-23T09:00:00Z'), bot('a'), bot('b', 'codex', '2026-12-22T09:00:00Z')];

  it('#/chat：协调 Agent 优先，其次第一个能在这里对话的 Bot，没有 Bot 时为空', () => {
    assert.equal(defaultBotId({ chief: { id: 'chief', name: '总控' }, employees: bots }), 'chief');
    assert.equal(defaultBotId({ chief: null, employees: bots }), 'a');
    assert.equal(defaultBotId({ chief: null, employees: [bots[0]!] }), 'ide');
    assert.equal(defaultBotId({ chief: null, employees: [] }), null);
  });

  it('首页输入框：没有协调 Agent 时发给最近聊过的 Bot，不发给 IDE 挂载的 Bot', () => {
    assert.equal(quickChatTarget({ chief: null, employees: bots })?.id, 'b');
    assert.equal(quickChatTarget({ chief: { id: 'a', name: 'A' }, employees: bots })?.id, 'a');
    assert.equal(quickChatTarget({ chief: null, employees: [bots[0]!] }), null);
  });

  it('目录冲突时的建议目录不会与原目录相同', () => {
    assert.equal(suggestDir('/Users/me/XKeel/company'), '/Users/me/XKeel/workspace');
    assert.equal(suggestDir('/Users/me/XKeel/workspace'), '/Users/me/XKeel/workspace-2');
    assert.equal(suggestDir('C:\\XKeel\\workspace-2'), 'C:\\XKeel\\workspace-3');
    assert.equal(suggestDir(''), '');
  });
});
