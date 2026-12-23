/**
 * 无沙箱警示徽章、项目执行权限信任控制与计划安全冻结横幅（M1 AC-4 / design.md §3.4）。
 * - 严格按接口真实返回渲染，无假数据壳；
 * - 后端尚未开启 /api/projects/:id/trust 时优雅降级不报错；
 * - 全部文本按纯文本渲染，零 dangerouslySetInnerHTML。
 */
import { useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react';

import { apiDelete, apiPost } from '../lib/api.ts';
import {
  EXECUTION_MODE_DESC,
  EXECUTION_MODE_LABEL,
  TRUST_STATUS_LABEL,
  fetchProjectTrust,
  overviewSupportsTrustApi,
  projectTrustCacheKey,
  resolveTrustFetchView,
  summarizeProjectsTrust,
  type ProjectTrustFetchResult,
  type ProjectsTrustSummary,
} from '../lib/trust.ts';
import type { FreezeVerdict, Overview, PlanRow } from '../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime, Loadable } from './common.tsx';
import { go, useAction, useCache, useQuery } from './hooks.tsx';
import { IconAlertTriangle, IconLock, IconShieldAlert, IconShieldCheck } from './Icons.tsx';

function yamlModeOf(mode: string | undefined): 'guarded' | 'auto_in_sandbox' {
  return mode === 'auto_in_sandbox' ? 'auto_in_sandbox' : 'guarded';
}

/** 订阅单个项目的执行权限与无沙箱信任状态（接口未开启时优雅降级不抛错） */
export function useProjectTrust(projectId: string, fallbackYamlMode: 'guarded' | 'auto_in_sandbox' = 'guarded') {
  const key = projectTrustCacheKey(projectId);
  return useQuery<ProjectTrustFetchResult>(key, () => fetchProjectTrust(projectId, fallbackYamlMode));
}

/**
 * 订阅概览中各项目的信任视图：
 * - 新后端（overview 含 M1 能力标识）自动按项目拉取 /trust 并实时响应 SSE；
 * - 旧后端不在首页盲发 404，仅反映已打开项目页后缓存在 QueryCache 中的状态。
 */
export function useCachedProjectTrusts(overview: Overview, forceLoad = false): ProjectsTrustSummary {
  const cache = useCache();
  const autoLoad = forceLoad || overviewSupportsTrustApi(overview);
  const projectKeySig = overview.projects.map((p) => `${p.id}:${p.executionMode ?? ''}`).join('|');

  useEffect(() => {
    if (!autoLoad) return;
    for (const p of overview.projects) {
      const key = projectTrustCacheKey(p.id);
      const fallback = yamlModeOf(p.executionMode);
      cache.ensure(key, () => fetchProjectTrust(p.id, fallback));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cache, autoLoad, projectKeySig]);

  const subscribe = useCallback(
    (cb: () => void) => {
      const offs = overview.projects.map((p) => cache.subscribe(projectTrustCacheKey(p.id), cb));
      return () => {
        for (const off of offs) off();
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cache, projectKeySig],
  );

  // 通过版本号触发重算，保证 useSyncExternalStore 快照引用稳定
  const snapshotSig = useSyncExternalStore(subscribe, () =>
    overview.projects
      .map((p) => {
        const e = cache.get<ProjectTrustFetchResult>(projectTrustCacheKey(p.id));
        if (!e) return `${p.id}:none`;
        if (e.status === 'loading') return `${p.id}:loading`;
        if (e.status === 'error') return `${p.id}:err:${e.error}:${e.data ? 1 : 0}`;
        const d = e.data;
        if (!d.supported) return `${p.id}:unsupported`;
        return `${p.id}:ok:${d.data.effectiveMode}:${d.data.effectiveExpiresAt ?? d.data.unsandboxedGrant?.expiresAt ?? ''}:${d.data.downgradedReason ?? ''}:${e.refreshing ? 1 : 0}`;
      })
      .join('|'),
  );
  void snapshotSig;

  return summarizeProjectsTrust(overview.projects, (id) => cache.get<ProjectTrustFetchResult>(projectTrustCacheKey(id)));
}

/** 紧凑醒目的无沙箱警示徽章（含剩余租期与临期告警） */
export function UnsandboxedBadge(props: { remainingLabel?: string | null; expiringSoon?: boolean; compact?: boolean; title?: string }) {
  return (
    <span
      className={`trust-badge unsandboxed ${props.expiringSoon ? 'expiring' : ''} ${props.compact ? 'compact' : ''}`}
      data-testid="unsandboxed-warning-badge"
      title={props.title ?? '该项目当前处于无沙箱模式（unsandboxed）：已关闭 OS 级进程沙箱'}
    >
      <IconShieldAlert size={props.compact ? 11 : 12} />
      <span>无沙箱模式</span>
      {props.remainingLabel ? <span className="trust-badge-lease">剩 {props.remainingLabel}</span> : null}
    </span>
  );
}

/** M1.5 安全冻结人工核查裁决选项（可选） */
export const FREEZE_VERDICT_OPTIONS: ReadonlyArray<{ readonly value: '' | FreezeVerdict; readonly label: string }> = [
  { value: '', label: '不标注核查结论（可选）' },
  { value: 'true_positive', label: '真实异常变更（true_positive）' },
  { value: 'false_positive', label: '误报 / 预期内变更（false_positive）' },
  { value: 'unknown', label: '暂难判定（unknown）' },
];

/** 计划安全冻结警示横幅（供 PlanView 顶部与复用） */
export function PlanFrozenBanner(props: { plan: Pick<PlanRow, 'id' | 'title' | 'state' | 'frozenReason'>; allowVerdict?: boolean }) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [verdict, setVerdict] = useState<'' | FreezeVerdict>('');
  if (!props.plan.frozenReason) return null;
  const unfreeze = () => {
    const body = props.allowVerdict && verdict ? { verdict } : {};
    void run(() => apiPost(`/api/plans/${encodeURIComponent(props.plan.id)}/unfreeze`, body), ['inbox', 'overview', `plan:${props.plan.id}`, `merge-preview:${props.plan.id}`]);
  };
  return (
    <div className="frozen-box" role="alert" data-testid="plan-frozen-banner">
      <div className="frozen-banner">
        <IconLock size={15} />
        <strong>安全冻结：已阻断派发、审批合并与外部认领</strong>
      </div>
      <div className="pre frozen-reason" data-testid="frozen-reason">{props.plan.frozenReason}</div>
      <div className="small muted">检测到主仓关键配置、钩子或受保护分支异常变更；请先在本地仓库核查 `git status` / `.git/config` / `.git/hooks` 与分支引用无误后，再手动解冻。</div>
      <div className="row">
        {props.allowVerdict ? (
          <select
            aria-label="安全冻结人工核查结论"
            data-testid="unfreeze-verdict-select"
            value={verdict}
            disabled={!canWrite || pending}
            onChange={(e) => setVerdict(e.target.value as '' | FreezeVerdict)}
          >
            {FREEZE_VERDICT_OPTIONS.map((opt) => (
              <option key={opt.value || 'none'} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        ) : null}
        <button type="button" className="danger" data-testid="unfreeze-plan-btn" disabled={!canWrite || pending} onClick={unfreeze}>
          <IconShieldCheck size={14} />
          {pending ? '解冻中…' : '确认核查并解冻'}
        </button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

/** 项目详情页：完整的执行权限与无沙箱信任治理控制卡片 */
export function ProjectTrustPanel(props: { projectId: string; projectName: string; fallbackYamlMode?: 'guarded' | 'auto_in_sandbox' }) {
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const fallback = props.fallbackYamlMode ?? 'guarded';
  const entry = useProjectTrust(props.projectId, fallback);
  const { run, pending, error, clearError } = useAction();
  const [confirmOpen, setConfirmOpen] = useState(false);

  const key = projectTrustCacheKey(props.projectId);
  const invalidate = [key, 'overview', 'inbox'];

  const grantOrRenew = async () => {
    const r = await run(() => apiPost(`/api/projects/${encodeURIComponent(props.projectId)}/trust/unsandboxed`, {}), invalidate);
    if (r !== undefined) setConfirmOpen(false);
  };

  const revoke = () => {
    void run(() => apiDelete(`/api/projects/${encodeURIComponent(props.projectId)}/trust/unsandboxed`), invalidate);
  };

  return (
    <section className="card trust-panel-wrap" data-testid="project-trust-panel">
      <div className="trust-panel-head">
        <h3>执行权限与无沙箱治理</h3>
        <button type="button" className="ghost small" onClick={() => cache.invalidate(key)}>刷新状态</button>
      </div>
      <Loadable entry={entry} label="项目执行权限" retry={() => cache.invalidate(key)}>
        {(res) => {
          const view = resolveTrustFetchView(res);
          if (!view.supported) {
            return (
              <div className="trust-body" data-testid="project-trust-unavailable">
                <div className="row">
                  <span className="badge tone-done">
                    <IconShieldCheck size={12} /> {EXECUTION_MODE_LABEL[view.effectiveMode]}（{view.effectiveMode}）
                  </span>
                  <span className="tag-mini">默认安全模式</span>
                </div>
                <div className="small muted">当前 Daemon 尚未开启项目级无沙箱信任治理接口，本项目的任务默认在受控沙箱内执行。</div>
              </div>
            );
          }

          return (
            <div className={`trust-body ${view.isUnsandboxed ? 'is-unsandboxed' : ''}`}>
              <div className="row">
                {view.isUnsandboxed ? (
                  <UnsandboxedBadge remainingLabel={view.remainingLabel} expiringSoon={view.expiringSoon} />
                ) : (
                  <span className={`badge ${view.effectiveMode === 'auto_in_sandbox' ? 'tone-active' : 'tone-done'}`} data-testid="project-mode-badge">
                    <IconShieldCheck size={12} /> {EXECUTION_MODE_LABEL[view.effectiveMode]}（{view.effectiveMode}）
                  </span>
                )}
                <span className="tag-mini">YAML 默认：{EXECUTION_MODE_LABEL[view.yamlMode]}</span>
                <span className="tag-mini">授权状态：{TRUST_STATUS_LABEL[view.grantStatus]}</span>
              </div>

              <div className="small muted">{EXECUTION_MODE_DESC[view.effectiveMode]}</div>

              {view.isUnsandboxed ? (
                <div className="trust-alert-box" role="alert" data-testid="project-unsandboxed-alert">
                  <div className="trust-alert-title">
                    <IconAlertTriangle size={14} />
                    <strong>
                      高风险提醒：「{props.projectName}」当前处于无沙箱模式
                      {view.expiringSoon ? '（租期即将到期，请及时续期或撤销）' : ''}
                    </strong>
                  </div>
                  <div className="small">
                    Bot 进程无外层 OS 沙箱隔离，仅保留 <code>HARD_DENY</code> 意图拦截、计划级外部输入降级与运行后主仓篡改冻结保护。仅限高信任本地实验项目使用。
                  </div>
                  <dl className="kv small trust-kv">
                    <dt>剩余有效租期</dt>
                    <dd data-testid="trust-remaining-lease">
                      <strong>{view.remainingLabel ?? '未知'}</strong>
                      {view.effectiveExpiresAt ? <span className="muted">（有效至 {fmtTime(view.effectiveExpiresAt)}）</span> : null}
                    </dd>
                    {view.absoluteExpiresAt ? (
                      <>
                        <dt>30 天绝对租期</dt>
                        <dd>{fmtTime(view.absoluteExpiresAt)}</dd>
                      </>
                    ) : null}
                    {view.idleExpiresAt ? (
                      <>
                        <dt>14 天活跃窗口</dt>
                        <dd>
                          {fmtTime(view.idleExpiresAt)}
                          <span className="muted">（仅控制台批准计划或显式续期刷新，CLI/自动化不刷新）</span>
                        </dd>
                      </>
                    ) : null}
                    {view.grant?.remoteOriginSafe ? (
                      <>
                        <dt>绑定 Remote</dt>
                        <dd><code>{view.grant.remoteOriginSafe}</code></dd>
                      </>
                    ) : null}
                  </dl>
                  <div className="row">
                    <button type="button" className="danger" data-testid="trust-revoke-btn" disabled={!canWrite || pending} onClick={revoke}>
                      {pending ? '处理中…' : '一键撤销并回落受控沙箱'}
                    </button>
                    <button type="button" data-testid="trust-renew-btn" disabled={!canWrite || pending} onClick={() => void grantOrRenew()}>
                      {pending ? '处理中…' : '续期 30 天'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {view.downgradedReasonText ? (
                    <div className="warn small" data-testid="trust-downgraded-reason">
                      <strong>无沙箱已自动回落受控沙箱：</strong>
                      {view.downgradedReasonText}
                    </div>
                  ) : null}
                  <div className="row">
                    {!confirmOpen ? (
                      <button
                        type="button"
                        data-testid="trust-enable-open-btn"
                        disabled={!canWrite || pending}
                        onClick={() => {
                          clearError();
                          setConfirmOpen(true);
                        }}
                      >
                        开启无沙箱模式（30 天租期）…
                      </button>
                    ) : null}
                  </div>
                  {confirmOpen ? (
                    <div className="confirm-box trust-confirm" data-testid="trust-enable-confirm">
                      <div className="small">
                        <strong>确认将「{props.projectName}」设为项目级无沙箱默认模式？</strong>
                      </div>
                      <ul className="small trust-guard-list">
                        <li>仅写入本机 Daemon SQLite，不进业务仓库；绑定本机硬件指纹、仓库真实路径与脱敏 remote。</li>
                        <li>30 天绝对租期 + 14 天不活跃自动回落（仅控制台浏览器 Cookie 批准或续期时刷新）；新增本地发布 tag 或部署文件变更自动回落。</li>
                        <li>不可信外部输入计划仍强制整盘锁死 <code>guarded</code>；运行后主仓关键 git 配置/钩子/受保护分支异常会立即冻结计划。</li>
                        <li>无沙箱模式不承诺进程级硬隔离，不防刻意对抗代码修改同用户文件；仅用于完全信任的个人实验项目。</li>
                      </ul>
                      <div className="row">
                        <button type="button" className="danger" data-testid="trust-enable-confirm-btn" disabled={!canWrite || pending} onClick={() => void grantOrRenew()}>
                          {pending ? '授权中…' : '确认开启无沙箱（30 天）'}
                        </button>
                        <button type="button" disabled={pending} onClick={() => setConfirmOpen(false)}>取消</button>
                      </div>
                    </div>
                  ) : null}
                </>
              )}

              {error ? <ErrorBox message={error} /> : null}
            </div>
          );
        }}
      </Loadable>
    </section>
  );
}

/** 计划详情页顶部：当所属项目处于无沙箱或刚自动回落时显示醒目警示条（旧后端静默降级） */
export function ProjectTrustBanner(props: { projectId: string; projectName?: string; fallbackYamlMode?: 'guarded' | 'auto_in_sandbox'; autoQuery?: boolean }) {
  const canWrite = useContext(CanWrite);
  const cache = useCache();
  const key = projectTrustCacheKey(props.projectId);
  const fallback = props.fallbackYamlMode ?? 'guarded';

  useEffect(() => {
    if (!props.autoQuery) return;
    cache.ensure(key, () => fetchProjectTrust(props.projectId, fallback));
  }, [cache, key, props.autoQuery, props.projectId, fallback]);

  const subscribe = useCallback((cb: () => void) => cache.subscribe(key, cb), [cache, key]);
  const entry = useSyncExternalStore(subscribe, () => cache.get<ProjectTrustFetchResult>(key));
  const { run, pending, error } = useAction();
  if (!entry || entry.status !== 'ok' || !entry.data.supported) return null;

  const view = resolveTrustFetchView(entry.data);
  if (!view.isUnsandboxed && !view.downgradedReasonText) return null;

  const invalidate = [key, 'overview', 'inbox'];
  const renew = () => void run(() => apiPost(`/api/projects/${encodeURIComponent(props.projectId)}/trust/unsandboxed`, {}), invalidate);
  const revoke = () => void run(() => apiDelete(`/api/projects/${encodeURIComponent(props.projectId)}/trust/unsandboxed`), invalidate);

  if (view.isUnsandboxed) {
    return (
      <div className="trust-banner unsandboxed" role="alert" data-testid="plan-unsandboxed-banner">
        <div className="trust-banner-main">
          <UnsandboxedBadge remainingLabel={view.remainingLabel} expiringSoon={view.expiringSoon} />
          <span className="small">
            项目「{props.projectName ?? props.projectId}」当前处于无沙箱有效模式
            {view.effectiveExpiresAt ? `（有效至 ${fmtTime(view.effectiveExpiresAt)}）` : ''}
          </span>
        </div>
        <div className="row trust-banner-actions">
          <button type="button" className="danger small" data-testid="banner-trust-revoke" disabled={!canWrite || pending} onClick={revoke}>
            {pending ? '处理中…' : '一键撤销'}
          </button>
          <button type="button" className="small" data-testid="banner-trust-renew" disabled={!canWrite || pending} onClick={renew}>
            续期 30 天
          </button>
          <button type="button" className="link small" onClick={() => go({ view: 'project', id: props.projectId })}>管理权限 →</button>
        </div>
        {error ? <ErrorBox message={error} /> : null}
      </div>
    );
  }

  return (
    <div className="warn small" data-testid="plan-trust-downgraded-banner">
      <strong>项目无沙箱已回落受控沙箱：</strong>
      {view.downgradedReasonText}{' '}
      <button type="button" className="link small" onClick={() => go({ view: 'project', id: props.projectId })}>查看项目权限 →</button>
    </div>
  );
}

/** 收件箱顶部的全局无沙箱项目警示条（有项目处于无沙箱时直接呈现在顶部并提供一键撤销/续期） */
export function UnsandboxedProjectsStrip(props: { overview: Overview }) {
  const canWrite = useContext(CanWrite);
  const { unsandboxed } = useCachedProjectTrusts(props.overview);
  const { run, pending, error } = useAction();
  if (unsandboxed.length === 0) return null;

  return (
    <div className="trust-strip" role="alert" data-testid="unsandboxed-projects-strip">
      <div className="trust-strip-head">
        <IconShieldAlert size={15} />
        <strong>无沙箱警示：当前有 {unsandboxed.length} 个项目处于无沙箱有效模式</strong>
        <span className="small muted">已关闭外层 OS 沙箱，请确认租期并及时撤销不再需要的授权</span>
      </div>
      <div className="trust-strip-list">
        {unsandboxed.map(({ projectId, projectName, view }) => {
          const invalidate = [projectTrustCacheKey(projectId), 'overview', 'inbox'];
          return (
            <div key={projectId} className="trust-strip-row" data-testid={`unsandboxed-strip-${projectId}`}>
              <div className="trust-strip-info">
                <button type="button" className="link" onClick={() => go({ view: 'project', id: projectId })}>
                  <strong>{projectName}</strong>
                </button>
                <UnsandboxedBadge remainingLabel={view.remainingLabel} expiringSoon={view.expiringSoon} compact />
                {view.effectiveExpiresAt ? <span className="small muted">有效至 {fmtTime(view.effectiveExpiresAt)}</span> : null}
              </div>
              <div className="row trust-strip-actions">
                <button
                  type="button"
                  className="danger small"
                  data-testid={`strip-revoke-${projectId}`}
                  disabled={!canWrite || pending}
                  onClick={() => void run(() => apiDelete(`/api/projects/${encodeURIComponent(projectId)}/trust/unsandboxed`), invalidate)}
                >
                  {pending ? '处理中…' : '一键撤销'}
                </button>
                <button
                  type="button"
                  className="small"
                  data-testid={`strip-renew-${projectId}`}
                  disabled={!canWrite || pending}
                  onClick={() => void run(() => apiPost(`/api/projects/${encodeURIComponent(projectId)}/trust/unsandboxed`, {}), invalidate)}
                >
                  续期 30 天
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

/** 底部全局状态条权限指示器：平时展示“零信任沙箱”，报错时展示“权限状态未知”防假安全，存在无沙箱项目时切换醒目警示徽章 */
export function StatusBarTrustIndicator(props: { overview: Overview }) {
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const [open, setOpen] = useState(false);
  const { views, errors, unsandboxed, unknown, anyLoading, indicator } = useCachedProjectTrusts(props.overview, open);
  const { run, pending, error } = useAction();

  // Esc 关闭浮层
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const first = unsandboxed[0];
  const pillClass = indicator === 'unsandboxed' ? 'unsandboxed' : indicator === 'unknown' ? 'unknown' : '';
  const pillTestId =
    indicator === 'unsandboxed'
      ? 'statusbar-unsandboxed-badge'
      : indicator === 'unknown'
        ? 'statusbar-trust-unknown-badge'
        : 'statusbar-sandbox-pill';
  const pillTitle =
    indicator === 'unsandboxed'
      ? `警示：${unsandboxed.map((u) => `${u.projectName}（剩 ${u.view.remainingLabel ?? '未知'}）`).join('、')} 处于无沙箱模式${unknown.length ? `；另有 ${unknown.length} 个项目权限查询失败` : ''}，点击快速撤销或续期`
      : indicator === 'unknown'
        ? `权限状态未知：${unknown.map((u) => `${u.projectName}（${u.error}）`).join('、')}，请点击查看并重试`
        : 'Bot 进程默认运行在 OS 级零信任沙箱与风控审批防线内；点击查看各项目权限状态';

  return (
    <>
      <button
        type="button"
        className={`sandbox-pill ${pillClass}`.trim()}
        data-testid={pillTestId}
        aria-expanded={open}
        title={pillTitle}
        onClick={() => setOpen((v) => !v)}
      >
        {indicator === 'unsandboxed' ? (
          <IconShieldAlert size={12} />
        ) : indicator === 'unknown' ? (
          <IconAlertTriangle size={12} />
        ) : (
          <IconShieldCheck size={12} />
        )}
        {indicator === 'unsandboxed'
          ? unsandboxed.length === 1 && first
            ? `无沙箱警示：${first.projectName}${first.view.remainingLabel ? ` · 剩 ${first.view.remainingLabel}` : ''}${unknown.length ? ` · ${unknown.length} 项未知` : ''}`
            : `无沙箱警示：${unsandboxed.length} 个项目${unknown.length ? ` · ${unknown.length} 项未知` : ''}`
          : indicator === 'unknown'
            ? `权限状态未知${unknown.length > 1 ? `（${unknown.length}）` : ''}`
            : '零信任沙箱'}
      </button>

      {open ? (
        <div className="trust-popover" role="dialog" aria-label="项目执行权限速览" data-testid="trust-statusbar-popover">
          <div className="trust-popover-head">
            <strong>项目执行权限速览</strong>
            <button type="button" className="ghost small" onClick={() => setOpen(false)}>关闭</button>
          </div>
          {props.overview.projects.length === 0 ? (
            <div className="small muted">当前还没有项目。</div>
          ) : (
            <div className="trust-popover-list">
              {props.overview.projects.map((p) => {
                const v = views.get(p.id);
                const err = errors.get(p.id);
                const key = projectTrustCacheKey(p.id);
                const invalidate = [key, 'overview', 'inbox'];
                return (
                  <div key={p.id} className="trust-popover-row">
                    <div className="trust-popover-meta">
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          setOpen(false);
                          go({ view: 'project', id: p.id });
                        }}
                      >
                        <strong>{p.name}</strong>
                      </button>
                      {err ? (
                        <>
                          {v?.isUnsandboxed ? <UnsandboxedBadge remainingLabel={v.remainingLabel} expiringSoon={v.expiringSoon} compact /> : null}
                          <span className="tag-mini warn" data-testid={`trust-popover-unknown-${p.id}`} title={err}>权限状态未知</span>
                        </>
                      ) : !v ? (
                        <span className="small muted">{anyLoading ? '加载中…' : '未查询'}</span>
                      ) : v.isUnsandboxed ? (
                        <UnsandboxedBadge remainingLabel={v.remainingLabel} expiringSoon={v.expiringSoon} compact />
                      ) : (
                        <span className="tag-mini">{EXECUTION_MODE_LABEL[v.effectiveMode]}</span>
                      )}
                    </div>
                    {err ? (
                      <div className="row trust-popover-actions">
                        <button type="button" className="small" data-testid={`trust-popover-retry-${p.id}`} onClick={() => cache.invalidate(key)}>
                          重试
                        </button>
                      </div>
                    ) : v?.isUnsandboxed ? (
                      <div className="row trust-popover-actions">
                        <button
                          type="button"
                          className="danger small"
                          disabled={!canWrite || pending}
                          onClick={() => void run(() => apiDelete(`/api/projects/${encodeURIComponent(p.id)}/trust/unsandboxed`), invalidate)}
                        >
                          撤销
                        </button>
                        <button
                          type="button"
                          className="small"
                          disabled={!canWrite || pending}
                          onClick={() => void run(() => apiPost(`/api/projects/${encodeURIComponent(p.id)}/trust/unsandboxed`, {}), invalidate)}
                        >
                          续期
                        </button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
          {error ? <ErrorBox message={error} /> : null}
        </div>
      ) : null}
    </>
  );
}
