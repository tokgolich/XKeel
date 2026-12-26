/**
 * Harbor 原生任务详情模态框（T017 / AC-5 & AC-8）：
 * - 原生 <dialog className="xkharbor-modal hb-modal hb-task-modal">，支持 Esc 与遮罩点击关闭；
 * - 严格物理区分「员工自述（未经核实）」与「Daemon 实测证据（verify / diffFiles / suspicions / sandboxDenials）」；
 * - 完整承接 WorktreeActions（Finder / IDE / 复制路径）、ReviewHistory（含过时批注标记）、任务事件流、合法操作与直达审阅页。
 */
import '../../styles/harbor-work.css';

import { useEffect, useRef } from 'react';

import { apiGet } from '../../lib/api.ts';
import { viewable } from '../../lib/files.ts';
import { noteText, questionsOfResult } from '../../lib/questions.ts';
import { DiffFileList } from '../DiffFiles.tsx';
import { WorktreeActions } from '../HostActions.tsx';
import { TaskActionBar } from '../Inbox.tsx';
import { FileStrip } from '../FilePreview.tsx';
import { VerifyResult } from '../VerifyResult.tsx';
import {
  ReviewHistory,
  summarizeTaskEvent,
  type TaskDetailData,
  type TaskResult,
} from '../TaskDetail.tsx';
import { ReviewResultCard, ScopeCard } from './DeliveryChecks.tsx';
import { fmtTime, Json, Loadable, StateBadge } from '../common.tsx';
import { go, useCache, useQuery } from '../hooks.tsx';
import {
  IconAlertTriangle,
  IconArrowUpRight,
  IconFileCode,
  IconFolder,
  IconShieldAlert,
  IconShieldCheck,
  IconWorkflow,
  IconX,
} from '../Icons.tsx';

export interface TaskModalProps {
  readonly taskId: string | null;
  readonly open: boolean;
  readonly onClose: () => void;
}

export function TaskModal(props: TaskModalProps) {
  const { taskId, open, onClose } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const isShown = Boolean(open && taskId);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (isShown) {
      if (!dlg.open) {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute('open', '');
        }
      }
    } else if (dlg.open) {
      dlg.close();
    }
  }, [isShown]);

  return (
    <dialog
      ref={dialogRef}
      className="xkharbor-modal hb-modal hb-task-modal"
      data-testid="task-modal"
      aria-label="任务详情"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {isShown && taskId ? <TaskModalBody taskId={taskId} onClose={onClose} /> : null}
    </dialog>
  );
}

function TaskModalBody(props: { taskId: string; onClose: () => void }) {
  const { taskId, onClose } = props;
  const cache = useCache();
  const detail = useQuery<TaskDetailData>(`task:${taskId}`, () =>
    apiGet<TaskDetailData>(`/api/tasks/${encodeURIComponent(taskId)}`),
  );

  const task = detail.status === 'ok' ? detail.data.task : null;
  const hasDiff = Boolean(task && (task.diffFiles?.length || task.diffStat));

  return (
    <>
      <div className="hb-modal-head">
        <div className="hb-fill">
          <div className="hb-wrap" style={{ gap: 8 }}>
            <h2 className="hb-clip">{task ? task.title : '任务详情'}</h2>
            {task ? <StateBadge state={task.state} /> : null}
            {task?.effectiveMode === 'unsandboxed' ? (
              <span className="hb-badge tone-hot">无沙箱</span>
            ) : null}
          </div>
          {task ? (
            <small>
              负责人 {task.employeeId ?? '未指派'} · 验收 {task.ctx.reviewer === 'boss' ? '你' : '主控 Bot'} · 重做{' '}
              {task.ctx.reworkCount} 次 · 更新于 {fmtTime(task.updatedAt)}
            </small>
          ) : null}
        </div>
        <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭任务详情" onClick={onClose}>
          <IconX size={16} />
        </button>
      </div>

      <div className="hb-modal-body hb-stack" data-testid="task-drawer">
        <Loadable entry={detail} label="任务详情" retry={() => cache.invalidate(`task:${taskId}`)}>
          {(d) => {
            const t = d.task;
            const r = (t.result ?? null) as TaskResult | null;
            return (
              <>
                {/* 任务目标与写入边界 */}
                <div className="hb-card hb-pad hb-stack" style={{ gap: 10 }}>
                  <div className="hb-pre">{t.brief}</div>
                  {t.ownedPaths?.length ? (
                    <div className="hb-wrap small" style={{ gap: 6 }}>
                      <span className="hb-dim">文件写入边界：</span>
                      {t.ownedPaths.map((p) => (
                        <code key={p}>{p}</code>
                      ))}
                    </div>
                  ) : null}
                  <div className="hb-wrap" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      onClick={() => {
                        onClose();
                        go({ view: 'plan', id: t.planId });
                      }}
                    >
                      <IconWorkflow size={14} />
                      打开所属计划
                    </button>
                    {hasDiff && !(t.state === 'REVIEWING' && t.ctx.reviewer === 'boss') ? (
                      <button
                        type="button"
                        className="hb-btn hb-btn-primary"
                        data-testid="open-review"
                        onClick={() => {
                          onClose();
                          go({ view: 'review', id: t.id });
                        }}
                      >
                        <IconFileCode size={14} />
                        审阅改动
                        <IconArrowUpRight size={13} />
                      </button>
                    ) : null}
                  </div>
                </div>

                {/* 当前合法操作按钮（审批 / 结构化提问 / 打断 / 重试 / 验收 / 取消） */}
                <TaskActionBar task={t} onDone={() => cache.invalidate(`task:${t.id}`)} />

                {d.scope.status === 'outside' || d.scope.status === 'allowed' || d.scope.status === 'unknown' ? <ScopeCard key={t.id} task={t} scope={d.scope} /> : null}
                <ReviewResultCard review={d.review} head={d.scope.head} />

                {/* Daemon 核对疑点 */}
                {d.suspicions.length > 0 ? (
                  <section className="hb-danger-box" data-testid="suspicions" role="alert">
                    <div className="hb-danger-title">
                      <IconAlertTriangle size={15} />
                      <span>Daemon 核对发现的疑点（{d.suspicions.length}）</span>
                    </div>
                    <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                      {d.suspicions.map((s, idx) => (
                        <li key={`${idx}-${s}`} className="hb-pre">
                          {s}
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                {/* 高危待审批 */}
                {d.pendingApproval ? (
                  <section className="hb-danger-box" data-testid="task-modal-approval">
                    <div className="hb-danger-title">
                      <IconShieldAlert size={15} />
                      <span>高危动作待人工审批</span>
                    </div>
                    <div className="hb-wrap small" style={{ gap: 8 }}>
                      <span>
                        工具 <code>{d.pendingApproval.toolName}</code>
                      </span>
                      <span>
                        规则 <code>{d.pendingApproval.riskRule}</code>
                      </span>
                      <span className="hb-dim">{fmtTime(d.pendingApproval.createdAt)}</span>
                    </div>
                    <div className="hb-pre small">{d.pendingApproval.reason}</div>
                    <Json value={d.pendingApproval.input} />
                  </section>
                ) : null}

                {/* 隔离区 1：员工自述（未经核实） */}
                {r ? (
                  <section className="hb-untrusted-box" data-testid="task-modal-untrusted">
                    <span className="hb-untrusted-tag">Bot 自述（未经核实）</span>
                    {r.summary ? <div className="hb-pre">{r.summary}</div> : null}
                    {r.changed_files?.length ? (
                      <div>
                        <div className="small hb-dim" style={{ marginBottom: 4 }}>
                          自述改动文件
                        </div>
                        <div className="hb-wrap" style={{ gap: 5 }}>
                          {r.changed_files.map((f, idx) => (
                            <code key={`${idx}-${f}`}>{f}</code>
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {r.verification_notes ? (
                      <div>
                        <div className="small hb-dim" style={{ marginBottom: 4 }}>
                          自述验证说明
                        </div>
                        <div className="hb-pre small">{r.verification_notes}</div>
                      </div>
                    ) : null}
                    {r.open_questions?.length ? (
                      <div>
                        <div className="small hb-dim" style={{ marginBottom: 4 }}>
                          Bot 提出的问题
                        </div>
                        <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                          {questionsOfResult({ open_questions: r.open_questions }).map((q, i) => (
                            <li key={i}>
                              <span className="hb-pre">{q.question}</span>
                              {q.options.length > 0 ? (
                                <ol style={{ paddingLeft: 18, marginTop: 4 }}>
                                  {q.options.map((o, k) => (
                                    <li key={k}>
                                      {o.label}
                                      {o.detail ? <span className="hb-dim">：{o.detail}</span> : null}
                                      {q.recommended === k ? <span className="tag-mini accent">Bot 推荐</span> : null}
                                    </li>
                                  ))}
                                </ol>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {r.evidence?.length ? (
                      <div>
                        <div className="small hb-dim" style={{ marginBottom: 4 }}>
                          自述依据
                        </div>
                        <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                          {r.evidence.map((e, i) => (
                            <li key={i}>
                              {e.claim} — <code>{e.source}</code>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </section>
                ) : null}

                {/* 隔离区 2：Daemon 实测证据（verify / diffFiles / sandboxDenials） */}
                {t.verify ? <VerifyResult verify={t.verify} /> : null}
                {t.diffStat || t.diffFiles || t.sandboxDenials.length > 0 ? (
                  <section className="hb-verified-box" data-testid="task-modal-verified">
                    <span className="hb-verified-tag">
                      <IconShieldCheck size={12} /> 实际改动
                    </span>
                    {t.diffFiles ? (
                      <DiffFileList files={t.diffFiles} />
                    ) : t.diffStat ? (
                      <pre className="json">{t.diffStat}</pre>
                    ) : null}
                    <FileStrip owner={{ task: t.id }} files={viewable(t.diffFiles)} label="点开看效果" />
                    {t.sandboxDenials.length > 0 ? (
                      <div>
                        <div className="small" style={{ color: 'var(--hb-hot)', fontWeight: 600, marginBottom: 4 }}>
                          沙箱拦截记录（{t.sandboxDenials.length}）
                        </div>
                        <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                          {t.sandboxDenials.map((denial, idx) => (
                            <li key={idx} className="hb-pre">
                              <code>{denial}</code>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </section>
                ) : null}

                {/* 历次审阅批注（保留过时批注标记） */}
                <ReviewHistory taskId={t.id} />

                {/* 本地工作树与桌面宿主操作（复制 / Finder / IDE） */}
                {t.worktreePath ? (
                  <section className="hb-card hb-pad hb-stack" style={{ gap: 8 }}>
                    <div className="hb-row small" style={{ gap: 6 }}>
                      <IconFolder size={14} />
                      <strong>独立 Git 工作区</strong>
                    </div>
                    <code className="hb-codeblock">{t.worktreePath}</code>
                    <div className="hb-wrap" style={{ gap: 6 }}>
                      <WorktreeActions taskId={t.id} path={t.worktreePath} />
                    </div>
                  </section>
                ) : null}

                {/* 老板指示 */}
                {d.bossOverrides.length > 0 ? (
                  <section className="hb-card hb-pad hb-stack" style={{ gap: 6 }}>
                    <h3>你的指示</h3>
                    <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                      {d.bossOverrides.map((o) => (
                        <li key={o.id} className="hb-pre">
                          <span className="hb-dim">{fmtTime(o.createdAt)}：</span>
                          {noteText(o.note)}
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}

                {/* 任务事件流 */}
                <section className="hb-card hb-pad hb-stack" style={{ gap: 8 }}>
                  <h3>任务事件流（{d.events.length}）</h3>
                  {d.events.length === 0 ? (
                    <div className="small hb-dim">暂无事件记录</div>
                  ) : (
                    <ol className="hb-events-list">
                      {d.events.map((e) => (
                        <li key={e.seq}>
                          <span className="hb-dim">{fmtTime(e.ts)}</span> <code>{e.type}</code>{' '}
                          {summarizeTaskEvent(e.payload)}
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
              </>
            );
          }}
        </Loadable>
      </div>
    </>
  );
}
