/**
 * Daemon 的客观核对（公司模型修订 §7.2）：不信员工自述，把可疑之处作为“疑点”交给主管验收时参考。
 * - 完成却没给任何依据；
 * - 依据引用的文件在任务 Worktree 里不存在（Worktree 已清理时不核对），或指向 Worktree 之外；
 * - 自述验证通过，但 Daemon 实测 verify_cmd 失败。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

import type { TaskResult } from '@xkeel/core';

import { outsideOwnedPaths } from '../runtime/scope-gate.ts';

const NEGATED = /(未|没|没有|不|无法)(能)?(全部)?(通过|成功)|\bfail(ed|s|ing|ure)?\b|\bnot (all )?pass/i;
const PASS_CLAIM = /(测试|验证|校验)?(全部)?(通过|成功)|\b(pass(ed|es)?|succeed(ed|s)?|success(ful)?|all green)\b/i;

/** 依据里像文件引用的部分：`path`、`path:12`、`path:12-30`；链接与命令不核对 */
function fileRef(source: string): string | null {
  const s = source.trim().replace(/^`|`$/g, '');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null;
  const m = /^([^\s:]+?\.[A-Za-z0-9]+|[^\s:]+\/[^\s:]+)(?::\d+(?:-\d+)?)?$/.exec(s);
  return m ? (m[1] as string) : null;
}

export function evidenceSuspicions(input: {
  result: unknown;
  worktreePath: string | null;
  verify: unknown;
  diffFiles?: readonly { path: string; oldPath?: string }[] | null;
  ownedPaths?: readonly string[];
}): string[] {
  const out: string[] = [];

  // 1. 事后越界修改审计：不依赖员工自述，直接拿 Daemon 客观采集的 diffFiles 与声明的 ownedPaths 交叉核对
  if (input.ownedPaths?.length && input.diffFiles?.length) {
    const outside = outsideOwnedPaths(
      input.diffFiles.flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])),
      input.ownedPaths,
    );
    if (outside.length) {
      const sample = outside.slice(0, 6).join('、');
      out.push(`实际改动越出声明的文件写入边界（owned_paths）：${sample}${outside.length > 6 ? ` 等共 ${outside.length} 个文件` : ''}`);
    }
  }

  const result = input.result as TaskResult | null;
  if (!result || typeof result !== 'object') return out;
  const evidence = Array.isArray(result.evidence) ? result.evidence : [];
  if (result.status === 'completed' && !evidence.length) out.push('Bot 没有给出任何依据（evidence 为空）：没有依据的结论应打回');
  if (input.worktreePath) {
    const root = path.resolve(input.worktreePath);
    // 任务合并后 Worktree 会被清理：此时无法核对文件是否存在（不误报），只核对是否越界
    const alive = existsSync(root);
    for (const e of evidence) {
      const ref = fileRef(e.source);
      if (!ref) continue;
      const abs = path.resolve(root, ref);
      const rel = path.relative(root, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) out.push(`依据引用了任务工作区之外的文件：${e.source}`);
      else if (alive && !existsSync(abs)) out.push(`依据引用的文件不存在：${e.source}（结论：${e.claim.slice(0, 200)}）`);
    }
  }
  const verify = input.verify as { passed?: boolean } | null;
  if (verify && verify.passed === false && PASS_CLAIM.test(result.verification_notes ?? '') && !NEGATED.test(result.verification_notes ?? '')) {
    out.push('Bot 自述验证通过，但 Daemon 实测 verify_cmd 失败：自述与实测不符');
  }
  return out;
}
