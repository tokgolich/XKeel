/**
 * 结构化提问的界面侧规范化（与 Daemon src/company/questions.ts 同规则）：字符串 → 开放式问题；
 * 对象做形状防御（选项、推荐项越界时降级）。所有文字都是员工 / 主管写的不可信数据，只按纯文本渲染。
 */
export interface UiQuestion {
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly detail?: string }>;
  readonly recommended: number | null;
  readonly whyRecommended: string | null;
  readonly recommender: '员工' | '主管';
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

export function questionsOfResult(result: unknown): UiQuestion[] {
  const r = (result ?? null) as { open_questions?: unknown; summary?: unknown } | null;
  const raw = Array.isArray(r?.open_questions) ? r.open_questions : [];
  const out = raw.flatMap((q): UiQuestion[] => {
    if (typeof q === 'string') return q.trim() ? [{ question: q, options: [], recommended: null, whyRecommended: null, recommender: '员工' }] : [];
    const o = (q ?? null) as { question?: unknown; options?: unknown; recommended?: unknown; why_recommended?: unknown } | null;
    const question = str(o?.question);
    if (!question) return [];
    const options = (Array.isArray(o?.options) ? o.options : []).flatMap((x) => {
      const label = str((x as { label?: unknown } | null)?.label);
      const detail = str((x as { detail?: unknown } | null)?.detail);
      return label ? [detail ? { label, detail } : { label }] : [];
    });
    const rec = typeof o?.recommended === 'number' && Number.isInteger(o.recommended) && o.recommended >= 0 && o.recommended < options.length ? o.recommended : null;
    return [{ question, options, recommended: rec, whyRecommended: rec === null ? null : str(o?.why_recommended), recommender: '员工' }];
  });
  const summary = str(r?.summary);
  if (!out.length && summary) return [{ question: summary, options: [], recommended: null, whyRecommended: null, recommender: '员工' }];
  return out;
}

export function questionOfBossAsk(q: { question: string; options: readonly string[]; recommended?: number | null } | null): UiQuestion[] {
  if (!q) return [];
  const rec = typeof q.recommended === 'number' && q.recommended >= 0 && q.recommended < q.options.length ? q.recommended : null;
  return [{ question: q.question, options: q.options.map((label) => ({ label })), recommended: rec, whyRecommended: null, recommender: '主管' }];
}
