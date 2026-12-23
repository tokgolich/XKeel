/**
 * 定时自动化（docs/20261203-定时自动化设计.md §8）：中栏 `#/automations`。
 * 列表（时间、员工 → 项目、下次运行、最近一次、启用开关、试跑、编辑、熔断恢复）+ 新建 / 编辑表单（实时预览接下来 5 次）+ 运行记录。
 * 新建一律禁用：先试跑，满意后再启用（启用前弹确认，写明会消耗谁的额度、每日上限多少）。
 * 提示词、名称一律按纯文本渲染。
 */
import { useContext, useEffect, useState } from 'react';

import { apiGet, apiPost, apiPut, apiDelete } from '../lib/api.ts';
import type { Overview } from '../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime, Loadable } from './common.tsx';
import { go, useAction, useCache, useQuery } from './hooks.tsx';
import { IconClock, IconShieldCheck, IconZap } from './Icons.tsx';
import '../styles/harbor-chat-settings.css';

type Preset = 'hourly' | 'daily' | 'weekdays' | 'weekly';
type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

interface AutomationConfig {
  id: string;
  name: string;
  enabled: boolean;
  schedule: { preset?: Preset; at?: string; minute?: number; weekday?: Weekday; cron?: string; timezone?: string };
  action: { kind: 'dispatch'; project: string; employee: string; title: string; brief: string };
  limits: { timeoutMinutes: number; dailyTokens: number; maxPendingReviews: number };
  catchUp: 'once' | 'skip';
  catchUpWindowMinutes: number;
}
interface RunRow {
  id: string;
  scheduledFor: string;
  firedAt: string | null;
  trigger: 'schedule' | 'catch_up' | 'manual';
  status: 'started' | 'skipped' | 'succeeded' | 'failed';
  skipReason: string | null;
  planId: string | null;
  taskId: string | null;
}
interface AutomationView {
  id: string;
  file: string;
  valid: boolean;
  issues: string[];
  config: AutomationConfig | null;
  scheduleText: string | null;
  timezone: string | null;
  nextRuns: string[];
  state: { tripped: boolean; trippedAt: string | null; consecutiveFailures: number };
  lastRun: RunRow | null;
}
interface ListData {
  automations: AutomationView[];
  globalEnabled: boolean;
}

const TRIGGER_LABEL: Record<RunRow['trigger'], string> = { schedule: '定时', catch_up: '补跑', manual: '试跑' };
const STATUS_LABEL: Record<RunRow['status'], string> = { started: '进行中', skipped: '跳过', succeeded: '成功', failed: '失败' };
const SKIP_LABEL: Record<string, string> = {
  previous_running: '上一次还没结束',
  pending_reviews: '待你处理的运行已达上限',
  budget: '已达每日 Token 预算',
  adapter_offline: 'Bot 的工具离线',
  missed: 'Daemon 没在运行，错过了',
  disabled_globally: '工作区已关闭全部自动化',
};
const WEEKDAY_LABEL: Record<Weekday, string> = { mon: '周一', tue: '周二', wed: '周三', thu: '周四', fri: '周五', sat: '周六', sun: '周日' };
const fmtTokens = (n: number) => (n >= 10_000 ? `${n / 10_000} 万` : String(n));

export function AutomationsView(props: { overview: Overview }) {
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const data = useQuery<ListData>('automations', () => apiGet<ListData>('/api/automations'));
  /** null：不在编辑；'' ：新建；其余：编辑该 id */
  const [editing, setEditing] = useState<string | null>(null);
  const [runsOf, setRunsOf] = useState<string | null>(null);
  return (
    <div className="page automations" data-testid="automations-page">
      <div className="page-header">
        <div>
          <h2><IconZap size={20} />自动化</h2>
          <div className="page-sub">到点自动派活给 Bot，产出照常进收件箱等你验收；默认停用，先试跑满意再启用</div>
        </div>
        {canWrite && editing === null ? (
          <button type="button" className="primary small" data-testid="automation-new" onClick={() => setEditing('')}>
            新建自动化
          </button>
        ) : null}
      </div>
      <Loadable entry={data} label="自动化" retry={() => cache.invalidate('automations')}>
        {(d) => {
          const current = editing ? d.automations.find((a) => a.id === editing)?.config ?? null : null;
          const enabledCount = d.automations.filter((a) => a.config?.enabled).length;
          const trippedCount = d.automations.filter((a) => a.state.tripped).length;
          return (
            <>
              <div className="kpi-grid">
                <div className="kpi-card accent">
                  <span className="kpi-label"><IconZap size={13} />自动化规则</span>
                  <span className="kpi-value">{d.automations.length}</span>
                  <span className="kpi-note">已启用 {enabledCount} · 停用 {Math.max(0, d.automations.length - enabledCount)}</span>
                </div>
                <div className="kpi-card">
                  <span className="kpi-label"><IconShieldCheck size={13} />熔断护栏</span>
                  <span className="kpi-value">{trippedCount ? `${trippedCount} 熔断` : '正常'}</span>
                  <span className="kpi-note">日预算 / 不重叠 / 连续失败自动熔断</span>
                </div>
                <div className="kpi-card">
                  <span className="kpi-label"><IconClock size={13} />全局调度开关</span>
                  <span className="kpi-value">{d.globalEnabled ? '运行中' : '已全停'}</span>
                  <span className="kpi-note">由 company.yaml 统一控制</span>
                </div>
              </div>
              {!d.globalEnabled ? <div className="warn-box">工作区配置里关闭了全部自动化（company.yaml 的 automations.enabled），定时和试跑都不会执行。</div> : null}
              {editing !== null ? (
                <AutomationForm key={editing} overview={props.overview} initial={current} existingIds={d.automations.map((a) => a.id)} onDone={() => setEditing(null)} />
              ) : null}
              {d.automations.length === 0 && editing === null ? <div className="muted empty">还没有自动化。比如：每个工作日 9 点让某个 Bot 写日报。</div> : null}
              <ul className="automation-list">
                {d.automations.map((a) => (
                  <li key={a.id} className="automation-item" data-testid={`automation-${a.id}`}>
                    <AutomationRow a={a} overview={props.overview} onEdit={() => setEditing(a.id)} showRuns={runsOf === a.id} onToggleRuns={() => setRunsOf(runsOf === a.id ? null : a.id)} />
                  </li>
                ))}
              </ul>
            </>
          );
        }}
      </Loadable>
    </div>
  );
}

function AutomationRow(props: { a: AutomationView; overview: Overview; onEdit: () => void; showRuns: boolean; onToggleRuns: () => void }) {
  const { a } = props;
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [confirmEnable, setConfirmEnable] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const c = a.config;
  const emp = c ? props.overview.employees.find((e) => e.id === c.action.employee) : undefined;
  const project = c ? props.overview.projects.find((p) => p.id === c.action.project) : undefined;
  const inval = ['automations', 'overview', 'inbox'];
  const setEnabled = (enabled: boolean) => void run(() => apiPost(`/api/automations/${a.id}/enable`, { enabled }), inval).then(() => setConfirmEnable(false));
  return (
    <>
      <div className="automation-head">
        <strong>{c?.name ?? a.id}</strong>
        {!a.valid ? <span className="badge tone-bad">配置有问题</span> : a.state.tripped ? <span className="badge tone-bad">已熔断</span> : c?.enabled ? <span className="badge tone-done">已启用</span> : <span className="badge tone-idle">已停用</span>}
        <code className="small muted">{a.file}</code>
      </div>
      {a.issues.length ? (
        <ul className="small danger-text" data-testid="automation-issues">
          {a.issues.map((i) => <li key={i}>{i}</li>)}
        </ul>
      ) : null}
      {c ? (
        <div className="small automation-meta">
          <span>{a.scheduleText ?? '—'}</span>
          <span>
            {emp?.name ?? c.action.employee} → {project?.name ?? c.action.project}
          </span>
          {a.valid && c.enabled && !a.state.tripped && a.nextRuns[0] ? <span>下次：{fmtTime(a.nextRuns[0])}</span> : null}
          {a.lastRun ? (
            <span>
              最近：{TRIGGER_LABEL[a.lastRun.trigger]} · {STATUS_LABEL[a.lastRun.status]}
              {a.lastRun.skipReason ? `（${SKIP_LABEL[a.lastRun.skipReason] ?? a.lastRun.skipReason}）` : ''}
            </span>
          ) : null}
        </div>
      ) : null}
      {a.state.tripped ? (
        <div className="warn-box small" data-testid="automation-tripped">
          连续 {a.state.consecutiveFailures} 次失败，已于 {fmtTime(a.state.trippedAt as string)} 熔断，不再自动触发。查明原因后点「恢复」。
        </div>
      ) : null}
      {canWrite ? (
        <div className="row small">
          {a.state.tripped ? (
            <button type="button" className="primary small" disabled={pending} onClick={() => void run(() => apiPost(`/api/automations/${a.id}/reset`, {}), inval)}>恢复</button>
          ) : null}
          {c && a.valid ? (
            c.enabled ? (
              <button type="button" className="small" disabled={pending} onClick={() => setEnabled(false)}>停用</button>
            ) : (
              <button type="button" className="small" disabled={pending} data-testid="automation-enable" onClick={() => setConfirmEnable(true)}>启用</button>
            )
          ) : null}
          {c && a.valid ? (
            <button type="button" className="small" disabled={pending} data-testid="automation-run" onClick={() => void run(() => apiPost(`/api/automations/${a.id}/run`, {}), inval)}>试跑一次</button>
          ) : null}
          {c ? <button type="button" className="small" onClick={props.onEdit}>编辑</button> : null}
          <button type="button" className="link small" onClick={props.onToggleRuns}>{props.showRuns ? '收起运行记录' : '运行记录'}</button>
          {confirmDelete ? (
            <>
              <span className="danger-text">删除配置文件（运行记录保留）？</span>
              <button type="button" className="small danger" disabled={pending} onClick={() => void run(() => apiDelete(`/api/automations/${a.id}`), inval)}>确认删除</button>
              <button type="button" className="small" onClick={() => setConfirmDelete(false)}>取消</button>
            </>
          ) : (
            <button type="button" className="link small muted" onClick={() => setConfirmDelete(true)}>删除</button>
          )}
        </div>
      ) : null}
      {confirmEnable && c ? (
        <div className="confirm-box" data-testid="automation-enable-confirm">
          <div>
            启用后会在 <strong>{a.scheduleText}</strong> 自动派活给 {emp?.name ?? c.action.employee}，消耗 <code>{emp?.adapter ?? '?'}</code> 的额度；
            每日上限 {fmtTokens(c.limits.dailyTokens)} Token，单次最长 {c.limits.timeoutMinutes} 分钟。
          </div>
          <div className="row">
            <button type="button" className="primary small" disabled={pending} onClick={() => setEnabled(true)}>确认启用</button>
            <button type="button" className="small" onClick={() => setConfirmEnable(false)}>取消</button>
          </div>
        </div>
      ) : null}
      {error ? <ErrorBox message={error} /> : null}
      {props.showRuns ? <RunList id={a.id} /> : null}
    </>
  );
}

function RunList(props: { id: string }) {
  const cache = useCache();
  const key = `automations:runs:${props.id}`;
  const data = useQuery<{ runs: RunRow[] }>(key, () => apiGet<{ runs: RunRow[] }>(`/api/automations/${props.id}/runs`));
  return (
    <Loadable entry={data} label="运行记录" retry={() => cache.invalidate(key)} empty={(d) => d.runs.length === 0} emptyText="还没有运行过">
      {(d) => (
        <table className="runs small" data-testid="automation-runs">
          <thead>
            <tr>
              <th>触发点</th>
              <th>方式</th>
              <th>结果</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {d.runs.map((r) => (
              <tr key={r.id}>
                <td className="tabular">{fmtTime(r.scheduledFor)}</td>
                <td>{TRIGGER_LABEL[r.trigger]}</td>
                <td>
                  {STATUS_LABEL[r.status]}
                  {r.skipReason ? <span className="muted">（{SKIP_LABEL[r.skipReason] ?? r.skipReason}）</span> : null}
                </td>
                <td>
                  {r.taskId && r.planId ? (
                    <button type="button" className="link" onClick={() => go({ view: 'plan', id: r.planId, task: r.taskId })}>
                      任务 ↗
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Loadable>
  );
}

interface FormState {
  id: string;
  name: string;
  mode: Preset | 'cron';
  at: string;
  minute: number;
  weekday: Weekday;
  cron: string;
  timezone: string;
  project: string;
  employee: string;
  title: string;
  brief: string;
  timeoutMinutes: number;
  dailyTokens: number;
  maxPendingReviews: number;
  catchUp: 'once' | 'skip';
}

const localTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function toForm(c: AutomationConfig | null, o: Overview): FormState {
  return {
    id: c?.id ?? '',
    name: c?.name ?? '',
    mode: c?.schedule.cron !== undefined ? 'cron' : (c?.schedule.preset ?? 'weekdays'),
    at: c?.schedule.at ?? '09:00',
    minute: c?.schedule.minute ?? 0,
    weekday: c?.schedule.weekday ?? 'mon',
    cron: c?.schedule.cron ?? '0 9 * * 1-5',
    timezone: c?.schedule.timezone ?? localTz(),
    project: c?.action.project ?? o.projects[0]?.id ?? '',
    employee: c?.action.employee ?? o.employees.find((e) => e.id !== o.chief?.id)?.id ?? o.employees[0]?.id ?? '',
    title: c?.action.title ?? '日报 {{date}}',
    brief: c?.action.brief ?? '',
    timeoutMinutes: c?.limits.timeoutMinutes ?? 20,
    dailyTokens: c?.limits.dailyTokens ?? 300_000,
    maxPendingReviews: c?.limits.maxPendingReviews ?? 3,
    catchUp: c?.catchUp ?? 'once',
  };
}

function toBody(f: FormState) {
  const schedule =
    f.mode === 'cron'
      ? { cron: f.cron.trim(), timezone: f.timezone }
      : f.mode === 'hourly'
        ? { preset: f.mode, minute: f.minute, timezone: f.timezone }
        : f.mode === 'weekly'
          ? { preset: f.mode, at: f.at, weekday: f.weekday, timezone: f.timezone }
          : { preset: f.mode, at: f.at, timezone: f.timezone };
  return {
    name: f.name.trim(),
    schedule,
    action: { kind: 'dispatch' as const, project: f.project, employee: f.employee, title: f.title, brief: f.brief },
    limits: { timeoutMinutes: f.timeoutMinutes, dailyTokens: f.dailyTokens, maxPendingReviews: f.maxPendingReviews },
    catchUp: f.catchUp,
  };
}

function AutomationForm(props: { overview: Overview; initial: AutomationConfig | null; existingIds: string[]; onDone: () => void }) {
  const o = props.overview;
  const isNew = props.initial === null;
  const [f, setF] = useState<FormState>(() => toForm(props.initial, o));
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((x) => ({ ...x, [k]: v }));
  const [preview, setPreview] = useState<{ issues: string[]; scheduleText: string | null; nextRuns: string[] } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const { run, pending, error } = useAction();
  const idValid = /^[a-z0-9][a-z0-9-]{0,62}$/.test(f.id);
  const idTaken = isNew && props.existingIds.includes(f.id);

  // 服务端为准：编辑停顿 300ms 后校验并算出接下来 5 次
  useEffect(() => {
    const timer = setTimeout(() => {
      apiPost<{ issues: string[]; scheduleText: string | null; nextRuns: string[] }>('/api/automations/preview', { id: idValid ? f.id : 'preview', ...toBody(f) })
        .then((p) => {
          setPreview(p);
          setPreviewError(null);
        })
        .catch((e: unknown) => setPreviewError(e instanceof Error ? e.message : String(e)));
    }, 300);
    return () => clearTimeout(timer);
  }, [f, idValid]);

  const save = async () => {
    const r = await run(() => apiPut(`/api/automations/${f.id}`, toBody(f)), ['automations', 'overview']);
    if (r !== undefined) props.onDone();
  };
  const blocked = !idValid || idTaken || !f.name.trim() || !f.brief.trim() || Boolean(preview?.issues.length);
  return (
    <form
      className="automation-form"
      data-testid="automation-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!blocked) void save();
      }}
    >
      <h3>{isNew ? '新建自动化' : `编辑「${props.initial?.name}」`}</h3>
      <div className="form-grid">
        <label>
          标识（文件名）
          <input value={f.id} disabled={!isNew} placeholder="daily-report" onChange={(e) => set('id', e.target.value.trim())} />
          {f.id && !idValid ? <span className="danger-text small">只允许小写字母、数字与连字符</span> : null}
          {idTaken ? <span className="danger-text small">已存在同名自动化</span> : null}
        </label>
        <label>
          名称
          <input value={f.name} maxLength={100} placeholder="工作日日报" onChange={(e) => set('name', e.target.value)} />
        </label>
        <label>
          时间
          <select aria-label="触发方式" value={f.mode} onChange={(e) => set('mode', e.target.value as FormState['mode'])}>
            <option value="weekdays">工作日（周一至周五）</option>
            <option value="daily">每天</option>
            <option value="weekly">每周</option>
            <option value="hourly">每小时</option>
            <option value="cron">cron 表达式</option>
          </select>
        </label>
        {f.mode === 'cron' ? (
          <label>
            cron（分 时 日 月 周）
            <input aria-label="cron" value={f.cron} onChange={(e) => set('cron', e.target.value)} />
          </label>
        ) : f.mode === 'hourly' ? (
          <label>
            每小时第几分
            <input type="number" min={0} max={59} value={f.minute} onChange={(e) => set('minute', Number(e.target.value))} />
          </label>
        ) : (
          <label>
            几点
            <input type="time" aria-label="几点" value={f.at} onChange={(e) => set('at', e.target.value)} />
          </label>
        )}
        {f.mode === 'weekly' ? (
          <label>
            周几
            <select value={f.weekday} onChange={(e) => set('weekday', e.target.value as Weekday)}>
              {(Object.keys(WEEKDAY_LABEL) as Weekday[]).map((w) => (
                <option key={w} value={w}>{WEEKDAY_LABEL[w]}</option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          时区
          <input value={f.timezone} onChange={(e) => set('timezone', e.target.value.trim())} />
        </label>
        <label>
          Bot
          <select aria-label="Bot" value={f.employee} onChange={(e) => set('employee', e.target.value)}>
            {o.employees.map((e) => (
              <option key={e.id} value={e.id}>{e.name}（{e.adapter}）</option>
            ))}
          </select>
        </label>
        <label>
          项目
          <select aria-label="项目" value={f.project} onChange={(e) => set('project', e.target.value)}>
            {o.projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
      </div>
      <label>
        任务标题
        <input aria-label="任务标题" value={f.title} maxLength={200} onChange={(e) => set('title', e.target.value)} />
      </label>
      <label>
        要 Bot 做什么
        <textarea aria-label="要 Bot 做什么" rows={4} maxLength={10_000} value={f.brief} placeholder="汇总 {{since}} 以来的进展，写到 reports/{{date}}.md。做不了的写进问题，不要编造。" onChange={(e) => set('brief', e.target.value)} />
      </label>
      <div className="muted small">可用变量：<code>{'{{date}}'}</code> 触发日 · <code>{'{{weekday}}'}</code> 周几 · <code>{'{{since}}'}</code> 上次成功运行的日期</div>
      <details>
        <summary className="small">护栏（默认值通常够用）</summary>
        <div className="form-grid">
          <label>
            单次最长（分钟，1~30）
            <input type="number" min={1} max={30} value={f.timeoutMinutes} onChange={(e) => set('timeoutMinutes', Number(e.target.value))} />
          </label>
          <label>
            每日 Token 上限
            <input type="number" min={1} value={f.dailyTokens} onChange={(e) => set('dailyTokens', Number(e.target.value))} />
          </label>
          <label>
            待你处理的运行达到几条就暂停
            <input type="number" min={1} max={20} value={f.maxPendingReviews} onChange={(e) => set('maxPendingReviews', Number(e.target.value))} />
          </label>
          <label>
            错过（Daemon 没开）时
            <select value={f.catchUp} onChange={(e) => set('catchUp', e.target.value as 'once' | 'skip')}>
              <option value="once">2 小时内补跑一次</option>
              <option value="skip">不补跑</option>
            </select>
          </label>
        </div>
      </details>
      <div className="preview small" data-testid="automation-preview">
        {previewError ? <ErrorBox message={previewError} /> : null}
        {preview?.issues.length ? (
          <ul className="danger-text">
            {preview.issues.map((i) => <li key={i}>{i}</li>)}
          </ul>
        ) : preview ? (
          <>
            <div>{preview.scheduleText}，接下来 5 次：</div>
            <ol>
              {preview.nextRuns.map((t) => <li key={t} className="tabular">{fmtTime(t)}</li>)}
            </ol>
          </>
        ) : (
          <span className="muted">计算中…</span>
        )}
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={pending || blocked}>{pending ? '保存中…' : '保存'}</button>
        <button type="button" onClick={props.onDone}>取消</button>
        {isNew ? <span className="muted small">保存后仍是停用状态，先「试跑一次」看看效果。</span> : null}
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}

/** 收件箱里的「自动化已熔断」条目 */
export function TrippedAutomationCard(props: { id: string; name: string; trippedAt: string; consecutiveFailures: number }) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  return (
    <div className="body">
      <div className="small">连续 {props.consecutiveFailures} 次失败，已停止自动触发。查明原因（Bot 的工具、提示词、项目）后再恢复。</div>
      <div className="row">
        <button type="button" className="link" onClick={() => go({ view: 'automations' })}>去自动化页 ↗</button>
        {canWrite ? (
          <button type="button" className="small" disabled={pending} onClick={() => void run(() => apiPost(`/api/automations/${props.id}/reset`, {}), ['automations', 'overview', 'inbox'])}>
            恢复
          </button>
        ) : null}
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

