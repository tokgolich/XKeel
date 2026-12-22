/**
 * Harbor 运行调度视图（T016 / AC-4 / AC-8）：
 * - 顶部 4 张真实指标卡：全局并发槽占用（used / limit）、限流挂起数、等待依赖/队列与异常数、跨平台防休眠 sleepGuard 状态；
 * - 「引擎槽位」区：基于真实 overview.concurrency.perAdapter 与 overview.adapters 展示各引擎槽位条、在线/熔断状态，
 *   支持老板一键调用 POST /api/adapters/:type/reset 恢复已熔断引擎，并快捷跳转当前执行任务；
 * - 「调度与异常队列」区：真实展示执行中、限流等待（含 resumeAfterAt 实时倒计时）与异常/待处理任务，
 *   并支持一键切入对应计划的协作图与真实时间线。
 */
import '../../styles/harbor-flow.css';

import { useContext, useEffect, useMemo, useState } from 'react';

import { STATE_LABEL } from '../../lib/actions.ts';
import { adapterLabel } from '../../lib/adapters.ts';
import { apiPost } from '../../lib/api.ts';
import { formatClockTime, formatDurationBrief } from '../../lib/harbor-timeline.ts';
import { getHostPlatform, sleepGuardName } from '../../lib/host.ts';
import type { Overview, ProjectTask } from '../../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime } from '../common.tsx';
import { go, useAction } from '../hooks.tsx';
import {
  IconArrowUpRight,
  IconClock,
  IconCpu,
  IconLayers,
  IconMoon,
  IconRefresh,
  IconShieldAlert,
  IconSliders,
  IconTerminal,
  IconWorkflow,
} from '../Icons.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';

type QueueFilter = 'all' | 'running' | 'rate_limited' | 'queued' | 'issues';

const RUNNING_STATES = new Set(['RUNNING', 'VERIFYING']);
const QUEUED_STATES = new Set(['PENDING', 'QUEUED', 'APPROVAL_PENDING', 'NEEDS_INPUT', 'REVIEWING']);
const ISSUE_STATES = new Set(['RATE_LIMITED', 'BLOCKED', 'FAILED', 'TIMED_OUT', 'MERGE_CONFLICT', 'STALE', 'INTERRUPTED']);

function taskTone(state: string): 'cold' | 'gold' | 'hot' | 'green' | 'dim' {
  if (state === 'RUNNING' || state === 'VERIFYING') return 'cold';
  if (state === 'RATE_LIMITED' || state === 'NEEDS_INPUT' || state === 'STALE' || state === 'TIMED_OUT') return 'gold';
  if (state === 'APPROVAL_PENDING' || state === 'BLOCKED' || state === 'FAILED' || state === 'MERGE_CONFLICT') return 'hot';
  if (state === 'COMPLETED' || state === 'REVIEWING') return 'green';
  return 'dim';
}

function formatResumeCountdown(resumeAfterAt: string | null | undefined, nowMs: number): string | null {
  if (!resumeAfterAt) return null;
  const targetMs = Date.parse(resumeAfterAt);
  if (!Number.isFinite(targetMs)) return null;
  const diff = targetMs - nowMs;
  if (diff <= 0) return '已到续跑时间，等待空闲槽位';
  return `预计 ${formatDurationBrief(diff)} 后自动续跑（${formatClockTime(targetMs, { withSeconds: true })}）`;
}

export function ScheduleView({ overview: o }: { overview: Overview }) {
  const shell = useOptionalHarborShell();
  const canWrite = useContext(CanWrite);
  const offline = shell?.offline ?? false;

  const [filter, setFilter] = useState<QueueFilter>('all');
  const [resettingType, setResettingType] = useState<string | null>(null);
  const { run: runReset, pending: resetPending, error: resetError } = useAction();

  // 仅当存在带 resumeAfterAt 的限流任务时每秒刷新倒计时，平时零定时器空转
  const hasActiveCountdown = useMemo(
    () => o.projectTasks.some((t) => t.state === 'RATE_LIMITED' && Boolean(t.resumeAfterAt)),
    [o.projectTasks],
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!hasActiveCountdown) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveCountdown]);

  const runningTasks = useMemo(
    () => o.projectTasks.filter((t) => RUNNING_STATES.has(t.state)),
    [o.projectTasks],
  );
  const rateLimitedTasks = useMemo(
    () => o.projectTasks.filter((t) => t.state === 'RATE_LIMITED'),
    [o.projectTasks],
  );
  const waitingOrQueuedTasks = useMemo(
    () => o.projectTasks.filter((t) => QUEUED_STATES.has(t.state)),
    [o.projectTasks],
  );
  const issueTasks = useMemo(
    () => o.projectTasks.filter((t) => ISSUE_STATES.has(t.state)),
    [o.projectTasks],
  );

  // 汇总全部引擎的槽位与在线状态
  const engineRows = useMemo(() => {
    const adapterMap = new Map(o.adapters.map((a) => [a.type, a]));
    const perAdapter = o.concurrency.perAdapter ?? {};
    const keys = new Set<string>([...adapterMap.keys(), ...Object.keys(perAdapter)]);
    for (const t of o.projectTasks) {
      if (t.adapter) keys.add(t.adapter);
    }
    return [...keys]
      .sort((a, b) => a.localeCompare(b))
      .map((type) => {
        const status = adapterMap.get(type);
        const slot = perAdapter[type];
        const activeList = o.projectTasks.filter((t) => t.adapter === type && RUNNING_STATES.has(t.state));
        const limitedList = o.projectTasks.filter((t) => t.adapter === type && t.state === 'RATE_LIMITED');
        const used = slot?.used ?? activeList.length;
        const limit = slot?.limit ?? Math.max(1, used);
        return {
          type,
          label: adapterLabel(type),
          online: status ? status.online : true,
          consecutiveFailures: status?.consecutiveFailures ?? 0,
          used,
          limit,
          activeList,
          limitedList,
        };
      });
  }, [o.adapters, o.concurrency.perAdapter, o.projectTasks]);

  const filteredQueue = useMemo<readonly ProjectTask[]>(() => {
    const activeOnly = o.projectTasks.filter((t) => !['COMPLETED', 'CANCELLED'].includes(t.state));
    switch (filter) {
      case 'running':
        return runningTasks;
      case 'rate_limited':
        return rateLimitedTasks;
      case 'queued':
        return waitingOrQueuedTasks;
      case 'issues':
        return issueTasks;
      default:
        return activeOnly;
    }
  }, [o.projectTasks, filter, runningTasks, rateLimitedTasks, waitingOrQueuedTasks, issueTasks]);

  const recentPlans = useMemo(
    () => [...o.plans].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 6),
    [o.plans],
  );

  const projectById = useMemo(() => new Map(o.projects.map((p) => [p.id, p])), [o.projects]);

  const handleOpenTask = (taskId: string) => {
    if (shell) shell.openTask(taskId);
    else go({ view: 'schedule', task: taskId });
  };

  const handleResetAdapter = async (adapterType: string) => {
    if (!canWrite || offline || resetPending) return;
    setResettingType(adapterType);
    try {
      await runReset(() => apiPost<{ adapters: unknown }>(`/api/adapters/${encodeURIComponent(adapterType)}/reset`, {}), [
        'overview',
        'diagnostics',
      ]);
    } finally {
      setResettingType(null);
    }
  };

  const hostPlatform = getHostPlatform();
  const guardName = sleepGuardName(hostPlatform);
  const sleepGuard = o.sleepGuard;
  const sleepGuardLabel = !sleepGuard
    ? '状态待同步'
    : sleepGuard.active
      ? '运行中'
      : sleepGuard.supported
        ? '已就绪'
        : '平台不支持';
  const sleepGuardSub = !sleepGuard
    ? '当前后端未上报防休眠状态'
    : sleepGuard.active
      ? `${guardName}已开启，防止过夜休眠`
      : sleepGuard.reason ?? (sleepGuard.supported ? '存在过夜任务时将自动启用' : '请手动关闭系统自动休眠');

  return (
    <div className="hb-schedule" data-testid="harbor-schedule-view">
      {/* 页头 */}
      <div className="hb-title hb-spread">
        <div>
          <h1>运行调度</h1>
          <p>实时观测全局与各引擎并发槽、限流冷却恢复倒计时及系统防休眠守护。</p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button type="button" className="hb-btn hb-btn-primary" onClick={() => go({ view: 'night' })}>
            <IconMoon size={14} />
            过夜派发
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            onClick={() => (shell ? shell.openSettings(3) : go({ view: 'tools' }))}
          >
            <IconSliders size={14} />
            并发设置
          </button>
        </div>
      </div>

      {/* 顶部 4 张真实指标卡 */}
      <div className="hb-dispatch-stats" data-testid="schedule-stats">
        <div className="hb-stat-card" data-testid="stat-concurrency">
          <div className="hb-stat-card-head">
            <IconCpu size={14} />
            <span>已占用槽位</span>
          </div>
          <div className="hb-stat-card-val">
            {o.concurrency.used} / {o.concurrency.limit}
          </div>
          <small className="hb-fine">全局并发上限</small>
        </div>

        <div className="hb-stat-card" data-testid="stat-rate-limited">
          <div className="hb-stat-card-head">
            <IconClock size={14} />
            <span>限流挂起</span>
          </div>
          <div className="hb-stat-card-val">{rateLimitedTasks.length}</div>
          <small className="hb-fine">冷却期间自动释放槽位</small>
        </div>

        <div className="hb-stat-card" data-testid="stat-queued">
          <div className="hb-stat-card-head">
            <IconLayers size={14} />
            <span>等待依赖 / 队列</span>
          </div>
          <div className="hb-stat-card-val">{waitingOrQueuedTasks.length}</div>
          <small className="hb-fine">含排队、审批与待答复</small>
        </div>

        <div className="hb-stat-card" data-testid="stat-sleep-guard">
          <div className="hb-stat-card-head">
            <IconMoon size={14} />
            <span>防休眠守卫</span>
          </div>
          <div className="hb-stat-card-val" style={{ fontSize: 17 }}>
            {sleepGuardLabel}
          </div>
          <small className="hb-fine hb-clip" title={sleepGuardSub}>
            {sleepGuardSub}
          </small>
        </div>
      </div>

      {resetError ? (
        <div style={{ marginTop: 12 }}>
          <ErrorBox message={`恢复引擎失败：${resetError}`} />
        </div>
      ) : null}

      {/* 引擎槽位区 */}
      <section className="hb-section" data-testid="schedule-engines">
        <h2>引擎槽位</h2>
        {engineRows.length === 0 ? (
          <div className="hb-card hb-empty">尚未接入本地执行引擎，可在「工具与模型」页检查本机 CLI。</div>
        ) : (
          <div className="hb-card">
            {engineRows.map((eng) => {
              const slotCount = Math.max(1, Math.max(eng.limit, eng.used));
              const isFull = eng.used >= eng.limit && eng.limit > 0;
              const isLimited = eng.limitedList.length > 0;
              return (
                <div key={eng.type} className="hb-engine" data-testid={`schedule-engine-${eng.type}`}>
                  <span
                    className="hb-tile"
                    style={{
                      ['--tone' as string]: !eng.online
                        ? 'var(--hb-hot)'
                        : isLimited
                          ? 'var(--hb-gold)'
                          : eng.used > 0
                            ? 'var(--hb-green)'
                            : 'var(--hb-dim)',
                    }}
                  >
                    {!eng.online ? <IconShieldAlert size={16} /> : <IconTerminal size={16} />}
                  </span>

                  <div className="hb-engine-info">
                    <div className="hb-wrap" style={{ gap: 6 }}>
                      <strong>{eng.label}</strong>
                      <span className={`hb-badge tone-${!eng.online ? 'hot' : isLimited ? 'gold' : eng.used > 0 ? 'green' : 'dim'}`}>
                        {!eng.online
                          ? `已熔断（连续失败 ${eng.consecutiveFailures} 次）`
                          : isLimited
                            ? `限流等待 ${eng.limitedList.length} 项`
                            : eng.used > 0
                              ? '执行中'
                              : '空闲在线'}
                      </span>
                    </div>
                    <small className="hb-fine">
                      引擎标识：{eng.type}
                      {eng.activeList.length > 0 ? ` · 当前运行 ${eng.activeList.length} 项任务` : ''}
                    </small>
                  </div>

                  {/* 分段槽位条 */}
                  <div className="hb-slots" aria-label={`${eng.label} 槽位 ${eng.used} / ${eng.limit}`}>
                    {Array.from({ length: Math.min(slotCount, 12) }, (_, idx) => (
                      <i
                        key={idx}
                        className={
                          !eng.online
                            ? 'is-offline'
                            : idx < eng.used
                              ? isFull
                                ? 'is-full'
                                : 'is-busy'
                              : ''
                        }
                      />
                    ))}
                  </div>

                  <strong className="hb-tabular" style={{ minWidth: 44, textAlign: 'right' }}>
                    {eng.used} / {eng.limit}
                  </strong>

                  {!eng.online ? (
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      data-testid={`adapter-reset-${eng.type}`}
                      disabled={!canWrite || offline || resetPending}
                      onClick={() => void handleResetAdapter(eng.type)}
                    >
                      <IconRefresh size={13} className={resettingType === eng.type ? 'hb-spin' : ''} />
                      {resettingType === eng.type ? '恢复中…' : '恢复熔断'}
                    </button>
                  ) : null}

                  {/* 该引擎正在运行或限流的任务快捷入口 */}
                  {eng.activeList.length > 0 || eng.limitedList.length > 0 ? (
                    <div className="hb-engine-tasks">
                      {[...eng.activeList, ...eng.limitedList].map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          className="hb-btn hb-btn-outline"
                          style={{ padding: '4px 9px', fontSize: 12 }}
                          onClick={() => handleOpenTask(t.id)}
                        >
                          <span>{t.title}</span>
                          {t.state === 'RATE_LIMITED' ? <span className="hb-badge tone-gold">限流</span> : null}
                          <IconArrowUpRight size={12} />
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 调度与异常队列 */}
      <section className="hb-section" data-testid="schedule-queue">
        <div className="hb-blocktitle">
          <h2>调度与异常队列</h2>
          <div className="hb-tabs" style={{ margin: 0 }} role="tablist" aria-label="队列筛选">
            {(
              [
                ['all', `全部活动 (${o.projectTasks.filter((t) => !['COMPLETED', 'CANCELLED'].includes(t.state)).length})`],
                ['running', `执行中 (${runningTasks.length})`],
                ['rate_limited', `限流挂起 (${rateLimitedTasks.length})`],
                ['queued', `等待队列 (${waitingOrQueuedTasks.length})`],
                ['issues', `异常阻塞 (${issueTasks.length})`],
              ] as ReadonlyArray<[QueueFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`hb-btn ${filter === key ? 'is-chosen' : ''}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {filteredQueue.length === 0 ? (
          <div className="hb-card hb-empty">当前筛选下没有活动或异常任务。</div>
        ) : (
          <div className="hb-card">
            {filteredQueue.map((task) => {
              const countdown = task.state === 'RATE_LIMITED' ? formatResumeCountdown(task.resumeAfterAt, nowMs) : null;
              const projName = projectById.get(task.projectId)?.name ?? task.projectId;
              return (
                <div key={task.id} className="hb-rule" data-testid={`schedule-task-${task.id}`}>
                  <div className="hb-fill">
                    <div className="hb-wrap" style={{ gap: 8 }}>
                      <button
                        type="button"
                        className="hb-btn"
                        style={{ padding: '2px 0', fontWeight: 600 }}
                        onClick={() => handleOpenTask(task.id)}
                      >
                        {task.title}
                      </button>
                      <span className={`hb-badge tone-${taskTone(task.state)}`}>
                        {STATE_LABEL[task.state] ?? task.state}
                      </span>
                    </div>
                    <small className="hb-fine">
                      {projName} · {task.planTitle}
                      {task.employeeName ? ` · ${task.employeeName}` : ''}
                      {task.adapter ? `（${adapterLabel(task.adapter)}）` : ''}
                      {` · 自 ${fmtTime(task.stateSince)}`}
                    </small>
                    {countdown ? (
                      <small style={{ color: 'var(--hb-gold)', fontWeight: 540, marginTop: 3 }} data-testid={`countdown-${task.id}`}>
                        {countdown}
                      </small>
                    ) : null}
                  </div>
                  <div className="hb-wrap" style={{ gap: 6 }}>
                    <button type="button" className="hb-btn hb-btn-outline" onClick={() => handleOpenTask(task.id)}>
                      任务详情
                    </button>
                    <button
                      type="button"
                      className="hb-btn hb-btn-quiet"
                      onClick={() => go({ view: 'flow', id: task.planId })}
                    >
                      <IconWorkflow size={13} />
                      协作图
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 从真实计划切入协作图与时间线回放 */}
      {recentPlans.length > 0 ? (
        <section className="hb-section" data-testid="schedule-plan-links">
          <h2>近期计划时间线入口</h2>
          <div className="hb-card">
            {recentPlans.map((p) => (
              <div key={p.id} className="hb-rule">
                <div className="hb-fill">
                  <strong>{p.title}</strong>
                  <small className="hb-fine">
                    {projectById.get(p.projectId)?.name ?? p.projectId} · {STATE_LABEL[p.state] ?? p.state}
                    {p.overnightEnabled ? ' · 过夜续航' : ''}
                    {` · 更新于 ${fmtTime(p.updatedAt)}`}
                  </small>
                </div>
                <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'flow', id: p.id })}>
                  <IconWorkflow size={14} />
                  查看协作图与时间线
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
