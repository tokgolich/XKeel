import { useContext, useState } from 'react';

import type { UiQuestion } from '../lib/questions.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { useAction } from './hooks.tsx';

/** 一个问题的答复草稿：选中的选项下标，'own' = 自己写；text 是补充说明或自己写的答复 */
type Draft = { choice: number | 'own' | null; text: string };

export interface AnswerBody {
  type: 'BOSS_ANSWERED';
  answers: Array<{ index: number; option: number | null; text?: string }>;
  saveToKb: boolean;
  kbScope: 'project' | 'company';
}

/**
 * 结构化提问答复（docs/20261203-结构化提问选项设计.md §5）：先选择、再统一提交（防误触、可一次答多个问题）。
 * 推荐项标「员工推荐 / 主管推荐」，不写成「推荐」，避免看起来像系统背书。注入员工的文字由服务端生成。
 */
export function QuestionForm(props: {
  questions: readonly UiQuestion[];
  asker: 'Bot' | '协调 Agent';
  submit: (body: AnswerBody) => Promise<unknown>;
  invalidate: readonly string[];
  onDone?: () => void;
}) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [drafts, setDrafts] = useState<Draft[]>(() => props.questions.map((q) => ({ choice: q.options.length ? null : 'own', text: '' })));
  const [saveToKb, setSaveToKb] = useState(true);
  const [kbScope, setKbScope] = useState<'project' | 'company'>('project');
  const [kbWarning, setKbWarning] = useState<string | null>(null);
  const set = (i: number, d: Partial<Draft>) => setDrafts((all) => all.map((x, k) => (k === i ? { ...x, ...d } : x)));
  // 在「选项」与「自己写」之间切换时清空文本：补充说明不能悄悄变成自己写的答复（反之亦然）；选项之间切换保留补充
  const choose = (i: number, cur: Draft, next: Draft['choice']) => {
    const kind = (c: Draft['choice']) => (c === 'own' ? 'own' : 'option');
    set(i, next !== null && cur.choice !== null && kind(next) !== kind(cur.choice) ? { choice: next, text: '' } : { choice: next });
  };

  const answers = drafts.flatMap((d, index): AnswerBody['answers'] => {
    if (d.choice === null) return [];
    if (d.choice === 'own') return d.text.trim() ? [{ index, option: null, text: d.text.trim() }] : [];
    return [{ index, option: d.choice, ...(d.text.trim() ? { text: d.text.trim() } : {}) }];
  });
  // 选了「自己写」却没写内容的问题：不能提交（避免老板以为答了）
  const ownEmpty = drafts.some((d, i) => d.choice === 'own' && !d.text.trim() && (props.questions[i]?.options.length ?? 0) > 0);
  const canSubmit = canWrite && !pending && answers.length > 0 && !ownEmpty;

  const submit = async () => {
    const r = await run(() => props.submit({ type: 'BOSS_ANSWERED', answers, saveToKb, kbScope }), props.invalidate);
    if (r !== undefined) {
      const k = (r as { knowledge?: { error?: string } | null }).knowledge;
      setKbWarning(k?.error ? `答复已提交，但存入知识库失败：${k.error}` : null);
      props.onDone?.();
    }
  };

  return (
    <form
      className="question-form untrusted"
      data-testid="question-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) void submit();
      }}
    >
      <div className="tag">{props.asker}提问（{props.asker}写的内容，未经核实）</div>
      {props.questions.map((q, i) => {
        const d = drafts[i] as Draft;
        return (
          <fieldset key={i} className="question-item" data-testid="question-item">
            <legend className="pre">{props.questions.length > 1 ? `${i + 1}. ` : ''}{q.question}</legend>
            {q.options.length ? (
              <div className="question-options" role="group" aria-label={`问题 ${i + 1} 的选项`}>
                {q.options.map((o, k) => (
                  <button
                    key={k}
                    type="button"
                    className={`question-option${d.choice === k ? ' selected' : ''}`}
                    aria-pressed={d.choice === k}
                    disabled={!canWrite || pending}
                    onClick={() => choose(i, d, d.choice === k ? null : k)}
                  >
                    <span className="option-label">{o.label}</span>
                    {q.recommended === k ? <span className="tag-mini accent">{q.recommender} 推荐</span> : null}
                    {o.detail ? <span className="option-detail muted small">{o.detail}</span> : null}
                  </button>
                ))}
                <button
                  type="button"
                  className={`question-option own${d.choice === 'own' ? ' selected' : ''}`}
                  aria-pressed={d.choice === 'own'}
                  disabled={!canWrite || pending}
                  onClick={() => choose(i, d, d.choice === 'own' ? null : 'own')}
                >
                  自己写…
                </button>
              </div>
            ) : null}
            {q.recommended !== null && q.whyRecommended ? <div className="muted small">推荐理由：{q.whyRecommended}</div> : null}
            {d.choice !== null ? (
              <textarea
                aria-label={`问题 ${i + 1} 的${d.choice === 'own' ? '答复' : '补充说明'}`}
                placeholder={d.choice === 'own' ? '写下你的答复' : '补充说明（可选）'}
                value={d.text}
                rows={2}
                onChange={(e) => set(i, { text: e.target.value })}
              />
            ) : null}
          </fieldset>
        );
      })}
      <div className="row small">
        <label>
          <input type="checkbox" checked={saveToKb} onChange={(e) => setSaveToKb(e.target.checked)} /> 存入知识库
        </label>
        {saveToKb ? (
          <select aria-label="知识范围" value={kbScope} onChange={(e) => setKbScope(e.target.value as 'project' | 'company')}>
            <option value="project">仅本项目</option>
            <option value="company">整个工作区</option>
          </select>
        ) : null}
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={!canSubmit}>
          {pending ? '提交中…' : '提交答复'}
        </button>
        {props.questions.length > 1 ? <span className="muted small">已答 {answers.length} / {props.questions.length}</span> : null}
      </div>
      {error ? <ErrorBox message={error} /> : null}
      {kbWarning ? <div className="warn">{kbWarning}</div> : null}
    </form>
  );
}
