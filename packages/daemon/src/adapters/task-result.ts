/**
 * TaskResult（RFC §7.2）的校验与提取：Claude 走原生 --json-schema；
 * 不支持原生结构化产出的工具（agy ACP）从最终文本末尾的 JSON 块中提取。
 * 员工输出属于不可信数据：只接受严格符合 Schema 的对象，否则返回 null，由 Daemon 兜底封装。
 */
import type { TaskResult } from '@minkgo/core';
import { z } from 'zod';

import { OpenQuestionSchema } from '../company/questions.ts';

export const TaskResultSchema = z
  .object({
    status: z.enum(['completed', 'needs_input', 'blocked']),
    summary: z.string().max(20_000),
    changed_files: z.array(z.string().max(1000)).max(500),
    verification_notes: z.string().max(20_000),
    open_questions: z.array(OpenQuestionSchema).max(50),
    evidence: z
      .array(z.object({ claim: z.string().max(2000), source: z.string().max(2000) }).strict())
      .max(100)
      .optional(),
  })
  .strict();

/** 给 `claude --json-schema` 用的 JSON Schema 字符串（claude 不认识 draft 2020-12 的 `$schema` 声明，去掉） */
export const TASK_RESULT_JSON_SCHEMA = JSON.stringify((({ $schema: _ignored, ...rest }) => rest)(z.toJSONSchema(TaskResultSchema) as Record<string, unknown>));

export function parseTaskResult(value: unknown): TaskResult | null {
  const r = TaskResultSchema.safeParse(value);
  if (!r.success) return null;
  const { evidence, ...rest } = r.data;
  return evidence ? { ...rest, evidence } : rest;
}

/** 从文本中提取最后一个能通过校验的 TaskResult（优先 ```json 代码块，其次裸 JSON 对象） */
export function extractTaskResult(text: string): TaskResult | null {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)) candidates.push(m[1] as string);
  const lastBrace = text.lastIndexOf('{"status"');
  if (lastBrace >= 0) candidates.push(text.slice(lastBrace));
  for (const c of candidates.reverse()) {
    const trimmed = c.trim();
    const end = trimmed.lastIndexOf('}');
    if (end < 0) continue;
    try {
      const parsed = parseTaskResult(JSON.parse(trimmed.slice(0, end + 1)));
      if (parsed) return parsed;
    } catch {
      // 不是合法 JSON，继续尝试下一个候选
    }
  }
  return null;
}
