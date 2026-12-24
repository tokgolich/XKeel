import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HARBOR_PREF_KEYS, readHarborPrefs } from '../src/lib/harbor-prefs.ts';
import { comboOf, DEFAULT_SHORTCUTS, formatShortcut, parseShortcut, shortcutProblem, type KeyLike } from '../src/lib/shortcuts.ts';

const ev = (key: string, code: string, mods: Partial<KeyLike> = {}): KeyLike => ({ key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

describe('自定义快捷键', () => {
  it('识别组合：⌘ 与 Ctrl 等同；Option 变形、上档符号与非拉丁键盘按键位算；AltGr 打字不算', () => {
    assert.equal(comboOf(ev('k', 'KeyK', { metaKey: true })), 'Mod+K');
    assert.equal(comboOf(ev('k', 'KeyK', { ctrlKey: true })), 'Mod+K');
    assert.equal(comboOf(ev('π', 'KeyP', { metaKey: true, altKey: true })), 'Mod+Alt+P');
    assert.equal(comboOf(ev('<', 'Comma', { ctrlKey: true, shiftKey: true })), 'Mod+Shift+,');
    assert.equal(comboOf(ev('л', 'KeyK', { ctrlKey: true })), 'Mod+K');
    assert.equal(comboOf(ev('@', 'KeyQ', { ctrlKey: true, altKey: true, getModifierState: (k) => k === 'AltGraph' })), null);
    assert.equal(comboOf(ev('j', 'KeyJ')), null);
    assert.equal(comboOf(ev('Meta', 'MetaLeft', { metaKey: true })), null);
  });

  it('不能用的组合说明原因；坏数据回落默认值', () => {
    assert.equal(shortcutProblem('Mod+J', 'paletteKey', DEFAULT_SHORTCUTS, true), null);
    assert.equal(shortcutProblem('Mod+K', 'paletteKey', DEFAULT_SHORTCUTS, true), null);
    assert.match(shortcutProblem('Mod+C', 'paletteKey', DEFAULT_SHORTCUTS, true) ?? '', /⌘C 是浏览器或系统常用/);
    assert.match(shortcutProblem('Mod+,', 'paletteKey', DEFAULT_SHORTCUTS, false) ?? '', /Ctrl\+, 已经用在「打开或关闭设置」/);
    assert.match(shortcutProblem(null, 'paletteKey', DEFAULT_SHORTCUTS, true) ?? '', /要带上 ⌘/);
    for (const bad of [null, '', 'K', 'Mod+', 'Mod+C', 'Shift+K', '<b>']) assert.equal(parseShortcut(bad, 'settingsKey'), 'Mod+,');
    const store = { getItem: (k: string) => (k === HARBOR_PREF_KEYS.paletteKey ? 'Mod+Shift+P' : null), setItem: () => undefined, removeItem: () => undefined };
    assert.equal(readHarborPrefs(store).paletteKey, 'Mod+Shift+P');
    assert.equal(readHarborPrefs(store).settingsKey, 'Mod+,');
  });

  it('按平台显示', () => {
    assert.equal(formatShortcut('Mod+Alt+Shift+K', true), '⌥⇧⌘K');
    assert.equal(formatShortcut('Mod+Alt+Shift+K', false), 'Ctrl+Alt+Shift+K');
  });
});
