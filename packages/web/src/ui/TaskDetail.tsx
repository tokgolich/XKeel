import { apiGet } from '../lib/api.ts';
import type { ApprovalRow, BossOverride, StoredEvent, TaskReview, TaskRow, TaskScope } from '../lib/types.ts';
import { fmtTime, Json, Loadable, StateBadge } from './common.tsx';
import { go, useCache, useQuery } from './hooks.tsx';
import { TaskActionBar } from './Inbox.tsx';
import { WorktreeActions } from './HostActions.tsx';
import { DiffFileList } from './DiffFiles.tsx';
import { noteText, questionsOfResult } from '../lib/questions.ts';
import { VerifyResult } from './VerifyResult.tsx';

export interface TaskDetailData {
  task: TaskRow;
  pendingApproval: ApprovalRow | null;
  bossOverrides: BossOverride[];
  suspicions: string[];
  scope: TaskScope;
  review: TaskReview | null;
  events: StoredEvent[];
}

export interface TaskResult {
  status?: string;
  summary?: string;
  changed_files?: string[];
  verification_notes?: string;
  open_questions?: unknown[];
  evidence?: Array<{ claim: string; source: string }>;
}

/**
 * 任务详情（右栏检查器的任务视图，原 TaskDrawer）：员工自述按不可信数据隔离展示；
 * Daemon 客观数据（diff、verify、疑点）单独醒目显示。backLabel 有值时显示返回按钮（回到员工 4 Tab）。
 */
export function TaskDetail(props: { id: string; onClose: () => void; backLabel?: string }) {
  const cache = useCache();
  const detail = useQuery<TaskDetailData>(`task:${props.id}`, () => apiGet<TaskDetailData>(`/api/tasks/${props.id}`));
  return (
    <div className="task-detail" data-testid="task-drawer">
      <div className="inspector-crumb">
        <button type="button" className="ghost small" onClick={props.onClose}>{props.backLabel ? `← ${props.backLabel}` : '× 关闭任务详情'}</button>
      </div>
      <Loadable entry={detail} label="任务详情" retry={() => cache.invalidate(`task:${props.id}`)}>
        {(d) => {
          const t = d.task;
          const r = (t.result ?? null) as TaskResult | null;
          return (
            <>
              <h2>
                {t.title} <StateBadge state={t.state} />
              </h2>
              <div className="muted small">
                负责人 {t.employeeId ?? '未指派'} · 验收 {t.ctx.reviewer === 'boss' ? '你' : '主控 Bot'} · 重做 {t.ctx.reworkCount} 次
              </div>
              <div className="pre brief">{t.brief}</div>
              {t.ownedPaths?.length ? (
                <div className="small row" style={{ flexWrap: 'wrap', gap: 6 }}>
                  <span className="muted">文件写入边界：</span>
                  {t.ownedPaths.map((p) => (
                    <code key={p}>{p}</code>
                  ))}
                </div>
              ) : null}
              <TaskActionBar task={t} onDone={() => cache.invalidate(`task:${t.id}`)} />

              {d.suspicions.length ? (
                <section className="suspicions" data-testid="suspicions">
                  <h3>⚠ Daemon 核对发现的疑点</h3>
                  <ul>{d.suspicions.map((s) => <li key={s}>{s}</li>)}</ul>
                </section>
              ) : null}

              {d.pendingApproval ? (
                <section>
                  <h3>待审批</h3>
                  <div>
                    <code>{d.pendingApproval.toolName}</code> · 规则 <code>{d.pendingApproval.riskRule}</code>
                  </div>
                  <div className="pre">{d.pendingApproval.reason}</div>
                  <Json value={d.pendingApproval.input} />
                </section>
              ) : null}

              {r ? (
                <section className="untrusted untrusted-box">
                  <div className="tag">Bot 自述（未经核实）</div>
                  {r.summary ? <div className="pre">{r.summary}</div> : null}
                  {r.changed_files?.length ? (
                    <>
                      <h4>改动文件</h4>
                      <ul className="small">{r.changed_files.map((f) => <li key={f}><code>{f}</code></li>)}</ul>
                    </>
                  ) : null}
                  {r.verification_notes ? (
                    <>
                      <h4>验证说明</h4>
                      <div className="pre small">{r.verification_notes}</div>
                    </>
                  ) : null}
                  {r.open_questions?.length ? (
                    <>
                      <h4>问题</h4>
                      <ul>
                        {questionsOfResult({ open_questions: r.open_questions }).map((q, i) => (
                          <li key={i}>
                            <span className="pre">{q.question}</span>
                            {q.options.length ? (
                              <ol className="small">
                                {q.options.map((o, k) => (
                                  <li key={k}>
                                    {o.label}
                                    {o.detail ? <span className="muted">：{o.detail}</span> : null}
                                    {q.recommended === k ? <span className="tag-mini accent">Bot 推荐</span> : null}
                                  </li>
                                ))}
                              </ol>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                  {r.evidence?.length ? (
                    <>
                      <h4>依据</h4>
                      <ul className="small">{r.evidence.map((e, i) => <li key={i}>{e.claim} — <code>{e.source}</code></li>)}</ul>
                    </>
                  ) : null}
                </section>
              ) : null}

              {t.diffStat || t.diffFiles || t.verify ? (
                <section className="verified-box">
                  <h3>Daemon 实测</h3>
                  {/* 迁移 v6 前的旧任务只有 --stat 文本 */}
                  {t.diffFiles ? <DiffFileList files={t.diffFiles} /> : t.diffStat ? <pre className="json">{t.diffStat}</pre> : null}
                  {t.diffFiles?.length || t.diffStat ? (
                    <button type="button" className="card-link" data-testid="open-review" onClick={() => go({ view: 'review', id: t.id })}>
                      {t.state === 'REVIEWING' && t.ctx.reviewer === 'boss' ? '审阅改动并批注 ↗' : '审阅改动 ↗'}
                    </button>
                  ) : null}
                  {t.verify ? <VerifyResult verify={t.verify} /> : null}
                </section>
              ) : null}

              <ReviewHistory taskId={t.id} />

              {t.worktreePath ? (
                <div className="small row">
                  工作区：<code className="copy">{t.worktreePath}</code>
                  <WorktreeActions taskId={t.id} path={t.worktreePath} />
                </div>
              ) : null}

              {d.bossOverrides.length ? (
                <section>
                  <h3>你的指示</h3>
                  <ul>{d.bossOverrides.map((o) => <li key={o.id} className="pre">{fmtTime(o.createdAt)}：{noteText(o.note)}</li>)}</ul>
                </section>
              ) : null}

              <section>
                <h3>事件</h3>
                {d.events.length === 0 ? <div className="muted empty">暂无事件</div> : null}
                <ol className="events small">
                  {d.events.map((e) => (
                    <li key={e.seq}>
                      <span className="muted">{fmtTime(e.ts)}</span> <code>{e.type}</code> {summarizeTaskEvent(e.payload)}
                    </li>
                  ))}
                </ol>
              </section>
            </>
          );
        }}
      </Loadable>
    </div>
  );
}

export function summarizeTaskEvent(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const p = payload as Record<string, unknown>;
  if (typeof p.from === 'string' && typeof p.to === 'string') {
    const ev = p.event as { type?: unknown } | string | undefined;
    const name = typeof ev === 'string' ? ev : typeof ev?.type === 'string' ? ev.type : null;
    return `${p.from} → ${p.to}${name ? `（${name}）` : ''}`;
  }
  const s = JSON.stringify(p);
  return s.length > 160 ? `${s.slice(0, 160)}…` : s;
}

interface ReviewRound {
  round: number;
  at: string;
  by: string;
  head: string | null;
  feedback: string;
  comments: Array<{ path: string; side: 'new' | 'old'; line: number; endLine: number; quote: string[]; body: string; outdated: boolean }>;
}

/** 历次审阅批注（Diff 行级批注设计 §5）：按轮次列出；返工后被改动的行标「已过时」 */
export function ReviewHistory(props: { taskId: string }) {
  const cache = useCache();
  const key = `task:${props.taskId}:review`;
  const data = useQuery<{ rounds: ReviewRound[] }>(key, () => apiGet<{ rounds: ReviewRound[] }>(`/api/tasks/${props.taskId}/review-comments`));
  if (data.status === 'ok' && data.data.rounds.length === 0) return null;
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
                      <code className="file-ref">{c.path}</code> {c.endLine > c.line ? `第 ${c.line}~${c.endLine} 行` : `第 ${c.line} 行`}
                      {c.side === 'old' ? '（已删除的代码）' : ''}
                      {c.outdated ? <span className="tag-mini" title="Bot 返工时改动过这几行">已过时</span> : null}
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

