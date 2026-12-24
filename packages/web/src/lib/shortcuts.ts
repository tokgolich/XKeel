/**
 * 可自定义的全局快捷键：写成 `Mod+Alt+Shift+K`，Mod 指 ⌘ 或 Ctrl（两个都认）。
 * 只处理文本，不碰 DOM；存取在 harbor-prefs.ts。
 */
export type ShortcutAction = 'paletteKey' | 'settingsKey';

export const SHORTCUT_LABEL: Readonly<Record<ShortcutAction, string>> = { paletteKey: '全局搜索与快速跳转', settingsKey: '打开或关闭设置' };
export const DEFAULT_SHORTCUTS: Readonly<Record<ShortcutAction, string>> = { paletteKey: 'Mod+K', settingsKey: 'Mod+,' };

export interface KeyLike {
  readonly key: string;
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly getModifierState?: (key: string) => boolean;
}

const PUNCT: Readonly<Record<string, string>> = { Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`' };
const VALID = /^Mod\+(Alt\+)?(Shift\+)?([A-Z0-9]|[,./;'[\]\\\-=`])$/;

/** 浏览器、系统或文字编辑自己要用，抢了会出问题，或者根本收不到 */
const RESERVED = new Set([
  ...[...'ACVXZYTNWQRLMHPSF0123456789-='].map((k) => `Mod+${k}`),
  ...[...'TNWQRZVCIJ'].map((k) => `Mod+Shift+${k}`),
]);

/** 主键：字母按实际打出来的算；Option 变形、Shift 上档或非拉丁键盘按物理键位算 */
function mainKey(e: KeyLike): string | null {
  if (/^[a-z]$/i.test(e.key)) return e.key.toUpperCase();
  if (!e.shiftKey && !e.altKey && Object.values(PUNCT).includes(e.key)) return e.key;
  const m = /^(?:Key([A-Z])|Digit(\d))$/.exec(e.code);
  return m?.[1] ?? m?.[2] ?? PUNCT[e.code] ?? null;
}

/** 按下的组合；只按了修饰键、没带 ⌘/Ctrl，或是 AltGr 打字时为 null */
export function comboOf(e: KeyLike): string | null {
  if (!(e.metaKey || e.ctrlKey) || e.getModifierState?.('AltGraph')) return null;
  const k = mainKey(e);
  return k ? `Mod+${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${k}` : null;
}

export const isModifier = (key: string): boolean => ['Meta', 'Control', 'Alt', 'Shift', 'AltGraph', 'CapsLock', 'Fn'].includes(key);

export function parseShortcut(raw: string | null, action: ShortcutAction): string {
  return raw && VALID.test(raw) && !RESERVED.has(raw) ? raw : DEFAULT_SHORTCUTS[action];
}

/** 这个组合能不能给 action 用；能用返回 null，不能用返回原因 */
export function shortcutProblem(combo: string | null, action: ShortcutAction, current: Readonly<Record<ShortcutAction, string>>, mac: boolean): string | null {
  if (!combo) return `要带上 ${mac ? '⌘' : 'Ctrl'}，再加一个字母、数字或符号`;
  if (RESERVED.has(combo)) return `${formatShortcut(combo, mac)} 是浏览器或系统常用的按键，换一个吧`;
  const used = (Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]).find((a) => a !== action && current[a] === combo);
  return used ? `${formatShortcut(combo, mac)} 已经用在「${SHORTCUT_LABEL[used]}」上了` : null;
}

export function formatShortcut(combo: string, mac: boolean): string {
  const parts = combo.split('+');
  if (!mac) return parts.map((p) => (p === 'Mod' ? 'Ctrl' : p)).join('+');
  return `${parts.includes('Alt') ? '⌥' : ''}${parts.includes('Shift') ? '⇧' : ''}⌘${parts.at(-1)}`;
}

export function isMac(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}
