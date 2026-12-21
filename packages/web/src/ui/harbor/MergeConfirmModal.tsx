/**
 * Harbor 计划本地合并确认弹窗（T017 / AC-5）：
 * - 实时请求 GET /api/plans/:id/merge-preview；
 * - 展示目标分支与集成分支、是否可快进（不可快进时清晰展示原因与手工 git merge 指引）；
 * - 若 excludedCancelledTasks 非空，醒目渲染琥珀提示条「已排除取消项 · <任务标题列表>」且总交付列表绝不含已取消任务文件；
 * - 若 hasUnverifiedOrSuspicions 为真，逐条列出原因并强制勾选知悉风险后才解锁「确认本地合并」；
 * - 同步提供「打回计划」（BOSS_SENT_BACK + 可选 M1.5 reasonCode）。
 */
import '../../styles/harbor-work.css';

import { useContext, useEffect, useRef, useState } from 'react';

import { apiGet, apiPost } from '../../lib/api.ts';
import type { MergePreviewResponse, ReasonCode } from '../../lib/types.ts';
import { CanWrite, ErrorBox, Loadable } from '../common.tsx';
import { useAction, useCache, useQuery } from '../hooks.tsx';
import {
  IconAlertTriangle,
  IconCheck,
  IconCircleAlert,
  IconCircleCheck,
  IconFileCode,
  IconGitBranch,
  IconGitMerge,
  IconRefresh,
  IconX,
} from '../Icons.tsx';
import { CopyButton } from '../RichText.tsx';

export const REASON_CODE_OPTIONS: ReadonlyArray<{ readonly value: '' | ReasonCode; readonly label: string }> = [
  { value: '', label: '不标注原因分类（可选）' },
  { value: 'scope_too_coarse', label: '拆解粒度过粗（scope_too_coarse）' },
  { value: 'misunderstood', label: '理解偏离需求（misunderstood）' },
  { value: 'out_of_scope', label: '超出约定范围（out_of_scope）' },
  { value: 'verify_insufficient', label: '验证不充分（verify_insufficient）' },
  { value: 'code_quality', label: '代码质量不达标（code_quality）' },
  { value: 'env_or_sandbox', label: '环境或沙箱问题（env_or_sandbox）' },
  { value: 'rate_limit_or_timeout', label: '限流或超时（rate_limit_or_timeout）' },
  { value: 'requirement_changed', label: '需求发生变化（requirement_changed）' },
  { value: 'other', label: '其他原因（other）' },
];

export interface MergeConfirmModalProps {
  readonly planId: string;
  readonly planTitle: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onMerged?: () => void;
}

export function MergeConfirmModal(props: MergeConfirmModalProps) {
  const { planId, planTitle, open, onClose, onMerged } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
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
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="xkharbor-modal hb-modal hb-merge-modal"
      data-testid="merge-confirm-modal"
      aria-label={`确认本地合并：${planTitle}`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {open ? (
        <MergeConfirmBody planId={planId} planTitle={planTitle} onClose={onClose} {...(onMerged ? { onMerged } : {})} />
      ) : null}
    </dialog>
  );
}

function MergeConfirmBody(props: { planId: string; planTitle: string; onClose: () => void; onMerged?: () => void }) {
  const { planId, planTitle, onClose, onMerged } = props;
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const key = `merge-preview:${planId}`;
  const previewEntry = useQuery<MergePreviewResponse>(key, () =>
    apiGet<MergePreviewResponse>(`/api/plans/${encodeURIComponent(planId)}/merge-preview`),
  );

  // 复用已有缓存重新打开弹窗时主动向服务端核对最新合并预览（冷打开由 useQuery 发起首次拉取，不重复发请求）
  useEffect(() => {
    if (cache.get(key)?.status === 'ok') {
      cache.invalidate(key);
    }
  }, [cache, key]);

  const { run, pending, error, clearError } = useAction();
  const [riskAcked, setRiskAcked] = useState(false);
  const [showSendBack, setShowSendBack] = useState(false);
  const [sendBackNote, setSendBackNote] = useState('');
  const [reasonCode, setReasonCode] = useState<'' | ReasonCode>('');

  const invalidate = ['inbox', 'overview', `plan:${planId}`, key, `timeline:${planId}`, 'deliverables'];
  const preview = previewEntry.status === 'ok' ? previewEntry.data : null;

  const confirmMerge = async () => {
    if (!preview) return;
    const res = await run(
      () => apiPost(`/api/plans/${encodeURIComponent(planId)}/events`, { type: 'BOSS_MERGE_CONFIRMED' }),
      invalidate,
    );
    if (res !== undefined) {
      onMerged?.();
      onClose();
    }
  };

  const submitSendBack = async () => {
    if (!sendBackNote.trim()) return;
    const body = {
      type: 'BOSS_SENT_BACK',
      note: sendBackNote.trim(),
      ...(reasonCode ? { reasonCode } : {}),
    };
    const res = await run(() => apiPost(`/api/plans/${encodeURIComponent(planId)}/events`, body), invalidate);
    if (res !== undefined) {
      onClose();
    }
  };

  const mergeDisabled =
    !canWrite || pending || !preview || (preview.hasUnverifiedOrSuspicions && !riskAcked);

  return (
    <>
      <div className="hb-modal-head">
        <div className="hb-row" style={{ gap: 9 }}>
          <span className="hb-tile" aria-hidden="true">
            <IconGitMerge size={17} />
          </span>
          <div>
            <h2>确认本地合并</h2>
            <small className="hb-clip">{planTitle}</small>
          </div>
        </div>
        <div className="hb-row" style={{ gap: 4 }}>
          <button
            type="button"
            className="hb-btn hb-btn-sq"
            aria-label="刷新合并预览"
            title="刷新合并预览"
            onClick={() => {
              clearError();
              cache.invalidate(key);
            }}
          >
            <IconRefresh size={15} />
          </button>
          <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭合并确认弹窗" onClick={onClose}>
            <IconX size={16} />
          </button>
        </div>
      </div>

      <div className="hb-modal-body hb-stack">
        <Loadable entry={previewEntry} label="合并预览" retry={() => cache.invalidate(key)}>
          {(p) => {
            const manualMergeCmd = p.integrationBranch ? `git merge ${p.integrationBranch}` : null;
            return (
              <>
                {/* 关键验收项：已排除取消任务琥珀提示条 */}
                {p.excludedCancelledTasks.length > 0 ? (
                  <div className="hb-excluded-notice" role="status" data-testid="merge-excluded-cancelled">
                    <div className="hb-excluded-head">
                      <IconAlertTriangle size={15} />
                      <span>已排除取消项 · {p.excludedCancelledTasks.map((t) => t.title).join('、')}</span>
                    </div>
                    <div className="small">
                      以下 {p.excludedCancelledTasks.length} 个已取消任务的改动不会合入目标分支，下方总交付文件清单仅统计已完成任务：
                    </div>
                    <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                      {p.excludedCancelledTasks.map((t) => (
                        <li key={t.id}>
                          <strong>{t.title}</strong>
                          {t.employeeName ? <span className="hb-dim">（{t.employeeName}）</span> : null}
                          {t.diffFiles?.length ? (
                            <span className="hb-dim"> · 原改动 {t.diffFiles.length} 个文件，已剔除</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {/* 目标分支、集成分支与快进检查 */}
                <div className="hb-card hb-pad hb-stack" style={{ gap: 10 }}>
                  <div className="hb-spread">
                    <span className="hb-row" style={{ gap: 6 }}>
                      <IconGitBranch size={15} />
                      <strong>合并路径</strong>
                    </span>
                    {p.canFastForward ? (
                      <span className="hb-badge tone-green" data-testid="merge-can-ff">
                        <IconCircleCheck size={12} /> 可快进合并
                      </span>
                    ) : (
                      <span className="hb-badge tone-hot" data-testid="merge-cannot-ff-badge">
                        <IconCircleAlert size={12} /> 无法自动快进
                      </span>
                    )}
                  </div>
                  <dl className="hb-kv">
                    <dt>集成分支</dt>
                    <dd>
                      <code>{p.integrationBranch ?? '尚未创建集成分支'}</code>
                    </dd>
                    <dt>目标分支</dt>
                    <dd>
                      <code>{p.targetBranch}</code>
                      <span className="hb-dim small">（仅更新本地分支，不会自动 push 远程）</span>
                    </dd>
                  </dl>

                  {!p.canFastForward ? (
                    <div className="hb-notice" role="alert" data-testid="merge-cannot-ff">
                      <div className="hb-notice-title">
                        <IconAlertTriangle size={14} />
                        <span>无法自动快进合并，请按指引手工合并后再确认</span>
                      </div>
                      {p.fastForwardReason ? <div className="hb-pre small">{p.fastForwardReason}</div> : null}
                      {manualMergeCmd ? (
                        <div className="hb-spread" style={{ gap: 8 }}>
                          <code className="hb-fill">{manualMergeCmd}</code>
                          <CopyButton text={manualMergeCmd} label="复制命令" />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* 本次将合入的已完成任务 */}
                <div className="hb-card">
                  <div className="hb-rule">
                    <strong>本次将合入的已完成任务</strong>
                    <span className="hb-badge tone-green hb-tabular">{p.includedTasks.length} 项</span>
                  </div>
                  {p.includedTasks.length === 0 ? (
                    <div className="hb-pad small hb-dim">当前没有已完成的可合入任务。</div>
                  ) : (
                    p.includedTasks.map((t) => (
                      <div key={t.id} className="hb-rule" data-testid={`merge-included-task-${t.id}`}>
                        <div className="hb-fill">
                          <strong>{t.title}</strong>
                          <small>
                            {t.employeeName ?? '未指派'}
                            {t.diffFiles ? ` · ${t.diffFiles.length} 个文件` : ''}
                          </small>
                        </div>
                        <div className="hb-wrap" style={{ gap: 6 }}>
                          {t.verifyOk === true ? (
                            <span className="hb-badge tone-green">
                              <IconCheck size={11} /> verify 通过
                            </span>
                          ) : t.verifyOk === false ? (
                            <span className="hb-badge tone-hot">verify 未通过</span>
                          ) : (
                            <span className="hb-badge tone-gold">未验证</span>
                          )}
                          {t.suspicionsCount > 0 ? (
                            <span className="hb-badge tone-hot">{t.suspicionsCount} 条疑点</span>
                          ) : null}
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {/* 总 Diff 统计与文件清单 */}
                <div className="hb-card hb-pad hb-stack" style={{ gap: 10 }} data-testid="merge-total-files">
                  <div className="hb-spread">
                    <span className="hb-row" style={{ gap: 6 }}>
                      <IconFileCode size={15} />
                      <strong>总交付变更摘要</strong>
                    </span>
                    <span className="small hb-tabular">
                      <strong>{p.totalFiles.length}</strong> 个文件{' '}
                      <span className="diff-add">+{p.totalAdded}</span>{' '}
                      <span className="diff-del">−{p.totalDeleted}</span>
                    </span>
                  </div>
                  {p.totalFiles.length === 0 ? (
                    <div className="small hb-dim">集成分支相对目标分支暂无文件差异。</div>
                  ) : (
                    <ul className="hb-merge-file-list">
                      {p.totalFiles.map((f) => (
                        <li key={f.path} className="hb-merge-file-item">
                          <code className="hb-clip">{f.path}</code>
                          {f.added === null || f.deleted === null ? (
                            <span className="small hb-dim">二进制</span>
                          ) : (
                            <span className="small hb-tabular" style={{ flex: 'none' }}>
                              <span className="diff-add">+{f.added}</span>{' '}
                              <span className="diff-del">−{f.deleted}</span>
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* 未验证项或疑点强制风险确认 */}
                {p.hasUnverifiedOrSuspicions ? (
                  <div className="hb-stack" style={{ gap: 9 }} data-testid="merge-unverified-box">
                    <div className="hb-danger-box" role="alert">
                      <div className="hb-danger-title">
                        <IconAlertTriangle size={15} />
                        <span>存在未验证项或 Daemon 核对疑点（{p.unverifiedReasons.length} 项）</span>
                      </div>
                      <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                        {p.unverifiedReasons.map((reason, idx) => (
                          <li key={idx} className="hb-pre">
                            {reason}
                          </li>
                        ))}
                      </ul>
                    </div>
                    <label className="hb-consent-row">
                      <input
                        type="checkbox"
                        data-testid="merge-risk-ack"
                        checked={riskAcked}
                        disabled={!canWrite || pending}
                        onChange={(e) => setRiskAcked(e.target.checked)}
                      />
                      <span>我已知悉此集成版本仍有未验证项或疑点，仍确认执行本地合并</span>
                    </label>
                  </div>
                ) : null}

                {/* 打回计划折叠表单 */}
                {showSendBack ? (
                  <form
                    className="hb-card hb-pad hb-stack"
                    style={{ gap: 10 }}
                    data-testid="merge-send-back-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitSendBack();
                    }}
                  >
                    <strong>打回计划</strong>
                    <label className="hb-field">
                      <span>打回原因分类（可选，写入审计指标）</span>
                      <select
                        aria-label="打回原因分类"
                        data-testid="merge-send-back-reason-code"
                        value={reasonCode}
                        disabled={!canWrite || pending}
                        onChange={(e) => setReasonCode(e.target.value as '' | ReasonCode)}
                      >
                        {REASON_CODE_OPTIONS.map((opt) => (
                          <option key={opt.value || 'none'} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="hb-field">
                      <span>打回说明（必填）</span>
                      <textarea
                        aria-label="打回计划说明"
                        placeholder="写明需要修改的范围、缺陷或补充验证要求…"
                        value={sendBackNote}
                        onChange={(e) => setSendBackNote(e.target.value)}
                        rows={3}
                        disabled={!canWrite || pending}
                      />
                    </label>
                    <div className="hb-wrap">
                      <button
                        type="submit"
                        className="hb-btn hb-btn-danger"
                        data-testid="merge-send-back-submit"
                        disabled={!canWrite || pending || !sendBackNote.trim()}
                      >
                        {pending ? '提交中…' : '确认打回计划'}
                      </button>
                      <button
                        type="button"
                        className="hb-btn hb-btn-outline"
                        disabled={pending}
                        onClick={() => setShowSendBack(false)}
                      >
                        取消
                      </button>
                    </div>
                  </form>
                ) : null}
              </>
            );
          }}
        </Loadable>
        {error ? <ErrorBox message={error} /> : null}
      </div>

      <div className="hb-modal-foot hb-spread">
        <button
          type="button"
          className="hb-btn hb-btn-outline"
          data-testid="merge-send-back-btn"
          disabled={!canWrite || pending}
          onClick={() => {
            clearError();
            setShowSendBack((v) => !v);
          }}
        >
          打回计划
        </button>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="merge-confirm-submit"
            disabled={mergeDisabled}
            onClick={() => void confirmMerge()}
          >
            <IconGitMerge size={14} />
            {pending ? '合并中…' : '确认本地合并'}
          </button>
        </div>
      </div>
    </>
  );
}
