/**
 * 原生对话（ADR-0004）的辅助件：同目录排队、可暂停的计时、步骤摘要与脱敏。
 * 对话由用户在场使用，权限交给工具自己；这里不做任何拦截。
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

import { redactLine } from '../runtime/raw-log.ts';
import type { ChatStepSummary } from '../db/store.ts';
import { stepSummary } from './bot-chat.ts';

const COMMAND_MAX = 300;
const VALUE_MAX = 20_000;

/** 同一真实目录里的对话按先后排队；后台任务在独立 Worktree 里跑，不参与 */
export class DirectoryQueue {
  private entries: Array<{ readonly threadId: string; readonly dir: string }> = [];

  enter(threadId: string, dir: string): void {
    this.leave(threadId);
    this.entries.push({ threadId, dir: realpathSync.native(dir) });
  }

  leave(threadId: string): void {
    this.entries = this.entries.filter((e) => e.threadId !== threadId);
  }

  /** 正在用（或排队要用）某个目录的对话 */
  user(dir: string): string | null {
    const real = realpathSync.native(dir);
    return this.entries.find((e) => e.dir === real)?.threadId ?? null;
  }

  /** 排在前面、还没结束的对话；没有则可以开始 */
  blocker(threadId: string): string | null {
    const i = this.entries.findIndex((e) => e.threadId === threadId);
    return this.entries.slice(0, Math.max(i, 0)).find((e) => e.dir === this.entries[i]?.dir)?.threadId ?? null;
  }
}

/** 轮次计时：等用户处理授权或提问时暂停 */
export class TurnClock {
  private remaining: number;
  private since = 0;
  private waiting = 0;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onTimeout: () => void;

  constructor(ms: number, onTimeout: () => void) {
    this.remaining = ms;
    this.onTimeout = onTimeout;
    this.arm();
  }

  private arm(): void {
    this.since = Date.now();
    this.timer = setTimeout(this.onTimeout, Math.max(this.remaining, 0));
  }

  pause(): void {
    if (this.waiting++ > 0 || this.stopped) return;
    clearTimeout(this.timer);
    this.remaining -= Date.now() - this.since;
  }

  resume(): void {
    if (--this.waiting === 0 && !this.stopped) this.arm();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

/** 落库与展示前脱敏；超长文字截断并注明 */
export function redactForChat(value: unknown, secrets: readonly string[] = []): unknown {
  const text = JSON.stringify(value, (_k, v: unknown) => (typeof v === 'string' && v.length > VALUE_MAX ? `${v.slice(0, VALUE_MAX)}……（共 ${v.length} 字，后面省略）` : v));
  return text === undefined ? null : JSON.parse(redactLine(text, secrets));
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** 编辑类工具涉及的文件：工作目录内用相对路径 */
export function editedFiles(toolName: string, input: unknown, cwd: string): string[] {
  if (!EDIT_TOOLS.has(toolName)) return [];
  const o = (input ?? {}) as Record<string, unknown>;
  const list = [o.file_path, o.notebook_path, ...(Array.isArray(o.file_paths) ? o.file_paths : [])].filter((p): p is string => typeof p === 'string' && p !== '');
  return list.map((p) => {
    const rel = path.relative(cwd, path.resolve(cwd, p));
    return (rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p).replaceAll('\\', '/');
  });
}

/** 对话里显示的一步：命令和改动的文件都给用户看（命令先脱敏） */
export function nativeStep(toolName: string, input: unknown, cwd: string): { step: ChatStepSummary; file: string | null } {
  const command = (input as { command?: unknown } | null)?.command;
  if (toolName === 'Bash' && typeof command === 'string') {
    const line = redactLine(command, []).replace(/\s+/g, ' ').trim();
    return { step: { tool: 'Bash', summary: line.length > COMMAND_MAX ? `${line.slice(0, COMMAND_MAX - 1)}…` : line }, file: null };
  }
  const edited = editedFiles(toolName, input, cwd);
  if (edited.length) return { step: { tool: toolName, summary: edited.join('、') }, file: null };
  return stepSummary(toolName, input, cwd);
}
