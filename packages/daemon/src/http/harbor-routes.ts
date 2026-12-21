/**
 * Harbor 控制台轻量支撑 API（T014 / design.md §3.1）：
 * - 只读观测、时间线回放、合并预览（排除已取消任务）、知识库全文、交付中心聚合、项目级就绪预检、严格脱敏诊断；
 * - 老板配置写入（`PATCH /api/company`、`PATCH /api/projects/:id`、`POST /api/projects`），严格 `need('boss')`，
 *   绝不向 `cli.sock` 或 `daemon.token` 开放，显式禁止经 YAML 开启 `unsandboxed`，写入前先整套校验再提交公司 Git 并热重载。
 */
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import type { Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';

import { AGENT_CREDENTIAL_PATHS, PROTECTED_HOME_DIRS, TASK_TERMINAL_STATES } from '@xkeel/core';

import { evidenceSuspicions } from '../company/evidence.ts';
import { loadKnowledge } from '../company/knowledge.ts';
import {
  canonicalizeSecurityPath,
  CompanySchema,
  ConfigError,
  permissionsOf,
  ProjectSchema,
  type CompanyConfig,
  type ProjectConfig,
} from '../config/company-config.ts';
import { createManagedWorkspace, toYaml, writeCompanyFiles } from '../config/company-repo.ts';
import { BACKUP_FILE } from '../db/migrations.ts';
import {
  MAX_DELIVERABLES_LIMIT,
  MAX_PLAN_TIMELINE_EVENTS,
  MAX_RECENT_EVENTS_LIMIT,
  type DeliverableStatusFilter,
  type DiffFile,
  type PlanRow,
  type TaskRow,
} from '../db/store.ts';
import { NotFoundError } from '../domain/workflow.ts';
import type { StoredEvent } from '../events/bus.ts';
import type { AuditStatusSnapshot, EffectiveAudit } from '../runtime/audit.ts';
import { runSafeGit } from '../runtime/git-ops.ts';
import { CommandInvalidError, extractVerifyOk, type PlanMergePreview, type ProjectReadinessReport } from '../runtime/orchestrator.ts';
import { REDACTED } from '../runtime/raw-log.ts';
import type { SleepGuardStatus } from '../runtime/sleep-guard.ts';
import { XKEEL_VERSION } from '../version.ts';
import type { AppDeps, AppEnv, RequiredAuth } from './app.ts';

export interface OverviewSleepGuard {
  readonly active: boolean;
  readonly supported: boolean;
  readonly reason: string | null;
}

export interface RecentEventsResponse {
  readonly events: readonly StoredEvent[];
  readonly hasMore: boolean;
  readonly nextBeforeSeq: number | null;
}

export interface PlanTimelineResponse {
  readonly plan: PlanRow;
  readonly tasks: readonly TaskRow[];
  readonly events: readonly StoredEvent[];
  readonly sleepGuardActive: boolean;
  readonly truncated: boolean;
}

export interface KnowledgeEntryView {
  readonly id: string;
  readonly title: string;
  readonly scope: 'company' | 'project';
  readonly projectId: string | null;
  readonly date: string | null;
  readonly path: string;
  readonly content: string;
}

export interface KnowledgeListResponse {
  readonly entries: readonly KnowledgeEntryView[];
}

export type DeliverableStatus = 'reviewing' | 'rework' | 'completed' | 'conflict' | 'other';

export interface DeliverableItem {
  readonly id: string;
  readonly planId: string;
  readonly planTitle: string;
  readonly planState: PlanRow['state'];
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly state: TaskRow['state'];
  readonly status: DeliverableStatus;
  readonly employeeId: string | null;
  readonly employeeName: string | null;
  readonly adapter: string | null;
  readonly reviewer: 'manager' | 'boss';
  readonly reworkCount: number;
  readonly diffStat: string | null;
  readonly diffFiles: readonly DiffFile[] | null;
  readonly diffFilesCount: number;
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly verifyOk: boolean | null;
  readonly suspicionsCount: number;
  readonly sandboxDenialsCount: number;
  readonly updatedAt: string;
}

export interface DeliverablesResponse {
  readonly deliverables: readonly DeliverableItem[];
}

export interface DiagnosticsBackupEntry {
  readonly name: string;
  readonly sizeBytes: number;
  readonly modifiedAt: string;
}

export interface DiagnosticsResponse {
  readonly version: string;
  readonly gitSha: string | null;
  readonly dataDirName: string;
  readonly companyDirName: string;
  readonly port: number;
  readonly auditStatus: AuditStatusSnapshot;
  readonly sleepGuard: OverviewSleepGuard;
  readonly backups: readonly DiagnosticsBackupEntry[];
  readonly adapters: ReadonlyArray<{ readonly type: string; readonly online: boolean; readonly consecutiveFailures: number }>;
}

export interface PatchCompanyResponse {
  readonly company: CompanyConfig;
  readonly auditStatus: AuditStatusSnapshot;
}

export interface PatchProjectResponse {
  readonly project: ProjectConfig;
  readonly auditStatus: AuditStatusSnapshot;
  readonly effectiveAudit: EffectiveAudit;
}

export interface CreateProjectResponse {
  readonly project: ProjectConfig;
}

export type { PlanMergePreview, ProjectReadinessReport };

/** 将底层 SleepGuardStatus 转换为脱敏对外视图（不含进程 PID） */
export function toOverviewSleepGuard(status: SleepGuardStatus): OverviewSleepGuard {
  return {
    active: status.active,
    supported: status.supported,
    reason: status.warning ?? null,
  };
}

const IdParam = z.uuid();
const ProjectIdParam = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, '项目 ID 只允许小写字母、数字与连字符');
const AdapterKeyParam = z.string().regex(/^[a-z0-9][a-z0-9-]{0,49}$/, '引擎标识不合法');
const KnowledgeScopeParam = z.enum(['all', 'company', 'project']);
const DeliverableStatusParam = z.enum(['all', 'reviewing', 'rework', 'completed', 'conflict']);

const ProjectReadinessBody = z
  .object({
    adapter: AdapterKeyParam.optional(),
    overnight: z.boolean().optional(),
    skipVerifyProbe: z.boolean().optional(),
  })
  .strict();

const PatchCompanyBody = z
  .object({
    name: z.string().trim().min(1, '公司名称不能为空').max(100).optional(),
    mission: z.string().trim().max(500).nullable().optional(),
    autonomy: z.object({ approvePlans: z.boolean().optional() }).strict().optional(),
    concurrency: z
      .object({
        global: z.number().int().min(1).max(32).optional(),
        perAdapterDefault: z.number().int().min(1).max(16).optional(),
        perAdapter: z.record(AdapterKeyParam, z.number().int().min(1).max(16)).optional(),
      })
      .strict()
      .optional(),
    automations: z.object({ enabled: z.boolean().optional() }).strict().optional(),
    audit: z
      .object({
        level: z.enum(['off', 'metrics', 'full']).optional(),
        rawLogRetentionDays: z.number().int().min(1).max(365).optional(),
        eventsRetentionDays: z.number().int().min(1).max(3650).nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const RestrictedExecutionMode = z.enum(['guarded', 'auto_in_sandbox'], {
  message: '只允许 guarded 或 auto_in_sandbox（unsandboxed 仅支持在控制台执行权限页授权）',
});

const PatchProjectBody = z
  .object({
    name: z.string().trim().min(1, '项目名称不能为空').max(100).optional(),
    executionMode: RestrictedExecutionMode.optional(),
    auditLevel: z.enum(['off', 'metrics', 'full']).nullable().optional(),
    verifyCmd: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

const CreateProjectBody = z
  .object({
    id: ProjectIdParam,
    name: z.string().trim().min(1, '项目名称不能为空').max(100),
    kind: z.enum(['external', 'managed']),
    repo: z.string().trim().min(1).max(1024).optional(),
    targetBranch: z.string().trim().min(1).max(200).optional(),
    manager: ProjectIdParam.optional(),
    executionMode: RestrictedExecutionMode.optional(),
    verifyCmd: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();

const EVENT_SECRET_KEY = /^(authorization|proxy-authorization|bearer|token|access_token|refresh_token|id_token|api_key|apikey|x-api-key|password|secret|cookie|set-cookie|http_headers|headers|env|readKey|externalMcpToken|loginNonce)$/i;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const COOKIE_SID_RE = /(xkeel_sid=)[A-Za-z0-9._~+/=-]+/gi;
const EVENT_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\\n|[\s\S])*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![0-9A-Z])/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g,
];

function sanitizeString(value: string, runtimeSecrets: readonly string[]): string {
  let out = value;
  for (const s of runtimeSecrets) {
    if (s.length >= 8) out = out.split(s).join(REDACTED);
  }
  out = out.replace(BEARER_RE, `$1${REDACTED}`);
  out = out.replace(COOKIE_SID_RE, `$1${REDACTED}`);
  for (const re of EVENT_SECRET_PATTERNS) out = out.replace(re, REDACTED);
  return out;
}

/** 递归脱敏事件 payload，防止历史事件意外暴露凭据、Cookie 或 API Key */
export function sanitizeEventPayload(value: unknown, runtimeSecrets: readonly string[] = []): unknown {
  if (typeof value === 'string') return sanitizeString(value, runtimeSecrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeEventPayload(item, runtimeSecrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = EVENT_SECRET_KEY.test(k) ? REDACTED : sanitizeEventPayload(v, runtimeSecrets);
    }
    return out;
  }
  return value;
}

function sanitizeEvent(e: StoredEvent, runtimeSecrets: readonly string[]): StoredEvent {
  return { ...e, payload: sanitizeEventPayload(e.payload, runtimeSecrets) };
}

function foldCase(p: string): string {
  return process.platform === 'darwin' ? p.toLowerCase() : p;
}

function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(foldCase(parent), foldCase(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function securityPathsOverlap(a: string, b: string): boolean {
  return isPathInside(a, b) || isPathInside(b, a);
}

function isSafeBranchName(branch: string): boolean {
  if (!branch || branch.length > 200) return false;
  if (/[\x00-\x20\x7f~^:?*[\]\\]/.test(branch)) return false;
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.') || branch.endsWith('.lock')) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;
  return true;
}

async function detectDefaultBranch(repoRoot: string): Promise<string> {
  try {
    const r = await runSafeGit(['symbolic-ref', '--short', 'HEAD'], { cwd: repoRoot });
    const branch = r.stdout.trim();
    if (branch && isSafeBranchName(branch)) return branch;
  } catch {
    // detached HEAD
  }
  for (const candidate of ['main', 'master']) {
    try {
      await runSafeGit(['rev-parse', '--verify', `refs/heads/${candidate}`], { cwd: repoRoot });
      return candidate;
    } catch {
      // 尝试下一个默认分支
    }
  }
  return 'main';
}

function classifyDeliverableStatus(task: TaskRow): DeliverableStatus {
  if (task.state === 'REVIEWING') return 'reviewing';
  if (task.state === 'COMPLETED') return 'completed';
  if (task.state === 'MERGE_CONFLICT') return 'conflict';
  if (!TASK_TERMINAL_STATES.includes(task.state) && (task.state === 'STALE' || task.ctx.reworkCount > 0)) return 'rework';
  return 'other';
}

function listSanitizedBackups(dataDir?: string): DiagnosticsBackupEntry[] {
  if (!dataDir) return [];
  const dir = path.join(dataDir, 'backups');
  if (!existsSync(dir)) return [];
  const out: DiagnosticsBackupEntry[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  for (const name of names) {
    if (!BACKUP_FILE.test(name)) continue;
    try {
      const st = lstatSync(path.join(dir, name));
      if (st.isSymbolicLink() || !st.isFile()) continue;
      out.push({ name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() });
    } catch {
      // 忽略并发清理中已消失的备份文件
    }
  }
  return out.sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : a.modifiedAt > b.modifiedAt ? -1 : a.name.localeCompare(b.name)));
}

function projectToYamlObject(project: ProjectConfig, overrides: {
  readonly name?: string;
  readonly executionMode?: 'guarded' | 'auto_in_sandbox';
  readonly auditLevel?: 'off' | 'metrics' | 'full' | null;
  readonly verifyCmd?: string | null;
} = {}): Record<string, unknown> {
  const nextName = overrides.name ?? project.name;
  const nextMode = overrides.executionMode ?? project.executionMode;
  const nextAuditLevel = overrides.auditLevel === undefined ? project.auditLevel : (overrides.auditLevel ?? undefined);
  const nextVerifyCmd = overrides.verifyCmd === undefined ? project.verify_cmd : (overrides.verifyCmd?.trim() || undefined);

  const worktreeObj: Record<string, unknown> = {};
  if (project.worktree.setup) worktreeObj.setup = project.worktree.setup;
  if (project.worktree.copy.length > 0) worktreeObj.copy = [...project.worktree.copy];

  const sandboxObj: Record<string, unknown> = {};
  if (project.sandbox.extraRead.length > 0) sandboxObj.extraRead = [...project.sandbox.extraRead];
  if (project.sandbox.extraWrite.length > 0) sandboxObj.extraWrite = [...project.sandbox.extraWrite];

  return {
    id: project.id,
    name: nextName,
    repo: project.repo,
    targetBranch: project.targetBranch,
    manager: project.manager,
    kind: project.kind,
    executionMode: nextMode,
    ...(nextAuditLevel ? { auditLevel: nextAuditLevel } : {}),
    ...(nextVerifyCmd ? { verify_cmd: nextVerifyCmd } : {}),
    ...(Object.keys(worktreeObj).length > 0 ? { worktree: worktreeObj } : {}),
    ...(Object.keys(sandboxObj).length > 0 ? { sandbox: sandboxObj } : {}),
  };
}

function companyToYamlObject(company: CompanyConfig): Record<string, unknown> {
  const auditObj: Record<string, unknown> = {
    level: company.audit.level,
    rawLogRetentionDays: company.audit.rawLogRetentionDays,
    ...(company.audit.eventsRetentionDays !== undefined ? { eventsRetentionDays: company.audit.eventsRetentionDays } : {}),
  };
  return {
    name: company.name,
    ...(company.mission ? { mission: company.mission } : {}),
    ...(company.chief ? { chief: company.chief } : {}),
    autonomy: { approvePlans: company.autonomy.approvePlans },
    concurrency: {
      global: company.concurrency.global,
      perAdapterDefault: company.concurrency.perAdapterDefault,
      perAdapter: { ...company.concurrency.perAdapter },
    },
    automations: { enabled: company.automations.enabled },
    audit: auditObj,
  };
}

export function mountHarborRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  need: (level: RequiredAuth) => MiddlewareHandler<AppEnv>,
): void {
  const companyWriteOpts = deps.dataDir ? { dataDir: deps.dataDir } : undefined;
  let configWriteChain: Promise<unknown> = Promise.resolve();

  const serializeConfigWrite = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = configWriteChain.then(fn, fn);
    configWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const runtimeSecrets = (): string[] => {
    const secrets: string[] = [];
    const extTok = deps.sessions.getExternalMcpToken();
    if (extTok) secrets.push(extTok);
    return secrets;
  };

  // 1) 活动记录倒序分页（limit 钳制 1..200）
  app.get('/api/events/recent', need('read'), (c) => {
    const rawLimit = c.req.query('limit');
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = z.coerce.number().int().parse(rawLimit);
      limit = Math.min(MAX_RECENT_EVENTS_LIMIT, Math.max(1, parsed));
    }
    const rawBefore = c.req.query('beforeSeq');
    const beforeSeq = rawBefore !== undefined && rawBefore !== '' ? z.coerce.number().int().positive().parse(rawBefore) : undefined;
    const page = deps.store.listRecentEvents(limit, beforeSeq);
    const secrets = runtimeSecrets();
    const res: RecentEventsResponse = {
      events: page.events.map((e) => sanitizeEvent(e, secrets)),
      hasMore: page.hasMore,
      nextBeforeSeq: page.nextBeforeSeq,
    };
    return c.json(res);
  });

  // 2) 计划与全部下属任务的升序时间线回放（单计划上限 2000 条并标注 truncated）
  app.get('/api/plans/:id/timeline', need('read'), (c) => {
    const planId = IdParam.parse(c.req.param('id'));
    const plan = deps.store.getPlan(planId);
    if (!plan) throw new NotFoundError('Plan', planId);
    const tasks = deps.store.listTasks(planId);
    const { events, truncated } = deps.store.listPlanTimelineEvents(planId, MAX_PLAN_TIMELINE_EVENTS);
    const secrets = runtimeSecrets();
    const res: PlanTimelineResponse = {
      plan,
      tasks,
      events: events.map((e) => sanitizeEvent(e, secrets)),
      sleepGuardActive: deps.orchestrator.getSleepGuardStatus().active,
      truncated,
    };
    return c.json(res);
  });

  // 3) 计划合并前只读预览（区分已完成与已取消排除项、是否可快进及总 Diff 摘要）
  app.get('/api/plans/:id/merge-preview', need('read'), async (c) => {
    const planId = IdParam.parse(c.req.param('id'));
    const preview = await deps.orchestrator.planMergePreview(planId);
    return c.json(preview);
  });

  // 4) 全量知识库条目与正文
  app.get('/api/knowledge', need('read'), (c) => {
    const scope = KnowledgeScopeParam.parse(c.req.query('scope') ?? 'all');
    const rawProjectId = c.req.query('projectId');
    const projectId = rawProjectId !== undefined && rawProjectId !== '' ? ProjectIdParam.parse(rawProjectId) : undefined;
    const snap = deps.config.snapshot;
    const all = loadKnowledge(deps.config.companyDir, snap.charter).map<KnowledgeEntryView>((entry) => {
      const isProject = entry.scope.startsWith('project:');
      const entryProjectId = isProject ? entry.scope.slice('project:'.length) || null : null;
      const entryScope: 'company' | 'project' = isProject && entryProjectId ? 'project' : 'company';
      const entryPath = entry.id.startsWith('charter:')
        ? '.xkeel/charter.md'
        : entry.id.startsWith('kb:')
          ? `knowledge/${entry.id.slice(3)}.md`
          : `knowledge/${entry.id}.md`;
      return {
        id: entry.id,
        title: entry.title,
        scope: entryScope,
        projectId: entryScope === 'project' ? entryProjectId : null,
        date: entry.date,
        path: entryPath,
        content: entry.body,
      };
    });

    const filtered = all
      .filter((item) => {
        if (scope === 'company') return item.scope === 'company';
        if (scope === 'project') {
          if (item.scope !== 'project') return false;
          return projectId ? item.projectId === projectId : true;
        }
        // scope === 'all'
        if (projectId) return item.scope === 'company' || item.projectId === projectId;
        return true;
      })
      .sort((a, b) => {
        const da = a.date ?? '';
        const db = b.date ?? '';
        if (da !== db) return da < db ? 1 : -1;
        return a.id.localeCompare(b.id);
      });

    const res: KnowledgeListResponse = { entries: filtered };
    return c.json(res);
  });

  // 5) 交付中心聚合列表（最多 100 条）
  app.get('/api/deliverables', need('read'), (c) => {
    const status: DeliverableStatusFilter = DeliverableStatusParam.parse(c.req.query('status') ?? 'all');
    const rawProjectId = c.req.query('projectId');
    const projectId = rawProjectId !== undefined && rawProjectId !== '' ? ProjectIdParam.parse(rawProjectId) : undefined;
    const snap = deps.config.snapshot;
    const records = deps.store.listDeliverableTasks({
      status,
      ...(projectId ? { projectId } : {}),
      limit: MAX_DELIVERABLES_LIMIT,
    });
    const deliverables: DeliverableItem[] = records.map(({ task, plan }) => {
      const emp = task.employeeId ? snap.employees.get(task.employeeId) : undefined;
      const proj = snap.projects.get(plan.projectId);
      const files = task.diffFiles;
      const addedLines = files ? files.reduce((s, f) => s + (f.added ?? 0), 0) : 0;
      const deletedLines = files ? files.reduce((s, f) => s + (f.deleted ?? 0), 0) : 0;
      return {
        id: task.id,
        planId: plan.id,
        planTitle: plan.title,
        planState: plan.state,
        projectId: plan.projectId,
        projectName: proj?.name ?? plan.projectId,
        title: task.title,
        state: task.state,
        status: classifyDeliverableStatus(task),
        employeeId: task.employeeId,
        employeeName: emp?.name ?? task.employeeId,
        adapter: emp?.adapter ?? null,
        reviewer: task.ctx.reviewer,
        reworkCount: task.ctx.reworkCount,
        diffStat: task.diffStat,
        diffFiles: files,
        diffFilesCount: files ? files.length : 0,
        addedLines,
        deletedLines,
        verifyOk: extractVerifyOk(task.verify),
        suspicionsCount: evidenceSuspicions(task).length,
        sandboxDenialsCount: task.sandboxDenials.length,
        updatedAt: task.updatedAt,
      };
    });
    const res: DeliverablesResponse = { deliverables };
    return c.json(res);
  });

  // 6) 项目级就绪预检（不建计划即检测仓库/分支/引擎/防休眠/无沙箱租期/可选沙箱 verify 探活）
  app.post('/api/projects/:id/readiness', need('cli_or_boss'), async (c) => {
    const projectId = ProjectIdParam.parse(c.req.param('id'));
    const rawText = await c.req.text();
    const parsedRaw: unknown = rawText.trim() ? JSON.parse(rawText) : {};
    const body = ProjectReadinessBody.parse(parsedRaw);
    const report = await deps.orchestrator.runProjectReadiness(projectId, {
      ...(body.adapter !== undefined ? { adapter: body.adapter } : {}),
      ...(body.overnight !== undefined ? { overnight: body.overnight } : {}),
      ...(body.skipVerifyProbe !== undefined ? { skipVerifyProbe: body.skipVerifyProbe } : {}),
    });
    return c.json(report);
  });

  // 7) 严格脱敏运行摘要（绝不含凭据、Token 或完整敏感路径）
  app.get('/api/diagnostics', need('read'), (c) => {
    const res: DiagnosticsResponse = {
      version: XKEEL_VERSION,
      gitSha: deps.orchestrator.anchor().xkeelGitSha,
      dataDirName: deps.dataDir ? path.basename(path.resolve(deps.dataDir)) : '.xkeel',
      companyDirName: path.basename(path.resolve(deps.config.companyDir)),
      port: deps.port,
      auditStatus: deps.orchestrator.auditStatus(),
      sleepGuard: toOverviewSleepGuard(deps.orchestrator.getSleepGuardStatus()),
      backups: listSanitizedBackups(deps.dataDir),
      adapters: deps.orchestrator.adapterStatus(),
    };
    return c.json(res);
  });

  // 8) 公司配置更新（严格 need('boss')，先整套校验再写 .xkeel/company.yaml、提交公司 Git 并热重载）
  app.patch('/api/company', need('boss'), async (c) => {
    const body = PatchCompanyBody.parse(await c.req.json());
    const result = await serializeConfigWrite<PatchCompanyResponse>(async () => {
      const cur = deps.config.snapshot.company;
      const nextMission = body.mission === undefined ? cur.mission : (body.mission?.trim() || undefined);
      const nextAutonomy = {
        approvePlans: body.autonomy?.approvePlans ?? cur.autonomy.approvePlans,
      };
      const nextConcurrency = {
        global: body.concurrency?.global ?? cur.concurrency.global,
        perAdapterDefault: body.concurrency?.perAdapterDefault ?? cur.concurrency.perAdapterDefault,
        perAdapter: body.concurrency?.perAdapter !== undefined ? { ...body.concurrency.perAdapter } : { ...cur.concurrency.perAdapter },
      };
      const nextAutomations = {
        enabled: body.automations?.enabled ?? cur.automations.enabled,
      };
      const nextEventsRetention =
        body.audit?.eventsRetentionDays === undefined
          ? cur.audit.eventsRetentionDays
          : (body.audit.eventsRetentionDays ?? undefined);
      const nextAudit = {
        level: body.audit?.level ?? cur.audit.level,
        rawLogRetentionDays: body.audit?.rawLogRetentionDays ?? cur.audit.rawLogRetentionDays,
        ...(nextEventsRetention !== undefined ? { eventsRetentionDays: nextEventsRetention } : {}),
      };

      const candidate = CompanySchema.parse({
        name: body.name ?? cur.name,
        ...(nextMission ? { mission: nextMission } : {}),
        ...(cur.chief ? { chief: cur.chief } : {}),
        autonomy: nextAutonomy,
        concurrency: nextConcurrency,
        automations: nextAutomations,
        audit: nextAudit,
      });

      const yamlText = toYaml(companyToYamlObject(candidate));
      try {
        await writeCompanyFiles(deps.config.companyDir, { '.xkeel/company.yaml': yamlText }, '老板更新公司配置', companyWriteOpts);
      } catch (e) {
        if (e instanceof ConfigError) throw new CommandInvalidError(e.message);
        throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
      }
      if (!deps.config.reload()) {
        throw new CommandInvalidError('公司配置写入后重载失败，请检查 .xkeel/company.yaml');
      }
      deps.store.appendEvent({
        entityType: 'system',
        entityId: 'company',
        type: 'config.reloaded',
        payload: { action: 'patch_company' },
      });
      return {
        company: deps.config.snapshot.company,
        auditStatus: deps.orchestrator.auditStatus(),
      };
    });
    return c.json(result);
  });

  // 9) 项目配置更新（严格 need('boss')，显式禁止 unsandboxed，先校验再写 .xkeel/projects/<id>.yaml 并热重载）
  app.patch('/api/projects/:id', need('boss'), async (c) => {
    const projectId = ProjectIdParam.parse(c.req.param('id'));
    const body = PatchProjectBody.parse(await c.req.json());
    const result = await serializeConfigWrite<PatchProjectResponse>(async () => {
      const cur = deps.config.snapshot.projects.get(projectId);
      if (!cur) throw new NotFoundError('Project', projectId);

      const nextObj = projectToYamlObject(cur, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.executionMode !== undefined ? { executionMode: body.executionMode } : {}),
        ...(body.auditLevel !== undefined ? { auditLevel: body.auditLevel } : {}),
        ...(body.verifyCmd !== undefined ? { verifyCmd: body.verifyCmd } : {}),
      });
      ProjectSchema.parse(nextObj);

      const yamlText = toYaml(nextObj);
      try {
        await writeCompanyFiles(
          deps.config.companyDir,
          { [`.xkeel/projects/${projectId}.yaml`]: yamlText },
          `老板更新项目「${String(nextObj.name)}」配置`,
          companyWriteOpts,
        );
      } catch (e) {
        if (e instanceof ConfigError) throw new CommandInvalidError(e.message);
        throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
      }
      if (!deps.config.reload()) {
        throw new CommandInvalidError(`项目配置写入后重载失败，请检查 .xkeel/projects/${projectId}.yaml`);
      }
      const updated = deps.config.snapshot.projects.get(projectId);
      if (!updated) throw new CommandInvalidError(`项目配置重载后未找到项目：${projectId}`);
      deps.store.appendEvent({
        entityType: 'system',
        entityId: `project:${projectId}`,
        type: 'config.reloaded',
        payload: { action: 'patch_project', projectId },
      });
      return {
        project: updated,
        auditStatus: deps.orchestrator.auditStatus(),
        effectiveAudit: deps.orchestrator.auditForProject(projectId),
      };
    });
    return c.json(result);
  });

  // 10) 老板直接新增项目（严格 need('boss')，支持 external 与 managed 自动 git init，返回 201）
  app.post('/api/projects', need('boss'), async (c) => {
    const body = CreateProjectBody.parse(await c.req.json());
    const result = await serializeConfigWrite<CreateProjectResponse>(async () => {
      const snap = deps.config.snapshot;
      if (snap.projects.has(body.id)) {
        throw new CommandInvalidError(`项目 id「${body.id}」已存在`);
      }
      if (body.targetBranch !== undefined && !isSafeBranchName(body.targetBranch)) {
        throw new CommandInvalidError(`目标分支名不合法：${body.targetBranch}`);
      }

      // 校验主管
      const managerId = body.manager ?? snap.company.chief;
      if (!managerId) {
        throw new CommandInvalidError('未指定项目主管，且公司尚未设置总控');
      }
      const mgr = snap.employees.get(managerId);
      if (!mgr) throw new CommandInvalidError(`项目主管「${managerId}」不在花名册中`);
      if (mgr.archived) throw new CommandInvalidError(`项目主管「${managerId}」已归档`);
      if (snap.roles.size && !permissionsOf(snap, managerId).has('manage_plan')) {
        throw new CommandInvalidError(`员工「${managerId}」的岗位不具备 manage_plan 权限，无法担任项目主管`);
      }

      let finalRepo: string;
      let finalTargetBranch: string;
      let createdManagedDir: string | null = null;

      if (body.kind === 'managed') {
        if (body.repo !== undefined) {
          throw new CommandInvalidError('managed 托管项目由 XKeel 自动创建工作区，无需填写 repo');
        }
        const expectedWs = path.join(deps.config.companyDir, 'workspaces', body.id);
        if (existsSync(expectedWs)) {
          throw new CommandInvalidError(`托管工作区 workspaces/${body.id} 已存在`);
        }
        createdManagedDir = await createManagedWorkspace(deps.config.companyDir, body.id, body.name, '');
        finalRepo = createdManagedDir;
        finalTargetBranch = body.targetBranch ?? 'main';
        if (finalTargetBranch !== 'main') {
          try {
            await runSafeGit(['branch', '-m', 'main', finalTargetBranch], { cwd: createdManagedDir });
          } catch (e) {
            rmSync(createdManagedDir, { recursive: true, force: true });
            throw new CommandInvalidError(`切换托管工作区初始分支失败：${e instanceof Error ? e.message : String(e)}`);
          }
        }
      } else {
        if (!body.repo) {
          throw new CommandInvalidError('external 外部项目必须填写 repo（已有 Git 仓库的绝对路径）');
        }
        if (/[\x00-\x1f\x7f]/.test(body.repo)) {
          throw new CommandInvalidError('repo 路径不能包含控制字符');
        }
        if (!path.isAbsolute(body.repo)) {
          throw new CommandInvalidError('repo 必须是绝对路径');
        }
        if (body.repo.split(/[\\/]/).includes('..')) {
          throw new CommandInvalidError('repo 路径不允许包含 .. 穿越段');
        }
        if (!existsSync(body.repo)) {
          throw new CommandInvalidError(`项目仓库路径不存在：${body.repo}`);
        }
        const normHome = canonicalizeSecurityPath(homedir());
        const normCompany = canonicalizeSecurityPath(deps.config.companyDir);
        const effectiveDataDir = deps.dataDir ?? process.env.XKEEL_DATA_DIR?.trim() ?? path.join(homedir(), '.xkeel');
        const normData = canonicalizeSecurityPath(effectiveDataDir);
        const assertSafeRepoPath = (candidatePath: string, displayPath: string): void => {
          const normCandidate = canonicalizeSecurityPath(candidatePath);
          if (foldCase(normCandidate) === '/' || foldCase(normCandidate) === foldCase(normHome)) {
            throw new CommandInvalidError(`项目仓库不能指向根目录或用户主目录：${displayPath}`);
          }
          if (securityPathsOverlap(normCandidate, normCompany)) {
            throw new CommandInvalidError(`项目仓库 ${displayPath} 与公司目录 ${deps.config.companyDir} 不能互相包含`);
          }
          if (securityPathsOverlap(normCandidate, normData)) {
            throw new CommandInvalidError(`项目仓库 ${displayPath} 与 Daemon 运行态目录不能互相包含`);
          }
          for (const dir of PROTECTED_HOME_DIRS) {
            if (securityPathsOverlap(normCandidate, canonicalizeSecurityPath(path.join(normHome, dir)))) {
              throw new CommandInvalidError(`项目仓库不得与受保护目录 ~/${dir} 重叠`);
            }
          }
          for (const cred of AGENT_CREDENTIAL_PATHS) {
            if (securityPathsOverlap(normCandidate, canonicalizeSecurityPath(path.join(normHome, cred)))) {
              throw new CommandInvalidError(`项目仓库不得与 Agent 凭据路径 ~/${cred} 重叠`);
            }
          }
        };
        assertSafeRepoPath(body.repo, body.repo);

        let repoReal: string;
        try {
          const top = await runSafeGit(['rev-parse', '--show-toplevel'], { cwd: body.repo });
          repoReal = realpathSync.native(path.resolve(top.stdout.trim()));
        } catch {
          throw new CommandInvalidError(`路径不是有效的 Git 仓库：${body.repo}`);
        }
        assertSafeRepoPath(repoReal, repoReal);

        finalRepo = repoReal;
        finalTargetBranch = body.targetBranch ?? (await detectDefaultBranch(repoReal));
      }

      const projectObj = {
        id: body.id,
        name: body.name,
        repo: finalRepo,
        targetBranch: finalTargetBranch,
        kind: body.kind,
        ...(body.manager ? { manager: body.manager } : snap.company.chief ? {} : { manager: managerId }),
        ...(body.executionMode ? { executionMode: body.executionMode } : {}),
        ...(body.verifyCmd ? { verify_cmd: body.verifyCmd } : {}),
      };
      ProjectSchema.parse(projectObj);

      try {
        await writeCompanyFiles(
          deps.config.companyDir,
          { [`.xkeel/projects/${body.id}.yaml`]: toYaml(projectObj) },
          `老板新增项目「${body.name}」(${body.kind})`,
          companyWriteOpts,
        );
      } catch (e) {
        if (createdManagedDir) rmSync(createdManagedDir, { recursive: true, force: true });
        if (e instanceof ConfigError) throw new CommandInvalidError(e.message);
        throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
      }

      if (!deps.config.reload()) {
        throw new CommandInvalidError(`新建项目写入后配置重载失败，请检查 .xkeel/projects/${body.id}.yaml`);
      }
      const created = deps.config.snapshot.projects.get(body.id);
      if (!created) throw new CommandInvalidError(`新建项目重载后未找到项目：${body.id}`);
      deps.store.appendEvent({
        entityType: 'system',
        entityId: `project:${body.id}`,
        type: 'config.reloaded',
        payload: { action: 'create_project', projectId: body.id, kind: body.kind },
      });
      return { project: created };
    });
    return c.json(result, 201);
  });
}
