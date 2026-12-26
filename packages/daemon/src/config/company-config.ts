/**
 * 公司配置（RFC §5：`<company-dir>/.xkeel/` 为配置唯一真相，SQLite 不缓存副本）。
 *
 *   .xkeel/company.yaml        公司：名称、使命、总控、自主程度、并发上限
 *   .xkeel/charter.md          公司章程（注入总控与主管；可选）
 *   .xkeel/roles/<id>.yaml     岗位模板：职责、交付标准、权限（公司模型修订）
 *   .xkeel/projects/<id>.yaml  项目：仓库、目标分支、主管、verify_cmd、worktree 初始化
 *   .xkeel/employees/<id>.yaml 员工：岗位、适配器、模型、能力标签
 *   .xkeel/automations/<id>.yaml 定时自动化（docs/20261203-定时自动化设计.md）：逐个独立校验，坏一个不影响整套配置
 *
 * 兼容：没有 roles/ 目录的旧配置按“旧模式”加载（role 为自由文本，不做权限校验）。
 *
 * 热加载：文件变化 → 重新解析 + Zod 校验；校验失败时**保留旧配置**并上报错误，绝不让 Daemon 挂掉。
 * 运行中的任务使用派单时写入的 employee_snapshot，不受热改影响（RFC §5）。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { AGENT_CREDENTIAL_PATHS, isFilesystemRoot, PROTECTED_HOME_DIRS, stripWindowsVerbatimPrefix } from '@xkeel/core';
import {
  isValidTimezone,
  minIntervalMinutes,
  nextFireTimes,
  ScheduleError,
  TEMPLATE_VARS,
  unknownTemplateVars,
  WEEKDAYS,
  type ScheduleSpec,
} from '../runtime/automation-schedule.ts';

import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { z } from 'zod';

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, '只允许小写字母、数字与连字符');

/**
 * 严格校验 `worktree.copy` 条目是否为安全的仓库内相对路径（AC-5）：
 * - 禁止空串与 ASCII 控制字符；
 * - 禁止任何反斜杠 `\`（彻底封堵 Windows 上 `..\.env` / `a\..\secret` / UNC 穿越）；
 * - 禁止 POSIX / Windows 绝对路径及盘符前缀（如 `/etc/passwd`、`C:/secret`、`C:foo`）；
 * - 禁止包含 `..` 路径段。
 */
export function isSafeWorktreeCopyPath(p: string): boolean {
  if (!p || /[\x00-\x1f\x7f]/.test(p)) return false;
  if (p.includes('\\')) return false;
  if (path.isAbsolute(p) || path.posix.isAbsolute(p) || path.win32.isAbsolute(p)) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  const segments = p.split('/');
  if (segments.includes('..')) return false;
  return true;
}

/** 仅允许绝对路径或以 ~/ / ~\ 开头的路径，禁止相对路径与控制字符 */
const AbsOrTildePath = z
  .string()
  .min(1, '路径不能为空')
  .max(1024, '路径过长')
  .refine((p) => !/[\x00-\x1f\x7f]/.test(p), '路径不能包含控制字符')
  .refine((p) => path.isAbsolute(p) || p === '~' || p.startsWith('~/') || p.startsWith('~\\'), '必须是绝对路径或以 ~/ 开头的路径');

/** 公司模型修订 §5：权限 = 轮次里挂载的工具，由 Daemon 执行 */
export const PERMISSIONS = ['boss_chat', 'propose_project', 'propose_hire', 'manage_plan', 'ask_boss'] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const CompanySchema = z
  .object({
    name: z.string().min(1).max(100),
    /** 一句话使命 */
    mission: z.string().min(1).max(500).optional(),
    /** 总控员工 id（全公司唯一与老板直接对话的员工） */
    chief: Id.optional(),
    /** 决策分级：v0.1 只有“批准计划”可下放给总控，默认不下放 */
    autonomy: z
      .object({ approvePlans: z.boolean().default(false) })
      .strict()
      .default({ approvePlans: false }),
    concurrency: z
      .object({
        /** 全局并发上限（计入主管轮次），RFC §4.4 默认 4 */
        global: z.number().int().min(1).max(32).default(4),
        /** 每种适配器的并发上限，默认 2 */
        perAdapter: z.record(z.string(), z.number().int().min(1).max(16)).default({}),
        perAdapterDefault: z.number().int().min(1).max(16).default(2),
      })
      .strict()
      .default({ global: 4, perAdapter: {}, perAdapterDefault: 2 }),
    /** 定时自动化总开关（紧急止血：false 时所有自动化都不触发，试跑也不行） */
    automations: z
      .object({ enabled: z.boolean().default(true) })
      .strict()
      .default({ enabled: true }),
    /** 本地审计埋点与保留期（M1.5 P0，默认关闭，100% 纯本地无远程上报） */
    audit: z
      .object({
        level: z.enum(['off', 'metrics', 'full']).default('off'),
        rawLogRetentionDays: z.number().int().min(1).max(365).default(14),
        /** 可选：显式设置正整数时按天滚动清理旧 events；未设置则不自动删除 */
        eventsRetentionDays: z.number().int().min(1).max(3650).optional(),
      })
      .strict()
      .default({ level: 'off', rawLogRetentionDays: 14 }),
  })
  .strict();

export const ProjectSchema = z
  .object({
    id: Id,
    name: z.string().min(1).max(100),
    /** 业务仓库绝对路径 */
    repo: z.string().refine((p) => path.isAbsolute(p), '必须是绝对路径'),
    targetBranch: z.string().min(1).max(200).default('main'),
    /** 主管员工 id；不填则由总控担任，没有总控时项目无主管（仍可直派） */
    manager: Id.optional(),
    /** managed：Daemon 在公司目录 workspaces/ 下托管的工作区；external：关联已有仓库 */
    kind: z.enum(['managed', 'external']).default('external'),
    verify_cmd: z.string().min(1).max(2000).optional(),
    worktree: z
      .object({
        setup: z.string().min(1).max(2000).optional(),
        /** 复制进任务 Worktree 的文件白名单（相对仓库根目录），计入审计 */
        copy: z
          .array(z.string().min(1).refine((p) => isSafeWorktreeCopyPath(p), '必须是仓库内相对路径（禁止反斜杠、绝对路径与 .. 穿越段）'))
          .default([]),
      })
      .strict()
      .default({ copy: [] }),
    /** 项目默认执行模式（unsandboxed 绝不写入项目 YAML，仅保存在 Daemon 本地 SQLite） */
    executionMode: z.enum(['guarded', 'auto_in_sandbox'], { message: '只允许 guarded 或 auto_in_sandbox（unsandboxed 仅支持在控制台授权）' }).default('guarded'),
    /** 独立审查（缺省关闭）：by 里第一个与执行者工具不同且可用的 Bot 来审；它的工具会读到本项目的代码 */
    review: z
      .object({
        by: z.array(Id).min(1).max(3),
        /** risk：只审有风险的交付；always：每次都审 */
        when: z.enum(['risk', 'always']).default('risk'),
        /** 每个任务最多审几次；为 2 时第一次发现必须修的问题会自动打回 */
        max_rounds: z.number().int().min(1).max(2).default(2),
      })
      .strict()
      .optional(),
    /** 可选：单项目本地审计档位覆盖（全局显式设置 XKEEL_AUDIT_LEVEL=off 急停时不得提升） */
    auditLevel: z.enum(['off', 'metrics', 'full']).optional(),
    /** 项目手动沙箱路径白名单（仅启用 OS 沙箱时生效，禁止与受保护目录、凭据目录、真实 .xkeel 或 dataDir 重叠） */
    sandbox: z
      .object({
        extraRead: z.array(AbsOrTildePath).default([]),
        extraWrite: z.array(AbsOrTildePath).default([]),
      })
      .strict()
      .default({ extraRead: [], extraWrite: [] }),
  })
  .strict();

export const EmployeeSchema = z
  .object({
    id: Id,
    name: z.string().min(1).max(100),
    role: z.string().min(1).max(50),
    adapter: z.string().min(1).max(50),
    model: z.string().min(1).max(100).optional(),
    effort: z.string().min(1).max(32).optional(),
    capability_tags: z.array(z.string().min(1).max(50)).default([]),
    /** 软删除：归档后不再接新任务，运行中任务继续 */
    archived: z.boolean().default(false),
  })
  .strict();

export const RoleSchema = z
  .object({
    id: Id,
    name: z.string().min(1).max(50),
    /** 职责说明（Markdown） */
    duty: z.string().min(1).max(10_000),
    /** 交付标准 */
    deliverable: z.string().min(1).max(10_000),
    permissions: z.array(z.enum(PERMISSIONS)).default([]),
  })
  .strict();

/** 定时自动化（设计 §3）。时间相关的语义校验（cron、时区、最小间隔、模板变量）在 validateAutomation 里做 */
export const AutomationSchema = z
  .object({
    id: Id,
    name: z.string().min(1).max(100),
    /** 新建默认禁用；只有老板能改成 true */
    enabled: z.boolean().default(false),
    schedule: z
      .object({
        preset: z.enum(['hourly', 'daily', 'weekdays', 'weekly']).optional(),
        at: z.string().max(5).optional(),
        minute: z.number().int().min(0).max(59).optional(),
        weekday: z.enum(WEEKDAYS).optional(),
        cron: z.string().min(1).max(100).optional(),
        timezone: z.string().min(1).max(64).optional(),
      })
      .strict(),
    action: z
      .object({
        kind: z.literal('dispatch'),
        project: Id,
        employee: Id,
        title: z.string().min(1).max(200),
        brief: z.string().min(1).max(10_000),
      })
      .strict(),
    limits: z
      .object({
        timeoutMinutes: z.number().int().min(1).max(30).default(20),
        /** 每日 Token 预算（过去 24 小时，本自动化合计），必须 > 0：不允许「不限」 */
        dailyTokens: z.number().int().min(1).max(100_000_000).default(300_000),
        maxPendingReviews: z.number().int().min(1).max(20).default(3),
      })
      .strict()
      .default({ timeoutMinutes: 20, dailyTokens: 300_000, maxPendingReviews: 3 }),
    catchUp: z.enum(['once', 'skip']).default('once'),
    catchUpWindowMinutes: z.number().int().min(1).max(24 * 60).default(120),
  })
  .strict();

export type AutomationConfig = z.infer<typeof AutomationSchema>;
/** 两次触发的最小间隔（分钟），设计 §5 */
export const AUTOMATION_MIN_INTERVAL_MINUTES = 60;
export const machineTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** 自动化的调度参数：时区缺省取机器时区 */
export function scheduleOf(a: AutomationConfig): ScheduleSpec {
  return { ...a.schedule, timezone: a.schedule.timezone ?? machineTimezone() };
}

/** 语义校验：返回问题列表（空 = 有效）。引用的项目、员工按传入的快照检查 */
export function validateAutomation(a: AutomationConfig, snap: Pick<CompanySnapshot, 'projects' | 'employees'>): string[] {
  const issues: string[] = [];
  const s = scheduleOf(a);
  if (!isValidTimezone(s.timezone)) issues.push(`时区「${s.timezone}」无效`);
  else {
    try {
      const gap = minIntervalMinutes(s);
      if (gap < AUTOMATION_MIN_INTERVAL_MINUTES) issues.push(`两次触发最少间隔 ${AUTOMATION_MIN_INTERVAL_MINUTES} 分钟，当前配置只有 ${gap} 分钟`);
      if (!nextFireTimes(s, Date.now(), 1).length) issues.push('未来 5 年内不会触发');
    } catch (e) {
      issues.push(e instanceof ScheduleError ? e.message : String(e));
    }
  }
  if (!snap.projects.has(a.action.project)) issues.push(`项目「${a.action.project}」不存在`);
  const emp = snap.employees.get(a.action.employee);
  if (!emp) issues.push(`Bot「${a.action.employee}」不在花名册中`);
  else if (emp.archived) issues.push(`Bot「${a.action.employee}」已归档`);
  const unknown = [...new Set([...unknownTemplateVars(a.action.title), ...unknownTemplateVars(a.action.brief)])];
  if (unknown.length) issues.push(`未知的模板变量：${unknown.map((v) => `{{${v}}}`).join('、')}（可用：${TEMPLATE_VARS.map((v) => `{{${v}}}`).join('、')}）`);
  return issues;
}

/** 序列化为 YAML（字段顺序固定，便于在 Git 里看 diff）；不拼接字符串，防注入 */
export function toAutomationYaml(a: AutomationConfig): string {
  const { id, name, enabled, schedule, action, limits, catchUp, catchUpWindowMinutes } = a;
  return dumpYaml({ id, name, enabled, schedule, action, limits, catchUp, catchUpWindowMinutes }, { lineWidth: 120, noRefs: true });
}

/** 已加载的自动化：config 为 null 表示 YAML 本身无效；issues 非空的不会触发 */
export interface AutomationEntry {
  readonly id: string;
  readonly file: string;
  readonly config: AutomationConfig | null;
  readonly issues: readonly string[];
}

export type CompanyConfig = z.infer<typeof CompanySchema>;
/** manager：未填时取主控 Bot（company.chief）；两者都没有时为 null，此时只能直派，不能新建计划 */
export type ProjectConfig = Omit<z.infer<typeof ProjectSchema>, 'manager'> & { readonly manager: string | null };
export type EmployeeConfig = z.infer<typeof EmployeeSchema>;
export type RoleConfig = z.infer<typeof RoleSchema>;

export interface CompanySnapshot {
  readonly company: CompanyConfig;
  readonly projects: ReadonlyMap<string, ProjectConfig>;
  readonly employees: ReadonlyMap<string, EmployeeConfig>;
  /** 空表示旧模式（未启用岗位模板） */
  readonly roles: ReadonlyMap<string, RoleConfig>;
  /** 公司章程全文（未配置为空字符串） */
  readonly charter: string;
  /** 定时自动化（按文件名排序）；无效的也在这里，带 issues */
  readonly automations: ReadonlyMap<string, AutomationEntry>;
}

/** 员工的权限：由岗位决定。旧模式下只有“项目主管”隐含 manage_plan + ask_boss */
export function permissionsOf(snap: CompanySnapshot, employeeId: string): ReadonlySet<Permission> {
  const emp = snap.employees.get(employeeId);
  if (!emp || emp.archived) return new Set();
  if (snap.roles.size) return new Set(snap.roles.get(emp.role)?.permissions ?? []);
  const isManager = [...snap.projects.values()].some((p) => p.manager === employeeId);
  return new Set<Permission>(isManager ? ['manage_plan', 'ask_boss'] : []);
}

export class ConfigError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`工作区配置无效：\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

function readYaml(file: string): unknown {
  // js-yaml 5 的 load 默认使用安全 schema，不执行自定义类型
  return loadYaml(readFileSync(file, 'utf8'), { filename: file });
}

function loadDir<T extends { id: string }>(dir: string, schema: z.ZodType<T>, issues: string[], label: string): Map<string, T> {
  const out = new Map<string, T>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
    const file = path.join(dir, f);
    try {
      const r = schema.safeParse(readYaml(file));
      if (!r.success) {
        issues.push(`${label}/${f}：${r.error.issues.map((i) => `${i.path.join('.') || '(根)'} ${i.message}`).join('；')}`);
        continue;
      }
      const expectedId = f.replace(/\.ya?ml$/, '');
      if (r.data.id !== expectedId) {
        issues.push(`${label}/${f}：id「${r.data.id}」必须与文件名「${expectedId}」一致`);
        continue;
      }
      out.set(r.data.id, r.data);
    } catch (e) {
      issues.push(`${label}/${f}：YAML 解析失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

export interface LoadCompanyConfigOptions {
  /** Daemon 运行态目录，默认 `<homeDir>/.xkeel`（未显式传 dataDir 与 homeDir 时亦会保护 XKEEL_DATA_DIR） */
  readonly dataDir?: string;
  /** 真实公司目录（writeCompanyFiles 校验临时副本时传入真实目录，防漏拦真实 `<companyDir>/.xkeel`） */
  readonly realCompanyDir?: string;
  /** 用户主目录，默认 `os.homedir()` */
  readonly homeDir?: string;
}

/** 跨平台大小写折叠：macOS (APFS) 与 Windows (NTFS) 折叠为小写，Linux 保持大小写敏感 */
export const foldPathCase = (p: string, platform: NodeJS.Platform = process.platform): string =>
  platform === 'darwin' || platform === 'win32' ? p.toLowerCase() : p;
const DARWIN_DATA_VOL_PREFIX_RE = /^\/System\/Volumes\/Data(?=\/|$)/i;

function resolveLongestExistingNative(p: string): string {
  const clean = stripWindowsVerbatimPrefix(p);
  const abs = path.resolve(clean);
  let existing = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = stripWindowsVerbatimPrefix(realpathSync.native(existing));
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing || isFilesystemRoot(existing)) return abs;
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

/**
 * 面向安全校验的路径规范化（H3 / AC-5）：
 * 1. 剥离 Windows `\\?\` 与 `\\?\UNC\` 前缀，并对最长已存在前缀调用 realpathSync.native（解析符号链接及规范大小写）；
 * 2. 在 macOS 下剥离 APFS firmlink 前缀 `/System/Volumes/Data` 后再次解析符号链接，
 *    将 `/var`、`/private/var`、`/System/Volumes/Data/Users/...` 等别名统一到真实根路径。
 */
export function canonicalizeSecurityPath(rawPath: string): string {
  let resolved = resolveLongestExistingNative(rawPath);
  if (process.platform === 'darwin' && DARWIN_DATA_VOL_PREFIX_RE.test(resolved)) {
    const stripped = resolved.replace(DARWIN_DATA_VOL_PREFIX_RE, '') || '/';
    resolved = resolveLongestExistingNative(stripped);
  }
  return resolved;
}

/** 跨平台安全 containment 判定（支持 darwin/win32 大小写折叠、Windows 盘符隔离与 `..foo` 合法目录名防漏判） */
export function isSecurityPathInside(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const rel = pMod.relative(
    foldPathCase(stripWindowsVerbatimPrefix(parent), platform),
    foldPathCase(stripWindowsVerbatimPrefix(child), platform),
  );
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pMod.sep}`) && !pMod.isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  return isSecurityPathInside(a, b) || isSecurityPathInside(b, a);
}

function expandTildePath(raw: string, homeDir: string): string {
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(homeDir, raw.slice(2));
  return raw;
}

function validateProjectSandboxPaths(
  projectId: string,
  sandbox: { readonly extraRead: readonly string[]; readonly extraWrite: readonly string[] },
  ctx: { readonly homeDir: string; readonly realCompanyDir: string; readonly dataDir: string },
  issues: string[],
): void {
  const normHome = canonicalizeSecurityPath(ctx.homeDir);
  const normCompanyCfg = canonicalizeSecurityPath(path.join(ctx.realCompanyDir, '.xkeel'));
  const normDataDir = canonicalizeSecurityPath(ctx.dataDir);

  const forbidden: Array<{ readonly path: string; readonly label: string }> = [
    ...PROTECTED_HOME_DIRS.map((dir) => ({ path: canonicalizeSecurityPath(path.join(normHome, dir)), label: `受保护目录 ~/${dir}` })),
    ...AGENT_CREDENTIAL_PATHS.map((cred) => ({ path: canonicalizeSecurityPath(path.join(normHome, cred)), label: `Agent 凭据路径 ~/${cred}` })),
    { path: normCompanyCfg, label: `工作区配置目录 ${normCompanyCfg}` },
    { path: normDataDir, label: `Daemon 运行态目录 ${normDataDir}` },
  ];

  // 若 dataDir 本身是符号链接（含尚未建目标的断链），同时保护逻辑符号链接路径
  const rawDataAbs = path.resolve(stripWindowsVerbatimPrefix(ctx.dataDir));
  const logicalDataDir = path.join(canonicalizeSecurityPath(path.dirname(rawDataAbs)), path.basename(rawDataAbs));
  if (foldPathCase(logicalDataDir) !== foldPathCase(normDataDir)) {
    forbidden.push({ path: logicalDataDir, label: `Daemon 运行态目录 ${logicalDataDir}` });
  }

  const checkList = (field: 'sandbox.extraRead' | 'sandbox.extraWrite', list: readonly string[]): void => {
    for (const raw of list) {
      const candidate = canonicalizeSecurityPath(expandTildePath(raw, normHome));
      if (isFilesystemRoot(raw) || isFilesystemRoot(candidate)) {
        issues.push(`projects/${projectId}.yaml：${field}「${raw}」不能指向根目录 /`);
        continue;
      }
      if (foldPathCase(candidate) === foldPathCase(normHome)) {
        issues.push(`projects/${projectId}.yaml：${field}「${raw}」不能指向用户主目录 ${normHome}`);
        continue;
      }
      const hit = forbidden.find((f) => pathsOverlap(candidate, f.path));
      if (hit) {
        issues.push(`projects/${projectId}.yaml：${field}「${raw}」不得与${hit.label}重叠`);
      }
    }
  };

  checkList('sandbox.extraRead', sandbox.extraRead);
  checkList('sandbox.extraWrite', sandbox.extraWrite);
}

/** 一次性加载并校验整套配置；任何一处无效即抛 ConfigError（整体生效或整体不生效） */
export function loadCompanyConfig(companyDir: string, opts?: LoadCompanyConfigOptions): CompanySnapshot {
  const root = path.join(companyDir, '.xkeel');
  const issues: string[] = [];
  const effectiveHome = opts?.homeDir ?? homedir();
  const effectiveRealCompanyDir = opts?.realCompanyDir ?? companyDir;
  const envDataDir = process.env.XKEEL_DATA_DIR?.trim();
  const effectiveDataDir = opts?.dataDir ?? (opts?.homeDir ? path.join(effectiveHome, '.xkeel') : envDataDir || path.join(effectiveHome, '.xkeel'));

  let company: CompanyConfig | null = null;
  const companyFile = path.join(root, 'company.yaml');
  if (!existsSync(companyFile)) {
    issues.push('缺少 company.yaml');
  } else {
    try {
      const r = CompanySchema.safeParse(readYaml(companyFile));
      if (r.success) company = r.data;
      else issues.push(`company.yaml：${r.error.issues.map((i) => `${i.path.join('.') || '(根)'} ${i.message}`).join('；')}`);
    } catch (e) {
      issues.push(`company.yaml：YAML 解析失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const rawProjects = loadDir(path.join(root, 'projects'), ProjectSchema, issues, 'projects');
  const employees = loadDir(path.join(root, 'employees'), EmployeeSchema, issues, 'employees');
  const roles = loadDir(path.join(root, 'roles'), RoleSchema, issues, 'roles');

  let charter = '';
  const charterFile = path.join(root, 'charter.md');
  if (existsSync(charterFile)) {
    charter = readFileSync(charterFile, 'utf8');
    if (charter.length > 20_000) issues.push('charter.md：超过 20000 字');
  }

  const rolePerms = (empId: string): readonly Permission[] => roles.get(employees.get(empId)?.role ?? '')?.permissions ?? [];
  if (roles.size) {
    for (const e of employees.values()) {
      if (!roles.has(e.role)) issues.push(`employees/${e.id}.yaml：岗位「${e.role}」不在 roles/ 中`);
    }
    const chatters = [...employees.values()].filter((e) => !e.archived && rolePerms(e.id).includes('boss_chat'));
    if (chatters.length > 1) issues.push(`拥有 boss_chat 权限的 Bot 只能有一个，当前有：${chatters.map((e) => e.id).join('、')}`);
  }

  if (company?.chief) {
    const c = employees.get(company.chief);
    if (!c) issues.push(`company.yaml：主控 Bot「${company.chief}」不在花名册中`);
    else if (c.archived) issues.push(`company.yaml：主控 Bot「${company.chief}」已归档`);
    else if (roles.size && !rolePerms(c.id).includes('boss_chat')) issues.push(`company.yaml：主控 Bot「${c.id}」的岗位没有 boss_chat 权限`);
  }

  const projects = new Map<string, ProjectConfig>();
  for (const p of rawProjects.values()) {
    const manager = p.manager ?? company?.chief ?? null;
    const m = manager ? employees.get(manager) : undefined;
    if (!manager) {
      // 没有主控 Bot：项目只支持直派，合法
    } else if (!m) issues.push(`projects/${p.id}.yaml：主控 Bot「${manager}」不在花名册中`);
    else if (m.archived) issues.push(`projects/${p.id}.yaml：主控 Bot「${manager}」已归档`);
    else if (roles.size && !rolePerms(manager).includes('manage_plan')) issues.push(`projects/${p.id}.yaml：主控 Bot「${manager}」的岗位没有 manage_plan 权限`);
    validateProjectSandboxPaths(
      p.id,
      p.sandbox,
      { homeDir: effectiveHome, realCompanyDir: effectiveRealCompanyDir, dataDir: effectiveDataDir },
      issues,
    );
    projects.set(p.id, { ...p, manager });
  }

  if (issues.length || !company) throw new ConfigError(issues);
  const automations = loadAutomations(path.join(root, 'automations'), { projects, employees });
  return { company, projects, employees, roles, charter, automations };
}

/** 自动化逐个独立加载：一个文件坏了只让它自己失效（列在控制台里），不拖垮整套配置 */
function loadAutomations(dir: string, snap: Pick<CompanySnapshot, 'projects' | 'employees'>): Map<string, AutomationEntry> {
  const out = new Map<string, AutomationEntry>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
    const id = f.replace(/\.ya?ml$/, '');
    const file = `automations/${f}`;
    try {
      const r = AutomationSchema.safeParse(readYaml(path.join(dir, f)));
      if (!r.success) {
        out.set(id, { id, file, config: null, issues: r.error.issues.map((i) => `${i.path.join('.') || '(根)'} ${i.message}`) });
        continue;
      }
      const issues = r.data.id === id ? validateAutomation(r.data, snap) : [`id「${r.data.id}」必须与文件名「${id}」一致`];
      out.set(id, { id, file, config: r.data, issues });
    } catch (e) {
      out.set(id, { id, file, config: null, issues: [`YAML 解析失败：${e instanceof Error ? e.message : String(e)}`] });
    }
  }
  return out;
}

export type ConfigListener = (e: { ok: true; snapshot: CompanySnapshot } | { ok: false; error: ConfigError }) => void;

/** company.yaml 的规范写法（改写公司级配置的入口共用） */
export function companyToYamlObject(company: CompanyConfig): Record<string, unknown> {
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

/** 持有当前生效配置；监听 .xkeel/ 变化并热加载（校验失败保留旧配置） */
export class ConfigStore {
  readonly companyDir: string;
  private readonly loadOpts: LoadCompanyConfigOptions | undefined;
  private current: CompanySnapshot;
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<ConfigListener>();
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(companyDir: string, opts?: LoadCompanyConfigOptions) {
    this.companyDir = path.resolve(companyDir);
    this.loadOpts = opts;
    this.current = loadCompanyConfig(this.companyDir, this.loadOpts);
  }

  get snapshot(): CompanySnapshot {
    return this.current;
  }

  /** 串行执行「读快照 → 校验 → 写文件 → 重载」：所有改配置的入口共用，防止互相覆盖。不可嵌套调用 */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  onChange(l: ConfigListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** 手动重载（测试与文件监听共用）；返回是否生效 */
  reload(): boolean {
    try {
      const next = loadCompanyConfig(this.companyDir, this.loadOpts);
      this.current = next;
      for (const l of this.listeners) l({ ok: true, snapshot: next });
      return true;
    } catch (e) {
      const error = e instanceof ConfigError ? e : new ConfigError([String(e)]);
      for (const l of this.listeners) l({ ok: false, error });
      return false;
    }
  }

  watch(debounceMs = 300): void {
    if (this.watcher) return;
    this.watcher = watch(path.join(this.companyDir, '.xkeel'), { recursive: true }, () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.reload(), debounceMs);
    });
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearTimeout(this.timer);
  }
}
