/**
 * Harbor 过夜派发视图（T016 / AC-4 / AC-8）：
 * - 选择目标项目、任务标题与目标描述、执行员工/适配器、是否开启过夜防休眠开关与跳过 verify 探测选项；
 * - 点击「运行睡前就绪检查」调用真实 POST /api/projects/:id/readiness，如实呈现 blockers / warnings / checks；
 * - 确认派发支持两种真实路径：
 *   1) 主管拆解计划：POST /api/plans →（若选过夜）POST /api/plans/:id/overnight → POST /api/plans/:id/events (BOSS_REQUEST)；
 *   2) 单兵直派员工：POST /api/direct-dispatch（携带 overnight 配置）；
 * - 成功后跳转新计划详情；只读模式与断线状态禁用所有写操作。
 */
import '../../styles/harbor-flow.css';

import { useContext, useEffect, useMemo, useState } from 'react';

import { adapterLabel, isMcpAdapter } from '../../lib/adapters.ts';
import { apiPost } from '../../lib/api.ts';
import { getHostPlatform, sleepGuardName, type HostPlatform } from '../../lib/host.ts';
import type { Overview, PlanRow, ProjectReadinessRequest, ProjectReadinessResponse, TaskRow } from '../../lib/types.ts';
import { CanWrite, ErrorBox } from '../common.tsx';
import { go, useAction } from '../hooks.tsx';
import {
  IconAlertTriangle,
  IconCalendarClock,
  IconCheck,
  IconCircleAlert,
  IconFolder,
  IconMoon,
  IconPlus,
  IconRefresh,
  IconSend,
  IconShieldCheck,
  IconWorkflow,
} from '../Icons.tsx';
import { CoordinatorNotice, needsCoordinator } from './Coordinator.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';
import { UncommittedNotice } from '../UncommittedNotice.tsx';

type DispatchMode = 'plan' | 'direct';

const OVERNIGHT_HOURS_OPTIONS = [
  { hours: 6, label: '6 小时' },
  { hours: 12, label: '12 小时（推荐）' },
  { hours: 24, label: '24 小时' },
  { hours: 48, label: '48 小时（上限）' },
] as const;

function renderChecksSummary(
  checks: Readonly<Record<string, unknown>>,
  platform: HostPlatform | null,
): Array<{ key: string; label: string; value: string; tone: 'green' | 'gold' | 'hot' | 'dim' }> {
  const rows: Array<{ key: string; label: string; value: string; tone: 'green' | 'gold' | 'hot' | 'dim' }> = [];

  const repo = checks.repo as
    | { kind?: string; targetBranch?: string; valid?: boolean; targetBranchExists?: boolean; dirty?: boolean | null }
    | undefined;
  if (repo) {
    const repoOk = Boolean(repo.valid && repo.targetBranchExists);
    const dirtyNote = repo.dirty === true ? '存在未提交改动' : repo.dirty === false ? '工作区干净' : '改动状态未知';
    rows.push({
      key: 'repo',
      label: '仓库与目标分支',
      value: `${repo.kind === 'managed' ? '托管工作区' : '外部仓库'} · 分支 ${repo.targetBranch ?? '—'} · ${repoOk ? dirtyNote : '仓库或分支异常'}`,
      tone: !repoOk ? 'hot' : repo.dirty ? 'gold' : 'green',
    });
  }

  const sleepGuard = checks.sleepGuard as { active?: boolean; supported?: boolean; reason?: string | null } | undefined;
  const power = checks.power as { source?: string; batteryPercent?: number | null } | undefined;
  if (sleepGuard || power) {
    const powerText =
      power?.source === 'ac'
        ? '已接通外接电源'
        : power?.source === 'battery'
          ? `电池供电${power.batteryPercent != null ? `（${power.batteryPercent}%）` : ''}`
          : '电源状态未知';
    const guardName = sleepGuardName(platform);
    const sgText = sleepGuard?.active
      ? `${guardName}已运行`
      : sleepGuard?.supported
        ? `${guardName}可用`
        : (sleepGuard?.reason ?? `当前平台不支持${guardName}`);
    rows.push({
      key: 'power',
      label: '电源与防休眠',
      value: `${powerText} · ${sgText}`,
      tone: power?.source === 'battery' || sleepGuard?.supported === false ? 'gold' : 'green',
    });
  }

  const adapters = checks.adapters as
    | ReadonlyArray<{ adapter: string; online: boolean; loggedIn?: boolean; cooldownUntil?: string | null; detail?: string }>
    | undefined;
  if (Array.isArray(adapters) && adapters.length > 0) {
    const parts = adapters.map((a) => {
      if (!a.online) return `${a.adapter}：离线${a.detail ? `（${a.detail}）` : ''}`;
      if (a.loggedIn === false) return `${a.adapter}：未登录`;
      if (a.cooldownUntil) return `${a.adapter}：限流冷却中`;
      return `${a.adapter}：就绪`;
    });
    const anyBad = adapters.some((a) => !a.online || a.loggedIn === false);
    const anyCool = adapters.some((a) => Boolean(a.cooldownUntil));
    rows.push({
      key: 'adapters',
      label: '执行引擎探测',
      value: parts.join('；'),
      tone: anyBad ? 'hot' : anyCool ? 'gold' : 'green',
    });
  }

  if (typeof checks.osSandboxAvailable === 'boolean') {
    rows.push({
      key: 'osSandbox',
      label: 'OS 进程沙箱',
      value: checks.osSandboxAvailable ? '本机 OS 沙箱可用' : 'OS 沙箱不可用（或 XKEEL_AGENT_SANDBOX=off）',
      tone: checks.osSandboxAvailable ? 'green' : 'gold',
    });
  }

  const trustGrant = checks.trustGrant as
    | { enabled?: boolean; valid?: boolean; effectiveMode?: string; reason?: string; detail?: string; effectiveExpiresAt?: string }
    | undefined;
  if (trustGrant) {
    if (trustGrant.enabled === false) {
      rows.push({
        key: 'trustGrant',
        label: '无沙箱租期',
        value: '未启用无沙箱授权（按项目沙箱模式运行）',
        tone: 'dim',
      });
    } else if (trustGrant.valid) {
      rows.push({
        key: 'trustGrant',
        label: '无沙箱租期',
        value: `无沙箱授权有效${trustGrant.effectiveExpiresAt ? `（有效至 ${trustGrant.effectiveExpiresAt}）` : ''}`,
        tone: 'gold',
      });
    } else {
      rows.push({
        key: 'trustGrant',
        label: '无沙箱租期',
        value: trustGrant.detail ?? `无沙箱授权失效或租期不足（${trustGrant.reason ?? 'invalid'}）`,
        tone: trustGrant.reason === 'lease_insufficient_for_overnight' ? 'hot' : 'gold',
      });
    }
  }

  const verifyProbe = checks.verifyProbe as
    | {
        skipped?: boolean;
        reason?: string;
        sandboxMode?: string;
        ref?: string;
        command?: string;
        ok?: boolean;
        exitCode?: number | null;
        timedOut?: boolean;
        durationMs?: number;
        output?: string;
        error?: string;
      }
    | undefined;
  if (verifyProbe) {
    if (verifyProbe.skipped) {
      const reasonText =
        verifyProbe.reason === 'no_verify_cmd'
          ? '未配置 verify_cmd，跳过基线探测'
          : verifyProbe.reason === 'skip_requested'
            ? '已按选项跳过基线 verify_cmd 探活'
            : verifyProbe.reason === 'repo_or_branch_invalid'
              ? '因仓库或目标分支异常未执行基线探测'
              : `已跳过探测（${verifyProbe.reason ?? 'skipped'}）`;
      rows.push({
        key: 'verifyProbe',
        label: '基线验证探活',
        value: reasonText,
        tone: verifyProbe.reason === 'repo_or_branch_invalid' ? 'hot' : 'dim',
      });
    } else {
      const cmdPart = verifyProbe.command ? `命令：${verifyProbe.command}` : 'verify_cmd';
      const refPart = verifyProbe.ref ? ` · 分支 ${verifyProbe.ref}` : '';
      const durPart = typeof verifyProbe.durationMs === 'number' ? ` · ${(verifyProbe.durationMs / 1000).toFixed(1)}s` : '';
      const statusPart = verifyProbe.ok
        ? `探活通过（${verifyProbe.sandboxMode ?? 'guarded'} 沙箱）`
        : verifyProbe.error
          ? `探活异常：${verifyProbe.error}`
          : `探活失败（exit=${verifyProbe.exitCode ?? 'null'}${verifyProbe.timedOut ? '，超时' : ''}）`;
      const outSnippet =
        !verifyProbe.ok && verifyProbe.output && verifyProbe.output.trim()
          ? ` · 输出：${verifyProbe.output.trim().slice(0, 140)}`
          : '';
      rows.push({
        key: 'verifyProbe',
        label: '基线验证探活',
        value: `${statusPart} · ${cmdPart}${refPart}${durPart}${outSnippet}`,
        tone: verifyProbe.ok ? 'green' : 'hot',
      });
    }
  }

  if (typeof checks.frozenPlansCount === 'number' && checks.frozenPlansCount > 0) {
    rows.push({
      key: 'frozen',
      label: '安全冻结计划',
      value: `当前项目存在 ${checks.frozenPlansCount} 个安全冻结计划`,
      tone: 'hot',
    });
  }

  return rows;
}

export function NightDispatchView({ overview: o }: { overview: Overview }) {
  const shell = useOptionalHarborShell();
  const canWrite = useContext(CanWrite);
  const offline = shell?.offline ?? false;

  const [mode, setMode] = useState<DispatchMode>(() => (o.chief ? 'plan' : 'direct'));
  const [projectId, setProjectId] = useState<string>(() => o.projects[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [employeeId, setEmployeeId] = useState<string>(() => {
    const chiefId = o.chief?.id;
    const nonChief = o.employees.find((e) => e.id !== chiefId);
    return nonChief?.id ?? o.employees[0]?.id ?? '';
  });
  const [preferredAdapter, setPreferredAdapter] = useState<string>('');
  const [overnight, setOvernight] = useState(true);
  const [overnightHours, setOvernightHours] = useState(12);
  const [skipVerifyProbe, setSkipVerifyProbe] = useState(false);

  const [readiness, setReadiness] = useState<ProjectReadinessResponse | null>(null);
  const [readinessStale, setReadinessStale] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const readinessAction = useAction();
  const dispatchAction = useAction();

  // 项目列表变化时保证选中项有效
  useEffect(() => {
    if (!projectId && o.projects.length > 0) {
      setProjectId(o.projects[0]!.id);
    } else if (projectId && !o.projects.some((p) => p.id === projectId)) {
      setProjectId(o.projects[0]?.id ?? '');
    }
  }, [o.projects, projectId]);

  // 员工列表变化时保证直派员工有效
  useEffect(() => {
    if (!employeeId && o.employees.length > 0) {
      const nonChief = o.employees.find((e) => e.id !== o.chief?.id);
      setEmployeeId(nonChief?.id ?? o.employees[0]!.id);
    }
  }, [o.employees, o.chief, employeeId]);

  const selectedEmployee = useMemo(
    () => o.employees.find((e) => e.id === employeeId) ?? null,
    [o.employees, employeeId],
  );

  const cliAdapters = useMemo(() => {
    const keys = new Set<string>();
    for (const a of o.adapters) {
      if (!isMcpAdapter(a.type)) keys.add(a.type);
    }
    for (const e of o.employees) {
      if (!isMcpAdapter(e.adapter)) keys.add(e.adapter);
    }
    return [...keys].sort();
  }, [o.adapters, o.employees]);

  // 参数变动后提示重新运行睡前预检
  useEffect(() => {
    if (readiness) setReadinessStale(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, mode, employeeId, preferredAdapter, overnight, skipVerifyProbe]);

  const effectiveAdapter = mode === 'direct' ? selectedEmployee?.adapter : (preferredAdapter || undefined);

  const runReadinessCheck = async () => {
    if (!projectId || !canWrite || offline || readinessAction.pending) return;
    setValidationError(null);
    const body: ProjectReadinessRequest = {
      ...(effectiveAdapter ? { adapter: effectiveAdapter } : {}),
      overnight,
      skipVerifyProbe,
    };
    const res = await readinessAction.run(
      () => apiPost<ProjectReadinessResponse>(`/api/projects/${encodeURIComponent(projectId)}/readiness`, body),
      [],
    );
    if (res) {
      setReadiness(res);
      setReadinessStale(false);
    }
  };

  const handleDispatch = async () => {
    if (!canWrite || offline || dispatchAction.pending) return;
    setValidationError(null);
    const cleanTitle = title.trim();
    const cleanGoal = goal.trim();
    if (!projectId) {
      setValidationError('请先选择一个目标项目。');
      return;
    }
    if (!cleanTitle) {
      setValidationError('请填写任务标题。');
      return;
    }
    if (!cleanGoal) {
      setValidationError('请填写任务目标与验收条件。');
      return;
    }
    if (mode === 'direct' && !employeeId) {
      setValidationError('直接派活模式需要选择一个执行 Bot。');
      return;
    }
    if (readiness && !readinessStale && readiness.blockers.length > 0) {
      setValidationError('睡前就绪检查存在阻断项，请先修复阻断问题后再派发。');
      return;
    }

    const maxOvernightMs = overnightHours * 3600_000;

    if (mode === 'direct') {
      const res = await dispatchAction.run(
        () =>
          apiPost<{ plan: PlanRow; task: TaskRow }>('/api/direct-dispatch', {
            projectId,
            title: cleanTitle,
            brief: cleanGoal,
            employeeId,
            overnight: overnight ? { enabled: true, maxOvernightMs } : { enabled: false },
          }),
        ['overview', 'inbox', 'plans', 'events-recent'],
      );
      if (res?.plan) {
        go({ view: 'plan', id: res.plan.id });
      }
      return;
    }

    // 主管拆解计划路径：POST /api/plans ->（若过夜）POST /api/plans/:id/overnight -> POST /api/plans/:id/events (BOSS_REQUEST)
    const createdPlan = await dispatchAction.run(async () => {
      const { plan } = await apiPost<{ plan: PlanRow }>('/api/plans', {
        projectId,
        title: cleanTitle,
        goal: cleanGoal,
      });
      if (overnight) {
        await apiPost<{ plan: PlanRow }>(`/api/plans/${encodeURIComponent(plan.id)}/overnight`, {
          enabled: true,
          maxOvernightMs,
        });
      }
      await apiPost<{ plan: PlanRow }>(`/api/plans/${encodeURIComponent(plan.id)}/events`, {
        type: 'BOSS_REQUEST',
      });
      return plan;
    }, ['overview', 'inbox', 'plans', 'events-recent']);

    if (createdPlan) {
      go({ view: 'plan', id: createdPlan.id });
    }
  };

  const hostPlatform = getHostPlatform();
  const blocked = mode === 'plan' && needsCoordinator(o, projectId);
  const hasFreshBlocker = Boolean(readiness && !readinessStale && readiness.blockers.length > 0);
  const checkRows = useMemo(() => (readiness ? renderChecksSummary(readiness.checks, hostPlatform) : []), [readiness, hostPlatform]);

  return (
    <div className="hb-night" data-testid="harbor-night-view">
      {/* 页头 */}
      <div className="hb-title hb-spread">
        <div>
          <h1>过夜派发</h1>
          <p>派发前可执行项目级真实就绪预检（仓库、电源防休眠、引擎登录与 verify 命令探测），确认后直接落库调度。</p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'schedule' })}>
            <IconCalendarClock size={14} />
            运行调度
          </button>
          {projectId ? (
            <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'trust', id: projectId })}>
              <IconShieldCheck size={14} />
              执行权限
            </button>
          ) : null}
        </div>
      </div>

      {!canWrite ? (
        <div className="hb-info" style={{ marginBottom: 14 }}>
          当前为只读或离线状态，就绪检查与任务派发均已锁定。
        </div>
      ) : null}

      {o.projects.length === 0 ? (
        <div className="hb-card hb-empty" data-testid="night-no-projects">
          <IconFolder size={26} />
          <h3>还没有可用项目</h3>
          <p>请先关联本地 Git 仓库或创建托管工作区，然后再发起过夜派发。</p>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            style={{ marginTop: 12 }}
            disabled={!canWrite || offline}
            onClick={() => (shell ? shell.openCreate('project') : go({ view: 'projects' }))}
          >
            <IconPlus size={14} />
            新建项目
          </button>
        </div>
      ) : (
        <div className="hb-stack">
          {/* 派发配置主表单 */}
          <section className="hb-card hb-pad">
            <div className="hb-stack">
              <div className="hb-tabs" style={{ margin: 0 }} role="tablist" aria-label="派发方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'plan'}
                  className={`hb-btn ${mode === 'plan' ? 'is-chosen' : ''}`}
                  data-testid="night-mode-plan"
                  onClick={() => setMode('plan')}
                >
                  <IconWorkflow size={14} />
                  协调 Agent 拆解计划
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'direct'}
                  className={`hb-btn ${mode === 'direct' ? 'is-chosen' : ''}`}
                  data-testid="night-mode-direct"
                  onClick={() => setMode('direct')}
                >
                  <IconSend size={14} />
                  直接派给一个 Bot
                </button>
              </div>

              <div className="hb-night-form-grid">
                <label className="hb-field">
                  <span>目标项目</span>
                  <select
                    aria-label="目标项目"
                    data-testid="night-project-select"
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                  >
                    {o.projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}（{p.kind === 'managed' ? '托管' : '外部'} · {p.targetBranch ?? 'main'}）
                      </option>
                    ))}
                  </select>
                </label>

                {mode === 'direct' ? (
                  <label className="hb-field">
                    <span>执行 Bot</span>
                    <select
                      aria-label="执行 Bot"
                      data-testid="night-employee-select"
                      value={employeeId}
                      onChange={(e) => setEmployeeId(e.target.value)}
                    >
                      {o.employees.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.name}（{e.roleName} · {adapterLabel(e.adapter)}）
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label className="hb-field">
                    <span>预检目标引擎（可选）</span>
                    <select
                      aria-label="预检目标引擎"
                      data-testid="night-adapter-select"
                      value={preferredAdapter}
                      onChange={(e) => setPreferredAdapter(e.target.value)}
                    >
                      <option value="">自动检测全部在岗引擎</option>
                      {cliAdapters.map((key) => (
                        <option key={key} value={key}>
                          {adapterLabel(key)}（{key}）
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <label className="hb-field">
                <span>任务标题</span>
                <input
                  type="text"
                  data-testid="night-title-input"
                  placeholder="例如：补齐登录模块键盘导航与回归测试"
                  maxLength={200}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>

              <label className="hb-field">
                <span>目标描述与验收标准</span>
                <textarea
                  rows={4}
                  data-testid="night-goal-input"
                  placeholder="描述希望交付的结果、边界限制与验证方式；过夜执行期间将按此推进并记录实测证据…"
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                />
              </label>
            </div>
          </section>

          {/* 过夜与验证选项 */}
          <section className="hb-card">
            <div className="hb-rule">
              <div className="hb-fill">
                <strong>开启过夜防休眠与续航</strong>
                <small>
                  {hostPlatform
                    ? `启用后将自动拉起 ${sleepGuardName(hostPlatform)} 防止系统休眠，并允许限流冷却与意外中断在截止时间前自动续跑。`
                    : '启用后将自动拉起系统防休眠守护（macOS caffeinate / Linux systemd-inhibit / Windows 电源防休眠），并允许限流冷却与意外中断在截止时间前自动续跑。'}
                </small>
              </div>
              <div className="hb-row" style={{ gap: 10 }}>
                {overnight ? (
                  <select
                    aria-label="过夜续航时长上限"
                    value={overnightHours}
                    onChange={(e) => setOvernightHours(Number(e.target.value))}
                  >
                    {OVERNIGHT_HOURS_OPTIONS.map((opt) => (
                      <option key={opt.hours} value={opt.hours}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ) : null}
                <button
                  type="button"
                  role="switch"
                  aria-checked={overnight}
                  aria-label="开启过夜防休眠与续航"
                  data-testid="night-overnight-switch"
                  className={`hb-btn hb-switch ${overnight ? 'is-on' : ''}`}
                  onClick={() => setOvernight((v) => !v)}
                >
                  <span />
                </button>
              </div>
            </div>

            <div className="hb-rule">
              <div className="hb-fill">
                <strong>跳过 verify 命令探测</strong>
                <small>
                  若项目的 verify_cmd 执行较慢或需特殊网络条件，可在睡前预检时跳过探活（不会跳过任务交付时的基线验证）。
                </small>
              </div>
              <label className="hb-row" style={{ gap: 6, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  data-testid="night-skip-verify-checkbox"
                  checked={skipVerifyProbe}
                  onChange={(e) => setSkipVerifyProbe(e.target.checked)}
                />
                <span>跳过探测</span>
              </label>
            </div>
          </section>

          {/* 睡前就绪检查结果区 */}
          <section className="hb-card hb-pad" data-testid="night-readiness-panel">
            <div className="hb-spread" style={{ marginBottom: 12 }}>
              <div>
                <h2>睡前就绪检查</h2>
                <small className="hb-fine">
                  不创建计划即可检测仓库状态、目标分支、防休眠守护、引擎登录与验证命令。
                </small>
              </div>
              <button
                type="button"
                className="hb-btn hb-btn-outline"
                data-testid="night-readiness-btn"
                disabled={!canWrite || offline || !projectId || readinessAction.pending}
                onClick={() => void runReadinessCheck()}
              >
                <IconRefresh size={14} className={readinessAction.pending ? 'hb-spin' : ''} />
                {readinessAction.pending ? '检查中…' : '运行睡前就绪检查'}
              </button>
            </div>

            {readinessAction.error ? <ErrorBox message={`就绪检查失败：${readinessAction.error}`} /> : null}

            {!readiness ? (
              <div className="hb-info">
                点击「运行睡前就绪检查」验证目标项目与引擎状态；也可以在确认环境就绪后直接发起派发。
              </div>
            ) : (
              <div className="hb-stack" style={{ gap: 10 }}>
                <div className="hb-wrap" style={{ gap: 8 }}>
                  <span className={`hb-pill ${readiness.ok ? '' : 'tone-hot'}`} data-testid="night-readiness-status">
                    {readiness.ok ? <IconCheck size={13} /> : <IconCircleAlert size={13} />}
                    {readiness.ok ? '就绪检查通过' : `发现 ${readiness.blockers.length} 项阻断问题`}
                  </span>
                  {readiness.warnings.length > 0 ? (
                    <span className="hb-pill tone-gold">{readiness.warnings.length} 项提醒</span>
                  ) : null}
                  {readinessStale ? (
                    <span className="hb-badge tone-dim">参数已修改，建议重新检查</span>
                  ) : null}
                </div>

                {readiness.blockers.map((b, idx) => (
                  <div key={`${b.code}-${idx}`} className="hb-readiness-item is-blocker" role="alert" data-testid={`readiness-blocker-${b.code}`}>
                    <IconCircleAlert size={16} />
                    <div>
                      <strong>{b.message}</strong>
                      {b.hint ? <div style={{ marginTop: 2, opacity: 0.9 }}>{b.hint}</div> : null}
                    </div>
                  </div>
                ))}

                {readiness.warnings.map((w, idx) => (
                  <div key={`${w.code}-${idx}`} className="hb-readiness-item is-warning" data-testid={`readiness-warning-${w.code}`}>
                    <IconAlertTriangle size={16} />
                    <div>
                      <strong>{w.message}</strong>
                      {w.hint ? <div style={{ marginTop: 2, opacity: 0.9 }}>{w.hint}</div> : null}
                    </div>
                  </div>
                ))}

                {checkRows.length > 0 ? (
                  <div className="hb-card">
                    {checkRows.map((row) => (
                      <div key={row.key} className="hb-rule">
                        <div className="hb-fill">
                          <strong>{row.label}</strong>
                          <small>{row.value}</small>
                        </div>
                        <span className={`hb-badge tone-${row.tone}`}>
                          {row.tone === 'green' ? '正常' : row.tone === 'gold' ? '提醒' : row.tone === 'hot' ? '异常' : '已跳过'}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
          </section>

          {blocked ? <CoordinatorNotice /> : null}
          <UncommittedNotice projectId={projectId} />
          {validationError ? <ErrorBox message={validationError} /> : null}
          {dispatchAction.error ? <ErrorBox message={`派发失败：${dispatchAction.error}`} /> : null}

          {/* 确认派发按钮栏 */}
          <div className="hb-spread">
            <small className="hb-fine">
              {mode === 'plan'
                ? '提交后将创建计划、写入过夜设置并立即交由协调 Agent 拆解。'
                : `提交后将直接派发给「${selectedEmployee?.name ?? '所选 Bot'}」在独立 Worktree 执行。`}
            </small>
            <button
              type="button"
              className="hb-btn hb-btn-primary"
              data-testid="night-dispatch-submit"
              disabled={!canWrite || offline || dispatchAction.pending || hasFreshBlocker || blocked}
              onClick={() => void handleDispatch()}
            >
              <IconMoon size={15} />
              {dispatchAction.pending
                ? '派发中…'
                : overnight
                  ? '确认发起过夜派发'
                  : mode === 'plan'
                    ? '创建并交由协调 Agent 拆解'
                    : '确认直派任务'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
