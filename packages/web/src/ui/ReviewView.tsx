/**
 * 审阅改动（docs/20261203-Diff行级批注设计.md §5）：中栏 `#/review/<任务>`。
 * 左侧文件列表（+N −M），右侧单文件 unified diff（等宽、纯文本渲染：员工写的代码是不可信数据）；
 * 点行号写批注，Shift + 点另一行选连续多行；批注草稿存浏览器（键：任务 + HEAD），「要求修改」时连同总体意见一起发出。
 * 只有老板直派、处于待验收的任务能写批注；其余任务只读。
 */
import { Fragment, useContext, useEffect, useMemo, useState } from 'react';

import { apiGet, apiPost } from '../lib/api.ts';
import type { TaskRow } from '../lib/types.ts';
import { CanWrite, ErrorBox, Loadable, StateBadge } from './common.tsx';
import { go, useAction, useCache, useQuery } from './hooks.tsx';

interface DiffFile {
  path: string;
  oldPath?: string;
  added: number | null;
  deleted: number | null;
  binary: boolean;
  tooLarge: boolean;
}
interface DiffLine {
  kind: 'add' | 'del' | 'ctx';
  old: number | null;
  new: number | null;
  text: string;
}
interface DiffHunk {
  header: string;
  lines: DiffLine[];
}
interface DiffList {
  base: string | null;
  head: string | null;
  files: DiffFile[];
}
type Side = 'new' | 'old';
export interface DraftComment {
  id: string;
  path: string;
  side: Side;
  line: number;
  endLine: number;
  body: string;
}
interface Draft {
  feedback: string;
  comments: DraftComment[];
}

const draftKey = (taskId: string, head: string) => `minkgo_review_draft:${taskId}:${head}`;
function loadDraft(key: string): Draft {
  try {
    const raw = localStorage.getItem(key);
    const d = raw ? (JSON.parse(raw) as Partial<Draft>) : null;
    return { feedback: typeof d?.feedback === 'string' ? d.feedback : '', comments: Array.isArray(d?.comments) ? d.comments : [] };
  } catch {
    return { feedback: '', comments: [] }; // 存储不可用或内容损坏：从空草稿开始
  }
}

/** 草稿与 localStorage 同步（键含 HEAD：员工有新提交后旧草稿自然失效） */
function useDraft(key: string | null): [Draft, (d: Draft) => void, () => void] {
  const [draft, setDraft] = useState<Draft>(() => (key ? loadDraft(key) : { feedback: '', comments: [] }));
  useEffect(() => setDraft(key ? loadDraft(key) : { feedback: '', comments: [] }), [key]);
  const save = (d: Draft) => {
    setDraft(d);
    if (!key) return;
    try {
      if (d.comments.length || d.feedback.trim()) localStorage.setItem(key, JSON.stringify(d));
      else localStorage.removeItem(key);
    } catch {
      // 存不下：草稿只留在本页内存里，刷新会丢（界面已提示草稿存在浏览器）
    }
  };
  const clear = () => save({ feedback: '', comments: [] });
  return [draft, save, clear];
}

/** 一行在批注里属于哪一侧：被删除的行是 old 侧，其余（新增、上下文）是 new 侧 */
const sideOf = (l: DiffLine): { side: Side; no: number } => (l.kind === 'del' ? { side: 'old', no: l.old as number } : { side: 'new', no: l.new as number });

export function ReviewView(props: { taskId: string }) {
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const id = props.taskId;
  const task = useQuery<{ task: TaskRow }>(`task:${id}`, () => apiGet<{ task: TaskRow }>(`/api/tasks/${id}`));
  const diff = useQuery<DiffList>(`task:${id}:diff`, () => apiGet<DiffList>(`/api/tasks/${id}/diff`));
  const [selected, setSelected] = useState<string | null>(null);
  const head = diff.status === 'ok' ? diff.data.head : null;
  const [draft, saveDraft, clearDraft] = useDraft(head ? draftKey(id, head) : null);

  return (
    <div className="page review-page" data-testid="review-page">
      <Loadable entry={task} label="任务" retry={() => cache.invalidate(`task:${id}`)}>
        {({ task: t }) => {
          const canComment = canWrite && t.state === 'REVIEWING' && t.ctx.reviewer === 'boss';
          const reason = !canWrite
            ? '只读访问'
            : t.ctx.reviewer !== 'boss'
              ? '这个任务由主管验收，这里只能查看改动'
              : t.state !== 'REVIEWING'
                ? '任务不在待验收状态，这里只能查看改动'
                : null;
          return (
            <>
              <div className="review-head">
                <button type="button" className="link" onClick={() => go(t.employeeId ? { view: 'bot', id: t.employeeId, task: t.id } : { view: 'plan', id: t.planId, task: t.id })}>
                  ← 返回
                </button>
                <h2 className="truncate">审阅改动：{t.title}</h2>
                <StateBadge state={t.state} />
                {head ? <code className="small muted" title={head}>{head.slice(0, 7)}</code> : null}
              </div>
              {reason ? <div className="muted small" data-testid="review-readonly">{reason}</div> : <div className="muted small">点行号写批注，Shift + 点另一行可选连续多行；草稿保存在本浏览器里。</div>}
              <Loadable entry={diff} label="改动" retry={() => cache.invalidate(`task:${id}:diff`)} empty={(d) => d.files.length === 0} emptyText="还没有提交任何改动">
                {(d) => {
                  const current = selected && d.files.some((f) => f.path === selected) ? selected : (d.files.find((f) => !f.binary)?.path ?? d.files[0]?.path ?? null);
                  const file = d.files.find((f) => f.path === current) ?? null;
                  return (
                    <div className="review-body">
                      <nav className="review-files" aria-label="改动文件">
                        {d.files.map((f) => {
                          const n = draft.comments.filter((c) => c.path === f.path).length;
                          return (
                            <button key={f.path} type="button" className={`review-file ${f.path === current ? 'active' : ''}`} data-testid="review-file" onClick={() => setSelected(f.path)}>
                              <span className="truncate" title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>{f.path}</span>
                              <span className="small tabular">
                                {f.binary ? <span className="muted">二进制</span> : (
                                  <>
                                    <span className="diff-add">+{f.added}</span> <span className="diff-del">−{f.deleted}</span>
                                  </>
                                )}
                              </span>
                              {n ? <span className="count" title="草稿批注">{n}</span> : null}
                            </button>
                          );
                        })}
                      </nav>
                      <section className="review-diff">
                        {file ? (
                          <FileDiff
                            key={`${file.path}:${d.head}`}
                            taskId={id}
                            file={file}
                            canComment={canComment}
                            comments={draft.comments.filter((c) => c.path === file.path)}
                            onSave={(c) => saveDraft({ ...draft, comments: [...draft.comments.filter((x) => x.id !== c.id), c] })}
                            onDelete={(cid) => saveDraft({ ...draft, comments: draft.comments.filter((x) => x.id !== cid) })}
                          />
                        ) : null}
                      </section>
                    </div>
                  );
                }}
              </Loadable>
              {canComment && head ? (
                <ReviewBar task={t} head={head} draft={draft} onFeedback={(feedback) => saveDraft({ ...draft, feedback })} onSent={clearDraft} />
              ) : null}
            </>
          );
        }}
      </Loadable>
    </div>
  );
}

function FileDiff(props: {
  taskId: string;
  file: DiffFile;
  canComment: boolean;
  comments: DraftComment[];
  onSave: (c: DraftComment) => void;
  onDelete: (id: string) => void;
}) {
  const cache = useCache();
  const key = `task:${props.taskId}:diff:${props.file.path}`;
  const data = useQuery<DiffList & { hunks: DiffHunk[] | null }>(key, () => apiGet(`/api/tasks/${props.taskId}/diff?path=${encodeURIComponent(props.file.path)}`));
  /** 正在选择 / 编辑的范围；editing 为已有批注的 id */
  const [sel, setSel] = useState<{ side: Side; line: number; endLine: number; editing: string | null; body: string } | null>(null);

  if (props.file.binary) return <div className="muted">二进制文件，不显示内容。</div>;
  if (props.file.tooLarge) return <div className="muted">文件改动过大，不在这里显示；请在 IDE 中查看。</div>;

  const pick = (l: DiffLine, shift: boolean) => {
    if (!props.canComment) return;
    const { side, no } = sideOf(l);
    if (shift && sel && sel.side === side && !sel.editing) {
      const a = Math.min(sel.line, no);
      const b = Math.max(sel.line, no);
      setSel({ ...sel, line: a, endLine: Math.min(b, a + 50) });
    } else {
      setSel({ side, line: no, endLine: no, editing: null, body: '' });
    }
  };
  const inSel = (l: DiffLine) => {
    if (!sel) return false;
    const { side, no } = sideOf(l);
    return side === sel.side && no >= sel.line && no <= sel.endLine;
  };
  const isEnd = (l: DiffLine, s: { side: Side; endLine: number }) => {
    const { side, no } = sideOf(l);
    return side === s.side && no === s.endLine;
  };

  return (
    <Loadable entry={data} label="文件改动" retry={() => cache.invalidate(key)}>
      {(d) =>
        d.hunks === null ? (
          <div className="muted">文件改动过大，不在这里显示；请在 IDE 中查看。</div>
        ) : d.hunks.length === 0 ? (
          <div className="muted">{props.file.oldPath ? `仅改名：${props.file.oldPath} → ${props.file.path}` : '没有文本改动'}</div>
        ) : (
          <table className="diff-table" data-testid="diff-table">
            <tbody>
              {d.hunks.map((h, hi) => (
                <Fragment key={hi}>
                  <tr className="diff-hunk">
                    <td colSpan={4}>{h.header}</td>
                  </tr>
                  {h.lines.map((l, li) => {
                    const { side, no } = sideOf(l);
                    const ending = props.comments.filter((c) => isEnd(l, c));
                    return (
                      <Fragment key={li}>
                        <tr className={`diff-line ${l.kind} ${inSel(l) ? 'selected' : ''}`} data-side={side} data-line={no}>
                          {/* 行号按钮只放在这一行所属的一侧：被删除的行在旧行号上，新增 / 上下文行在新行号上 */}
                          <td className="ln">
                            {props.canComment && side === 'old' ? (
                              <button type="button" className="ln-btn" aria-label={`批注删除的第 ${no} 行`} onClick={(e) => pick(l, e.shiftKey)}>
                                {l.old}
                              </button>
                            ) : (l.old ?? '')}
                          </td>
                          <td className="ln">
                            {props.canComment && side === 'new' ? (
                              <button type="button" className="ln-btn" aria-label={`批注第 ${no} 行`} onClick={(e) => pick(l, e.shiftKey)}>
                                {l.new}
                              </button>
                            ) : (l.new ?? '')}
                          </td>
                          <td className="sign">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</td>
                          <td className="code">{l.text}</td>
                        </tr>
                        {ending.map((c) =>
                          sel?.editing === c.id ? null : (
                            <tr key={c.id} className="diff-comment-row">
                              <td colSpan={4}>
                                <div className="diff-comment" data-testid="draft-comment">
                                  <div className="muted small">
                                    {c.endLine > c.line ? `第 ${c.line}~${c.endLine} 行` : `第 ${c.line} 行`}
                                    {c.side === 'old' ? '（已删除的代码）' : ''} · 草稿
                                  </div>
                                  <div className="pre">{c.body}</div>
                                  {props.canComment ? (
                                    <div className="row small">
                                      <button type="button" className="link" onClick={() => setSel({ side: c.side, line: c.line, endLine: c.endLine, editing: c.id, body: c.body })}>编辑</button>
                                      <button type="button" className="link" onClick={() => props.onDelete(c.id)}>删除</button>
                                    </div>
                                  ) : null}
                                </div>
                              </td>
                            </tr>
                          ),
                        )}
                        {sel && isEnd(l, sel) ? (
                          <tr className="diff-comment-row">
                            <td colSpan={4}>
                              <form
                                className="diff-comment editing"
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  if (!sel.body.trim()) return;
                                  props.onSave({ id: sel.editing ?? crypto.randomUUID(), path: props.file.path, side: sel.side, line: sel.line, endLine: sel.endLine, body: sel.body.trim() });
                                  setSel(null);
                                }}
                              >
                                <div className="muted small">
                                  {sel.endLine > sel.line ? `第 ${sel.line}~${sel.endLine} 行` : `第 ${sel.line} 行`}
                                  {sel.side === 'old' ? '（已删除的代码）' : ''}
                                </div>
                                <textarea aria-label="批注内容" autoFocus rows={2} maxLength={2000} value={sel.body} onChange={(e) => setSel({ ...sel, body: e.target.value })} placeholder="这里要怎么改？" />
                                <div className="row">
                                  <button type="submit" className="primary small" disabled={!sel.body.trim()}>保存批注</button>
                                  <button type="button" className="small" onClick={() => setSel(null)}>取消</button>
                                </div>
                              </form>
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </Fragment>
              ))}
            </tbody>
          </table>
        )
      }
    </Loadable>
  );
}

/** 底部操作栏：批注数、总体意见、要求修改、验收通过（有未发送批注时二次确认） */
function ReviewBar(props: { task: TaskRow; head: string; draft: Draft; onFeedback: (s: string) => void; onSent: () => void }) {
  const t = props.task;
  const { run, pending, error } = useAction();
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [remember, setRemember] = useState(false);
  const [memWarning, setMemWarning] = useState<string | null>(null);
  const invalidate = ['inbox', 'overview', `task:${t.id}`, `plan:${t.planId}`];
  const canRemember = Boolean(t.employeeId && props.draft.feedback.trim());
  const n = props.draft.comments.length;
  const back = () => go(t.employeeId ? { view: 'bot', id: t.employeeId, task: t.id } : { view: 'plan', id: t.planId, task: t.id });
  const comments = useMemo(() => props.draft.comments.map(({ path, side, line, endLine, body }) => ({ path, side, line, ...(endLine > line ? { endLine } : {}), body })), [props.draft.comments]);
  const requestChanges = async () => {
    const r = await run(() => apiPost(`/api/tasks/${t.id}/review`, { decision: 'request_changes', feedback: props.draft.feedback, ...(n ? { head: props.head, comments } : {}) }), invalidate);
    if (r === undefined) return;
    // 「也记进记忆」：审阅已提交；记忆写失败时留在本页提示，不静默吞掉
    if (remember && canRemember && t.employeeId) {
      const m = await apiPost(`/api/employees/${encodeURIComponent(t.employeeId)}/memory/items`, { text: props.draft.feedback, source: { kind: 'review', taskId: t.id } }).then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      if (m) {
        props.onSent();
        setMemWarning(`修改要求已发出，但记进记忆失败：${m}`);
        return;
      }
    }
    props.onSent();
    back();
  };
  const approve = async () => {
    if (n && !confirmApprove) return setConfirmApprove(true);
    const r = await run(() => apiPost(`/api/tasks/${t.id}/review`, { decision: 'approve' }), invalidate);
    if (r !== undefined) {
      props.onSent();
      back();
    }
  };
  return (
    <div className="review-bar" data-testid="review-bar">
      <span className="small">批注 {n} 条</span>
      <textarea aria-label="总体意见" rows={1} placeholder="总体意见（可选）" value={props.draft.feedback} onChange={(e) => props.onFeedback(e.target.value)} />
      {canRemember ? (
        <label className="small nowrap" title="以后这位员工每一轮工作都会带上这条">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> 这条意见也记进记忆
        </label>
      ) : null}
      <button type="button" className="primary" disabled={pending || (!n && !props.draft.feedback.trim())} onClick={() => void requestChanges()}>
        {pending ? '提交中…' : '要求修改'}
      </button>
      <button type="button" disabled={pending} onClick={() => void approve()}>
        {confirmApprove ? `有 ${n} 条批注未发送，确认通过` : '验收通过'}
      </button>
      {error ? <ErrorBox message={error} /> : null}
      {memWarning ? <ErrorBox message={memWarning} /> : null}
    </div>
  );
}
