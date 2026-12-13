/**
 * ⌘K / Ctrl+K 命令面板（多 Bot 聊天工作台设计 §6.3）：原生 <dialog>，上下键选择、Enter 执行、Esc 关闭并把焦点还给原处。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { STATE_LABEL } from '../lib/actions.ts';
import { THEME_LABEL, THEME_MODES } from '../lib/theme.ts';
import type { Overview } from '../lib/types.ts';
import { go, useTheme } from './hooks.tsx';

interface Command {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly run: () => void;
}

export function CommandPalette(props: { overview: Overview; open: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [, setMode] = useTheme();
  const o = props.overview;

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = [
      { id: 'inbox', label: '收件箱', hint: '跳转', run: () => go({ view: 'inbox' }) },
      { id: 'plans', label: '计划与任务', hint: '跳转', run: () => go({ view: 'plans' }) },
      { id: 'automations', label: '自动化', hint: '跳转', run: () => go({ view: 'automations' }) },
      { id: 'usage', label: '用量', hint: '跳转', run: () => go({ view: 'usage' }) },
      ...o.employees.map((e) => ({ id: `bot:${e.id}`, label: e.name, hint: e.id === o.chief?.id ? '总控' : `员工 · ${e.roleName}`, run: () => go({ view: 'bot', id: e.id }) })),
      ...o.projects.map((p) => ({ id: `project:${p.id}`, label: p.name, hint: '项目', run: () => go({ view: 'project', id: p.id }) })),
      ...[...o.plans].reverse().slice(0, 30).map((p) => ({ id: `plan:${p.id}`, label: p.title, hint: `计划 · ${STATE_LABEL[p.state] ?? p.state}`, run: () => go({ view: 'plan', id: p.id }) })),
      ...THEME_MODES.map((m) => ({
        id: `theme:${m}`,
        label: `主题：${THEME_LABEL[m]}`,
        hint: m === 'clay' ? '外观 · Clay 黏土奶油默认' : '外观',
        run: () => setMode(m),
      })),
    ];
    const needle = q.trim().toLowerCase();
    return needle ? list.filter((c) => `${c.label} ${c.hint} ${c.id}`.toLowerCase().includes(needle)) : list;
  }, [o, q, setMode]);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (props.open && !d.open) {
      // 搜索词在关闭时清空：若在这里清空，状态更新会晚于 showModal，打开瞬间输入的字会被吞掉
      returnFocus.current = document.activeElement;
      d.showModal();
      input.current?.focus();
    } else if (!props.open && d.open) {
      d.close();
    }
  }, [props.open]);

  const close = () => {
    setQ('');
    setSel(0);
    props.onClose();
    const el = returnFocus.current;
    if (el instanceof HTMLElement) el.focus();
  };
  const exec = (c: Command | undefined) => {
    if (!c) return;
    close();
    c.run();
  };

  return (
    <dialog
      ref={dialog}
      className="palette"
      aria-label="命令面板"
      data-testid="command-palette"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
    >
      <input
        ref={input}
        aria-label="搜索命令"
        placeholder="搜索员工、项目、计划，或输入“收件箱”“主题”…"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setSel(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setSel((s) => Math.min(s + 1, commands.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setSel((s) => Math.max(s - 1, 0));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            exec(commands[sel]);
          }
        }}
      />
      <ul role="listbox" aria-label="命令">
        {commands.length === 0 ? <li className="muted small empty">没有匹配的命令</li> : null}
        {commands.map((c, i) => (
          <li key={c.id} role="option" aria-selected={i === sel} className={i === sel ? 'active' : ''} onMouseEnter={() => setSel(i)} onClick={() => exec(c)}>
            <span className="truncate">{c.label}</span>
            <span className="muted small">{c.hint}</span>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
