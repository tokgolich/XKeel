/**
 * Harbor 活动记录视图（T016 / AC-4 / AC-8）：
 * - 调用真实 GET /api/events/recent?limit=50，支持「加载更多」按 beforeSeq 增量分页；
 * - 支持按分类（全部 / 计划 / 任务 / 安全与信任 / 对话）与关键字筛选；
 * - 全程纯文本安全渲染（不注入原始 HTML），点击关联实体直达对应计划 / 任务 / 项目 / 权限 / 对话页。
 */
import '../../styles/harbor-flow.css';

import { useCallback, useMemo, useState } from 'react';

import { STATE_LABEL } from '../../lib/actions.ts';
import { apiGet } from '../../lib/api.ts';
import type { Overview, RecentEventsResponse, StoredEvent } from '../../lib/types.ts';
import { ErrorBox, fmtTime } from '../common.tsx';
import { go, useCache, useQuery } from '../hooks.tsx';
import {
  IconActivity,
  IconArrowUpRight,
  IconBookOpen,
  IconFolder,
  IconHistory,
  IconMessage,
  IconRefresh,
  IconShieldAlert,
  IconWorkflow,
  IconZap,
} from '../Icons.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';

type ActivityCategory = 'all' | 'plan' | 'task' | 'security' | 'chat';

const CATEGORY_TABS: ReadonlyArray<readonly [ActivityCategory, string]> = [
  ['all', '全部'],
  ['plan', '计划'],
  ['task', '任务'],
  ['security', '安全与信任'],
  ['chat', '对话'],
];

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function classifyEvent(e: StoredEvent): Exclude<ActivityCategory, 'all'> {
  const t = e.type;
  if (
    t.startsWith('trust.') ||
    t.startsWith('approval.') ||
    t.includes('security') ||
    t.includes('sandbox') ||
    t === 'task.risk' ||
    t.startsWith('adapter.') ||
    t.startsWith('automation.')
  ) {
    return 'security';
  }
  if (
    t.startsWith('thread.') ||
    t.startsWith('chief.') ||
    t.startsWith('employee_chat.') ||
    t === 'chat.message' ||
    t.startsWith('knowledge.') ||
    t.startsWith('proposal.')
  ) {
    return 'chat';
  }
  if (e.entityType === 'task' || t.startsWith('task.')) return 'task';
  return 'plan';
}

interface EventPresentation {
  readonly title: string;
  readonly detail: string;
  readonly category: Exclude<ActivityCategory, 'all'>;
  readonly tone: 'green' | 'cold' | 'gold' | 'hot' | 'dim';
  readonly targetLabel: string | null;
  readonly onNavigate: (() => void) | null;
}

export function ActivityView({ overview: o }: { overview: Overview }) {
  const shell = useOptionalHarborShell();
  const cache = useCache();

  const latestQuery = useQuery<RecentEventsResponse>('events-recent', () =>
    apiGet<RecentEventsResponse>('/api/events/recent?limit=50'),
  );

  const [olderEvents, setOlderEvents] = useState<readonly StoredEvent[]>([]);
  const [olderHasMore, setOlderHasMore] = useState<boolean | null>(null);
  const [olderNextCursor, setOlderNextCursor] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [category, setCategory] = useState<ActivityCategory>('all');
  const [keyword, setKeyword] = useState('');

  // 合并首页最新数据与已翻页的历史记录，按 seq 降序去重
  const allEvents = useMemo<readonly StoredEvent[]>(() => {
    const firstPage = latestQuery.status === 'ok' ? latestQuery.data.events : [];
    const seen = new Set<number>();
    const merged: StoredEvent[] = [];
    for (const ev of [...firstPage, ...olderEvents]) {
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
      merged.push(ev);
    }
    return merged.sort((a, b) => b.seq - a.seq);
  }, [latestQuery, olderEvents]);

  const hasMore = olderHasMore !== null ? olderHasMore : (latestQuery.status === 'ok' ? latestQuery.data.hasMore : false);
  const nextBeforeSeq =
    olderNextCursor !== null
      ? olderNextCursor
      : (latestQuery.status === 'ok' ? latestQuery.data.nextBeforeSeq : null);

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore || nextBeforeSeq === null) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await apiGet<RecentEventsResponse>(`/api/events/recent?limit=50&beforeSeq=${nextBeforeSeq}`);
      setOlderEvents((prev) => [...prev, ...page.events]);
      setOlderHasMore(page.hasMore);
      setOlderNextCursor(page.nextBeforeSeq);
    } catch (err) {
      setLoadMoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const planById = useMemo(() => new Map(o.plans.map((p) => [p.id, p])), [o.plans]);
  const projectById = useMemo(() => new Map(o.projects.map((p) => [p.id, p])), [o.projects]);
  const empById = useMemo(() => new Map(o.employees.map((e) => [e.id, e])), [o.employees]);
  const taskById = useMemo(() => new Map(o.projectTasks.map((t) => [t.id, t])), [o.projectTasks]);

  const openTask = useCallback(
    (taskId: string) => {
      if (shell) shell.openTask(taskId);
      else go({ view: 'activity', task: taskId });
    },
    [shell],
  );

  const presentEvent = useCallback(
    (ev: StoredEvent): EventPresentation => {
      const p = asObj(ev.payload);
      const cat = classifyEvent(ev);
      const t = ev.type;

      // 解析关联实体
      const planId = ev.entityType === 'plan' ? ev.entityId : asStr(p.planId);
      const taskId = ev.entityType === 'task' ? ev.entityId : asStr(p.taskId);
      const projectId = asStr(p.projectId) ?? (planId ? planById.get(planId)?.projectId ?? null : null);
      const employeeId = asStr(p.employeeId);
      const threadId = asStr(p.threadId);

      const planName = planId ? (planById.get(planId)?.title ?? `计划 ${planId.slice(0, 8)}`) : null;
      const taskName = taskId ? (taskById.get(taskId)?.title ?? asStr(p.title) ?? `任务 ${taskId.slice(0, 8)}`) : null;
      const projName = projectId ? (projectById.get(projectId)?.name ?? projectId) : null;
      const empName = employeeId ? (empById.get(employeeId)?.name ?? employeeId) : null;

      let title = t;
      let detail = '';
      let tone: EventPresentation['tone'] = 'dim';

      if (t === 'plan.created') {
        title = `创建计划「${asStr(p.title) ?? planName ?? ''}」`;
        detail = projName ? `项目：${projName}` : '';
        tone = 'green';
      } else if (t === 'plan.transition') {
        const from = asStr(p.from);
        const to = asStr(p.to);
        title = `${planName ?? '计划'} → ${STATE_LABEL[to ?? ''] ?? to ?? '状态变更'}`;
        detail = from && to ? `${STATE_LABEL[from] ?? from} → ${STATE_LABEL[to] ?? to}` : '';
        tone = to === 'MERGED' || to === 'READY_FOR_BOSS' ? 'green' : to === 'FAILED' ? 'hot' : 'cold';
      } else if (t === 'plan.security_frozen') {
        title = `安全冻结：${planName ?? '计划'}`;
        detail = asStr(p.reason) ?? '主仓检测到未授权异常变更，已阻断派发与合并';
        tone = 'hot';
      } else if (t === 'plan.security_unfrozen') {
        title = `解除安全冻结：${planName ?? '计划'}`;
        detail = asStr(p.verdict) ? `裁决：${asStr(p.verdict)}` : '老板已核查解冻';
        tone = 'green';
      } else if (t === 'plan.overnight_updated') {
        title = `${planName ?? '计划'} ${p.enabled ? '开启过夜续航' : '关闭过夜续航'}`;
        detail = asStr(p.deadlineAt) ? `截止时间：${fmtTime(asStr(p.deadlineAt)!)}` : '';
        tone = 'cold';
      } else if (t === 'plan.final_merge') {
        title = `完成本地合并：${planName ?? '计划'}`;
        detail = projName ? `项目：${projName}` : '';
        tone = 'green';
      } else if (t === 'task.created') {
        title = `新建任务「${taskName ?? ''}」`;
        detail = planName ? `所属计划：${planName}` : '';
        tone = 'cold';
      } else if (t === 'task.transition') {
        const from = asStr(p.from);
        const to = asStr(p.to);
        title = `${taskName ?? '任务'} → ${STATE_LABEL[to ?? ''] ?? to ?? '状态变更'}`;
        detail = [planName, from && to ? `${STATE_LABEL[from] ?? from} → ${STATE_LABEL[to] ?? to}` : null]
          .filter(Boolean)
          .join(' · ');
        tone =
          to === 'COMPLETED'
            ? 'green'
            : to === 'APPROVAL_PENDING' || to === 'FAILED' || to === 'MERGE_CONFLICT'
              ? 'hot'
              : to === 'RATE_LIMITED' || to === 'NEEDS_INPUT'
                ? 'gold'
                : 'cold';
      } else if (t === 'task.risk') {
        title = `高危操作拦截：${taskName ?? '任务'}`;
        detail = asStr(p.reason) ?? '等待老板审批放行';
        tone = 'hot';
      } else if (t === 'task.question_escalated') {
        title = `问题升级给老板：${taskName ?? '任务'}`;
        detail = asStr(p.reason) ?? '等待你的答复';
        tone = 'gold';
      } else if (t === 'task.sandbox_denials') {
        title = `OS 沙箱拦截越界访问：${taskName ?? '任务'}`;
        detail = '已记录被拒绝访问的路径列表';
        tone = 'hot';
      } else if (t.startsWith('trust.')) {
        const actionLabel = t === 'trust.granted' ? '签发无沙箱授权' : t === 'trust.revoked' ? '撤销无沙箱授权' : '无沙箱自动回落';
        title = `${actionLabel}${projName ? `：${projName}` : ''}`;
        detail = asStr(p.reason) ?? '';
        tone = t === 'trust.revoked' ? 'green' : 'hot';
      } else if (t === 'adapter.offline') {
        title = `引擎已连续失败熔断：${ev.entityId}`;
        detail = typeof p.consecutiveFailures === 'number' ? `连续失败 ${p.consecutiveFailures} 次` : '';
        tone = 'hot';
      } else if (t.startsWith('automation.')) {
        title = `定时自动化事件（${t.slice('automation.'.length)}）`;
        detail = asStr(p.error) ?? asStr(p.reason) ?? ev.entityId;
        tone = t === 'automation.tripped' || t === 'automation.failed' ? 'hot' : 'cold';
      } else if (t === 'thread.message' || t.startsWith('thread.')) {
        title = t === 'thread.message' ? `会话消息${empName ? ` · ${empName}` : ''}` : `会话变更（${t}）`;
        detail = asStr(p.role) ? `角色：${asStr(p.role)}` : '';
        tone = 'cold';
      } else if (t === 'knowledge.created') {
        title = '写入知识库条目';
        detail = asStr(p.rel) ?? asStr(p.scope) ?? '';
        tone = 'green';
      } else if (t.startsWith('proposal.')) {
        title = t === 'proposal.created' ? '收到新提议' : `提议已处理（${asStr(p.status) ?? ''}）`;
        detail = asStr(p.kind) ? `类型：${asStr(p.kind)}` : '';
        tone = 'gold';
      } else if (t === 'config.reloaded') {
        title = '公司配置已热重载';
        detail = asStr(p.action) ?? '';
        tone = 'green';
      } else {
        title = `${t}`;
        detail = asStr(p.message) ?? asStr(p.reason) ?? asStr(p.error) ?? (ev.entityId ? `实体：${ev.entityId}` : '');
        tone = 'dim';
      }

      // 构造实体直达跳转
      let targetLabel: string | null = null;
      let onNavigate: (() => void) | null = null;
      if (taskId) {
        targetLabel = '任务详情';
        onNavigate = () => openTask(taskId);
      } else if (planId) {
        targetLabel = '查看计划';
        onNavigate = () => go({ view: 'plan', id: planId });
      } else if (t.startsWith('trust.') && projectId) {
        targetLabel = '执行权限';
        onNavigate = () => go({ view: 'trust', id: projectId });
      } else if (projectId) {
        targetLabel = '项目详情';
        onNavigate = () => go({ view: 'project', id: projectId });
      } else if (employeeId && (t.startsWith('thread.') || t.startsWith('employee_chat.'))) {
        targetLabel = '进入对话';
        onNavigate = () =>
          go(
            employeeId === o.chief?.id
              ? { view: 'chat', thread: threadId }
              : { view: 'bot', id: employeeId, thread: threadId },
          );
      } else if (t === 'knowledge.created') {
        targetLabel = '知识库';
        onNavigate = () => go({ view: 'kb' });
      } else if (t.startsWith('automation.')) {
        targetLabel = '自动化';
        onNavigate = () => go({ view: 'automations' });
      } else if (t.startsWith('proposal.')) {
        targetLabel = '收件箱';
        onNavigate = () => go({ view: 'inbox' });
      } else if (t === 'adapter.offline') {
        targetLabel = '运行调度';
        onNavigate = () => go({ view: 'schedule' });
      }

      return { title, detail, category: cat, tone, targetLabel, onNavigate };
    },
    [planById, projectById, empById, taskById, o.chief, openTask],
  );

  const presentedEvents = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allEvents
      .map((ev) => ({ ev, view: presentEvent(ev) }))
      .filter(({ ev, view }) => {
        if (category !== 'all' && view.category !== category) return false;
        if (!q) return true;
        return (
          view.title.toLowerCase().includes(q) ||
          view.detail.toLowerCase().includes(q) ||
          ev.type.toLowerCase().includes(q) ||
          ev.entityId.toLowerCase().includes(q)
        );
      });
  }, [allEvents, presentEvent, category, keyword]);

  const iconForCategory = (cat: Exclude<ActivityCategory, 'all'>, type: string) => {
    if (cat === 'security') return <IconShieldAlert size={15} />;
    if (type === 'knowledge.created') return <IconBookOpen size={15} />;
    if (cat === 'chat') return <IconMessage size={15} />;
    if (type.startsWith('automation.')) return <IconZap size={15} />;
    if (cat === 'task') return <IconActivity size={15} />;
    if (type.includes('project')) return <IconFolder size={15} />;
    return <IconWorkflow size={15} />;
  };

  return (
    <div className="hb-activity" data-testid="harbor-activity-view">
      {/* 页头 */}
      <div className="hb-title hb-spread">
        <div>
          <h1>活动记录</h1>
          <p>按时间倒序展示本机 Daemon 落库的真实事件流（纯文本脱敏展示，支持增量加载更多）。</p>
        </div>
        <button
          type="button"
          className="hb-btn hb-btn-outline"
          onClick={() => {
            setOlderEvents([]);
            setOlderHasMore(null);
            setOlderNextCursor(null);
            cache.invalidate('events-recent');
          }}
        >
          <IconRefresh size={14} />
          刷新最新
        </button>
      </div>

      {/* 类型筛选与关键字搜索 */}
      <div className="hb-activity-toolbar">
        <div className="hb-tabs" style={{ margin: 0 }} role="tablist" aria-label="事件类型筛选">
          {CATEGORY_TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={category === key}
              className={`hb-btn ${category === key ? 'is-chosen' : ''}`}
              data-testid={`activity-filter-${key}`}
              onClick={() => setCategory(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <input
          type="search"
          className="hb-activity-search"
          aria-label="筛选活动记录"
          placeholder="搜索事件类型、计划或任务…"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
      </div>

      {/* 主列表 */}
      {latestQuery.status === 'loading' ? (
        <div className="hb-card hb-empty" aria-busy="true">
          正在加载最近活动记录…
        </div>
      ) : latestQuery.status === 'error' && latestQuery.data === undefined ? (
        <ErrorBox message={`活动记录加载失败：${latestQuery.error}`} onRetry={() => cache.invalidate('events-recent')} />
      ) : presentedEvents.length === 0 ? (
        <div className="hb-card hb-empty" data-testid="activity-empty">
          <IconHistory size={24} />
          <h3>{allEvents.length === 0 ? '还没有活动事件' : '没有匹配当前筛选条件的事件'}</h3>
          <p>
            {allEvents.length === 0
              ? '创建计划、发送对话或执行任务后，所有关键状态跃迁都会如实记录在这里。'
              : '可以切换「全部」分类或清空搜索词查看完整记录。'}
          </p>
        </div>
      ) : (
        <div className="hb-card" data-testid="activity-list">
          {presentedEvents.map(({ ev, view }) => (
            <div key={ev.seq} className="hb-activity-item" data-testid={`activity-event-${ev.seq}`}>
              <span
                className="hb-tile"
                style={{ ['--tone' as string]: `var(--hb-${view.tone})` }}
                aria-hidden="true"
              >
                {iconForCategory(view.category, ev.type)}
              </span>

              <div className="hb-fill">
                <div className="hb-wrap" style={{ gap: 7 }}>
                  <strong>{view.title}</strong>
                  <span className="hb-activity-seq">#{ev.seq}</span>
                  <span className={`hb-badge tone-${view.tone}`}>{ev.type}</span>
                </div>
                {view.detail ? (
                  <small className="hb-fine" style={{ display: 'block', marginTop: 3 }}>
                    {view.detail}
                  </small>
                ) : null}
              </div>

              <div className="hb-row" style={{ gap: 8, flexShrink: 0 }}>
                <time className="hb-activity-time" dateTime={ev.ts}>
                  {fmtTime(ev.ts)}
                </time>
                {view.onNavigate && view.targetLabel ? (
                  <button
                    type="button"
                    className="hb-btn hb-btn-outline"
                    style={{ padding: '4px 9px', fontSize: 12 }}
                    onClick={view.onNavigate}
                  >
                    {view.targetLabel}
                    <IconArrowUpRight size={12} />
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}

      {loadMoreError ? (
        <div style={{ marginTop: 12 }}>
          <ErrorBox message={`加载更多失败：${loadMoreError}`} onRetry={() => void handleLoadMore()} />
        </div>
      ) : null}

      {/* 分页加载更多 */}
      {hasMore ? (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 14 }}>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            data-testid="activity-load-more"
            disabled={loadingMore}
            onClick={() => void handleLoadMore()}
          >
            {loadingMore ? '正在加载更多…' : '加载更早的活动记录'}
          </button>
        </div>
      ) : allEvents.length > 0 ? (
        <div className="hb-fine" style={{ textAlign: 'center', marginTop: 14 }}>
          已展示全部 {allEvents.length} 条记录
        </div>
      ) : null}
    </div>
  );
}
