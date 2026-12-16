/**
 * 左栏「按项目」视图（docs/20261203-竞品调研-Orca.md §4 P1）：项目 → 进行中计划的任务，
 * 每行：状态点、任务名、员工 · 模型、当前状态已持续多久、需要老板处理的标记。点任务在右栏打开详情（不离开当前视图）。
 */
import { useEffect, useState } from 'react';

import { STATE_LABEL, stateTone } from '../lib/actions.ts';
import type { Route } from '../lib/route.ts';
import type { Overview, ProjectTask } from '../lib/types.ts';
import { go } from './hooks.tsx';
import { useCachedProjectTrusts } from './ProjectTrust.tsx';

/** 已持续时长：刚刚 / N 分 / N 小时 / N 天 */
export function fmtSince(iso: string, now: number): string {
  const s = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
  if (!Number.isFinite(s) || s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分`;
  if (s < 86_400) return `${Math.floor(s / 3600)} 小时`;
  return `${Math.floor(s / 86_400)} 天`;
}

/** 排序：需要老板处理 → 进行中 → 其他 → 已结束；同组内最近变化的在前 */
function rank(t: ProjectTask): number {
  if (t.needsBoss) return 0;
  const tone = stateTone(t.state);
  return tone === 'active' ? 1 : tone === 'done' || tone === 'idle' ? 3 : 2;
}

function dotClass(t: ProjectTask): string {
  if (t.needsBoss) return 'attention';
  if (t.state === 'RUNNING') return 'busy';
  const tone = stateTone(t.state);
  return tone === 'done' ? 'done' : tone === 'bad' ? 'offline' : tone === 'attention' ? 'attention' : tone === 'active' ? 'active' : '';
}

/** 每 30 秒刷新一次「已持续」时长（数据本身由 SSE 失效刷新） */
function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function ProjectTree(props: { overview: Overview; route: Route }) {
  const o = props.overview;
  const now = useNow();
  const { views: trustViews, errors: trustErrors } = useCachedProjectTrusts(o);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  if (!o.projects.length) return <div className="muted small empty">还没有项目：和总控聊聊要做什么</div>;
  return (
    <div className="project-tree" data-testid="project-tree">
      {o.projects.map((p) => {
        const tasks = o.projectTasks.filter((t) => t.projectId === p.id).sort((a, b) => rank(a) - rank(b) || b.stateSince.localeCompare(a.stateSince));
        const open = !collapsed.has(p.id);
        const hot = tasks.filter((t) => t.needsBoss).length;
        return (
          <div key={p.id} className="project-node" data-testid={`project-node-${p.id}`}>
            <div className={`nav project-head ${props.route.view === 'project' && props.route.id === p.id ? 'active' : ''}`}>
              <button
                type="button"
                className="tree-toggle"
                aria-expanded={open}
                aria-label={`${open ? '收起' : '展开'}${p.name}`}
                disabled={!tasks.length}
                onClick={() => setCollapsed((s) => (s.has(p.id) ? new Set([...s].filter((x) => x !== p.id)) : new Set([...s, p.id])))}
              >
                {tasks.length ? (open ? '▾' : '▸') : '·'}
              </button>
              <button type="button" className="project-name" onClick={() => go({ view: 'project', id: p.id })}>
                <span className="truncate">{p.name}</span>
              </button>
              {trustViews.get(p.id)?.isUnsandboxed ? (
                <span className="tag-mini danger" title="无沙箱模式生效中">无沙箱</span>
              ) : trustErrors.has(p.id) ? (
                <span className="tag-mini warn" title={`权限状态未知：${trustErrors.get(p.id)}`}>权限未知</span>
              ) : (
                <span className="tag-mini">{p.kind === 'managed' ? '托管' : '关联'}</span>
              )}
              {hot ? <span className="count hot" title="需要你处理">{hot}</span> : tasks.length ? <span className="count" title="进行中计划的任务">{tasks.length}</span> : null}
            </div>
            {open
              ? tasks.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`task-row ${props.route.task === t.id ? 'active' : ''}`}
                    data-testid={`project-task-${t.id}`}
                    title={`计划「${t.planTitle}」 · ${STATE_LABEL[t.state] ?? t.state}${t.needsBoss ? ' · 需要你处理' : ''}`}
                    onClick={() => go({ view: props.route.view, id: props.route.id, thread: props.route.thread, task: t.id })}
                  >
                    <span className={`dot ${dotClass(t)}`} aria-label={STATE_LABEL[t.state] ?? t.state} />
                    <span className="task-main">
                      <span className="truncate">
                        {t.automationId ? <span className="auto-mark" title={`定时自动化「${t.automationId}」触发`}>⏱ </span> : null}
                        {t.title}
                      </span>
                      <span className="task-sub truncate">
                        {t.employeeName ?? '未指派'}
                        {t.model ? ` · ${t.model}` : t.adapter ? ` · ${t.adapter}` : ''}
                      </span>
                    </span>
                    <span className="task-side">
                      {t.needsBoss ? <span className="count hot">待你</span> : <span className="muted small tabular">{fmtSince(t.stateSince, now)}</span>}
                    </span>
                  </button>
                ))
              : null}
          </div>
        );
      })}
    </div>
  );
}
