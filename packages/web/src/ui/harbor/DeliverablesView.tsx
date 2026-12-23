/**
 * Harbor 交付中心（`#/files`，T018）：
 * - 严格由真实 `GET /api/deliverables` 驱动，支持状态筛选（全部 / 待验收 / 返工中 / 已验收 / 合并冲突）与按项目筛选；
 * - 顶部汇总展示处于 `READY_FOR_BOSS` 等待最终合并的计划提示条；
 * - 展示真实改动文件数、`+added −deleted`、`verifyOk` 徽章、`suspicionsCount` 与 `sandboxDenialsCount`，零假数据。
 */
import '../../styles/harbor-review.css';

import { useMemo, useState, type CSSProperties } from 'react';

import { STATE_LABEL } from '../../lib/actions.ts';
import { apiGet } from '../../lib/api.ts';
import { parseHarborHash, routeHash } from '../../lib/route.ts';
import type { DeliverableItem, DeliverablesResponse, DeliverableStatus, Overview } from '../../lib/types.ts';
import { fmtTime, Loadable } from '../common.tsx';
import { go, useCache, useQuery } from '../hooks.tsx';
import {
  IconAlertTriangle,
  IconCircleAlert,
  IconCircleCheck,
  IconFileCode,
  IconGitMerge,
  IconPackageCheck,
  IconRefresh,
  IconShieldAlert,
  IconWorkflow,
} from '../Icons.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';

export type DeliverableFilterStatus = 'all' | 'reviewing' | 'rework' | 'completed' | 'conflict';

export interface DeliverablesViewProps {
  readonly overview: Overview;
}

const STATUS_TABS: ReadonlyArray<{ readonly key: DeliverableFilterStatus; readonly label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'reviewing', label: '待验收' },
  { key: 'rework', label: '返工中' },
  { key: 'completed', label: '已验收' },
  { key: 'conflict', label: '合并冲突' },
];

function deliverableStatusMeta(item: DeliverableItem): { label: string; tone: 'gold' | 'cold' | 'green' | 'hot' | 'dim' } {
  const s: DeliverableStatus = item.status;
  switch (s) {
    case 'reviewing':
      return { label: '待验收', tone: 'gold' };
    case 'rework':
      return { label: item.reworkCount > 0 ? '返工中' : (STATE_LABEL[item.state] ?? '进行中'), tone: 'cold' };
    case 'completed':
      return { label: '已验收', tone: 'green' };
    case 'conflict':
      return { label: '合并冲突', tone: 'hot' };
    default:
      return { label: STATE_LABEL[item.state] ?? item.state, tone: 'dim' };
  }
}

function verifyBadgeMeta(verifyOk: boolean | null): { label: string; tone: 'green' | 'hot' | 'dim' } {
  if (verifyOk === true) return { label: '基线验证通过', tone: 'green' };
  if (verifyOk === false) return { label: '基线验证失败', tone: 'hot' };
  return { label: '未配置或跳过验证', tone: 'dim' };
}

export function DeliverablesView({ overview }: DeliverablesViewProps) {
  const cache = useCache();
  const shell = useOptionalHarborShell();
  const [status, setStatus] = useState<DeliverableFilterStatus>('all');
  const [projectId, setProjectId] = useState<string>('');

  const queryKey = `deliverables:${status}:${projectId || 'all'}`;
  const query = useQuery<DeliverablesResponse>(queryKey, () => {
    const params = new URLSearchParams();
    params.set('status', status);
    if (projectId) params.set('projectId', projectId);
    return apiGet<DeliverablesResponse>(`/api/deliverables?${params.toString()}`);
  });

  const projectNameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of overview.projects) m.set(p.id, p.name);
    return m;
  }, [overview.projects]);

  const readyPlans = useMemo(
    () =>
      overview.plans.filter(
        (plan) => plan.state === 'READY_FOR_BOSS' && (!projectId || plan.projectId === projectId),
      ),
    [overview.plans, projectId],
  );

  const openTaskDetail = (taskId: string) => {
    if (shell) {
      shell.openTask(taskId);
      return;
    }
    const cur = parseHarborHash(window.location.hash);
    window.location.hash = routeHash({ ...cur, task: taskId });
  };

  const items = query.status === 'ok' ? query.data.deliverables : [];
  const summaryCounts = useMemo(() => {
    let reviewing = 0;
    let flagged = 0;
    for (const item of items) {
      if (item.status === 'reviewing') reviewing += 1;
      if (item.suspicionsCount > 0 || item.sandboxDenialsCount > 0 || item.verifyOk === false) flagged += 1;
    }
    return { total: items.length, reviewing, flagged };
  }, [items]);

  return (
    <div className="hb-deliv-page" data-testid="deliverables-page">
      {/* 页头 */}
      <div className="hb-spread hb-title" style={{ marginBottom: 0 }}>
        <div>
          <h1>交付中心</h1>
          <p>按真实 Git 改动、基线验证与 Daemon 核对疑点审阅每项交付，跟进返工与计划合并。</p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'projects' })}>
            <IconWorkflow size={14} />
            项目与计划
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            onClick={() => cache.invalidate('deliverables')}
            aria-label="刷新交付列表"
          >
            <IconRefresh size={14} />
            刷新
          </button>
        </div>
      </div>

      {/* 等待最终合并的计划提示条（READY_FOR_BOSS） */}
      {readyPlans.length > 0 ? (
        <section className="hb-deliv-ready-list" aria-label="等待最终合并的计划" data-testid="deliverables-ready-plans">
          {readyPlans.map((plan) => {
            const frozen = Boolean(plan.frozenReason);
            const projName = projectNameMap.get(plan.projectId) ?? plan.projectId;
            return (
              <div
                key={plan.id}
                className={`hb-deliv-ready-bar ${frozen ? 'is-frozen' : ''}`.trim()}
                data-testid="deliverables-ready-plan"
              >
                <div className="hb-deliv-ready-main">
                  <span className="hb-tile" style={{ '--tone': frozen ? 'var(--hb-hot)' : 'var(--hb-green)' } as CSSProperties}>
                    {frozen ? <IconShieldAlert size={16} /> : <IconGitMerge size={16} />}
                  </span>
                  <div className="hb-fill">
                    <div className="hb-wrap" style={{ gap: 6 }}>
                      <strong>{plan.title}</strong>
                      <span className={`hb-badge ${frozen ? 'tone-hot' : 'tone-green'}`}>
                        {frozen ? '安全冻结 · 暂阻断合并' : '待最终合并'}
                      </span>
                    </div>
                    <small>
                      项目 {projName} · {frozen ? `冻结原因：${plan.frozenReason}` : '所有待交付任务已收口，前往计划详情核对变更并确认合并。'}
                    </small>
                  </div>
                </div>
                <button
                  type="button"
                  className={`hb-btn ${frozen ? 'hb-btn-danger' : 'hb-btn-primary'}`}
                  onClick={() => go({ view: 'plan', id: plan.id })}
                >
                  {frozen ? '前往计划核查冻结' : '前往计划确认合并'}
                </button>
              </div>
            );
          })}
        </section>
      ) : null}

      {/* 状态 Tab 与项目筛选 */}
      <div className="hb-deliv-toolbar">
        <div className="hb-tabs" role="tablist" aria-label="交付状态筛选">
          {STATUS_TABS.map((tab) => {
            const active = status === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                className={`hb-btn ${active ? 'is-chosen' : ''}`.trim()}
                data-testid={`deliverables-tab-${tab.key}`}
                onClick={() => setStatus(tab.key)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="hb-deliv-filter">
          <select
            aria-label="按项目筛选"
            data-testid="deliverables-project-filter"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
          >
            <option value="">全部项目</option>
            {overview.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* 实测汇总小条 */}
      {query.status === 'ok' && summaryCounts.total > 0 ? (
        <div className="hb-deliv-stats hb-tabular">
          <span>当前共 {summaryCounts.total} 项交付</span>
          {summaryCounts.reviewing > 0 ? <span>· 待验收 {summaryCounts.reviewing} 项</span> : null}
          {summaryCounts.flagged > 0 ? (
            <span style={{ color: 'var(--hb-hot)' }}>· {summaryCounts.flagged} 项存在验证失败、疑点或沙箱拦截</span>
          ) : null}
        </div>
      ) : null}

      {/* 交付清单 */}
      <Loadable entry={query} label="交付中心" retry={() => cache.invalidate(queryKey)}>
        {(data) => {
          if (data.deliverables.length === 0) {
            const filtered = status !== 'all' || projectId !== '';
            return (
              <section className="hb-card hb-empty" data-testid="deliverables-empty">
                <IconPackageCheck size={28} />
                <h3>{filtered ? '当前筛选条件下暂无交付' : '还没有可审阅的交付'}</h3>
                <p>
                  {filtered
                    ? '可以切换其他状态或清空项目筛选，查看全部历史交付记录。'
                    : 'Bot 完成任务并产出改动后，这里会自动汇总文件规模、基线验证与 Daemon 核对疑点。'}
                </p>
                <div className="hb-wrap" style={{ justifyContent: 'center', marginTop: 14, gap: 8 }}>
                  {filtered ? (
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      onClick={() => {
                        setStatus('all');
                        setProjectId('');
                      }}
                    >
                      查看全部交付
                    </button>
                  ) : (
                    <>
                      <button type="button" className="hb-btn hb-btn-primary" onClick={() => go({ view: 'chat' })}>
                        去对话派活
                      </button>
                      <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'projects' })}>
                        查看项目与计划
                      </button>
                    </>
                  )}
                </div>
              </section>
            );
          }

          return (
            <section className="hb-card" aria-label="交付列表" data-testid="deliverables-list">
              {data.deliverables.map((item) => {
                const statusMeta = deliverableStatusMeta(item);
                const verifyMeta = verifyBadgeMeta(item.verifyOk);
                const tileTone =
                  statusMeta.tone === 'hot'
                    ? 'var(--hb-hot)'
                    : statusMeta.tone === 'gold'
                      ? 'var(--hb-gold)'
                      : statusMeta.tone === 'cold'
                        ? 'var(--hb-cold)'
                        : statusMeta.tone === 'green'
                          ? 'var(--hb-green)'
                          : 'var(--hb-dim)';
                const hasDiffStats = item.diffFilesCount > 0;
                return (
                  <article
                    key={item.id}
                    className="hb-deliv-item"
                    data-testid="deliverable-item"
                    data-task-id={item.id}
                  >
                    <div className="hb-deliv-item-left">
                      <span className="hb-tile" style={{ '--tone': tileTone } as CSSProperties}>
                        <IconFileCode size={16} />
                      </span>
                      <div className="hb-deliv-item-body">
                        <div className="hb-deliv-item-head">
                          <span className="hb-deliv-item-title">{item.title}</span>
                          <span className={`hb-badge tone-${statusMeta.tone}`}>{statusMeta.label}</span>
                          {item.reworkCount > 0 ? (
                            <span className="hb-badge tone-dim hb-tabular">第 {item.reworkCount} 次返工</span>
                          ) : null}
                        </div>

                        <div className="hb-deliv-item-meta">
                          <span>项目 {item.projectName}</span>
                          <span aria-hidden="true">·</span>
                          <span>计划 {item.planTitle}</span>
                          <span aria-hidden="true">·</span>
                          <span>
                            执行 {item.employeeName ?? '未指派'}
                            {item.adapter ? `（${item.adapter}）` : ''}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{item.reviewer === 'boss' ? '由你验收' : '协调 Agent 验收'}</span>
                          <span aria-hidden="true">·</span>
                          <span className="hb-tabular">{fmtTime(item.updatedAt)}</span>
                        </div>

                        <div className="hb-deliv-item-badges">
                          {hasDiffStats ? (
                            <span className="hb-badge tone-dim hb-tabular">
                              {item.diffFilesCount} 个文件{' '}
                              <span className="hb-diff-add">+{item.addedLines}</span>{' '}
                              <span className="hb-diff-del">−{item.deletedLines}</span>
                            </span>
                          ) : item.diffStat ? (
                            <span className="hb-badge tone-dim">有改动摘要</span>
                          ) : (
                            <span className="hb-badge tone-dim">无文件改动</span>
                          )}

                          <span className={`hb-badge tone-${verifyMeta.tone}`} data-testid="deliverable-verify-badge">
                            {item.verifyOk === true ? (
                              <IconCircleCheck size={12} />
                            ) : item.verifyOk === false ? (
                              <IconCircleAlert size={12} />
                            ) : (
                              <IconAlertTriangle size={12} />
                            )}
                            {verifyMeta.label}
                          </span>

                          {item.suspicionsCount > 0 ? (
                            <span className="hb-badge tone-hot hb-tabular" data-testid="deliverable-suspicions-badge">
                              <IconAlertTriangle size={12} />
                              {item.suspicionsCount} 项疑点
                            </span>
                          ) : null}

                          {item.sandboxDenialsCount > 0 ? (
                            <span className="hb-badge tone-gold hb-tabular" data-testid="deliverable-sandbox-badge">
                              <IconShieldAlert size={12} />
                              {item.sandboxDenialsCount} 次沙箱拦截
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    <div className="hb-deliv-item-actions">
                      <button
                        type="button"
                        className={`hb-btn ${item.status === 'reviewing' ? 'hb-btn-primary' : 'hb-btn-outline'}`}
                        onClick={() => go({ view: 'review', id: item.id })}
                      >
                        审阅改动
                      </button>
                      <button type="button" className="hb-btn hb-btn-outline" onClick={() => openTaskDetail(item.id)}>
                        任务详情
                      </button>
                      <button
                        type="button"
                        className="hb-btn hb-btn-quiet"
                        onClick={() => go({ view: 'plan', id: item.planId })}
                      >
                        所属计划
                      </button>
                    </div>
                  </article>
                );
              })}
            </section>
          );
        }}
      </Loadable>
    </div>
  );
}
