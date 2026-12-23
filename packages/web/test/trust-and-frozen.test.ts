/**
 * M1 前端纯逻辑单测：
 * - 收件箱含 plan_frozen 的排序（高危审批 → 安全冻结 → 问题/熔断 → 提议 → 计划审批 → 验收 → 其他）与去重；
 * - SSE 冻结/解冻/信任事件的缓存失效规则；
 * - 项目执行权限与无沙箱信任状态派生、剩余租期/临期判断、回落原因映射与后端未开启接口时的优雅降级。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ApiError } from '../src/lib/api.ts';
import { buildInbox, KIND_LABEL } from '../src/lib/inbox.ts';
import { invalidationsFor } from '../src/lib/invalidate.ts';
import {
  deriveProjectTrustView,
  deriveUnavailableTrustView,
  fetchProjectTrust,
  formatRemainingDuration,
  formatTrustReason,
  frozenPlansCountOf,
  isTrustEndpointUnavailableError,
  overviewSupportsTrustApi,
  resolveTrustFetchView,
  summarizeProjectsTrust,
  type ProjectTrustFetchResult,
} from '../src/lib/trust.ts';
import type { Entry } from '../src/lib/cache.ts';
import type { FrozenPlanInboxItem, Overview, ProjectTrustResponse } from '../src/lib/types.ts';

describe('收件箱排序（含安全冻结 plan_frozen）', () => {
  const plan = (id: string, state: string, at: string, frozenReason: string | null = null) =>
    ({ id, projectId: 'demo', state, title: id, updatedAt: at, frozenReason }) as any;
  const task = (id: string, state: string, at: string, reviewer = 'manager') =>
    ({ id, planId: 'p1', state, title: id, updatedAt: at, ctx: { reviewer } }) as any;
  const frozen = (planId: string, at: string, planState = 'EXECUTING'): FrozenPlanInboxItem => ({
    kind: 'plan_frozen',
    priority: 1,
    planId,
    projectId: 'demo',
    planTitle: `计划 ${planId}`,
    planState: planState as any,
    frozenReason: `主仓 .git/hooks/post-checkout 被异常修改（${planId}）`,
    title: `安全冻结：计划 ${planId}`,
    hint: '请核查后解冻',
    updatedAt: at,
  });

  it('plan_frozen 严格排在高危审批之后、问题/自动化熔断/提议/计划审批/验收之前，并对同 planId 去重', () => {
    assert.equal(KIND_LABEL.plan_frozen, '安全冻结');
    const items = buildInbox({
      plans: [
        plan('f1', 'PLAN_PENDING', '1', '异常变更'), // 已出现在 frozenPlans，必须去重不重复渲染普通计划审批卡
        plan('gate', 'PLAN_PENDING', '1'),
        plan('ask', 'AWAITING_BOSS', '2'),
        plan('ready', 'READY_FOR_BOSS', '1'),
      ],
      tasks: [
        task('ap1', 'APPROVAL_PENDING', '5'),
        task('q1', 'NEEDS_INPUT', '1'),
        task('fail', 'FAILED', '0'),
      ],
      proposals: [{ id: 'prop1', kind: 'project', createdAt: '1' } as any],
      automationsTripped: [{ id: 'a1', name: '日报', trippedAt: '0', consecutiveFailures: 3 }],
      frozenPlans: [frozen('f2', '4'), frozen('f1', '2', 'PLAN_PENDING')],
    });
    assert.deepEqual(
      items.map((i) => i.key),
      [
        'task:ap1',
        'plan_frozen:f1',
        'plan_frozen:f2',
        'automation:a1',
        'task:q1',
        'plan:ask',
        'proposal:prop1',
        'plan:gate',
        'plan:ready',
        'task:fail',
      ],
    );
    assert.equal(items.filter((i) => i.key === 'plan:f1').length, 0, '已冻结计划不应同时渲染普通 plan 卡');
  });

  it('旧调用方未传 frozenPlans 但 PlanRow 携带 frozenReason 时仍自动归类为 plan_frozen', () => {
    const items = buildInbox({
      plans: [plan('p-legacy', 'READY_FOR_BOSS', '2', '检测到 core.fsmonitor 篡改')],
      tasks: [],
      proposals: [],
    });
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind, 'plan_frozen');
    assert.equal(items[0]?.frozen?.frozenReason, '检测到 core.fsmonitor 篡改');
    assert.ok((items[0]?.frozen?.hint ?? '').length > 0);
  });
});

describe('SSE 缓存失效（安全冻结与信任事件）', () => {
  const ev = (type: string, entityType: string, entityId = 'e1', payload: unknown = {}) => ({ seq: 1, type, entityType, entityId, payload });

  it('plan.security_frozen 与 plan.security_unfrozen 刷新 plan / inbox / overview', () => {
    assert.deepEqual(invalidationsFor(ev('plan.security_frozen', 'plan', 'p1')).sort(), ['inbox', 'overview', 'plan:p1']);
    assert.deepEqual(invalidationsFor(ev('plan.security_unfrozen', 'plan', 'p1')).sort(), ['inbox', 'overview', 'plan:p1']);
  });

  it('trust.* 刷新对应项目信任缓存（无 projectId 时刷新全前缀）与 overview / inbox', () => {
    assert.deepEqual(
      invalidationsFor(ev('trust.granted', 'project', 'demo', { projectId: 'demo' })).sort(),
      ['inbox', 'overview', 'project-trust:demo', 'task-draft'],
    );
    assert.deepEqual(
      invalidationsFor(ev('trust.revoked', 'system', 'sys')).sort(),
      ['inbox', 'overview', 'project-trust', 'task-draft'],
    );
    assert.ok(invalidationsFor(ev('config.reloaded', 'system')).includes('project-trust'));
  });
});

describe('项目执行权限与无沙箱信任视图纯逻辑', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');

  it('formatRemainingDuration 准确格式化天/小时/分钟与到期边界', () => {
    assert.equal(formatRemainingDuration(0), '已到期');
    assert.equal(formatRemainingDuration(-5000), '已到期');
    assert.equal(formatRemainingDuration(30_000), '不足 1 分钟');
    assert.equal(formatRemainingDuration(45 * 60_000), '45 分钟');
    assert.equal(formatRemainingDuration(5 * 3600_000 + 20 * 60_000), '5 小时 20 分');
    assert.equal(formatRemainingDuration(13 * 86400_000 + 6 * 3600_000), '13 天 6 小时');
    assert.equal(formatRemainingDuration(2 * 86400_000), '2 天');
  });

  it('有效 unsandboxed 授权取绝对租期与 14 天不活跃窗口的较早者，并正确标出临期状态', () => {
    const res: ProjectTrustResponse = {
      projectId: 'lab',
      yamlMode: 'guarded',
      effectiveMode: 'unsandboxed',
      unsandboxedGrant: {
        projectId: 'lab',
        repoRealpath: '/Users/dev/lab',
        remoteOriginSafe: 'https://github.com/org/lab.git',
        mode: 'unsandboxed',
        grantedAt: '2026-12-01T12:00:00Z',
        expiresAt: '2026-12-31T12:00:00Z',
        lastUsedAt: '2026-12-04T12:00:00Z', // +14d = 2026-12-18T12:00:00Z（距 now 仅 2 天 → 临期！）
        revokedAt: null,
        revokeReason: null,
      },
      grantStatus: 'active',
      downgradedReason: null,
    };
    const view = deriveProjectTrustView(res, now);
    assert.equal(view.supported, true);
    assert.equal(view.isUnsandboxed, true);
    assert.equal(view.grantStatus, 'active');
    assert.equal(view.effectiveExpiresAt, '2026-12-18T12:00:00.000Z');
    assert.equal(view.remainingLabel, '2 天');
    assert.equal(view.expiringSoon, true);
    assert.equal(view.downgradedReasonText, null);
  });

  it('兼容 grantStatus 为 TrustGrantEvaluation 对象且自动映射自动回落中文原因', () => {
    const res: ProjectTrustResponse = {
      projectId: 'lab',
      yamlMode: 'auto_in_sandbox',
      effectiveMode: 'guarded',
      unsandboxedGrant: {
        projectId: 'lab',
        repoRealpath: '/Users/dev/lab',
        remoteOriginSafe: '',
        mode: 'unsandboxed',
        grantedAt: '2026-12-01T00:00:00Z',
        expiresAt: '2026-12-31T00:00:00Z',
        lastUsedAt: '2026-12-15T00:00:00Z',
        revokedAt: '2026-12-16T10:00:00Z',
        revokeReason: 'new_release_tag',
      },
      grantStatus: {
        valid: false,
        effectiveMode: 'guarded',
        reason: 'new_release_tag',
        detail: '检测到新标签 v1.2.0',
      },
      downgradedReason: 'new_release_tag',
    };
    const view = deriveProjectTrustView(res, now);
    assert.equal(view.isUnsandboxed, false);
    assert.equal(view.effectiveMode, 'guarded');
    assert.equal(view.grantStatus, 'revoked');
    assert.match(view.downgradedReasonText ?? '', /新的本地发布 tag/);
    assert.match(view.downgradedReasonText ?? '', /v1\.2\.0/);
    assert.equal(formatTrustReason('idle_expired'), '连续 14 天无控制台人工批准或续期，已自动回落受控沙箱');
  });

  it('精准区分后端未开启 /trust（404 http_404 / 405 / 501）与真实业务 404（not_found）或 500 错误', async () => {
    assert.equal(isTrustEndpointUnavailableError(new ApiError(404, 'http_404', '请求失败（HTTP 404）')), true);
    assert.equal(isTrustEndpointUnavailableError(new ApiError(405, 'http_405', 'Method Not Allowed')), true);
    assert.equal(isTrustEndpointUnavailableError(new ApiError(501, 'http_501', 'Not Implemented')), true);
    assert.equal(isTrustEndpointUnavailableError(new ApiError(404, 'not_found', 'Project x 不存在')), false);
    assert.equal(isTrustEndpointUnavailableError(new ApiError(500, 'internal_error', '炸了')), false);

    const origFetch = globalThis.fetch;
    try {
      // 模拟旧后端未注册路由（Hono 纯文本 404）→ 优雅降级不抛错
      globalThis.fetch = (async () => new Response('404 Not Found', { status: 404 })) as typeof fetch;
      const degraded = await fetchProjectTrust('demo', 'auto_in_sandbox');
      assert.equal(degraded.supported, false);
      const view = resolveTrustFetchView(degraded, now);
      assert.deepEqual(view, deriveUnavailableTrustView('demo', 'auto_in_sandbox'));
      assert.equal(view.effectiveMode, 'auto_in_sandbox');

      // 模拟真实业务项目不存在（JSON { error: 'not_found' }）→ 照常抛错让页面提示
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'not_found', message: 'Project nope 不存在' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
      await assert.rejects(() => fetchProjectTrust('nope'), /Project nope 不存在/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('overviewSupportsTrustApi 与 frozenPlansCountOf 兼容新旧后端 Overview 契约', () => {
    const legacyOverview = {
      projects: [{ id: 'p1', name: 'P1', kind: 'external', manager: 'chief', repo: '/r', activePlans: 0 }],
      plans: [{ id: 'pl1', frozenReason: 'hooks 变更' }, { id: 'pl2', frozenReason: null }],
    } as unknown as Overview;
    assert.equal(overviewSupportsTrustApi(legacyOverview), false);
    assert.equal(frozenPlansCountOf(legacyOverview), 1);

    const m1Overview = {
      ...legacyOverview,
      frozenPlansCount: 2,
      projects: [{ id: 'p1', name: 'P1', kind: 'external', manager: 'chief', repo: '/r', activePlans: 0, executionMode: 'guarded' }],
    } as unknown as Overview;
    assert.equal(overviewSupportsTrustApi(m1Overview), true);
    assert.equal(frozenPlansCountOf(m1Overview), 2);
  });

  it('summarizeProjectsTrust 在 /trust 报错时切为 unknown（杜绝假安全显示），无沙箱高危优先并保留未知清单', () => {
    const projects = [
      { id: 'a', name: '项目A' },
      { id: 'b', name: '项目B' },
    ];
    const okGuarded: Entry<ProjectTrustFetchResult> = {
      status: 'ok',
      refreshing: false,
      data: {
        supported: true,
        data: {
          projectId: 'a',
          yamlMode: 'guarded',
          effectiveMode: 'guarded',
          unsandboxedGrant: null,
          grantStatus: 'none',
          downgradedReason: null,
        },
      },
    };
    const okUnsandboxed: Entry<ProjectTrustFetchResult> = {
      status: 'ok',
      refreshing: false,
      data: {
        supported: true,
        data: {
          projectId: 'a',
          yamlMode: 'guarded',
          effectiveMode: 'unsandboxed',
          unsandboxedGrant: {
            projectId: 'a',
            repoRealpath: '/tmp/a',
            remoteOriginSafe: '',
            mode: 'unsandboxed',
            grantedAt: '2026-12-01T00:00:00Z',
            expiresAt: '2026-12-31T00:00:00Z',
            lastUsedAt: '2026-12-15T00:00:00Z',
            revokedAt: null,
            revokeReason: null,
          },
          grantStatus: 'active',
          downgradedReason: null,
        },
      },
    };
    const errEntry: Entry<ProjectTrustFetchResult> = { status: 'error', error: '信任服务 500' };
    const unsupportedEntry: Entry<ProjectTrustFetchResult> = {
      status: 'ok',
      refreshing: false,
      data: { supported: false, projectId: 'b', fallbackYamlMode: 'guarded' },
    };

    // 1. 全部安全（含接口未开启降级）→ sandboxed
    const safeSummary = summarizeProjectsTrust(projects, (id) => (id === 'a' ? okGuarded : unsupportedEntry), now);
    assert.equal(safeSummary.indicator, 'sandboxed');
    assert.equal(safeSummary.unknown.length, 0);

    // 2. 任一项目 /trust 报错 → 必须为 unknown，绝不假显示 sandboxed
    const errSummary = summarizeProjectsTrust(projects, (id) => (id === 'a' ? okGuarded : errEntry), now);
    assert.equal(errSummary.indicator, 'unknown');
    assert.equal(errSummary.unknown.length, 1);
    assert.equal(errSummary.unknown[0]?.projectId, 'b');
    assert.equal(errSummary.errors.get('b'), '信任服务 500');

    // 3. 同时存在无沙箱与查询报错 → 高危 unsandboxed 优先且仍保留 unknown 明细
    const mixedSummary = summarizeProjectsTrust(projects, (id) => (id === 'a' ? okUnsandboxed : errEntry), now);
    assert.equal(mixedSummary.indicator, 'unsandboxed');
    assert.equal(mixedSummary.unsandboxed.length, 1);
    assert.equal(mixedSummary.unknown.length, 1);
  });
});
