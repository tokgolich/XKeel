/**
 * 交付核对卡片（规格 20261226-trusted-handoff-review）：文件范围与独立审查。
 * 结论全部来自服务端，界面不自己判断是否越界；没审查、没审完一律如实写明。
 */
import { useContext, useState } from 'react';

import { adapterLabel } from '../../lib/adapters.ts';
import { apiPost } from '../../lib/api.ts';
import type { ReviewFinding, TaskReview, TaskRow, TaskScope } from '../../lib/types.ts';
import { CanWrite, ErrorBox } from '../common.tsx';
import { useAction, useCache } from '../hooks.tsx';
import { IconFolder, IconShieldAlert, IconShieldCheck } from '../Icons.tsx';

const refreshKeys = (t: TaskRow): string[] => ['inbox', 'overview', 'deliverables', `task:${t.id}`, `task:${t.id}:diff`, `task:${t.id}:review`, `plan:${t.planId}`, `merge-preview:${t.planId}`];

export function ScopeCard(props: { task: TaskRow; scope: TaskScope; children?: React.ReactNode }) {
  const { task, scope } = props;
  const canWrite = useContext(CanWrite);
  const cache = useCache();
  const { run, pending, error } = useAction();
  const [note, setNote] = useState('');
  const n = scope.files.length;
  const [tone, label] = (
    {
      unrestricted: ['tone-dim', '未限定范围'],
      inside: ['tone-green', '都在范围内'],
      outside: ['tone-hot', `${n} 个文件超出范围`],
      allowed: ['tone-gold', `已允许 ${n} 个超出范围的文件`],
      unknown: ['tone-hot', '无法核对'],
    } as const
  )[scope.status];
  const canAllow = scope.status === 'outside' && (task.state === 'REVIEWING' || task.state === 'MERGE_CONFLICT');
  const canReturn = (scope.status === 'outside' || scope.status === 'unknown') && task.state === 'REVIEWING';
  const decide = async (decision: 'allow' | 'return') => {
    const ok = await run(
      () => apiPost(`/api/tasks/${task.id}/scope-exception`, { decision, head: scope.head, files: scope.files, ...(decision === 'return' && note.trim() ? { note: note.trim() } : {}) }),
      refreshKeys(task),
    );
    if (ok) setNote('');
    // 多半是交付又变了：重新拉取，让用户看到新的越界文件再决定
    else for (const k of refreshKeys(task)) cache.invalidate(k);
  };
  return (
    <section className="hb-evidence-card" data-testid="evidence-scope">
      <div className="hb-evidence-head">
        <h2>
          <IconFolder size={14} />
          文件范围
        </h2>
        <span className={`hb-badge hb-tabular ${tone}`} data-testid="scope-status">
          {label}
        </span>
      </div>
      <div className="hb-evidence-body">
        {scope.declared.length ? (
          <div>
            <div className="hb-fine" style={{ marginBottom: 5 }}>
              这个任务只应该修改：
            </div>
            <div className="hb-owned-chips">
              {scope.declared.map((p) => (
                <code key={p} className="hb-owned-chip">
                  {p}
                </code>
              ))}
            </div>
          </div>
        ) : (
          <div className="hb-fine">这个任务没有写明可以修改哪些文件，所以不检查范围。</div>
        )}
        {scope.status === 'unknown' ? <div className="hb-evidence-alert-item">现在读不到这个任务的改动，没法核对范围，所以不能合并。</div> : null}
        {n > 0 ? (
          <div>
            <div className="hb-fine" style={{ marginBottom: 5 }}>
              {scope.status === 'allowed' ? '你允许过的文件（交付再变就要重新确认）：' : '超出范围的文件。你允许之前不能合并：'}
            </div>
            <ul className="hb-evidence-alert-list hb-scope-files">
              {scope.files.map((f) => (
                <li key={f} className={`hb-evidence-alert-item ${scope.status === 'allowed' ? 'tone-gold' : ''}`} data-testid="scope-file">
                  {f}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {canWrite && (canAllow || canReturn) ? (
          <div className="hb-stack" style={{ gap: 8 }}>
            {canReturn ? (
              <label className="hb-field">
                <input
                  aria-label="退回说明"
                  placeholder="退回说明（可选）"
                  maxLength={2000}
                  value={note}
                  disabled={pending}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
            ) : null}
            <div className="hb-wrap" style={{ gap: 8 }}>
              {canReturn ? (
                <button type="button" className="hb-btn hb-btn-primary" data-testid="scope-return" disabled={pending} onClick={() => void decide('return')}>
                  退回，让 Bot 撤回
                </button>
              ) : null}
              {canAllow ? (
                <button type="button" className="hb-btn hb-btn-outline" data-testid="scope-allow" disabled={pending} onClick={() => void decide('allow')}>
                  允许这 {n} 个文件
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {error ? <ErrorBox message={error} /> : null}
        {props.children}
      </div>
    </section>
  );
}

function Finding(props: { f: ReviewFinding; onSelectFile?: ((path: string) => void) | undefined }) {
  const { f, onSelectFile } = props;
  const where = f.path ? `${f.path}${f.line ? `:${f.line}` : ''}${f.side === 'old' ? '（已删除的行）' : ''}` : null;
  return (
    <li className={`hb-evidence-alert-item ${f.severity === 'advice' || f.dismissed ? 'tone-gold' : ''}`} data-testid="review-finding">
      <div className="hb-wrap" style={{ gap: 6 }}>
        <strong>{f.severity === 'blocking' ? '必须修' : '建议'}</strong>
        {where && f.path && onSelectFile ? (
          <button type="button" className="hb-btn hb-btn-link" onClick={() => onSelectFile(f.path as string)}>
            {where}
          </button>
        ) : where ? (
          <code>{where}</code>
        ) : null}
      </div>
      {f.message}
      {f.failure ? `\n会出什么错：${f.failure}` : ''}
      {f.dismissed ? <div data-testid="finding-dismissed">主控 Bot 认为可以接受：{f.dismissed}</div> : null}
    </li>
  );
}

/** 没开启审查的项目返回 null，不占位置 */
export function ReviewResultCard(props: { review: TaskReview | null; head: string | null; onSelectFile?: (path: string) => void }) {
  const r = props.review;
  if (!r) return null;
  const blocking = r.findings.filter((f) => f.severity === 'blocking');
  const open = blocking.filter((f) => !f.dismissed).length;
  const [tone, label] = (
    {
      running: ['tone-dim', '正在审查'],
      passed: ['tone-green', '没发现必须修的问题'],
      findings: open ? ['tone-hot', `${open} 个必须修的问题`] : ['tone-gold', `主控 Bot 接受了 ${blocking.length} 个问题`],
      incomplete: ['tone-hot', '审查未完成'],
      skipped: ['tone-hot', '没有审查'],
      not_needed: ['tone-dim', '不需要审查'],
    } as const
  )[r.status];
  const stale = r.head !== null && props.head !== null && r.head !== props.head;
  return (
    <section className="hb-evidence-card" data-testid="evidence-review">
      <div className="hb-evidence-head">
        <h2>
          {tone === 'tone-hot' ? <IconShieldAlert size={14} /> : <IconShieldCheck size={14} />}
          独立审查
        </h2>
        <span className={`hb-badge hb-tabular ${tone}`} data-testid="review-status">
          {label}
        </span>
      </div>
      <div className="hb-evidence-body">
        {r.reviewer ? (
          <div className="hb-fine">
            由 {r.reviewer.name}（{adapterLabel(r.reviewer.adapter)}）审查，第 {r.round} 次
          </div>
        ) : null}
        <div className="hb-fine">{r.status === 'not_needed' ? (r.note ?? '改动小，也没有碰到需要审查的内容。') : `审查原因：${r.reasons.join('；') || '未记录'}`}</div>
        {stale ? <div className="hb-evidence-alert-item tone-gold">审查的是旧版本 {r.head?.slice(0, 7)}，之后的改动没有审查过。</div> : null}
        {r.note && r.status !== 'not_needed' ? <div className="hb-evidence-alert-item">{r.note}</div> : null}
        {r.findings.length ? (
          <ul className="hb-evidence-alert-list">
            {r.findings.map((f) => (
              <Finding key={f.id} f={f} onSelectFile={props.onSelectFile} />
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
