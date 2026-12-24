/**
 * Harbor 执行权限与安全治理中心（T017 / AC-5 & AC-8）：
 * - 集中管理全部项目三档执行模式（guarded 受控沙箱 / auto_in_sandbox 沙箱免打扰 / unsandboxed 无沙箱）；
 * - 普通切换 guarded ↔ auto_in_sandbox 走真实 PATCH /api/projects/:id（若当前处于无沙箱且切回沙箱档，同步撤销无沙箱租期确保生效态回落）；
 * - 开通无沙箱模式必须弹出二次确认原生模态框（要求用户输入项目名或项目 ID 确认），清晰展示 30d/14d 租期与指纹绑定规则，再调用 POST /api/projects/:id/trust/unsandboxed；
 * - 已开通项目展示剩余租期、临期高亮、一键续期与一键撤销；
 * - 若存在安全冻结计划一并展示处置入口（纯文本展示 frozenReason + 可选 M1.5 verdict 下拉 + 解冻）；
 * - 严格复用 lib/trust.ts，接口异常时诚实展示「权限状态未知」并给重试入口，绝不显示假安全态。
 */
import '../../styles/harbor-work.css';

import { useContext, useEffect, useMemo, useRef, useState } from 'react';

import { apiDelete, apiPatch, apiPost } from '../../lib/api.ts';
import { parseHarborHash } from '../../lib/route.ts';
import {
  EXECUTION_MODE_DESC,
  EXECUTION_MODE_LABEL,
  TRUST_IDLE_DAYS,
  TRUST_LEASE_DAYS,
  TRUST_STATUS_LABEL,
  projectTrustCacheKey,
} from '../../lib/trust.ts';
import type { FreezeVerdict, Overview, OverviewProject, PlanRow } from '../../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime, StateBadge } from '../common.tsx';
import { go, useAction, useCache } from '../hooks.tsx';
import {
  IconAlertTriangle,
  IconCheck,
  IconFolder,
  IconLock,
  IconRefresh,
  IconShieldAlert,
  IconShieldCheck,
  IconX,
} from '../Icons.tsx';
import { FREEZE_VERDICT_OPTIONS, UnsandboxedBadge, useCachedProjectTrusts } from '../ProjectTrust.tsx';

export function TrustView(props: { overview: Overview; projectId?: string | null; embedded?: boolean }) {
  const o = props.overview;
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const trustSummary = useCachedProjectTrusts(o, true);
  const { run, pending, error, clearError } = useAction();

  const initialProjectFilter = (): string => {
    const target =
      props.projectId ??
      (typeof window !== 'undefined' ? parseHarborHash(window.location.hash).id : null);
    if (target && o.projects.some((p) => p.id === target)) return target;
    return 'all';
  };

  const [confirmProject, setConfirmProject] = useState<OverviewProject | null>(null);
  const [filterProjectId, setFilterProjectId] = useState<string>(initialProjectFilter);

  useEffect(() => {
    if (props.projectId === undefined) return;
    if (props.projectId && o.projects.some((p) => p.id === props.projectId)) {
      setFilterProjectId(props.projectId);
    } else {
      setFilterProjectId('all');
    }
  }, [props.projectId, o.projects]);

  const frozenPlans = useMemo(
    () => o.plans.filter((p) => typeof p.frozenReason === 'string' && p.frozenReason.length > 0),
    [o.plans],
  );

  const visibleProjects = useMemo(
    () => (filterProjectId === 'all' ? o.projects : o.projects.filter((p) => p.id === filterProjectId)),
    [o.projects, filterProjectId],
  );

  const switchSandboxMode = async (
    project: OverviewProject,
    nextMode: 'guarded' | 'auto_in_sandbox',
    currentlyUnsandboxed: boolean,
  ) => {
    clearError();
    const key = projectTrustCacheKey(project.id);
    const invalidate = [key, 'company', 'overview', 'inbox'];
    await run(async () => {
      if (currentlyUnsandboxed) {
        await apiDelete(`/api/projects/${encodeURIComponent(project.id)}/trust/unsandboxed`);
      }
      await apiPatch(`/api/projects/${encodeURIComponent(project.id)}`, { executionMode: nextMode });
    }, invalidate);
  };

  const renewUnsandboxed = (projectId: string) => {
    clearError();
    const key = projectTrustCacheKey(projectId);
    void run(
      () => apiPost(`/api/projects/${encodeURIComponent(projectId)}/trust/unsandboxed`, {}),
      [key, 'overview', 'inbox'],
    );
  };

  const revokeUnsandboxed = (projectId: string) => {
    clearError();
    const key = projectTrustCacheKey(projectId);
    void run(
      () => apiDelete(`/api/projects/${encodeURIComponent(projectId)}/trust/unsandboxed`),
      [key, 'overview', 'inbox'],
    );
  };

  let sandboxedCount = 0;
  for (const v of trustSummary.views.values()) {
    if (!v.isUnsandboxed) sandboxedCount += 1;
  }
  const isVerifying =
    trustSummary.unsandboxed.length === 0 &&
    trustSummary.unknown.length === 0 &&
    o.projects.length > 0 &&
    (trustSummary.anyLoading || trustSummary.views.size < o.projects.length);
  const displayIndicator = isVerifying ? 'loading' : trustSummary.indicator;

  return (
    <div className="hb-work-page" data-testid="trust-page">
      <div className="hb-work-head">
        <div>
          {props.embedded ? null : (
            <h1>
              <IconShieldCheck size={20} />
              执行权限与安全治理
            </h1>
          )}
          <p>
            按项目集中管控 OS 级沙箱档位、无沙箱 30/14 天租期与主仓安全冻结解冻；所有状态直连 Daemon 实时核验。
          </p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          {o.projects.length > 1 ? (
            <select
              aria-label="筛选项目"
              value={filterProjectId}
              onChange={(e) => setFilterProjectId(e.target.value)}
            >
              <option value="all">全部项目（{o.projects.length}）</option>
              {o.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : null}
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            onClick={() => {
              for (const p of o.projects) cache.invalidate(projectTrustCacheKey(p.id));
            }}
          >
            <IconRefresh size={14} /> 刷新全部权限
          </button>
        </div>
      </div>

      {/* 全局安全态汇总（加载中与接口异常均绝不误报绿色安全态） */}
      <div className="hb-stats-grid" data-testid="trust-summary-grid">
        <div
          className={`hb-stat-card ${
            displayIndicator === 'unsandboxed'
              ? 'is-hot'
              : displayIndicator === 'unknown'
                ? 'is-gold'
                : displayIndicator === 'loading'
                  ? ''
                  : 'is-green'
          }`}
          data-testid="trust-global-indicator"
          data-indicator={displayIndicator}
        >
          <span className="hb-stat-label">
            {displayIndicator === 'unsandboxed' ? (
              <IconShieldAlert size={13} />
            ) : displayIndicator === 'unknown' ? (
              <IconAlertTriangle size={13} />
            ) : displayIndicator === 'loading' ? (
              <IconRefresh size={13} />
            ) : (
              <IconShieldCheck size={13} />
            )}
            全局执行防线
          </span>
          <strong className="hb-stat-val" style={{ fontSize: 18 }}>
            {displayIndicator === 'unsandboxed'
              ? '存在无沙箱项目'
              : displayIndicator === 'unknown'
                ? '权限状态未知'
                : displayIndicator === 'loading'
                  ? '权限核验中…'
                  : '全量沙箱受控'}
          </strong>
          <span className="hb-stat-note">
            {displayIndicator === 'unknown'
              ? '部分项目权限接口异常，请核查并重试'
              : displayIndicator === 'unsandboxed'
                ? `${trustSummary.unsandboxed.length} 个项目已关闭外层 OS 沙箱`
                : displayIndicator === 'loading'
                  ? `已核验 ${trustSummary.views.size}/${o.projects.length} 个项目，完成前不假定安全态`
                  : '全部项目处于 OS 级硬沙箱隔离中'}
          </span>
        </div>

        <div className="hb-stat-card">
          <span className="hb-stat-label">已实证沙箱受控</span>
          <strong className="hb-stat-val">{sandboxedCount}</strong>
          <span className="hb-stat-note">guarded / auto_in_sandbox</span>
        </div>

        <div className={`hb-stat-card ${trustSummary.unsandboxed.length > 0 ? 'is-hot' : ''}`}>
          <span className="hb-stat-label">无沙箱生效</span>
          <strong className="hb-stat-val">{trustSummary.unsandboxed.length}</strong>
          <span className="hb-stat-note">
            {TRUST_LEASE_DAYS} 天绝对租期 · {TRUST_IDLE_DAYS} 天活跃窗口
          </span>
        </div>

        <div className={`hb-stat-card ${frozenPlans.length > 0 ? 'is-hot' : ''}`}>
          <span className="hb-stat-label">
            <IconLock size={13} /> 安全冻结计划
          </span>
          <strong className="hb-stat-val">{frozenPlans.length}</strong>
          <span className="hb-stat-note">主仓异常变更已阻断派发合并</span>
        </div>
      </div>

      {error ? <ErrorBox message={error} /> : null}

      {/* 安全冻结计划集中处置区 */}
      {frozenPlans.length > 0 ? (
        <section className="hb-stack" style={{ gap: 10 }} data-testid="trust-frozen-section">
          <h2>安全冻结计划（{frozenPlans.length}）</h2>
          {frozenPlans.map((plan) => (
            <TrustFrozenPlanCard key={plan.id} plan={plan} overview={o} />
          ))}
        </section>
      ) : null}

      {/* 全部项目权限治理列表 */}
      <section className="hb-stack" style={{ gap: 12 }}>
        <h2>项目执行权限（{visibleProjects.length}）</h2>
        {visibleProjects.length === 0 ? (
          <div className="hb-card hb-empty">
            <IconFolder size={28} />
            <h3>当前还没有项目</h3>
            <p>创建项目后，可在此统一配置受控沙箱、沙箱免打扰或限期无沙箱授权。</p>
          </div>
        ) : (
          visibleProjects.map((project) => {
            const view = trustSummary.views.get(project.id);
            const errMsg = trustSummary.errors.get(project.id);
            const isUnsandboxed = Boolean(view?.isUnsandboxed);
            const isUnknown = Boolean(errMsg);
            const key = projectTrustCacheKey(project.id);

            return (
              <article
                key={project.id}
                className={`hb-trust-project-card ${
                  isUnsandboxed ? 'is-unsandboxed' : isUnknown ? 'is-unknown' : ''
                }`}
                data-testid={`trust-project-card-${project.id}`}
              >
                {/* 头部 */}
                <div className="hb-spread">
                  <div>
                    <div className="hb-wrap" style={{ gap: 8 }}>
                      <button
                        type="button"
                        className="hb-btn hb-btn-link"
                        style={{ padding: 0, fontSize: 15, fontWeight: 640 }}
                        onClick={() => go({ view: 'project', id: project.id })}
                      >
                        {project.name}
                      </button>
                      <code>{project.id}</code>
                      {isUnknown ? (
                        <span
                          className="hb-badge tone-gold"
                          data-testid={`trust-unknown-badge-${project.id}`}
                        >
                          <IconAlertTriangle size={11} /> 权限状态未知
                        </span>
                      ) : !view ? (
                        <span className="hb-badge tone-dim">查询中…</span>
                      ) : isUnsandboxed ? (
                        <UnsandboxedBadge
                          remainingLabel={view.remainingLabel}
                          expiringSoon={view.expiringSoon}
                        />
                      ) : (
                        <span
                          className="hb-badge tone-green"
                          data-testid={`trust-mode-badge-${project.id}`}
                        >
                          <IconShieldCheck size={11} />
                          {EXECUTION_MODE_LABEL[view.effectiveMode]}（{view.effectiveMode}）
                        </span>
                      )}
                    </div>
                    <small className="hb-dim">
                      {project.kind === 'external' ? '关联仓库' : '托管工作区'} <code>{project.repo}</code>
                      {view?.supported
                        ? ` · YAML 默认：${EXECUTION_MODE_LABEL[view.yamlMode]} · 授权状态：${TRUST_STATUS_LABEL[view.grantStatus]}`
                        : ''}
                    </small>
                  </div>

                  <button
                    type="button"
                    className="hb-btn hb-btn-quiet"
                    onClick={() => cache.invalidate(key)}
                  >
                    <IconRefresh size={13} /> 刷新
                  </button>
                </div>

                {/* 接口报错：如实呈现错误并禁止显示假安全态 */}
                {errMsg ? (
                  <div className="hb-notice" role="alert" data-testid={`trust-error-${project.id}`}>
                    <div className="hb-spread">
                      <span className="hb-notice-title">
                        <IconAlertTriangle size={14} /> 权限接口查询失败：{errMsg}
                      </span>
                      <button
                        type="button"
                        className="hb-btn hb-btn-outline"
                        data-testid={`trust-retry-${project.id}`}
                        onClick={() => cache.invalidate(key)}
                      >
                        重试查询
                      </button>
                    </div>
                    <div className="small hb-dim">
                      状态未知期间不假定项目处于沙箱受控态，请重试或前往诊断页检查本机服务。
                    </div>
                  </div>
                ) : null}

                {/* 后端未开启 /trust 接口时的优雅降级提示 */}
                {view && !view.supported ? (
                  <div className="hb-info small" data-testid={`trust-unsupported-${project.id}`}>
                    当前 Daemon 尚未开启项目级无沙箱信任治理接口，本项目默认运行在{' '}
                    <code>{view.effectiveMode}</code> 沙箱内。
                  </div>
                ) : null}

                {/* 无沙箱生效详情（租期、临期高亮、绑定指纹、一键续期/撤销） */}
                {view?.supported && view.isUnsandboxed ? (
                  <div
                    className="hb-danger-box"
                    role="alert"
                    data-testid={`trust-unsandboxed-box-${project.id}`}
                  >
                    <div className="hb-danger-title">
                      <IconShieldAlert size={15} />
                      <span>
                        高风险提醒：「{project.name}」当前处于无沙箱有效模式
                        {view.expiringSoon ? '（租期不足 3 天，即将到期！）' : ''}
                      </span>
                    </div>
                    <dl className="hb-kv">
                      <dt>剩余有效租期</dt>
                      <dd data-testid={`trust-remaining-${project.id}`}>
                        <strong style={view.expiringSoon ? { color: 'var(--hb-hot)' } : undefined}>
                          {view.remainingLabel ?? '未知'}
                        </strong>
                        {view.effectiveExpiresAt ? (
                          <span className="hb-dim small">（有效至 {fmtTime(view.effectiveExpiresAt)}）</span>
                        ) : null}
                      </dd>
                      {view.absoluteExpiresAt ? (
                        <>
                          <dt>{TRUST_LEASE_DAYS} 天绝对租期</dt>
                          <dd>{fmtTime(view.absoluteExpiresAt)}</dd>
                        </>
                      ) : null}
                      {view.idleExpiresAt ? (
                        <>
                          <dt>{TRUST_IDLE_DAYS} 天活跃窗口</dt>
                          <dd>
                            {fmtTime(view.idleExpiresAt)}
                            <span className="hb-dim small">（仅控制台浏览器批准计划或显式续期刷新）</span>
                          </dd>
                        </>
                      ) : null}
                      {view.grant?.remoteOriginSafe ? (
                        <>
                          <dt>绑定 Remote</dt>
                          <dd>
                            <code>{view.grant.remoteOriginSafe}</code>
                          </dd>
                        </>
                      ) : null}
                    </dl>
                    <div className="hb-wrap" style={{ gap: 8 }}>
                      <button
                        type="button"
                        className="hb-btn hb-btn-danger"
                        data-testid={`trust-revoke-${project.id}`}
                        disabled={!canWrite || pending}
                        onClick={() => revokeUnsandboxed(project.id)}
                      >
                        {pending ? '处理中…' : '一键撤销并回落受控沙箱'}
                      </button>
                      <button
                        type="button"
                        className="hb-btn hb-btn-outline"
                        data-testid={`trust-renew-${project.id}`}
                        disabled={!canWrite || pending}
                        onClick={() => renewUnsandboxed(project.id)}
                      >
                        {pending ? '处理中…' : `续期 ${TRUST_LEASE_DAYS} 天`}
                      </button>
                    </div>
                  </div>
                ) : null}

                {/* 自动回落原因 */}
                {view?.supported && !view.isUnsandboxed && view.downgradedReasonText ? (
                  <div className="hb-notice small" data-testid={`trust-downgraded-${project.id}`}>
                    <div className="hb-notice-title">
                      <IconAlertTriangle size={14} />
                      <span>无沙箱已自动回落受控沙箱</span>
                    </div>
                    <div>{view.downgradedReasonText}</div>
                  </div>
                ) : null}

                {/* 三档执行模式切换器 */}
                {!errMsg ? (
                  <div className="hb-mode-grid" role="group" aria-label={`${project.name} 执行模式选择`}>
                    <button
                      type="button"
                      className={`hb-mode-option ${view?.effectiveMode === 'guarded' ? 'is-active' : ''}`}
                      data-testid={`trust-select-guarded-${project.id}`}
                      disabled={!canWrite || pending || !view}
                      onClick={() => void switchSandboxMode(project, 'guarded', isUnsandboxed)}
                    >
                      <div className="hb-spread">
                        <strong>{EXECUTION_MODE_LABEL.guarded}</strong>
                        {view?.effectiveMode === 'guarded' ? (
                          <span className="hb-badge tone-green">
                            <IconCheck size={11} /> 当前
                          </span>
                        ) : null}
                      </div>
                      <small>{EXECUTION_MODE_DESC.guarded}</small>
                    </button>

                    <button
                      type="button"
                      className={`hb-mode-option ${view?.effectiveMode === 'auto_in_sandbox' ? 'is-active' : ''}`}
                      data-testid={`trust-select-auto-${project.id}`}
                      disabled={!canWrite || pending || !view}
                      onClick={() => void switchSandboxMode(project, 'auto_in_sandbox', isUnsandboxed)}
                    >
                      <div className="hb-spread">
                        <strong>{EXECUTION_MODE_LABEL.auto_in_sandbox}</strong>
                        {view?.effectiveMode === 'auto_in_sandbox' ? (
                          <span className="hb-badge tone-green">
                            <IconCheck size={11} /> 当前
                          </span>
                        ) : null}
                      </div>
                      <small>{EXECUTION_MODE_DESC.auto_in_sandbox}</small>
                    </button>

                    <button
                      type="button"
                      className={`hb-mode-option is-danger ${isUnsandboxed ? 'is-active' : ''}`}
                      data-testid={`trust-select-unsandboxed-${project.id}`}
                      disabled={!canWrite || pending || !view || !view.supported}
                      onClick={() => {
                        clearError();
                        setConfirmProject(project);
                      }}
                    >
                      <div className="hb-spread">
                        <strong style={{ color: 'var(--hb-hot)' }}>{EXECUTION_MODE_LABEL.unsandboxed}</strong>
                        {isUnsandboxed ? (
                          <span className="hb-badge tone-hot">
                            <IconShieldAlert size={11} /> 生效中
                          </span>
                        ) : null}
                      </div>
                      <small>{EXECUTION_MODE_DESC.unsandboxed}</small>
                    </button>
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </section>

      {/* 安全边界真实护栏说明 */}
      <section className="hb-card">
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>不可信外部输入强制降级</strong>
            <small>来自非 trusted_local 的计划整盘锁死受控沙箱，并禁止外部 MCP 客户端认领。</small>
          </div>
          <span className="hb-badge tone-green">强制生效</span>
        </div>
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>HARD_DENY 意图拦截</strong>
            <small>即便开启项目级无沙箱，硬拒绝规则仍不可绕过；且无沙箱授权绝不写入业务仓库。</small>
          </div>
          <span className="hb-badge tone-green">不可关闭</span>
        </div>
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>运行后主仓关键变更核对</strong>
            <small>检测 .git/config、.git/hooks 与受保护分支异常变更，触发即刻安全冻结，须你在控制台核查解冻。</small>
          </div>
          <span className="hb-badge tone-green">自动触发</span>
        </div>
      </section>

      {/* 开通无沙箱模式二次确认弹窗（必须输入项目名或项目 ID） */}
      <UnsandboxedConfirmModal
        project={confirmProject}
        onClose={() => setConfirmProject(null)}
      />
    </div>
  );
}

function TrustFrozenPlanCard(props: { plan: PlanRow; overview: Overview }) {
  const { plan, overview } = props;
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [verdict, setVerdict] = useState<'' | FreezeVerdict>('');
  const project = overview.projects.find((p) => p.id === plan.projectId);

  const unfreeze = () => {
    const body = verdict ? { verdict } : {};
    void run(
      () => apiPost(`/api/plans/${encodeURIComponent(plan.id)}/unfreeze`, body),
      ['inbox', 'overview', `plan:${plan.id}`, `merge-preview:${plan.id}`],
    );
  };

  return (
    <div className="hb-card hb-pad hb-stack" data-testid="frozen-plan-card" style={{ gap: 10 }}>
      <div className="hb-spread">
        <div className="hb-wrap" style={{ gap: 8 }}>
          <span className="hb-badge tone-hot">
            <IconLock size={11} /> 安全冻结
          </span>
          <strong>{plan.title}</strong>
          <StateBadge state={plan.state} />
          <span className="small hb-dim">{project?.name ?? plan.projectId}</span>
        </div>
        <span className="small hb-dim hb-tabular">{fmtTime(plan.updatedAt)}</span>
      </div>

      <div className="hb-codeblock" data-testid="frozen-reason">
        {plan.frozenReason}
      </div>

      <div className="hb-wrap" style={{ gap: 8 }}>
        <select
          aria-label="安全冻结人工核查结论"
          data-testid="unfreeze-verdict-select"
          value={verdict}
          disabled={!canWrite || pending}
          onChange={(e) => setVerdict(e.target.value as '' | FreezeVerdict)}
        >
          {FREEZE_VERDICT_OPTIONS.map((opt) => (
            <option key={opt.value || 'none'} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="hb-btn hb-btn-danger"
          data-testid="unfreeze-plan-btn"
          disabled={!canWrite || pending}
          onClick={unfreeze}
        >
          <IconShieldCheck size={14} />
          {pending ? '解冻中…' : '确认核查并解冻'}
        </button>
        <button
          type="button"
          className="hb-btn hb-btn-outline"
          onClick={() => go({ view: 'plan', id: plan.id })}
        >
          打开计划核查 →
        </button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

function UnsandboxedConfirmModal(props: { project: OverviewProject | null; onClose: () => void }) {
  const { project, onClose } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const canWrite = useContext(CanWrite);
  const { run, pending, error, clearError } = useAction();
  const [confirmInput, setConfirmInput] = useState('');

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (project) {
      clearError();
      setConfirmInput('');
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project]);

  const trimmed = confirmInput.trim();
  const matched = Boolean(project && (trimmed === project.name || trimmed === project.id));

  const submit = async () => {
    if (!project || !matched) return;
    const key = projectTrustCacheKey(project.id);
    const res = await run(
      () => apiPost(`/api/projects/${encodeURIComponent(project.id)}/trust/unsandboxed`, {}),
      [key, 'overview', 'inbox'],
    );
    if (res !== undefined) onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="xkharbor-modal hb-modal"
      data-testid="trust-unsandboxed-confirm-modal"
      aria-label="确认开启无沙箱模式"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {project ? (
        <>
          <div className="hb-modal-head">
            <div className="hb-row" style={{ gap: 8, color: 'var(--hb-hot)' }}>
              <IconShieldAlert size={18} />
              <h2>开启项目级无沙箱模式</h2>
            </div>
            <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭确认弹窗" onClick={onClose}>
              <IconX size={16} />
            </button>
          </div>
          <form
            className="hb-modal-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="hb-modal-body hb-stack">
              <div className="hb-danger-box" role="alert">
                <div className="hb-danger-title">
                  <IconAlertTriangle size={15} />
                  <span>高风险操作：将为「{project.name}」（{project.id}）关闭外层 OS 进程沙箱</span>
                </div>
                <ul style={{ paddingLeft: 18, margin: 0 }} className="small">
                  <li>
                    <strong>30 天绝对租期 + 14 天活跃窗口</strong>：仅控制台浏览器 Cookie 批准计划或显式续期会刷新活跃窗口，CLI / 自动化不刷新；超期自动回落受控沙箱。
                  </li>
                  <li>
                    <strong>环境指纹绑定</strong>：仅写入本机 Daemon SQLite（不进业务仓库），严格绑定本机硬件指纹、仓库真实路径与脱敏 remote；指纹变化、新增本地发布 tag 或 CI/部署配置变更自动回落。
                  </li>
                  <li>
                    <strong>保留防线</strong>：保留 <code>HARD_DENY</code> 意图拦截、不可信外部输入整盘锁死 <code>guarded</code> 与运行后主仓异常变更安全冻结。
                  </li>
                  <li>
                    <strong>风险自担</strong>：无沙箱不承诺进程级硬隔离，不防刻意对抗代码修改同用户文件；仅限完全信任的本地实验项目。
                  </li>
                </ul>
              </div>

              <label className="hb-field">
                <span>
                  请输入项目名称 <code>{project.name}</code> 或项目 ID <code>{project.id}</code> 以确认开启：
                </span>
                <input
                  aria-label="输入项目名称或项目 ID 确认"
                  data-testid="trust-confirm-input"
                  value={confirmInput}
                  placeholder={project.name}
                  disabled={pending}
                  onChange={(e) => setConfirmInput(e.target.value)}
                />
              </label>

              {error ? <ErrorBox message={error} /> : null}
            </div>
            <div className="hb-modal-foot">
              <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={onClose}>
                取消
              </button>
              <button
                type="submit"
                className="hb-btn hb-btn-danger"
                data-testid="trust-confirm-submit"
                disabled={!canWrite || pending || !matched}
              >
                {pending ? '授权中…' : `确认开启无沙箱（${TRUST_LEASE_DAYS} 天）`}
              </button>
            </div>
          </form>
        </>
      ) : null}
    </dialog>
  );
}
