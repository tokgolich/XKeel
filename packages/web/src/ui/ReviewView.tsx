/**
 * 审阅改动（docs/20261203-Diff行级批注设计.md §5）：
 * - 导出既有的 `ReviewView`（100% 向后兼容既有 `workbench.e2e.ts`）；
 * - 同时导出可复用模块 `ReviewDiffExplorer`、`ReviewActionBar`、`ReviewHistoryPanel`、`useReviewDraft` 供 Harbor `ReviewWorkspace` 复用；
 * - 员工写的代码与引用一律按纯文本渲染，禁止任何原始 HTML 注入；
 * - 支持 old/new 双侧行号点击批注、Shift 连续多行选区、`taskId:head` 级 localStorage 草稿、「记进记忆」、可选 M1.5 `reasonCode`、409 HEAD 过期保护与历次批注 `outdated` 标记。
 */
import { Fragment, useContext, useEffect, useMemo, useState } from 'react';

import { ApiError, apiGet, apiPost } from '../lib/api.ts';
import type { ReasonCode, TaskRow } from '../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime, Loadable, StateBadge } from './common.tsx';
import { DiffFilesNav, type DiffFileDetail } from './DiffFiles.tsx';
import { go, useCache, useQuery } from './hooks.tsx';
import { IconAlertTriangle, IconRefresh } from './Icons.tsx';

export type DiffFile = DiffFileDetail;

export interface DiffLine {
  readonly kind: 'add' | 'del' | 'ctx';
  readonly old: number | null;
  readonly new: number | null;
  readonly text: string;
}

export interface DiffHunk {
  readonly header: string;
  readonly lines: readonly DiffLine[];
}

export interface DiffList {
  readonly base: string | null;
  readonly head: string | null;
  readonly files: readonly DiffFile[];
}

export type ReviewSide = 'new' | 'old';

export interface DraftComment {
  readonly id: string;
  readonly path: string;
  readonly side: ReviewSide;
  readonly line: number;
  readonly endLine: number;
  readonly body: string;
}

export interface ReviewDraft {
  readonly feedback: string;
  readonly comments: readonly DraftComment[];
}

export interface ReviewHistoryComment {
  readonly path: string;
  readonly side: ReviewSide;
  readonly line: number;
  readonly endLine: number;
  readonly quote: readonly string[];
  readonly body: string;
  readonly outdated: boolean;
}

export interface ReviewRound {
  readonly round: number;
  readonly at: string;
  readonly by: string;
  readonly head: string | null;
  readonly feedback: string;
  readonly comments: readonly ReviewHistoryComment[];
}

/** M1.5 可选返工原因码（与 daemon/src/runtime/audit.ts REASON_CODES 严格对齐） */
export const REVIEW_REASON_OPTIONS: ReadonlyArray<{ readonly value: '' | ReasonCode; readonly label: string }> = [
  { value: '', label: '未分类原因（可选）' },
  { value: 'scope_too_coarse', label: '任务范围过粗' },
  { value: 'misunderstood', label: '理解需求有偏差' },
  { value: 'out_of_scope', label: '改动越出写入范围' },
  { value: 'verify_insufficient', label: '验证不充分' },
  { value: 'code_quality', label: '代码质量待改进' },
  { value: 'env_or_sandbox', label: '环境或沙箱问题' },
  { value: 'rate_limit_or_timeout', label: '限流或超时导致未完成' },
  { value: 'requirement_changed', label: '需求已变更' },
  { value: 'other', label: '其他原因' },
];

export const reviewDraftStorageKey = (taskId: string, head: string) => `xkeel_review_draft:${taskId}:${head}`;

function loadDraft(key: string): ReviewDraft {
  try {
    const raw = localStorage.getItem(key);
    const d = raw ? (JSON.parse(raw) as Partial<ReviewDraft>) : null;
    return {
      feedback: typeof d?.feedback === 'string' ? d.feedback : '',
      comments: Array.isArray(d?.comments) ? d.comments : [],
    };
  } catch {
    return { feedback: '', comments: [] }; // 存储不可用或内容损坏：从空草稿开始
  }
}

/** 草稿与 localStorage 同步（键含 taskId:head；员工有新提交后旧草稿自然失效） */
export function useReviewDraft(taskId: string, head: string | null): [ReviewDraft, (d: ReviewDraft) => void, () => void] {
  const key = head ? reviewDraftStorageKey(taskId, head) : null;
  const [draft, setDraft] = useState<ReviewDraft>(() => (key ? loadDraft(key) : { feedback: '', comments: [] }));
  useEffect(() => {
    setDraft(key ? loadDraft(key) : { feedback: '', comments: [] });
  }, [key]);
  const save = (d: ReviewDraft) => {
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

/** 识别 409 HEAD 过期 / 状态冲突错误 */
export function isReviewHeadConflict(err: unknown): boolean {
  if (err instanceof ApiError && err.block) return err.block.code === 'delivery_changed' || err.block.code === 'verify_failed';
  if (err instanceof ApiError && err.status === 409) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /Bot 已有新提交|版本号|HEAD|状态已变化/.test(msg);
}

/** 一行在批注里属于哪一侧：被删除的行是 old 侧，其余（新增、上下文）是 new 侧 */
const sideOf = (l: DiffLine): { side: ReviewSide; no: number } =>
  l.kind === 'del' ? { side: 'old', no: l.old as number } : { side: 'new', no: l.new as number };

/** 既有旧壳审阅视图（100% 向后兼容 workbench.e2e.ts） */
export function ReviewView(props: { taskId: string }) {
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const id = props.taskId;
  const task = useQuery<{ task: TaskRow }>(`task:${id}`, () => apiGet<{ task: TaskRow }>(`/api/tasks/${id}`));
  const diff = useQuery<DiffList>(`task:${id}:diff`, () => apiGet<DiffList>(`/api/tasks/${id}/diff`));
  const [selected, setSelected] = useState<string | null>(null);
  const head = diff.status === 'ok' ? diff.data.head : null;
  const [draft, saveDraft, clearDraft] = useReviewDraft(id, head);

  const refreshDiff = () => {
    cache.invalidate(`task:${id}`);
    cache.invalidate(`task:${id}:diff`);
    cache.invalidate(`task:${id}:review`);
  };

  return (
    <div className="page review-page" data-testid="review-page">
      <Loadable entry={task} label="任务" retry={() => cache.invalidate(`task:${id}`)}>
        {({ task: t }) => {
          const canComment = canWrite && t.state === 'REVIEWING' && t.ctx.reviewer === 'boss';
          const reason = !canWrite
            ? '只读访问'
            : t.ctx.reviewer !== 'boss'
              ? '这个任务由主控 Bot 验收，这里只能查看改动'
              : t.state !== 'REVIEWING'
                ? '任务不在待验收状态，这里只能查看改动'
                : null;
          const back = () =>
            go(t.employeeId ? { view: 'bot', id: t.employeeId, task: t.id } : { view: 'plan', id: t.planId, task: t.id });
          return (
            <>
              <div className="review-head">
                <button type="button" className="link" onClick={back}>
                  ← 返回
                </button>
                <h2 className="truncate">审阅改动：{t.title}</h2>
                <StateBadge state={t.state} />
                {head ? (
                  <code className="small muted" title={head}>
                    {head.slice(0, 7)}
                  </code>
                ) : null}
              </div>
              {reason ? (
                <div className="muted small" data-testid="review-readonly">
                  {reason}
                </div>
              ) : (
                <div className="muted small">点行号写批注，Shift + 点另一行可选连续多行；草稿保存在本浏览器里。</div>
              )}
              <Loadable
                entry={diff}
                label="改动"
                retry={() => cache.invalidate(`task:${id}:diff`)}
                empty={(d) => d.files.length === 0}
                emptyText="还没有提交任何改动"
              >
                {(d) => (
                  <ReviewDiffExplorer
                    taskId={id}
                    diff={d}
                    canComment={canComment}
                    draft={draft}
                    onDraftChange={saveDraft}
                    selectedPath={selected}
                    onSelectPath={setSelected}
                    variant="legacy"
                  />
                )}
              </Loadable>
              {canComment && head ? (
                <ReviewActionBar
                  task={t}
                  head={head}
                  draft={draft}
                  onFeedback={(feedback) => saveDraft({ ...draft, feedback })}
                  onSent={clearDraft}
                  onSubmitted={back}
                  onRefreshDiff={refreshDiff}
                  variant="legacy"
                />
              ) : null}
            </>
          );
        }}
      </Loadable>
    </div>
  );
}

export interface ReviewDiffExplorerProps {
  readonly taskId: string;
  readonly diff: DiffList;
  readonly canComment: boolean;
  readonly draft: ReviewDraft;
  readonly onDraftChange: (d: ReviewDraft) => void;
  readonly selectedPath?: string | null;
  readonly onSelectPath?: (path: string) => void;
  readonly outsidePaths?: readonly string[];
  readonly variant?: 'legacy' | 'harbor';
}

/** 可复用的多文件 Diff 浏览器（文件列表 + 行级批注表 + 二进制/超大文件保护） */
export function ReviewDiffExplorer(props: ReviewDiffExplorerProps) {
  const [internalSelected, setInternalSelected] = useState<string | null>(null);
  const selected = props.selectedPath !== undefined ? props.selectedPath : internalSelected;
  const setSelected = (p: string) => {
    if (props.onSelectPath) props.onSelectPath(p);
    else setInternalSelected(p);
  };

  const isHarbor = props.variant === 'harbor';
  const files = props.diff.files;
  const current =
    selected && files.some((f) => f.path === selected)
      ? selected
      : (files.find((f) => !f.binary)?.path ?? files[0]?.path ?? null);
  const file = files.find((f) => f.path === current) ?? null;

  const commentCountByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of props.draft.comments) {
      map.set(c.path, (map.get(c.path) ?? 0) + 1);
    }
    return map;
  }, [props.draft.comments]);

  return (
    <div className={isHarbor ? 'hb-diff-split' : 'review-body'}>
      <DiffFilesNav
        files={files}
        currentPath={current}
        onSelect={setSelected}
        commentCountByPath={commentCountByPath}
        {...(props.outsidePaths ? { outsidePaths: props.outsidePaths } : {})}
        variant={isHarbor ? 'harbor' : 'legacy'}
      />
      <section className={isHarbor ? 'hb-diff-pane' : 'review-diff'} aria-label="文件差异内容">
        {file ? (
          <FileDiff
            key={`${file.path}:${props.diff.head ?? 'none'}`}
            taskId={props.taskId}
            file={file}
            canComment={props.canComment && Boolean(props.diff.head)}
            comments={props.draft.comments.filter((c) => c.path === file.path)}
            onSave={(c) =>
              props.onDraftChange({
                ...props.draft,
                comments: [...props.draft.comments.filter((x) => x.id !== c.id), c],
              })
            }
            onDelete={(cid) =>
              props.onDraftChange({
                ...props.draft,
                comments: props.draft.comments.filter((x) => x.id !== cid),
              })
            }
            variant={isHarbor ? 'harbor' : 'legacy'}
          />
        ) : null}
      </section>
    </div>
  );
}

function FileDiff(props: {
  readonly taskId: string;
  readonly file: DiffFile;
  readonly canComment: boolean;
  readonly comments: readonly DraftComment[];
  readonly onSave: (c: DraftComment) => void;
  readonly onDelete: (id: string) => void;
  readonly variant: 'legacy' | 'harbor';
}) {
  const cache = useCache();
  const key = `task:${props.taskId}:diff:${props.file.path}`;
  const data = useQuery<DiffList & { hunks: DiffHunk[] | null }>(key, () =>
    apiGet(`/api/tasks/${props.taskId}/diff?path=${encodeURIComponent(props.file.path)}`),
  );
  /** 正在选择 / 编辑的范围；editing 为已有批注的 id */
  const [sel, setSel] = useState<{ side: ReviewSide; line: number; endLine: number; editing: string | null; body: string } | null>(
    null,
  );
  const isHarbor = props.variant === 'harbor';
  const noticeCls = isHarbor ? 'hb-diff-notice' : 'muted';

  if (props.file.binary) return <div className={noticeCls}>二进制文件，不显示内容。</div>;
  if (props.file.tooLarge) return <div className={noticeCls}>文件改动过大，不在这里显示；请在 IDE 中查看。</div>;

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
  const isEnd = (l: DiffLine, s: { side: ReviewSide; endLine: number }) => {
    const { side, no } = sideOf(l);
    return side === s.side && no === s.endLine;
  };

  return (
    <Loadable entry={data} label="文件改动" retry={() => cache.invalidate(key)}>
      {(d) =>
        d.hunks === null ? (
          <div className={noticeCls}>文件改动过大，不在这里显示；请在 IDE 中查看。</div>
        ) : d.hunks.length === 0 ? (
          <div className={noticeCls}>
            {props.file.oldPath ? `仅改名：${props.file.oldPath} → ${props.file.path}` : '没有文本改动'}
          </div>
        ) : (
          <table className={isHarbor ? 'hb-diff-table' : 'diff-table'} data-testid="diff-table">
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
                        <tr
                          className={`diff-line ${l.kind} ${inSel(l) ? 'selected' : ''}`.trim()}
                          data-side={side}
                          data-line={no}
                        >
                          {/* 行号按钮只放在这一行所属的一侧：被删除的行在旧行号上，新增 / 上下文行在新行号上 */}
                          <td className="ln">
                            {props.canComment && side === 'old' ? (
                              <button
                                type="button"
                                className="ln-btn"
                                aria-label={`批注删除的第 ${no} 行`}
                                onClick={(e) => pick(l, e.shiftKey)}
                              >
                                {l.old}
                              </button>
                            ) : (
                              (l.old ?? '')
                            )}
                          </td>
                          <td className="ln">
                            {props.canComment && side === 'new' ? (
                              <button
                                type="button"
                                className="ln-btn"
                                aria-label={`批注第 ${no} 行`}
                                onClick={(e) => pick(l, e.shiftKey)}
                              >
                                {l.new}
                              </button>
                            ) : (
                              (l.new ?? '')
                            )}
                          </td>
                          <td className="sign">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</td>
                          <td className="code">{l.text}</td>
                        </tr>
                        {ending.map((c) =>
                          sel?.editing === c.id ? null : (
                            <tr key={c.id} className="diff-comment-row">
                              <td colSpan={4}>
                                <div className={isHarbor ? 'hb-diff-comment' : 'diff-comment'} data-testid="draft-comment">
                                  <div className={isHarbor ? 'hb-fine' : 'muted small'}>
                                    {c.endLine > c.line ? `第 ${c.line}~${c.endLine} 行` : `第 ${c.line} 行`}
                                    {c.side === 'old' ? '（已删除的代码）' : ''} · 草稿
                                  </div>
                                  <div className={isHarbor ? 'hb-pre-text' : 'pre'}>{c.body}</div>
                                  {props.canComment ? (
                                    <div className={isHarbor ? 'hb-wrap' : 'row small'}>
                                      <button
                                        type="button"
                                        className={isHarbor ? 'hb-btn hb-btn-link' : 'link'}
                                        onClick={() =>
                                          setSel({
                                            side: c.side,
                                            line: c.line,
                                            endLine: c.endLine,
                                            editing: c.id,
                                            body: c.body,
                                          })
                                        }
                                      >
                                        编辑
                                      </button>
                                      <button
                                        type="button"
                                        className={isHarbor ? 'hb-btn hb-btn-link' : 'link'}
                                        onClick={() => props.onDelete(c.id)}
                                      >
                                        删除
                                      </button>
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
                                className={isHarbor ? 'hb-diff-comment diff-comment editing' : 'diff-comment editing'}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  if (!sel.body.trim()) return;
                                  props.onSave({
                                    id: sel.editing ?? crypto.randomUUID(),
                                    path: props.file.path,
                                    side: sel.side,
                                    line: sel.line,
                                    endLine: sel.endLine,
                                    body: sel.body.trim(),
                                  });
                                  setSel(null);
                                }}
                              >
                                <div className={isHarbor ? 'hb-fine' : 'muted small'}>
                                  {sel.endLine > sel.line ? `第 ${sel.line}~${sel.endLine} 行` : `第 ${sel.line} 行`}
                                  {sel.side === 'old' ? '（已删除的代码）' : ''}
                                </div>
                                <textarea
                                  aria-label="批注内容"
                                  autoFocus
                                  rows={2}
                                  maxLength={2000}
                                  value={sel.body}
                                  onChange={(e) => setSel({ ...sel, body: e.target.value })}
                                  placeholder="这里要怎么改？"
                                />
                                <div className={isHarbor ? 'hb-wrap' : 'row'}>
                                  <button
                                    type="submit"
                                    className={isHarbor ? 'hb-btn hb-btn-primary' : 'primary small'}
                                    disabled={!sel.body.trim()}
                                  >
                                    保存批注
                                  </button>
                                  <button
                                    type="button"
                                    className={isHarbor ? 'hb-btn hb-btn-outline' : 'small'}
                                    onClick={() => setSel(null)}
                                  >
                                    取消
                                  </button>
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

export interface ReviewActionBarProps {
  readonly task: TaskRow;
  readonly head: string | null;
  readonly draft: ReviewDraft;
  readonly onFeedback: (s: string) => void;
  readonly onSent: () => void;
  readonly onSubmitted?: (decision: 'approve' | 'request_changes') => void;
  /** 409 HEAD 过期时触发刷新最新 Diff 与任务 */
  readonly onRefreshDiff?: () => void;
  /** 覆盖验收按钮点击行为：返回 true 表示由外层弹出知悉风险确认弹窗接管 */
  readonly onApproveClick?: () => boolean;
  /** 替换默认的验收请求（一步验收并合并）；返回 false 表示没有完成，草稿保留 */
  readonly submitApprove?: () => Promise<boolean>;
  readonly pendingLabel?: string;
  /** 改动还没加载出来：不能验收没看到的内容 */
  readonly approveBlocked?: boolean;
  /** 验收按钮文案（legacy 默认「验收通过」，harbor 可传「核对并验收」） */
  readonly approveLabel?: string;
  /** 是否展示 M1.5 可选 reasonCode 返工原因选择 */
  readonly showReasonCode?: boolean;
  /** 提交验收时是否一并附带总体意见 feedback */
  readonly sendFeedbackOnApprove?: boolean;
  /** 成功后失效的缓存键列表 */
  readonly invalidateKeys?: readonly string[];
  readonly variant?: 'legacy' | 'harbor';
}

/** 底部审阅操作栏：批注数、总体意见、记进记忆、可选 M1.5 reasonCode、409 HEAD 过期保护、要求修改与验收 */
export function ReviewActionBar(props: ReviewActionBarProps) {
  const t = props.task;
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [headConflict, setHeadConflict] = useState(false);
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [remember, setRemember] = useState(false);
  const [reasonCode, setReasonCode] = useState<'' | ReasonCode>('');
  const [memWarning, setMemWarning] = useState<string | null>(null);

  const isHarbor = props.variant === 'harbor';
  const invalidate = props.invalidateKeys ?? ['inbox', 'overview', `task:${t.id}`, `plan:${t.planId}`];
  const canRemember = Boolean(t.employeeId && props.draft.feedback.trim());
  const n = props.draft.comments.length;

  useEffect(() => {
    // 切换任务或 HEAD 刷新后清除旧的 409 冲突提示与二次确认态
    setHeadConflict(false);
    setConfirmApprove(false);
    setError(null);
  }, [t.id, props.head]);

  const comments = useMemo(
    () =>
      props.draft.comments.map(({ path, side, line, endLine, body }) => ({
        path,
        side,
        line,
        ...(endLine > line ? { endLine } : {}),
        body,
      })),
    [props.draft.comments],
  );

  const invalidateAll = () => {
    for (const k of invalidate) cache.invalidate(k);
  };

  const requestChanges = async () => {
    if (!canWrite || pending) return;
    setPending(true);
    setError(null);
    setHeadConflict(false);
    setMemWarning(null);
    try {
      await apiPost(`/api/tasks/${t.id}/review`, {
        decision: 'request_changes',
        feedback: props.draft.feedback,
        ...(n && props.head ? { head: props.head, comments } : {}),
        ...(reasonCode ? { reasonCode } : {}),
      });
      invalidateAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
      if (isReviewHeadConflict(e)) setHeadConflict(true);
      setPending(false);
      return;
    }

    // 「也记进记忆」：审阅已提交；记忆写失败时留在本页提示，不静默吞掉
    if (remember && canRemember && t.employeeId) {
      const m = await apiPost(`/api/employees/${encodeURIComponent(t.employeeId)}/memory/items`, {
        text: props.draft.feedback,
        source: { kind: 'review', taskId: t.id },
      }).then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      if (m) {
        props.onSent();
        setMemWarning(`修改要求已发出，但记进记忆失败：${m}`);
        setPending(false);
        return;
      }
    }
    props.onSent();
    setReasonCode('');
    setRemember(false);
    setPending(false);
    props.onSubmitted?.('request_changes');
  };

  const approve = async () => {
    if (!canWrite || pending || props.approveBlocked) return;
    if (props.onApproveClick?.()) return;
    if (n && !confirmApprove) return setConfirmApprove(true);
    setPending(true);
    setError(null);
    setHeadConflict(false);
    try {
      if (props.submitApprove) {
        const done = await props.submitApprove();
        invalidateAll();
        if (done) props.onSent();
        setConfirmApprove(false);
        setPending(false);
        return;
      }
      await apiPost(
        `/api/tasks/${t.id}/review`,
        props.sendFeedbackOnApprove
          ? { decision: 'approve', feedback: props.draft.feedback }
          : { decision: 'approve' },
      );
      invalidateAll();
      props.onSent();
      setConfirmApprove(false);
      setPending(false);
      props.onSubmitted?.('approve');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
      if (isReviewHeadConflict(e)) setHeadConflict(true);
      setPending(false);
    }
  };

  const approveText = props.approveLabel ?? '验收通过';

  if (isHarbor) {
    return (
      <div className="hb-review-bar" data-testid="review-bar">
        <div className="hb-review-bar-head">
          <div className="hb-row" style={{ gap: 8 }}>
            <strong>审阅反馈与决定</strong>
            <span className="hb-badge tone-dim hb-tabular">批注 {n} 条</span>
          </div>
          {props.head ? (
            <span className="hb-fine hb-tabular" title={props.head}>
              针对提交 <code>{props.head.slice(0, 7)}</code>
            </span>
          ) : (
            <span className="hb-fine">当前无代码提交，可直接写总体意见或验收</span>
          )}
        </div>

        <textarea
          aria-label="总体意见"
          rows={2}
          placeholder="填写总体意见（要求修改时若无行级批注则必填；验收时可选）"
          value={props.draft.feedback}
          disabled={!canWrite || pending}
          onChange={(e) => props.onFeedback(e.target.value)}
        />

        <div className="hb-review-bar-options">
          {props.showReasonCode ? (
            <label className="hb-review-reason-wrap">
              <span>返工原因（可选）</span>
              <select
                aria-label="返工原因分类"
                value={reasonCode}
                disabled={!canWrite || pending}
                onChange={(e) => setReasonCode(e.target.value as '' | ReasonCode)}
              >
                {REVIEW_REASON_OPTIONS.map((opt) => (
                  <option key={opt.value || 'none'} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {canRemember ? (
            <label className="hb-review-remember" title="以后这个 Bot 每一轮工作都会带上这条">
              <input
                type="checkbox"
                checked={remember}
                disabled={!canWrite || pending}
                onChange={(e) => setRemember(e.target.checked)}
              />
              <span>这条意见也记进记忆</span>
            </label>
          ) : null}
        </div>

        <div className="hb-review-bar-actions">
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            disabled={!canWrite || pending || (!n && !props.draft.feedback.trim())}
            onClick={() => void requestChanges()}
          >
            {pending ? '提交中…' : '要求修改'}
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            disabled={!canWrite || pending || props.approveBlocked}
            data-testid="review-approve-btn"
            onClick={() => void approve()}
          >
            {pending && props.pendingLabel ? props.pendingLabel : confirmApprove ? `有 ${n} 条批注未发送，确认通过` : approveText}
          </button>
        </div>

        {headConflict ? (
          <div className="hb-review-conflict" role="alert" data-testid="review-head-conflict">
            <span className="hb-row" style={{ gap: 6 }}>
              <IconAlertTriangle size={15} />
              <span>交付有变化，请刷新后重新看一遍改动。</span>
            </span>
            {props.onRefreshDiff ? (
              <button
                type="button"
                className="hb-btn hb-btn-outline"
                onClick={() => {
                  setHeadConflict(false);
                  setError(null);
                  props.onRefreshDiff?.();
                }}
              >
                <IconRefresh size={14} />
                刷新最新 Diff
              </button>
            ) : null}
          </div>
        ) : null}

        {error ? <ErrorBox message={error} /> : null}
        {memWarning ? <ErrorBox message={memWarning} /> : null}
      </div>
    );
  }

  return (
    <div className="review-bar" data-testid="review-bar">
      <span className="small">批注 {n} 条</span>
      <textarea
        aria-label="总体意见"
        rows={1}
        placeholder="总体意见（可选）"
        value={props.draft.feedback}
        onChange={(e) => props.onFeedback(e.target.value)}
      />
      {canRemember ? (
        <label className="small nowrap" title="以后这个 Bot 每一轮工作都会带上这条">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> 这条意见也记进记忆
        </label>
      ) : null}
      <button
        type="button"
        className="primary"
        disabled={!canWrite || pending || (!n && !props.draft.feedback.trim())}
        onClick={() => void requestChanges()}
      >
        {pending ? '提交中…' : '要求修改'}
      </button>
      <button type="button" disabled={!canWrite || pending} onClick={() => void approve()}>
        {confirmApprove ? `有 ${n} 条批注未发送，确认通过` : approveText}
      </button>
      {headConflict && props.onRefreshDiff ? (
        <button
          type="button"
          className="small"
          onClick={() => {
            setHeadConflict(false);
            setError(null);
            props.onRefreshDiff?.();
          }}
        >
          刷新最新 Diff
        </button>
      ) : null}
      {error ? <ErrorBox message={error} /> : null}
      {memWarning ? <ErrorBox message={memWarning} /> : null}
    </div>
  );
}

export interface ReviewHistoryPanelProps {
  readonly taskId: string;
  readonly variant?: 'legacy' | 'harbor';
  /** 是否在无历史记录时渲染空态卡片（Harbor 审阅页默认 false，仅在有历史时出现以保持页面整洁） */
  readonly showEmpty?: boolean;
}

/** 历次审阅批注历史（按轮次展示，返工后已被改动的行标「已过时」） */
export function ReviewHistoryPanel(props: ReviewHistoryPanelProps) {
  const cache = useCache();
  const key = `task:${props.taskId}:review`;
  const data = useQuery<{ rounds: ReviewRound[] }>(key, () =>
    apiGet<{ rounds: ReviewRound[] }>(`/api/tasks/${props.taskId}/review-comments`),
  );
  const isHarbor = props.variant === 'harbor';

  if (data.status === 'ok' && data.data.rounds.length === 0 && !props.showEmpty) {
    return null;
  }

  if (isHarbor) {
    return (
      <section className="hb-card hb-review-history" data-testid="review-history">
        <div className="hb-evidence-head">
          <h2>历次审阅批注</h2>
          {data.status === 'ok' ? <span className="hb-badge tone-dim hb-tabular">共 {data.data.rounds.length} 轮</span> : null}
        </div>
        <Loadable
          entry={data}
          label="审阅批注"
          retry={() => cache.invalidate(key)}
          empty={(d) => d.rounds.length === 0}
          emptyText="暂无历史审阅批注记录。"
        >
          {(d) => (
            <div>
              {d.rounds.map((r) => (
                <div key={r.round} className="hb-review-round">
                  <div className="hb-spread">
                    <div className="hb-wrap" style={{ gap: 6 }}>
                      <strong>第 {r.round} 轮</strong>
                      <span className="hb-fine">{r.by === 'boss' ? '你的审阅' : r.by === 'manager' ? '主控 Bot' : r.by}</span>
                      <span className="hb-fine hb-tabular">{fmtTime(r.at)}</span>
                    </div>
                    {r.head ? (
                      <code className="hb-review-sha" title={r.head}>
                        {r.head.slice(0, 7)}
                      </code>
                    ) : null}
                  </div>
                  {r.feedback ? (
                    <div className="hb-pre-text" style={{ fontSize: 13 }}>
                      总体意见：{r.feedback}
                    </div>
                  ) : null}
                  {r.comments.length > 0 ? (
                    <ol className="hb-review-round-list">
                      {r.comments.map((c, i) => (
                        <li
                          key={`${r.round}-${i}`}
                          className={`hb-review-history-item ${c.outdated ? 'outdated' : ''}`.trim()}
                          data-testid="review-history-comment"
                        >
                          <div className="hb-spread">
                            <div className="hb-wrap" style={{ gap: 6 }}>
                              <code className="hb-file-code">{c.path}</code>
                              <span className="hb-fine hb-tabular">
                                {c.endLine > c.line ? `第 ${c.line}~${c.endLine} 行` : `第 ${c.line} 行`}
                                {c.side === 'old' ? '（已删除的代码）' : ''}
                              </span>
                            </div>
                            {c.outdated ? (
                              <span
                                className="hb-badge tone-dim"
                                data-testid="review-comment-outdated"
                                title="Bot 返工时改动过这几行"
                              >
                                已过时
                              </span>
                            ) : null}
                          </div>
                          {c.quote.length > 0 ? <pre className="hb-review-quote">{c.quote.join('\n')}</pre> : null}
                          <div className="hb-pre-text" style={{ fontSize: 13 }}>
                            {c.body}
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </Loadable>
      </section>
    );
  }

  return (
    <section data-testid="review-history">
      <h3>审阅批注</h3>
      <Loadable entry={data} label="审阅批注" retry={() => cache.invalidate(key)}>
        {(d) => (
          <>
            {d.rounds.map((r) => (
              <div key={r.round} className="review-round">
                <div className="muted small">
                  第 {r.round} 轮 · {r.by === 'manager' ? '主控 Bot' : '你'} · {fmtTime(r.at)}
                  {r.head ? ` · 针对 ${r.head.slice(0, 7)}` : ''}
                </div>
                {r.feedback ? <div className="pre">总体：{r.feedback}</div> : null}
                <ol className="small">
                  {r.comments.map((c, i) => (
                    <li key={i} className={c.outdated ? 'outdated' : ''} data-testid="review-history-comment">
                      <code className="file-ref">{c.path}</code>{' '}
                      {c.endLine > c.line ? `第 ${c.line}~${c.endLine} 行` : `第 ${c.line} 行`}
                      {c.side === 'old' ? '（已删除的代码）' : ''}
                      {c.outdated ? (
                        <span className="tag-mini" title="Bot 返工时改动过这几行">
                          已过时
                        </span>
                      ) : null}
                      <pre className="quote">{c.quote.join('\n')}</pre>
                      <div className="pre">{c.body}</div>
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </>
        )}
      </Loadable>
    </section>
  );
}
