/**
 * 全局全中文右键菜单：替代 macOS WKWebView / 浏览器自带的英文网页右键菜单。
 * - 输入框 / 文本域：剪切、复制、粘贴、全选（兼容 React 受控输入）；
 * - 普通区域：复制选中内容、打开命令面板、快捷跳转、切换主题、刷新界面。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { getHarborPrefs } from '../lib/harbor-prefs.ts';
import { formatShortcut, isMac } from '../lib/shortcuts.ts';
import { nextMode, THEME_LABEL } from '../lib/theme.ts';
import { go, useTheme } from './hooks.tsx';

type EditableEl = HTMLInputElement | HTMLTextAreaElement;

interface MenuItemDef {
  readonly kind: 'item';
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly run: () => void | Promise<void>;
}

interface MenuSepDef {
  readonly kind: 'sep';
  readonly id: string;
}

type MenuEntry = MenuItemDef | MenuSepDef;

interface MenuState {
  readonly x: number;
  readonly y: number;
  readonly editable: EditableEl | null;
  readonly selectedText: string;
}

function asEditable(target: EventTarget | null): EditableEl | null {
  if (!(target instanceof HTMLElement)) return null;
  const el = target.closest('input, textarea');
  if (el instanceof HTMLTextAreaElement) return el;
  if (el instanceof HTMLInputElement) {
    const t = el.type.toLowerCase();
    if (['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color'].includes(t)) return null;
    return el;
  }
  return null;
}

function setReactInputValue(el: EditableEl, next: string, caret: number): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, next);
  else el.value = next;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  try {
    el.setSelectionRange(caret, caret);
  } catch {
    // 部分 input 类型不支持 setSelectionRange
  }
}

async function copyText(text: string): Promise<void> {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } finally {
      ta.remove();
    }
  }
}

export function ContextMenu(props: { onOpenPalette?: () => void }) {
  const [state, setState] = useState<MenuState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useTheme();

  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      // 保留 Option+Shift+右键 作为开发者调试逃生口
      if (e.altKey && e.shiftKey) return;
      e.preventDefault();
      const editable = asEditable(e.target);
      let selectedText = '';
      if (editable) {
        const s = editable.selectionStart ?? 0;
        const end = editable.selectionEnd ?? 0;
        selectedText = end > s ? editable.value.slice(s, end) : '';
      } else {
        selectedText = window.getSelection()?.toString() ?? '';
      }
      setState({ x: e.clientX, y: e.clientY, editable, selectedText });
    };
    const close = () => setState(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setState(null);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      setState(null);
    };
    window.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, []);

  useLayoutEffect(() => {
    if (!state) {
      setPos(null);
      return;
    }
    const el = menuRef.current;
    const pad = 8;
    const w = el?.offsetWidth ?? 210;
    const h = el?.offsetHeight ?? 200;
    const left = Math.max(pad, Math.min(state.x, window.innerWidth - w - pad));
    const top = Math.max(pad, Math.min(state.y, window.innerHeight - h - pad));
    setPos({ left, top });
  }, [state]);

  if (!state) return null;

  const entries: MenuEntry[] = [];
  const ed = state.editable;
  const next = nextMode(mode);

  if (ed) {
    const ro = ed.readOnly || ed.disabled;
    const hasSel = state.selectedText.length > 0;
    entries.push(
      {
        kind: 'item',
        id: 'cut',
        label: '剪切',
        shortcut: '⌘X',
        disabled: ro || !hasSel,
        run: async () => {
          const s = ed.selectionStart ?? 0;
          const end = ed.selectionEnd ?? 0;
          if (end <= s) return;
          await copyText(ed.value.slice(s, end));
          ed.focus();
          setReactInputValue(ed, ed.value.slice(0, s) + ed.value.slice(end), s);
        },
      },
      {
        kind: 'item',
        id: 'copy',
        label: '复制',
        shortcut: '⌘C',
        disabled: !hasSel,
        run: () => copyText(state.selectedText),
      },
      {
        kind: 'item',
        id: 'paste',
        label: '粘贴',
        shortcut: '⌘V',
        disabled: ro,
        run: async () => {
          ed.focus();
          try {
            const clip = await navigator.clipboard.readText();
            const s = ed.selectionStart ?? ed.value.length;
            const end = ed.selectionEnd ?? ed.value.length;
            setReactInputValue(ed, ed.value.slice(0, s) + clip + ed.value.slice(end), s + clip.length);
          } catch {
            document.execCommand('paste');
          }
        },
      },
      { kind: 'sep', id: 'sep-ed' },
      {
        kind: 'item',
        id: 'select-all',
        label: '全选',
        shortcut: '⌘A',
        disabled: ed.value.length === 0,
        run: () => {
          ed.focus();
          ed.select();
        },
      },
    );
  } else {
    if (state.selectedText.trim().length > 0) {
      entries.push(
        {
          kind: 'item',
          id: 'copy-sel',
          label: '复制选中内容',
          shortcut: '⌘C',
          run: () => copyText(state.selectedText),
        },
        { kind: 'sep', id: 'sep-sel' },
      );
    }
    if (props.onOpenPalette) {
      const openPalette = props.onOpenPalette;
      entries.push(
        {
          kind: 'item',
          id: 'palette',
          label: '打开命令面板',
          shortcut: formatShortcut(getHarborPrefs().paletteKey, isMac()),
          run: () => openPalette(),
        },
        {
          kind: 'item',
          id: 'go-inbox',
          label: '前往收件箱',
          run: () => go({ view: 'inbox' }),
        },
        {
          kind: 'item',
          id: 'go-plans',
          label: '前往计划与任务',
          run: () => go({ view: 'plans' }),
        },
        { kind: 'sep', id: 'sep-nav' },
      );
    }
    entries.push(
      {
        kind: 'item',
        id: 'theme-next',
        label: `切换主题：${THEME_LABEL[next]}`,
        run: () => setMode(next),
      },
      {
        kind: 'item',
        id: 'reload',
        label: '刷新界面',
        shortcut: '⌘R',
        run: () => window.location.reload(),
      },
    );
  }

  return (
    <div
      ref={menuRef}
      className="ctx-menu"
      role="menu"
      aria-label="快捷菜单"
      data-testid="context-menu"
      style={{ left: pos?.left ?? state.x, top: pos?.top ?? state.y, opacity: pos ? 1 : 0 }}
    >
      {entries.map((entry) =>
        entry.kind === 'sep' ? (
          <div key={entry.id} className="ctx-sep" role="separator" />
        ) : (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            className="ctx-item"
            disabled={entry.disabled}
            onClick={() => {
              setState(null);
              void entry.run();
            }}
          >
            <span>{entry.label}</span>
            {entry.shortcut ? <kbd className="ctx-kbd">{entry.shortcut}</kbd> : null}
          </button>
        ),
      )}
    </div>
  );
}
