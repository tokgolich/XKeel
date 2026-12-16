/**
 * 项目执行权限与无沙箱信任治理纯逻辑（M1 AC-4 / design.md §3.4）。
 * - 解析 GET /api/projects/:id/trust 契约，计算剩余租期与临期告警；
 * - 识别后端尚未开启 /trust 接口时的 404/405/501 优雅降级（不误吞真实业务 404 或 5xx 错误）。
 */
import { ApiError, apiGet } from './api.ts';
import type { Entry } from './cache.ts';
import type { ExecutionMode, Overview, ProjectTrustGrant, ProjectTrustResponse, TrustGrantEvaluation, TrustGrantStatus } from './types.ts';

export const TRUST_LEASE_DAYS = 30;
export const TRUST_IDLE_DAYS = 14;
export const TRUST_EXPIRING_SOON_MS = 3 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

export const EXECUTION_MODE_LABEL: Readonly<Record<ExecutionMode, string>> = {
  guarded: '受控沙箱',
  auto_in_sandbox: '沙箱免打扰',
  unsandboxed: '无沙箱模式',
};

export const EXECUTION_MODE_DESC: Readonly<Record<ExecutionMode, string>> = {
  guarded: '默认档：OS 级硬沙箱隔离，高危与越界动作须经控制台人工审批。',
  auto_in_sandbox: 'OS 级硬沙箱仍在生效；仅全命中安全降噪项免审批，高危动作仍拦截。',
  unsandboxed: '已关闭外层 OS 沙箱：仅保留 HARD_DENY 意图拦截、30/14 天租期与运行后主仓篡改核对。',
};

export const TRUST_STATUS_LABEL: Readonly<Record<TrustGrantStatus, string>> = {
  none: '未开启',
  active: '生效中',
  revoked: '已撤销',
  expired: '已到期',
  invalid: '已自动回落',
};

export const TRUST_REASON_LABEL: Readonly<Record<string, string>> = {
  no_grant: '尚未签发无沙箱授权',
  revoked: '无沙箱授权已撤销',
  boss_revoked: '已由老板手动撤销无沙箱授权',
  machine_mismatch: '本机硬件指纹发生变化，已自动回落受控沙箱',
  repo_path_mismatch: '仓库真实路径发生变化，已自动回落受控沙箱',
  remote_changed: 'Git origin remote 发生变化，已自动回落受控沙箱',
  lease_expired: '30 天绝对租期已到期，已自动回落受控沙箱',
  idle_expired: '连续 14 天无控制台人工批准或续期，已自动回落受控沙箱',
  lease_insufficient_for_overnight: '无沙箱剩余租期不足以覆盖过夜截止时间',
  new_release_tag: '检测到新的本地发布 tag，已自动回落受控沙箱待复核',
  deploy_files_changed: '检测到 CI/CD 或部署配置变更，已自动回落受控沙箱待复核',
  untrusted_external_input: '计划含外部不可信输入，整盘锁定受控沙箱',
  exceeds_project_mode: '请求档位超出项目当前授权范围',
};

export interface ProjectTrustView {
  readonly projectId: string;
  readonly supported: boolean;
  readonly yamlMode: 'guarded' | 'auto_in_sandbox';
  readonly effectiveMode: ExecutionMode;
  readonly isUnsandboxed: boolean;
  readonly grantStatus: TrustGrantStatus;
  readonly grant: ProjectTrustGrant | null;
  readonly absoluteExpiresAt: string | null;
  readonly idleExpiresAt: string | null;
  readonly effectiveExpiresAt: string | null;
  readonly remainingMs: number | null;
  readonly remainingLabel: string | null;
  readonly expiringSoon: boolean;
  readonly downgradedReasonCode: string | null;
  readonly downgradedReasonText: string | null;
}

export type ProjectTrustFetchResult =
  | { readonly supported: true; readonly data: ProjectTrustResponse }
  | { readonly supported: false; readonly projectId: string; readonly fallbackYamlMode: 'guarded' | 'auto_in_sandbox' };

function isEvaluationObject(v: unknown): v is TrustGrantEvaluation {
  return typeof v === 'object' && v !== null && 'valid' in v;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeYamlMode(mode: unknown): 'guarded' | 'auto_in_sandbox' {
  return mode === 'auto_in_sandbox' ? 'auto_in_sandbox' : 'guarded';
}

function normalizeEffectiveMode(mode: unknown, fallback: 'guarded' | 'auto_in_sandbox'): ExecutionMode {
  if (mode === 'unsandboxed' || mode === 'auto_in_sandbox' || mode === 'guarded') return mode;
  return fallback;
}

function deriveGrantStatus(res: ProjectTrustResponse, evaluation: TrustGrantEvaluation | null, isUnsandboxed: boolean): TrustGrantStatus {
  if (typeof res.grantStatus === 'string') {
    if (res.grantStatus === 'none' || res.grantStatus === 'active' || res.grantStatus === 'revoked' || res.grantStatus === 'expired' || res.grantStatus === 'invalid') {
      return res.grantStatus;
    }
  }
  if (isUnsandboxed || evaluation?.valid) return 'active';
  if (!res.unsandboxedGrant) return 'none';
  if (res.unsandboxedGrant.revokedAt) return 'revoked';
  const reason = res.downgradedReason ?? evaluation?.reason ?? null;
  if (reason === 'lease_expired' || reason === 'idle_expired') return 'expired';
  if (reason === 'revoked') return 'revoked';
  return 'invalid';
}

/** 把剩余毫秒数格式化为紧凑中文时长 */
export function formatRemainingDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '已到期';
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return '不足 1 分钟';
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const mins = totalMinutes % 60;
    return mins > 0 ? `${totalHours} 小时 ${mins} 分` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

/** 将回落原因码或详情转换为人类可读中文说明 */
export function formatTrustReason(code: string | null | undefined, detail?: string | null): string | null {
  const cleanDetail = detail?.trim() || null;
  const cleanCode = code?.trim() || null;
  if (!cleanCode && !cleanDetail) return null;
  if (cleanCode && cleanCode in TRUST_REASON_LABEL) {
    const mapped = TRUST_REASON_LABEL[cleanCode]!;
    if (cleanDetail && cleanDetail !== cleanCode && cleanDetail !== mapped) {
      return `${mapped}（${cleanDetail}）`;
    }
    return mapped;
  }
  return cleanDetail ?? cleanCode;
}

/** 根据后端 GET /api/projects/:id/trust 响应计算稳定的前端视图模型（纯函数，可注入 now 测试） */
export function deriveProjectTrustView(res: ProjectTrustResponse, nowMs = Date.now()): ProjectTrustView {
  const yamlMode = normalizeYamlMode(res.yamlMode);
  const effectiveMode = normalizeEffectiveMode(res.effectiveMode, yamlMode);
  const evaluation = res.evaluation ?? (isEvaluationObject(res.grantStatus) ? res.grantStatus : null);
  const isUnsandboxed = effectiveMode === 'unsandboxed';
  const grant = res.unsandboxedGrant ?? null;
  const grantStatus = deriveGrantStatus(res, evaluation, isUnsandboxed);

  const absoluteExpiresAt = evaluation?.expiresAt ?? grant?.expiresAt ?? null;
  const lastUsedMs = parseIsoMs(grant?.lastUsedAt);
  const computedIdleIso = lastUsedMs !== null ? new Date(lastUsedMs + TRUST_IDLE_DAYS * DAY_MS).toISOString() : null;
  const idleExpiresAt = evaluation?.idleExpiresAt ?? computedIdleIso;

  let effectiveExpiresAt = res.effectiveExpiresAt ?? evaluation?.effectiveExpiresAt ?? null;
  if (!effectiveExpiresAt) {
    const absMs = parseIsoMs(absoluteExpiresAt);
    const idleMs = parseIsoMs(idleExpiresAt);
    if (absMs !== null && idleMs !== null) effectiveExpiresAt = new Date(Math.min(absMs, idleMs)).toISOString();
    else effectiveExpiresAt = absoluteExpiresAt ?? idleExpiresAt;
  }

  const effectiveExpiresMs = parseIsoMs(effectiveExpiresAt);
  const remainingMs = isUnsandboxed && effectiveExpiresMs !== null ? Math.max(0, effectiveExpiresMs - nowMs) : null;
  const remainingLabel = remainingMs !== null ? formatRemainingDuration(remainingMs) : null;
  const expiringSoon = isUnsandboxed && remainingMs !== null && remainingMs <= TRUST_EXPIRING_SOON_MS;

  const rawCode = res.downgradedReason ?? (evaluation && !evaluation.valid && evaluation.reason !== 'no_grant' ? evaluation.reason ?? null : null);
  const rawDetail = evaluation?.detail ?? (grant?.revokedAt ? grant.revokeReason : null);
  const downgradedReasonCode = !isUnsandboxed && rawCode && rawCode !== 'no_grant' ? rawCode : null;
  const downgradedReasonText = downgradedReasonCode ? formatTrustReason(downgradedReasonCode, rawDetail) : null;

  return {
    projectId: res.projectId,
    supported: true,
    yamlMode,
    effectiveMode,
    isUnsandboxed,
    grantStatus,
    grant,
    absoluteExpiresAt,
    idleExpiresAt,
    effectiveExpiresAt,
    remainingMs,
    remainingLabel,
    expiringSoon,
    downgradedReasonCode,
    downgradedReasonText,
  };
}

/** 后端暂未开启 /api/projects/:id/trust 时的优雅降级视图模型 */
export function deriveUnavailableTrustView(projectId: string, fallbackYamlMode: 'guarded' | 'auto_in_sandbox' = 'guarded'): ProjectTrustView {
  const yamlMode = normalizeYamlMode(fallbackYamlMode);
  return {
    projectId,
    supported: false,
    yamlMode,
    effectiveMode: yamlMode,
    isUnsandboxed: false,
    grantStatus: 'none',
    grant: null,
    absoluteExpiresAt: null,
    idleExpiresAt: null,
    effectiveExpiresAt: null,
    remainingMs: null,
    remainingLabel: null,
    expiringSoon: false,
    downgradedReasonCode: null,
    downgradedReasonText: null,
  };
}

/** 判断异常是否属于“后端暂未注册 /trust 接口”（区别于真实业务 Project 不存在 `not_found` 或 5xx 错误） */
export function isTrustEndpointUnavailableError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 405 || err.status === 501) return true;
  // Hono 未匹配路由时返回纯文本 404（ApiError.code 为 'http_404'）；业务不存在返回 JSON { error: 'not_found' }
  return err.status === 404 && err.code === 'http_404';
}

/** 检测当前 Daemon 是否已支持 M1 Trust / Frozen 能力（避免在旧后端首页盲发 404 请求） */
export function overviewSupportsTrustApi(overview: Overview): boolean {
  if (typeof overview.frozenPlansCount === 'number') return true;
  return overview.projects.some((p) => p.executionMode !== undefined);
}

/** 计算当前冻结计划数（优先使用服务端聚合字段，缺省从 plans[] 派生） */
export function frozenPlansCountOf(overview: Overview): number {
  if (typeof overview.frozenPlansCount === 'number') return overview.frozenPlansCount;
  return overview.plans.filter((p) => p.frozenReason !== null && p.frozenReason !== undefined).length;
}

/** 构造项目信任缓存 key */
export function projectTrustCacheKey(projectId: string): string {
  return `project-trust:${projectId}`;
}

/** 拉取项目信任状态：接口未开启时返回降级结果而不抛错，真实网络/服务端错误正常抛出 */
export async function fetchProjectTrust(projectId: string, fallbackYamlMode: 'guarded' | 'auto_in_sandbox' = 'guarded'): Promise<ProjectTrustFetchResult> {
  try {
    const data = await apiGet<ProjectTrustResponse>(`/api/projects/${encodeURIComponent(projectId)}/trust`);
    return { supported: true, data };
  } catch (err) {
    if (isTrustEndpointUnavailableError(err)) {
      return { supported: false, projectId, fallbackYamlMode };
    }
    throw err;
  }
}

/** 把拉取结果转为视图模型 */
export function resolveTrustFetchView(result: ProjectTrustFetchResult, nowMs = Date.now()): ProjectTrustView {
  return result.supported ? deriveProjectTrustView(result.data, nowMs) : deriveUnavailableTrustView(result.projectId, result.fallbackYamlMode);
}

export type TrustIndicatorTone = 'unsandboxed' | 'unknown' | 'sandboxed';

export interface ProjectsTrustSummary {
  readonly views: ReadonlyMap<string, ProjectTrustView>;
  readonly errors: ReadonlyMap<string, string>;
  readonly unsandboxed: readonly { readonly projectId: string; readonly projectName: string; readonly view: ProjectTrustView }[];
  readonly unknown: readonly { readonly projectId: string; readonly projectName: string; readonly error: string }[];
  readonly anyLoading: boolean;
  /** 顶部/底部指示器口径：无沙箱最高危优先 → 存在 /trust 报错为 unknown（防假安全显示）→ 其余为 sandboxed */
  readonly indicator: TrustIndicatorTone;
}

/** 聚合全部项目的信任缓存条目（纯函数，防止 /trust 报错时误显示绿色“零信任沙箱”） */
export function summarizeProjectsTrust(
  projects: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  getEntry: (projectId: string) => Entry<ProjectTrustFetchResult> | undefined,
  nowMs = Date.now(),
): ProjectsTrustSummary {
  const views = new Map<string, ProjectTrustView>();
  const errors = new Map<string, string>();
  const unsandboxed: Array<{ readonly projectId: string; readonly projectName: string; readonly view: ProjectTrustView }> = [];
  const unknown: Array<{ readonly projectId: string; readonly projectName: string; readonly error: string }> = [];
  let anyLoading = false;

  for (const p of projects) {
    const entry = getEntry(p.id);
    if (!entry) continue;
    if (entry.status === 'loading') {
      anyLoading = true;
      continue;
    }
    if (entry.status === 'error') {
      errors.set(p.id, entry.error);
      unknown.push({ projectId: p.id, projectName: p.name, error: entry.error });
    }
    if (entry.data !== undefined) {
      const view = resolveTrustFetchView(entry.data, nowMs);
      views.set(p.id, view);
      if (view.isUnsandboxed) unsandboxed.push({ projectId: p.id, projectName: p.name, view });
    }
  }

  const indicator: TrustIndicatorTone = unsandboxed.length > 0 ? 'unsandboxed' : unknown.length > 0 ? 'unknown' : 'sandboxed';
  return { views, errors, unsandboxed, unknown, anyLoading, indicator };
}
