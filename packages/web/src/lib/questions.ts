/**
 * 结构化提问的界面侧规范化（与 Daemon src/company/questions.ts 同规则）：字符串 → 开放式问题；
 * 对象做形状防御（选项、推荐项越界时降级）。所有文字都是员工 / 主管写的不可信数据，只按纯文本渲染。
 */
export interface UiQuestion {
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly detail?: string }>;
  readonly recommended: number | null;
  readonly whyRecommended: string | null;
  readonly recommender: 'Bot' | '协调 Agent';
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

export function questionsOfResult(result: unknown): UiQuestion[] {
  const r = (result ?? null) as { open_questions?: unknown; summary?: unknown } | null;
  const raw = Array.isArray(r?.open_questions) ? r.open_questions : [];
  const out = raw.flatMap((q): UiQuestion[] => {
    if (typeof q === 'string') return q.trim() ? [{ question: q, options: [], recommended: null, whyRecommended: null, recommender: 'Bot' }] : [];
    const o = (q ?? null) as { question?: unknown; options?: unknown; recommended?: unknown; why_recommended?: unknown } | null;
    const question = str(o?.question);
    if (!question) return [];
    const options = (Array.isArray(o?.options) ? o.options : []).flatMap((x) => {
      const label = str((x as { label?: unknown } | null)?.label);
      const detail = str((x as { detail?: unknown } | null)?.detail);
      return label ? [detail ? { label, detail } : { label }] : [];
    });
    const rec = typeof o?.recommended === 'number' && Number.isInteger(o.recommended) && o.recommended >= 0 && o.recommended < options.length ? o.recommended : null;
    return [{ question, options, recommended: rec, whyRecommended: rec === null ? null : str(o?.why_recommended), recommender: 'Bot' }];
  });
  const summary = str(r?.summary);
  if (!out.length && summary) return [{ question: summary, options: [], recommended: null, whyRecommended: null, recommender: 'Bot' }];
  return out;
}

export function questionOfBossAsk(q: { question: string; options: readonly string[]; recommended?: number | null } | null): UiQuestion[] {
  if (!q) return [];
  const rec = typeof q.recommended === 'number' && q.recommended >= 0 && q.recommended < q.options.length ? q.recommended : null;
  return [{ question: q.question, options: q.options.map((label) => ({ label })), recommended: rec, whyRecommended: null, recommender: '协调 Agent' }];
}

/** 任务指示的显示文字。库里的内容同时会发给 Bot，开头的称呼只在显示时换掉 */
export function noteText(note: string): string {
  return note
    .replace(/^老板：/, '')
    .replace(/^老板审核反馈：/, '审核反馈：')
    .replace(/^主管代答（/, '协调 Agent 代答（')
    .replace(/^主管审核反馈：/, '协调 Agent 审核反馈：')
    .replace(/^老板(选择|答复)：/gm, '你的$1：')
    .replace(/^主管(选择|答复)：/gm, '协调 Agent $1：')
    .replace(/（员工推荐）$/gm, '（Bot 推荐）')
    .replace(/（主管推荐）$/gm, '（协调 Agent 推荐）');
}
