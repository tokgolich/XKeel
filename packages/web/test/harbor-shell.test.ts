/**
 * T015 Harbor 底座与新壳纯逻辑单测：
 * - parseHarborHash 全量新视图、历史路由兼容与旧 parseHash 零回归；
 * - harborInvalidationsFor 新增缓存键（events-recent / timeline:* / merge-preview:* / knowledge / deliverables / diagnostics / audit-status）；
 * - harbor-prefs.ts 的 localStorage 持久化、白名单归一化、重置与异常存储降级。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_HARBOR_PREFS,
  HARBOR_PREF_KEYS,
  RESOURCE_NAV_KEYS,
  normalizeNavOrder,
  readHarborPrefs,
  resetHarborPrefs,
  writeHarborPref,
  type StorageLike,
} from '../src/lib/harbor-prefs.ts';
import { harborInvalidationsFor, invalidationsFor } from '../src/lib/invalidate.ts';
import { ALL_VIEWS, botOf, navGroupForView, parseHarborHash, parseHash, routeHash, VIEW_TITLE } from '../src/lib/route.ts';

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { readonly data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

describe('Harbor 路由解析与旧路由兼容（route.ts）', () => {
  it('parseHarborHash：空路由与未知路由回落到 home，并解析全部 Harbor 新视图与参数', () => {
    assert.deepEqual(parseHarborHash(''), { view: 'home', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/'), { view: 'home', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/unknown-view'), { view: 'home', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/lab'), { view: 'home', id: null, thread: null, task: null, tab: null });

    assert.deepEqual(parseHarborHash('#/flow/p1?tab=timeline&task=t9'), {
      view: 'flow',
      id: 'p1',
      thread: null,
      task: 't9',
      tab: 'timeline',
    });
    assert.deepEqual(parseHarborHash('#/profile/dev?tab=memory'), {
      view: 'profile',
      id: 'dev',
      thread: null,
      task: null,
      tab: 'memory',
    });
    assert.deepEqual(parseHarborHash('#/trust/demo'), {
      view: 'trust',
      id: 'demo',
      thread: null,
      task: null,
      tab: null,
    });
    assert.deepEqual(parseHarborHash('#/schedule'), { view: 'schedule', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/night'), { view: 'night', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/files'), { view: 'files', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/team'), { view: 'team', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/kb'), { view: 'kb', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/tools'), { view: 'tools', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/activity'), { view: 'activity', id: null, thread: null, task: null, tab: null });
  });

  it('parseHarborHash 完整兼容所有历史 Hash 链接与桌面通知深链', () => {
    assert.deepEqual(parseHarborHash('#/chat?thread=th0'), { view: 'chat', id: null, thread: 'th0', task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/bot/dev?thread=th1&task=t2'), { view: 'bot', id: 'dev', thread: 'th1', task: 't2', tab: null });
    assert.deepEqual(parseHarborHash('#/bot'), { view: 'chat', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/inbox?task=t-approve'), { view: 'inbox', id: null, thread: null, task: 't-approve', tab: null });
    assert.deepEqual(parseHarborHash('#/plans'), { view: 'plans', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/plan/p42'), { view: 'plan', id: 'p42', thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/project/demo?tab=files'), { view: 'project', id: 'demo', thread: null, task: null, tab: 'files' });
    assert.deepEqual(parseHarborHash('#/review/t7'), { view: 'review', id: 't7', thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/automations'), { view: 'automations', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/auto'), { view: 'auto', id: null, thread: null, task: null, tab: null });
    assert.deepEqual(parseHarborHash('#/usage'), { view: 'usage', id: null, thread: null, task: null, tab: null });
    // 畸形 URI 编码不崩溃
    assert.equal(parseHarborHash('#/project/%E0%A4%A').id, '%E0%A4%A');
  });

  it('旧 parseHash 保持向后兼容（空路由/未知路由返回 chat 且精确 4 键）', () => {
    assert.deepEqual(parseHash(''), { view: 'chat', id: null, thread: null, task: null });
    assert.deepEqual(parseHash('#/nonexistent'), { view: 'chat', id: null, thread: null, task: null });
    assert.deepEqual(parseHash('#/flow/p1'), { view: 'flow', id: 'p1', thread: null, task: null });
    assert.equal(botOf(parseHarborHash('#/chat'), 'chief'), 'chief');
    assert.equal(botOf(parseHarborHash('#/bot/dev'), 'chief'), 'dev');
    assert.equal(botOf(parseHarborHash('#/home'), 'chief'), null);
  });

  it('routeHash 往返编码、navGroupForView 归属与 VIEW_TITLE 覆盖全部视图', () => {
    assert.equal(routeHash({ view: 'home' }), '#/home');
    assert.equal(routeHash({ view: 'profile', id: 'dev', tab: 'memory' }), '#/profile/dev?tab=memory');
    assert.equal(routeHash({ view: 'project', id: 'a/b', task: 't1', tab: 'plans' }), '#/project/a%2Fb?task=t1&tab=plans');
    assert.equal(routeHash({ view: 'bot', id: 'dev', thread: 'th1', task: 't1' }), '#/bot/dev?thread=th1&task=t1');
    assert.equal(navGroupForView('plan'), 'projects');
    assert.equal(navGroupForView('project'), 'projects');
    assert.equal(navGroupForView('board'), 'projects');
    assert.equal(navGroupForView('plans'), 'projects');
    assert.equal(navGroupForView('review'), 'files');
    assert.equal(navGroupForView('profile'), 'team');
    assert.equal(navGroupForView('night'), 'schedule');
    assert.equal(navGroupForView('automations'), 'auto');
    for (const v of ALL_VIEWS) {
      assert.ok(VIEW_TITLE[v].length > 0, `缺少视图标题：${v}`);
    }
  });
});

describe('Harbor SSE 缓存失效映射（invalidate.ts）', () => {
  const ev = (type: string, entityType: string, entityId = 'e1', payload: unknown = {}) => ({ seq: 1, type, entityType, entityId, payload });

  it('覆盖 events-recent、timeline:*、merge-preview:*、knowledge、deliverables、diagnostics、audit-status', () => {
    const planKeys = harborInvalidationsFor(ev('plan.transition', 'plan', 'p1'));
    for (const k of ['plan:p1', 'overview', 'inbox', 'events-recent', 'timeline:p1', 'merge-preview:p1', 'deliverables']) {
      assert.ok(planKeys.includes(k), `plan.transition 应失效 ${k}`);
    }

    const taskKeys = harborInvalidationsFor(ev('task.transition', 'task', 't1', { planId: 'p2' }));
    for (const k of ['task:t1', 'plan:p2', 'timeline:p2', 'timeline', 'merge-preview:p2', 'merge-preview', 'deliverables', 'events-recent']) {
      assert.ok(taskKeys.includes(k), `task.transition 应失效 ${k}`);
    }

    const kbKeys = harborInvalidationsFor(ev('knowledge.created', 'system', 'knowledge', { threadId: 'th1' }));
    for (const k of ['knowledge', 'workspace', 'thread:th1', 'events-recent']) {
      assert.ok(kbKeys.includes(k), `knowledge.created 应失效 ${k}`);
    }

    const cfgKeys = harborInvalidationsFor(ev('config.reloaded', 'system', 'config'));
    for (const k of ['overview', 'diagnostics', 'audit-status', 'events-recent']) {
      assert.ok(cfgKeys.includes(k), `config.reloaded 应失效 ${k}`);
    }

    const adapterKeys = harborInvalidationsFor(ev('adapter.offline', 'system', 'codex'));
    assert.ok(adapterKeys.includes('diagnostics'));
    assert.ok(adapterKeys.includes('events-recent'));

    const trustKeys = harborInvalidationsFor(ev('trust.granted', 'system', 'demo', { projectId: 'demo' }));
    assert.ok(trustKeys.includes('project-trust:demo'));
    assert.ok(trustKeys.includes('diagnostics'));
    assert.ok(trustKeys.includes('events-recent'));

    // 确认旧 invalidationsFor 未受污染
    assert.deepEqual(invalidationsFor(ev('knowledge.created', 'system', 'knowledge', { threadId: 'th1' })).sort(), ['thread:th1', 'workspace']);
  });
});

describe('Harbor UI 偏好存储（harbor-prefs.ts）', () => {
  it('默认值、单项写入持久化与重置均符合预期', () => {
    const store = memoryStorage();
    assert.deepEqual(readHarborPrefs(store), DEFAULT_HARBOR_PREFS);

    let next = writeHarborPref('sidebarFolded', true, store);
    assert.equal(next.sidebarFolded, true);
    assert.equal(store.data.get(HARBOR_PREF_KEYS.sidebarFolded), '1');

    next = writeHarborPref('railMode', 'projects', store);
    assert.equal(next.railMode, 'projects');

    next = writeHarborPref('land', false, store);
    next = writeHarborPref('motion', false, store);
    next = writeHarborPref('compact', true, store);
    next = writeHarborPref('sendKey', 'enter', store);
    next = writeHarborPref('startView', 'flow', store);
    assert.equal(next.land, false);
    assert.equal(next.motion, false);
    assert.equal(next.compact, true);
    assert.equal(next.sendKey, 'enter');
    assert.equal(next.startView, 'flow');

    const customOrder = ['auto', 'team', 'kb'] as const;
    next = writeHarborPref('navOrder', customOrder, store);
    assert.deepEqual(next.navOrder, customOrder);

    const reset = resetHarborPrefs(store);
    assert.deepEqual(reset, DEFAULT_HARBOR_PREFS);
    assert.equal(store.data.size, 0);
  });

  it('非法值回落默认、normalizeNavOrder 去重补全、异常 Storage 安全降级', () => {
    const dirty = memoryStorage({
      [HARBOR_PREF_KEYS.railMode]: 'invalid',
      [HARBOR_PREF_KEYS.sendKey]: 'ctrl',
      [HARBOR_PREF_KEYS.startView]: 'lab',
      [HARBOR_PREF_KEYS.land]: 'not-a-bool',
      [HARBOR_PREF_KEYS.navOrder]: '{broken-json',
    });
    const parsed = readHarborPrefs(dirty);
    assert.equal(parsed.railMode, 'chats');
    assert.equal(parsed.sendKey, 'cmd_enter');
    assert.equal(parsed.startView, 'home');
    assert.equal(parsed.land, true);
    assert.deepEqual(parsed.navOrder, RESOURCE_NAV_KEYS);

    // 去重 + 剔除非法键 + 补全缺失项
    assert.deepEqual(normalizeNavOrder(['auto', 'fake', 'auto', 'kb']), ['auto', 'kb', 'team']);
    // 旧版本保存的顺序里有已移进设置的三项：忽略它们，其余顺序保留
    assert.deepEqual(normalizeNavOrder(['trust', 'usage', 'kb', 'team', 'auto', 'tools']), ['kb', 'team', 'auto']);

    // 模拟隐私模式 localStorage 抛错
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    assert.deepEqual(readHarborPrefs(throwing), DEFAULT_HARBOR_PREFS);
    assert.deepEqual(writeHarborPref('compact', true, throwing), DEFAULT_HARBOR_PREFS);
    assert.deepEqual(resetHarborPrefs(throwing), DEFAULT_HARBOR_PREFS);
  });
});
