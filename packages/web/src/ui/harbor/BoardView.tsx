/**
 * Harbor 三泳道任务看板页面（T017 / AC-5 & AC-8）：
 * - 三泳道（待处理 / 进行中与排队 / 已结束）+ 列表视图切换 + 按项目与关键词筛选；
 * - 全部由真实 overview.projectTasks 驱动，点击任务卡打开 TaskModal，有代码改动时可直达审阅页。
 */
import '../../styles/harbor-work.css';

import { useMemo, useState } from 'react';

import { adapterLabel } from '../../lib/adapters.ts';
import type { Overview, ProjectTask } from '../../lib/types.ts';
import { fmtTime, StateBadge } from '../common.tsx';
import { go } from '../hooks.tsx';
import {
  avatarTone,
  IconArrowUpRight,
  IconColumns,
  IconFileCode,
  IconListChecks,
  IconSearch,
  IconWorkflow,
} from '../Icons.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';
import { TaskModal } from './TaskModal.tsx';

type BoardMode = 'kanban' | 'list';

type LaneKey = 'attention' | 'active' | 'done';

const ATTENTION_STATES = new Set([
  'APPROVAL_PENDING',
  'NEEDS_INPUT',
  'MERGE_CONFLICT',
  'BLOCKED',
  'FAILED',
  'TIMED_OUT',
  'STALE',
  'INTERRUPTED',
]);

const DONE_STATES = new Set(['COMPLETED', 'CANCELLED']);

function classifyLane(t: ProjectTask): LaneKey {
  if (DONE_STATES.has(t.state)) return 'done';
  if (ATTENTION_STATES.has(t.state) || (t.state === 'REVIEWING' && t.needsBoss)) return 'attention';
  return 'active';
}

const LANES: ReadonlyArray<{
  readonly key: LaneKey;
  readonly title: string;
  readonly tone: string;
  readonly empty: string;
}> = [
  { key: 'attention', title: '待处理', tone: 'tone-hot', empty: '暂无待介入或异常任务' },
  { key: 'active', title: '进行中与排队', tone: 'tone-cold', empty: '暂无执行或排队中任务' },
  { key: 'done', title: '已结束', tone: 'tone-green', empty: '暂无已完成或已取消任务' },
];

export function BoardView(props: { overview: Overview }) {
  const o = props.overview;
  const shell = useOptionalHarborShell();
  const [mode, setMode] = useState<BoardMode>('kanban');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [localTaskId, setLocalTaskId] = useState<string | null>(null);

  const openTask = (taskId: string) => {
    if (shell) shell.openTask(taskId);
    else setLocalTaskId(taskId);
  };

  const projById = useMemo(() => new Map(o.projects.map((p) => [p.id, p])), [o.projects]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return o.projectTasks.filter((t) => {
      if (projectFilter !== 'all' && t.projectId !== projectFilter) return false;
      if (!q) return true;
      const pname = projById.get(t.projectId)?.name ?? t.projectId;
      return (
        t.title.toLowerCase().includes(q) ||
        t.planTitle.toLowerCase().includes(q) ||
        (t.employeeName ?? '').toLowerCase().includes(q) ||
        pname.toLowerCase().includes(q)
      );
    });
  }, [o.projectTasks, projectFilter, query, projById]);

  const grouped = useMemo(() => {
    const map: Record<LaneKey, ProjectTask[]> = { attention: [], active: [], done: [] };
    for (const t of filtered) map[classifyLane(t)].push(t);
    return map;
  }, [filtered]);

  return (
    <div className="hb-work-page" data-testid="board-page">
      <div className="hb-work-head">
        <div>
          <h1>
            <IconColumns size={20} />
            任务看板
          </h1>
          <p>按处置优先级横向追踪全部进行中计划的任务，点击卡片查看实测证据与可用操作。</p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'projects' })}>
            项目与任务
          </button>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'flow' })}>
            <IconWorkflow size={14} /> 协作编排
          </button>
        </div>
      </div>

      {/* 视图切换 + 项目筛选 + 搜索 */}
      <div className="hb-board-toolbar">
        <div className="hb-tabs" style={{ margin: 0 }} role="tablist" aria-label="看板展示模式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'kanban'}
            className={`hb-btn ${mode === 'kanban' ? 'is-chosen' : ''}`}
            data-testid="board-mode-kanban"
            onClick={() => setMode('kanban')}
          >
            <IconColumns size={14} /> 看板
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'list'}
            className={`hb-btn ${mode === 'list' ? 'is-chosen' : ''}`}
            data-testid="board-mode-list"
            onClick={() => setMode('list')}
          >
            <IconListChecks size={14} /> 列表
          </button>
        </div>

        <div className="hb-wrap" style={{ gap: 8 }}>
          <div className="hb-row" style={{ gap: 6 }}>
            <IconSearch size={14} className="hb-dim" />
            <input
              aria-label="筛选任务"
              placeholder="搜索任务、计划或 Bot…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <select
            aria-label="按项目筛选"
            data-testid="board-project-filter"
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
          >
            <option value="all">全部项目（{o.projects.length}）</option>
            {o.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="hb-card hb-empty">
          <h3>当前筛选下没有任务</h3>
          <p>
            {o.projectTasks.length === 0
              ? '还没有进行中计划的任务，可以前往「项目与任务」新建计划或直派任务。'
              : '试试切换项目筛选或清空搜索关键词。'}
          </p>
        </div>
      ) : mode === 'kanban' ? (
        <div className="hb-board-matrix" data-testid="board-lanes">
          {LANES.map((lane) => {
            const list = grouped[lane.key];
            return (
              <section key={lane.key} className="hb-lane" data-testid={`board-lane-${lane.key}`}>
                <div className="hb-lane-head">
                  <strong>{lane.title}</strong>
                  <span className={`hb-badge ${list.length > 0 ? lane.tone : 'tone-dim'} hb-tabular`}>
                    {list.length}
                  </span>
                </div>
                {list.length === 0 ? (
                  <div className="hb-empty" style={{ padding: '24px 10px' }}>
                    <small>{lane.empty}</small>
                  </div>
                ) : (
                  list.map((t) => {
                    const projectName = projById.get(t.projectId)?.name ?? t.projectId;
                    const isChief = t.employeeId !== null && t.employeeId === o.chief?.id;
                    return (
                      <article
                        key={t.id}
                        className="hb-board-card"
                        data-testid={`board-card-${t.id}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => openTask(t.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openTask(t.id);
                          }
                        }}
                      >
                        <div className="hb-spread" style={{ gap: 6 }}>
                          <small className="hb-clip">{projectName}</small>
                          <StateBadge state={t.state} />
                        </div>

                        <div className="hb-board-card-title">{t.title}</div>
                        <small className="hb-clip">{t.planTitle}</small>

                        <div className="hb-spread" style={{ gap: 6 }}>
                          <span className="hb-row small" style={{ gap: 6 }}>
                            <span
                              className={`hb-av ${avatarTone(t.employeeId ?? 'none', isChief)}`}
                              style={{ width: 20, height: 20, fontSize: 10 }}
                              aria-hidden="true"
                            >
                              {(t.employeeName ?? '?').slice(0, 1)}
                            </span>
                            <span className="hb-clip">{t.employeeName ?? '未指派'}</span>
                          </span>
                          <div className="hb-wrap" style={{ gap: 4 }}>
                            {t.diffFilesCount && t.diffFilesCount > 0 ? (
                              <span className="hb-badge tone-dim hb-tabular">{t.diffFilesCount} 文件</span>
                            ) : null}
                            {t.suspicionsCount && t.suspicionsCount > 0 ? (
                              <span className="hb-badge tone-hot hb-tabular">{t.suspicionsCount} 疑点</span>
                            ) : null}
                          </div>
                        </div>

                        {t.resumeAfterAt ? (
                          <small style={{ color: 'var(--hb-gold)' }}>
                            限流挂起 · 预计 {fmtTime(t.resumeAfterAt)} 续跑
                          </small>
                        ) : null}

                        {(t.state === 'REVIEWING' || (t.diffFilesCount ?? 0) > 0) ? (
                          <div className="hb-spread" style={{ paddingTop: 4, borderTop: '1px solid var(--hb-line)' }}>
                            <small className="hb-dim">
                              {t.adapter ? adapterLabel(t.adapter) : '独立 Worktree'}
                            </small>
                            <button
                              type="button"
                              className="hb-btn hb-btn-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                go({ view: 'review', id: t.id });
                              }}
                            >
                              <IconFileCode size={12} /> 审阅 <IconArrowUpRight size={12} />
                            </button>
                          </div>
                        ) : null}
                      </article>
                    );
                  })
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="hb-card" data-testid="board-list">
          {filtered.map((t) => {
            const projectName = projById.get(t.projectId)?.name ?? t.projectId;
            return (
              <div key={t.id} className="hb-rule">
                <button
                  type="button"
                  className="hb-btn hb-fill"
                  style={{ justifyContent: 'flex-start', padding: 0 }}
                  onClick={() => openTask(t.id)}
                >
                  <div className="hb-fill">
                    <strong style={{ display: 'block' }}>{t.title}</strong>
                    <small>
                      {projectName} / {t.planTitle} · {t.employeeName ?? '未指派'}
                      {t.adapter ? ` · ${adapterLabel(t.adapter)}` : ''}
                      {t.diffFilesCount ? ` · ${t.diffFilesCount} 文件` : ''}
                    </small>
                  </div>
                </button>
                <div className="hb-wrap" style={{ gap: 6 }}>
                  {t.suspicionsCount && t.suspicionsCount > 0 ? (
                    <span className="hb-badge tone-hot">{t.suspicionsCount} 疑点</span>
                  ) : null}
                  <StateBadge state={t.state} />
                  {(t.state === 'REVIEWING' || (t.diffFilesCount ?? 0) > 0) ? (
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      onClick={() => go({ view: 'review', id: t.id })}
                    >
                      审阅 <IconArrowUpRight size={13} />
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!shell ? <TaskModal taskId={localTaskId} open={localTaskId !== null} onClose={() => setLocalTaskId(null)} /> : null}
    </div>
  );
}
