/**
 * 结构化提问（docs/20261203-结构化提问选项设计.md）：员工 `open_questions` 与主管 `ask_boss` 共用。
 *
 * - 员工输出是不可信数据：Schema 限长限量；`recommended` 越界、选项数不在 2~6、label 重复一律校验失败（不静默修正）。
 * - 规范化：字符串 → `{ question }`；界面、主管 Prompt、知识库只消费规范化结果，数据库保留员工原样输出。
 * - 答复：老板 / 主管提交 `answers[]`（选第几个选项或自己写），**注入员工的文字由服务端确定性生成**。
 */
import { z } from 'zod';

export const QUESTION_MAX_OPTIONS = 6;

const OptionSchema = z.object({ label: z.string().trim().min(1).max(200), detail: z.string().max(1000).optional() }).strict();

export const QuestionObjectSchema = z
  .object({
    question: z.string().trim().min(1).max(2000),
    options: z.array(OptionSchema).min(2).max(QUESTION_MAX_OPTIONS).optional(),
    recommended: z.number().int().min(0).optional(),
    why_recommended: z.string().max(1000).optional(),
  })
  .strict()
  .superRefine((q, ctx) => {
    const n = q.options?.length ?? 0;
    if (q.recommended !== undefined && q.recommended >= n) ctx.addIssue({ code: 'custom', message: `recommended 越界（共 ${n} 个选项）`, path: ['recommended'] });
    if (q.why_recommended !== undefined && q.recommended === undefined) ctx.addIssue({ code: 'custom', message: 'why_recommended 需要同时给 recommended', path: ['why_recommended'] });
    const labels = (q.options ?? []).map((o) => o.label.trim());
    if (new Set(labels).size !== labels.length) ctx.addIssue({ code: 'custom', message: '选项 label 重复', path: ['options'] });
  });

/** TaskResult.open_questions 的一项：字符串（旧格式）或带选项的对象 */
export const OpenQuestionSchema = z.union([z.string().max(2000), QuestionObjectSchema]);

export interface NormalizedQuestion {
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly detail?: string | undefined }>;
  readonly recommended: number | null;
  readonly whyRecommended: string | null;
  /** 谁给的推荐：员工提问为「员工」，主管 ask_boss 为「主管」 */
  readonly recommender: '员工' | '主管';
}

/**
 * 从任务结果中取出规范化的问题列表。宽进：结果来自数据库（入库前已校验），这里只做形状防御；
 * 没有 open_questions 时用 summary 兜底成一个开放式问题（与旧行为一致）。
 */
export function questionsOfResult(result: unknown): NormalizedQuestion[] {
  const r = (result ?? null) as { open_questions?: unknown; summary?: unknown } | null;
  const raw = Array.isArray(r?.open_questions) ? r.open_questions : [];
  const out = raw.flatMap((q): NormalizedQuestion[] => {
    if (typeof q === 'string') return q.trim() ? [{ question: q, options: [], recommended: null, whyRecommended: null, recommender: '员工' }] : [];
    const p = QuestionObjectSchema.safeParse(q);
    if (!p.success) return [];
    return [{ question: p.data.question, options: p.data.options ?? [], recommended: p.data.recommended ?? null, whyRecommended: p.data.why_recommended ?? null, recommender: '员工' }];
  });
  if (!out.length && typeof r?.summary === 'string' && r.summary.trim()) return [{ question: r.summary, options: [], recommended: null, whyRecommended: null, recommender: '员工' }];
  return out;
}

/** 主管 ask_boss 登记的问题 → 规范化（单个问题） */
export function questionOfBossAsk(q: { question: string; options: readonly string[]; recommended?: number | null } | null): NormalizedQuestion[] {
  if (!q) return [];
  const rec = typeof q.recommended === 'number' && q.recommended >= 0 && q.recommended < q.options.length ? q.recommended : null;
  return [{ question: q.question, options: q.options.map((label) => ({ label })), recommended: rec, whyRecommended: null, recommender: '主管' }];
}

/** 老板 / 主管的结构化答复：index 第几个问题；option 选中的选项下标，null = 自己写（此时 text 必填） */
export const AnswersSchema = z
  .array(z.object({ index: z.number().int().min(0), option: z.number().int().min(0).nullable(), text: z.string().trim().max(5000).optional() }).strict())
  .min(1)
  .max(50);
export type Answers = z.infer<typeof AnswersSchema>;

export class AnswerInvalidError extends Error {}

/** 校验答复与问题匹配（越界、重复、自己写却没写内容都拒绝） */
export function checkAnswers(questions: readonly NormalizedQuestion[], answers: Answers): void {
  if (!questions.length) throw new AnswerInvalidError('没有待答复的问题');
  const seen = new Set<number>();
  for (const a of answers) {
    const q = questions[a.index];
    if (!q) throw new AnswerInvalidError(`问题序号 ${a.index} 越界（共 ${questions.length} 个问题）`);
    if (seen.has(a.index)) throw new AnswerInvalidError(`问题 ${a.index + 1} 重复答复`);
    seen.add(a.index);
    if (a.option === null) {
      if (!a.text) throw new AnswerInvalidError(`问题 ${a.index + 1}：自己写答复时内容不能为空`);
    } else if (a.option >= q.options.length) {
      throw new AnswerInvalidError(`问题 ${a.index + 1} 的选项序号 ${a.option} 越界（共 ${q.options.length} 个选项）`);
    }
  }
}

/** 单个问题的答复文字（不含问题本身）；用于注入与知识库 */
function choiceLines(q: NormalizedQuestion, a: Answers[number] | undefined, who: string): string[] {
  if (!a) return [`${who}未答复`];
  const lines: string[] = [];
  if (a.option !== null) {
    const o = q.options[a.option] as { label: string };
    lines.push(`${who}选择：${o.label}${q.recommended === a.option ? `（${q.recommender}推荐）` : ''}`);
    if (a.text) lines.push(`补充：${a.text}`);
  } else {
    lines.push(`${who}答复：${a.text ?? ''}`);
  }
  return lines;
}

/**
 * 确定性生成注入员工的答复文字（先 checkAnswers）。extra 是额外的自由说明（旧的 note 字段），追加为「其他说明」。
 */
export function formatAnswers(questions: readonly NormalizedQuestion[], answers: Answers, who: string, extra?: string): string {
  checkAnswers(questions, answers);
  const byIndex = new Map(answers.map((a) => [a.index, a]));
  const blocks = questions.map((q, i) => [`问题 ${i + 1}：${q.question}`, ...choiceLines(q, byIndex.get(i), who)].join('\n'));
  if (extra?.trim()) blocks.push(`其他说明：${extra.trim()}`);
  return blocks.join('\n\n');
}

/** 知识库条目（每个已答复的问题一条）：问题 + 全部选项 + 选择（是否与员工推荐一致）+ 补充 */
export function knowledgeOfAnswers(questions: readonly NormalizedQuestion[], answers: Answers, source: string): Array<{ question: string; answer: string }> {
  checkAnswers(questions, answers);
  return answers.map((a) => {
    const q = questions[a.index] as NormalizedQuestion;
    // 知识库会显示给用户：用界面上的叫法
    const by = q.recommender === '主管' ? '协调 Agent ' : ' Bot ';
    const lines: string[] = [];
    if (q.options.length) {
      lines.push('可选方案：');
      q.options.forEach((o, i) => lines.push(`${i + 1}. ${o.label}${o.detail ? `：${o.detail}` : ''}${q.recommended === i ? `（${by.trim()} 推荐）` : ''}`));
      lines.push('');
    }
    if (a.option !== null) {
      const o = q.options[a.option] as { label: string };
      const agree = q.recommended === null ? '' : q.recommended === a.option ? `，与${by}推荐一致` : `，没有采纳${by}推荐`;
      lines.push(`用户选择：${o.label}${agree}`);
      if (a.text) lines.push(`理由 / 补充：${a.text}`);
    } else {
      lines.push(`用户答复：${a.text ?? ''}`);
    }
    lines.push('', `来源：${source}`);
    return { question: q.question, answer: lines.join('\n') };
  });
}

/** 主管 Prompt / task_inspect 里展示的问题文字（选项编号从 0 开始，与 answers.option 一致） */
export function describeQuestions(questions: readonly NormalizedQuestion[]): string {
  if (!questions.length) return '（员工没有写明问题）';
  return questions
    .map((q, i) => {
      const head = `[${i}] ${q.question}`;
      if (!q.options.length) return `${head}\n    （开放式问题）`;
      const opts = q.options.map((o, k) => `    (${k}) ${o.label}${o.detail ? `：${o.detail}` : ''}${q.recommended === k ? ` ← ${q.recommender}推荐` : ''}`).join('\n');
      return `${head}\n${opts}${q.whyRecommended ? `\n    推荐理由：${q.whyRecommended}` : ''}`;
    })
    .join('\n');
}
