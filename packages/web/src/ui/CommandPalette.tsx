/**
 * ⌘K / Ctrl+K 命令面板（多 Bot 工作台 + Harbor 全站导航）：
 * 原生 <dialog>，上下键选择、Enter 执行、Esc 关闭并同步把焦点还给触发元素；
 * 同时兼容旧壳与 Harbor 新壳（处于 HarborShellProvider 内时自动提供设置弹窗入口）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { STATE_LABEL } from '../lib/actions.ts';
import { DEFAULT_SHORTCUTS, formatShortcut, isMac } from '../lib/shortcuts.ts';
import { THEME_LABEL, THEME_MODES } from '../lib/theme.ts';
import type { Overview } from '../lib/types.ts';
import { go, useTheme } from './hooks.tsx';
import { COMPANY_SETTINGS_TAB, DIAGNOSTICS_SETTINGS_TAB, TOOLS_SETTINGS_TAB, TRUST_SETTINGS_TAB, USAGE_SETTINGS_TAB, useOptionalHarborShell } from './harbor/shell-context.tsx';

interface Command {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly run: () => void;
}

export interface CommandPaletteProps {
  readonly overview: Overview;
  readonly open: boolean;
  readonly onClose: () => void;
  /** 可选：打开设置弹窗回调（未传时自动复用 HarborShell 上下文） */
  readonly onOpenSettings?: (tab?: number) => void;
}

export function CommandPalette(props: CommandPaletteProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [, setMode] = useTheme();
  const harborShell = useOptionalHarborShell();
  const openSettings = props.onOpenSettings ?? harborShell?.openSettings;
  const settingsKey = harborShell?.prefs.settingsKey ?? DEFAULT_SHORTCUTS.settingsKey;
  const o = props.overview;

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = [
      { id: 'home', label: '工作台', hint: '跳转 · Harbor 首页', run: () => go({ view: 'home' }) },
      { id: 'inbox', label: '收件箱', hint: '跳转', run: () => go({ view: 'inbox' }) },
      { id: 'projects', label: '项目与任务', hint: '跳转', run: () => go({ view: 'projects' }) },
      { id: 'plans', label: '计划与任务', hint: '跳转', run: () => go({ view: 'plans' }) },
      { id: 'board', label: '任务看板', hint: '跳转', run: () => go({ view: 'board' }) },
      { id: 'flow', label: '协作编排', hint: '跳转 · 协作图与时间线', run: () => go({ view: 'flow' }) },
      { id: 'schedule', label: '运行调度', hint: '跳转 · 并发槽位与队列', run: () => go({ view: 'schedule' }) },
      { id: 'night', label: '过夜派发', hint: '跳转 · 就绪预检', run: () => go({ view: 'night' }) },
      { id: 'files', label: '交付中心', hint: '跳转 · 代码审阅', run: () => go({ view: 'files' }) },
      { id: 'team', label: '团队', hint: '跳转 · Bot 与档案', run: () => go({ view: 'team' }) },
      { id: 'kb', label: '知识库', hint: '跳转', run: () => go({ view: 'kb' }) },
      { id: 'automations', label: '自动化', hint: '跳转 · 定时任务', run: () => go({ view: 'automations' }) },
      { id: 'usage', label: '用量', hint: '设置 · Token 与费用', run: () => (openSettings ? openSettings(USAGE_SETTINGS_TAB) : go({ view: 'usage' })) },
      { id: 'tools', label: '工具与模型', hint: '设置 · 引擎状态与模型', run: () => (openSettings ? openSettings(TOOLS_SETTINGS_TAB) : go({ view: 'tools' })) },
      { id: 'trust', label: '执行权限', hint: '设置 · 沙箱与安全治理', run: () => (openSettings ? openSettings(TRUST_SETTINGS_TAB) : go({ view: 'trust' })) },
      { id: 'activity', label: '活动记录', hint: '跳转 · 事件流', run: () => go({ view: 'activity' }) },
      ...(openSettings
        ? [
            { id: 'settings:0', label: '设置', hint: `弹窗 · ${formatShortcut(settingsKey, isMac())}`, run: () => openSettings(0) },
            { id: 'settings:company', label: '设置：工作区', hint: '弹窗', run: () => openSettings(COMPANY_SETTINGS_TAB) },
            { id: 'settings:diagnostics', label: '设置：连接与诊断', hint: '弹窗', run: () => openSettings(DIAGNOSTICS_SETTINGS_TAB) },
          ]
        : []),
      ...o.employees.map((e) => ({
        id: `bot:${e.id}`,
        label: e.name,
        hint: e.id === o.chief?.id ? '协调 Agent' : `Bot · ${e.roleName}`,
        run: () => go({ view: 'bot', id: e.id }),
      })),
      ...o.projects.map((p) => ({
        id: `project:${p.id}`,
        label: p.name,
        hint: '项目',
        run: () => go({ view: 'project', id: p.id }),
      })),
      ...[...o.plans]
        .reverse()
        .slice(0, 30)
        .map((p) => ({
          id: `plan:${p.id}`,
          label: p.title,
          hint: `计划 · ${STATE_LABEL[p.state] ?? p.state}`,
          run: () => go({ view: 'plan', id: p.id }),
        })),
      ...THEME_MODES.map((m) => ({
        id: `theme:${m}`,
        label: `主题：${THEME_LABEL[m]}`,
        hint: m === 'system' ? '外观 · 跟随系统' : m === 'clay' ? '外观 · Clay 奶油' : '外观',
        run: () => setMode(m),
      })),
    ];
    const needle = q.trim().toLowerCase();
    return needle ? list.filter((c) => `${c.label} ${c.hint} ${c.id}`.toLowerCase().includes(needle)) : list;
  }, [o, openSettings, q, setMode]);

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
    if (dialog.current?.open) dialog.current.close();
    props.onClose();
    const el = returnFocus.current;
    returnFocus.current = null;
    if (el instanceof HTMLElement && el.isConnected) el.focus();
  };

  const exec = (c: Command | undefined) => {
    if (!c) return;
    close();
    c.run();
  };

  return (
    <dialog
      ref={dialog}
      className="palette xkharbor-modal"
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
        placeholder="搜索页面、Bot、项目、计划，或输入“收件箱”“设置”“主题”…"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setSel(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setSel((s) => Math.min(s + 1, Math.max(0, commands.length - 1)));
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
          <li
            key={c.id}
            role="option"
            aria-selected={i === sel}
            className={i === sel ? 'active' : ''}
            onMouseEnter={() => setSel(i)}
            onClick={() => exec(c)}
          >
            <span className="truncate">{c.label}</span>
            <span className="muted small">{c.hint}</span>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
