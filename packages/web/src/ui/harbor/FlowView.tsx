/**
 * Harbor 协作编排视图（T016 / AC-4）：
 * - 多计划切换 Tab（优先展示进行中计划，其后近期计划），快捷直达「任务看板」「运行调度」；
 * - 嵌入完整 OrchestraCanvas（支持缩放/平移/全屏/时间线回放与切计划记忆）；
 * - 下方真实分工任务列表（复用 timeline:<planId> 缓存，点击打开任务详情或直达审阅）。
 */
import '../../styles/harbor-flow.css';

import { useEffect, useMemo, useState } from 'react';

import { STATE_LABEL } from '../../lib/actions.ts';
import { adapterLabel } from '../../lib/adapters.ts';
import { apiGet } from '../../lib/api.ts';
import { parseHarborHash } from '../../lib/route.ts';
import type { Overview, PlanRow, PlanTimelineResponse } from '../../lib/types.ts';
import { go, useQuery } from '../hooks.tsx';
import {
  avatarTone,
  IconArrowUpRight,
  IconCalendarClock,
  IconChevronRight,
  IconColumns,
  IconFolder,
  IconMoon,
  IconPlus,
  IconShieldCheck,
  IconWorkflow,
} from '../Icons.tsx';
import { OrchestraCanvas } from './OrchestraCanvas.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';

const ACTIVE_STATES = new Set(['EXECUTING', 'PLANNING', 'PLAN_PENDING', 'AWAITING_BOSS', 'READY_FOR_BOSS']);

function badgeToneFor(state: string): 'green' | 'cold' | 'gold' | 'hot' | 'dim' {
  if (state === 'COMPLETED' || state === 'MERGED' || state === 'READY_FOR_BOSS') return 'green';
  if (state === 'FAILED' || state === 'APPROVAL_PENDING' || state === 'MERGE_CONFLICT' || state === 'BLOCKED') return 'hot';
  if (state === 'RATE_LIMITED' || state === 'NEEDS_INPUT' || state === 'TIMED_OUT' || state === 'STALE' || state === 'PLAN_PENDING' || state === 'AWAITING_BOSS') {
    return 'gold';
  }
  if (state === 'RUNNING' || state === 'VERIFYING' || state === 'REVIEWING' || state === 'EXECUTING' || state === 'QUEUED') return 'cold';
  return 'dim';
}

export function FlowView({ overview: o, initialPlanId }: { overview: Overview; initialPlanId?: string | null }) {
  const shell = useOptionalHarborShell();

  const sortedPlans = useMemo<readonly PlanRow[]>(() => {
    return [...o.plans].sort((a, b) => {
      const aAct = ACTIVE_STATES.has(a.state) ? 1 : 0;
      const bAct = ACTIVE_STATES.has(b.state) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [o.plans]);

  const [hashPlanId, setHashPlanId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const parsed = parseHarborHash(window.location.hash);
    return parsed.view === 'flow' ? parsed.id : null;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onHash = () => {
      const parsed = parseHarborHash(window.location.hash);
      setHashPlanId(parsed.view === 'flow' ? parsed.id : null);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const routePlanId = initialPlanId ?? hashPlanId;

  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(() => {
    if (routePlanId && sortedPlans.some((p) => p.id === routePlanId)) return routePlanId;
    return sortedPlans[0]?.id ?? null;
  });

  // 当路由指定新计划或计划列表更新且当前选中为空时自动同步
  useEffect(() => {
    if (routePlanId && sortedPlans.some((p) => p.id === routePlanId)) {
      setSelectedPlanId(routePlanId);
      return;
    }
    if (!selectedPlanId || !sortedPlans.some((p) => p.id === selectedPlanId)) {
      setSelectedPlanId(sortedPlans[0]?.id ?? null);
    }
  }, [routePlanId, sortedPlans, selectedPlanId]);

  const selectedPlan = useMemo(
    () => sortedPlans.find((p) => p.id === selectedPlanId) ?? null,
    [sortedPlans, selectedPlanId],
  );

  // 与 OrchestraCanvas 共享同一缓存键 `timeline:${selectedPlanId}`，零重复请求
  const timelineKey = selectedPlan ? `timeline:${selectedPlan.id}` : 'timeline:__none__';
  const timelineEntry = useQuery<PlanTimelineResponse | null>(timelineKey, () =>
    selectedPlan ? apiGet<PlanTimelineResponse>(`/api/plans/${encodeURIComponent(selectedPlan.id)}/timeline`) : Promise.resolve(null),
  );

  const empById = useMemo(() => new Map(o.employees.map((e) => [e.id, e])), [o.employees]);
  const projectById = useMemo(() => new Map(o.projects.map((p) => [p.id, p])), [o.projects]);

  const visibleTabPlans = sortedPlans.slice(0, 8);
  const overflowPlans = sortedPlans.slice(8);
  const tasks = timelineEntry.status === 'ok' && timelineEntry.data ? timelineEntry.data.tasks : [];

  const handleOpenTask = (taskId: string) => {
    if (shell) shell.openTask(taskId);
    else go({ view: 'flow', id: selectedPlan?.id ?? null, task: taskId });
  };

  return (
    <div className="hb-flow" data-testid="harbor-flow-view">
      {/* 页头与快捷跳转 */}
      <div className="hb-title hb-spread">
        <div>
          <h1>协作编排</h1>
          <p>按计划查看多 Agent 依赖拓扑、实时运行状态与基于真实落库事件的时间线回放。</p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'board' })}>
            <IconColumns size={15} />
            任务看板
          </button>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'schedule' })}>
            <IconCalendarClock size={15} />
            运行调度
          </button>
        </div>
      </div>

      {/* 多计划切换 Tab */}
      {sortedPlans.length === 0 ? (
        <div className="hb-card hb-empty" data-testid="flow-no-plans">
          <IconWorkflow size={26} />
          <h3>还没有任何计划</h3>
          <p>新建计划或发起过夜派发后，可以在这里切换查看每个计划的协作拓扑与真实时间线。</p>
          <div className="hb-wrap" style={{ justifyContent: 'center', marginTop: 14 }}>
            <button type="button" className="hb-btn hb-btn-primary" onClick={() => go({ view: 'night' })}>
              <IconMoon size={14} />
              发起过夜派发
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-outline"
              onClick={() => (shell ? shell.openCreate('plan') : go({ view: 'projects' }))}
            >
              <IconPlus size={14} />
              新建计划
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="hb-planbar" role="tablist" aria-label="切换协作计划" data-testid="flow-plan-tabs">
            {visibleTabPlans.map((p) => {
              const isChosen = p.id === selectedPlan?.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="tab"
                  aria-selected={isChosen}
                  className={`hb-btn ${isChosen ? 'is-chosen' : ''}`}
                  data-testid={`flow-plan-tab-${p.id}`}
                  onClick={() => {
                    setSelectedPlanId(p.id);
                    go({ view: 'flow', id: p.id });
                  }}
                >
                  <IconWorkflow size={14} />
                  <span>{p.title}</span>
                  {ACTIVE_STATES.has(p.state) ? <span className="hb-spot" aria-hidden="true" /> : null}
                </button>
              );
            })}
            {overflowPlans.length > 0 ? (
              <select
                aria-label="选择更多历史计划"
                value={overflowPlans.some((p) => p.id === selectedPlan?.id) ? (selectedPlan?.id ?? '') : ''}
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) {
                    setSelectedPlanId(id);
                    go({ view: 'flow', id });
                  }
                }}
                style={{ marginLeft: 'auto', marginBottom: 6 }}
              >
                <option value="">更多计划（{overflowPlans.length}）…</option>
                {overflowPlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title} · {STATE_LABEL[p.state] ?? p.state}
                  </option>
                ))}
              </select>
            ) : null}
          </div>

          {/* 完整协作图 + 真实时间线 */}
          <OrchestraCanvas overview={o} planId={selectedPlan?.id ?? null} showScheduleLink />

          {/* 当前计划真实分工任务列表 */}
          {selectedPlan ? (
            <section className="hb-section" data-testid="flow-task-list">
              <div className="hb-blocktitle">
                <h2>当前分工（{tasks.length} 项）</h2>
                <div className="hb-wrap" style={{ gap: 6 }}>
                  <button type="button" className="hb-btn hb-btn-quiet" onClick={() => go({ view: 'plan', id: selectedPlan.id })}>
                    计划详情
                    <IconArrowUpRight size={13} />
                  </button>
                  <button
                    type="button"
                    className="hb-btn hb-btn-quiet"
                    onClick={() => go({ view: 'project', id: selectedPlan.projectId })}
                  >
                    <IconFolder size={13} />
                    {projectById.get(selectedPlan.projectId)?.name ?? selectedPlan.projectId}
                  </button>
                  <button
                    type="button"
                    className="hb-btn hb-btn-quiet"
                    onClick={() => go({ view: 'trust', id: selectedPlan.projectId })}
                  >
                    <IconShieldCheck size={13} />
                    执行权限
                  </button>
                </div>
              </div>

              {tasks.length === 0 ? (
                <div className="hb-card hb-empty">
                  该计划目前还没有子任务，前往计划详情查看拆解状态或手动添加任务。
                </div>
              ) : (
                <div className="hb-card">
                  {tasks.map((task) => {
                    const emp = task.employeeId ? empById.get(task.employeeId) : undefined;
                    const needsReview = task.state === 'REVIEWING' || task.state === 'MERGE_CONFLICT';
                    const diffCount = task.diffFiles?.length ?? 0;
                    return (
                      <div key={task.id} className="hb-rule" data-testid={`flow-task-row-${task.id}`}>
                        <button
                          type="button"
                          className="hb-btn hb-fill"
                          style={{ justifyContent: 'flex-start', padding: '2px 0' }}
                          onClick={() => handleOpenTask(task.id)}
                        >
                          <span
                            className={`hb-av ${emp ? avatarTone(emp.id, emp.id === o.chief?.id) : 'tone-cobalt'}`}
                            aria-hidden="true"
                          >
                            {(emp?.name ?? '?').slice(0, 1)}
                          </span>
                          <span className="hb-fill">
                            <strong className="hb-clip">{task.title}</strong>
                            <small className="hb-fine hb-clip">
                              {emp ? `${emp.name} · ${adapterLabel(emp.adapter)}` : (task.employeeId ?? '未指派')}
                              {task.ownedPaths.length > 0 ? ` · ${task.ownedPaths.join(', ')}` : ''}
                              {diffCount > 0 ? ` · ${diffCount} 个改动文件` : ''}
                            </small>
                          </span>
                        </button>
                        <div className="hb-row" style={{ gap: 8 }}>
                          <span className={`hb-badge tone-${badgeToneFor(task.state)}`}>
                            {STATE_LABEL[task.state] ?? task.state}
                          </span>
                          {needsReview ? (
                            <button
                              type="button"
                              className="hb-btn hb-btn-outline"
                              onClick={() => go({ view: 'review', id: task.id })}
                            >
                              去审阅
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="hb-btn hb-btn-sq"
                              aria-label={`查看任务 ${task.title} 详情`}
                              onClick={() => handleOpenTask(task.id)}
                            >
                              <IconChevronRight size={15} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
