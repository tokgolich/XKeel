/**
 * 越界强制拦截（规格 20261226-trusted-handoff-review，AC-12 ~ AC-16）：
 * - 只对声明了 owned_paths 的任务生效；这里是严格的单向匹配，`path-conflict.ts` 的宽松判断只用于开工前提醒；
 * - 清单直接从 Git 读取、不截断，并关闭改名识别：改名会同时列出旧路径（删除）和新路径（新增）；
 * - 读不到改动时返回 unknown，调用方一律按不能合并处理；
 * - `key` 是本次全部改动内容的指纹：用户的允许只对同一份改动有效。
 *   合入目标分支的新提交一般不影响它；双方改了同一个文件时内容会变，要重新允许。
 */
import { createHash } from 'node:crypto';

import { taskRange } from './diff-review.ts';
import { runSafeGit } from './git-ops.ts';
import { normalizeOwnedPath } from './path-conflict.ts';

/** 事件和提示里最多列出的文件数；接口返回完整清单 */
export const SCOPE_FILES_SAMPLE = 50;

export type ScopeStatus = 'unrestricted' | 'inside' | 'outside' | 'allowed' | 'unknown';

export interface TaskScope {
  readonly status: ScopeStatus;
  readonly declared: readonly string[];
  /** 越界文件（按路径排序，完整） */
  readonly files: readonly string[];
  readonly head: string | null;
  readonly key: string | null;
}

/** 通用通配匹配：回溯只需回到最近一个星号，最坏 O(n × m) */
function wildcard(n: number, m: number, isStar: (p: number) => boolean, eq: (t: number, p: number) => boolean): boolean {
  let t = 0;
  let p = 0;
  let star = -1;
  let mark = 0;
  while (t < n) {
    if (p < m && isStar(p)) {
      star = p++;
      mark = t;
    } else if (p < m && eq(t, p)) {
      t++;
      p++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (p < m && isStar(p)) p++;
  return p === m;
}

const segmentMatches = (text: string, pattern: string): boolean =>
  pattern.includes('*') ? wildcard(text.length, pattern.length, (p) => pattern[p] === '*', (t, p) => text[t] === pattern[p]) : text === pattern;

/** 文件是否在声明范围内：`*` 只匹配单层，`**` 跨层，其余字符按原样比较；不带星号结尾的路径表示该文件或该目录下全部内容 */
export function matchesOwnedPath(file: string, rawPattern: string): boolean {
  const pattern = normalizeOwnedPath(rawPattern);
  if (!pattern) return false;
  if (pattern === '.') return true;
  const want = pattern.split('/');
  if (!(want.at(-1) as string).includes('*')) want.push('**');
  const have = file.split('/');
  return wildcard(have.length, want.length, (p) => want[p] === '**', (t, p) => segmentMatches(have[t] as string, want[p] as string));
}

export const outsideOwnedPaths = (files: Iterable<string>, owned: readonly string[]): string[] =>
  [...new Set(files)].filter((f) => !owned.some((p) => matchesOwnedPath(f, p))).sort();

/** 读取任务改动并和声明比较；不含“已允许”的判断（由调用方按 key 查记录） */
export async function readTaskScope(repo: string, planId: string, taskId: string, declared: readonly string[], start: string | null): Promise<TaskScope> {
  if (!declared.length) {
    // head 供界面判断审查结论是不是针对旧版本；读不到不影响结论
    const range = await taskRange(repo, planId, taskId).catch(() => null);
    return { status: 'unrestricted', declared, files: [], head: range?.head ?? null, key: null };
  }
  try {
    const range = await taskRange(repo, planId, taskId);
    if (!range) return { status: 'unknown', declared, files: [], head: null, key: null };
    let { base } = range;
    if (base === range.head) {
      // 起点等于终点：要么真的没有改动，要么是快进合并后找不到合并点。后者不能当作“没有改动”，
      // 改从任务分支创建时的提交算起（可能多算进别人的文件，宁可多问一次）；没有记录就按读不到处理
      if (!start) return { status: 'unknown', declared, files: [], head: range.head, key: null };
      base = start;
    }
    const out = (
      await runSafeGit(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', base, range.head], { cwd: repo })
    ).stdout;
    // `:旧模式 新模式 旧对象 新对象 状态\0路径\0`
    const paths = out.split('\0').filter((_, i) => i % 2 === 1);
    const files = outsideOwnedPaths(paths, declared);
    return { status: files.length ? 'outside' : 'inside', declared, files, head: range.head, key: createHash('sha256').update(out).digest('hex') };
  } catch {
    return { status: 'unknown', declared, files: [], head: null, key: null };
  }
}
