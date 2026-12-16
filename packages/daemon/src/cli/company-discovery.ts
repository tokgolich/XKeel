/**
 * 极简 CLI 隐式公司发现与初始化（AC-11 / design.md §3.4）：
 *
 * 严格覆盖 3 个安全与一致性边界：
 * 1. 发现顺序：`XKEEL_COMPANY_DIR` → `<dataDir>/last-company-dir`（兼容 `<dataDir>/company-dir`；
 *    若目录不存在或缺 `.xkeel/company.yaml` 自动作废回落）→ `~/XKeel/company`（绝不放 `~/.xkeel/` 下）；
 * 2. 非空非公司目录保护：目标目录已存在且非空、但缺少 `.xkeel/company.yaml` 时立即报错中止并提示指定
 *    `XKEEL_COMPANY_DIR`，绝不覆盖用户已有文件；
 * 3. 跨公司运行冲突检测：若本机 Daemon 已运行且其加载的公司目录与本次目标不一致，立即报错打印当前
 *    运行公司路径与切换指引，绝不静默跨公司混写。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { createCompany } from '../config/company-repo.ts';

export const LAST_COMPANY_POINTER = 'last-company-dir';
export const LEGACY_COMPANY_POINTER = 'company-dir';

export class CompanyDiscoveryError extends Error {
  readonly code: 'non_empty_non_company_dir' | 'company_conflict' | 'overlapping_dirs';

  constructor(code: CompanyDiscoveryError['code'], message: string) {
    super(message);
    this.name = 'CompanyDiscoveryError';
    this.code = code;
  }
}

export interface DiscoverCompanyOptions {
  readonly dataDir: string;
  readonly explicitCompanyDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
}

export interface DiscoveredCompany {
  readonly companyDir: string;
  readonly source: 'explicit' | 'last_company_dir' | 'default';
  readonly existsAsCompany: boolean;
  /** 若 last-company-dir 指针存在但已失效并自动作废回落，记录被作废的旧路径 */
  readonly invalidatedPointerPath?: string;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function canonicalForCompare(p: string): string {
  const abs = path.resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/** 校验运行态目录与公司目录不互相包含（与 index.ts assertSeparateDirs 同口径） */
export function ensureSeparateCompanyAndDataDir(dataDir: string, companyDir: string): void {
  const d = canonicalForCompare(dataDir);
  const c = canonicalForCompare(companyDir);
  if (isInside(d, c) || isInside(c, d)) {
    throw new CompanyDiscoveryError(
      'overlapping_dirs',
      `运行态目录 ${dataDir} 与公司目录 ${companyDir} 不能互相包含（请将公司目录放在 ~/.xkeel 之外，如 ~/XKeel/company）`,
    );
  }
}

/** 判定目录是否为合法 XKeel 公司目录（存在 `.xkeel/company.yaml`） */
export function isValidCompanyDir(dir: string): boolean {
  return existsSync(path.join(dir, '.xkeel', 'company.yaml'));
}

/** 判定目录是否已存在且包含非忽略文件（排除 macOS .DS_Store） */
export function isNonEmptyDirectory(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    return readdirSync(dir).filter((f) => f !== '.DS_Store').length > 0;
  } catch {
    return true;
  }
}

function tryReadPointer(filePath: string): { readonly present: boolean; readonly value: string | null } {
  if (!existsSync(filePath)) return { present: false, value: null };
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    return { present: true, value: raw || null };
  } catch {
    return { present: true, value: null };
  }
}

function invalidatePointerFile(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
    // 忽略清理异常
  }
}

/** 同步写入 last-company-dir 与兼容的 company-dir 指针（0600） */
export function persistCompanyPointer(dataDir: string, companyDir: string): void {
  const absDataDir = path.resolve(dataDir);
  const absCompanyDir = path.resolve(companyDir);
  mkdirSync(absDataDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(absDataDir, LAST_COMPANY_POINTER), absCompanyDir, { mode: 0o600 });
  writeFileSync(path.join(absDataDir, LEGACY_COMPANY_POINTER), absCompanyDir, { mode: 0o600 });
}

/**
 * 发现目标公司目录（严格执行优先级 + 失效指针作废回落）：
 * 1. 显式参数 / `XKEEL_COMPANY_DIR`；
 * 2. `<dataDir>/last-company-dir`（以及向后兼容 `<dataDir>/company-dir`），若不存在或缺 `.xkeel/company.yaml` 自动作废回落；
 * 3. `<homeDir>/XKeel/company`。
 */
export function discoverCompanyDir(opts: DiscoverCompanyOptions): DiscoveredCompany {
  const dataDir = path.resolve(opts.dataDir);
  const env = opts.env ?? process.env;
  const home = path.resolve(opts.homeDir ?? env.HOME ?? homedir());

  const explicit = opts.explicitCompanyDir?.trim() || env.XKEEL_COMPANY_DIR?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    ensureSeparateCompanyAndDataDir(dataDir, resolved);
    return {
      companyDir: resolved,
      source: 'explicit',
      existsAsCompany: isValidCompanyDir(resolved),
    };
  }

  let invalidatedPointerPath: string | undefined;
  for (const name of [LAST_COMPANY_POINTER, LEGACY_COMPANY_POINTER] as const) {
    const pointerFile = path.join(dataDir, name);
    const { present, value } = tryReadPointer(pointerFile);
    if (!present) continue;
    if (value && path.isAbsolute(value) && isValidCompanyDir(value)) {
      const resolved = path.resolve(value);
      ensureSeparateCompanyAndDataDir(dataDir, resolved);
      return {
        companyDir: resolved,
        source: 'last_company_dir',
        existsAsCompany: true,
        ...(invalidatedPointerPath ? { invalidatedPointerPath } : {}),
      };
    }
    // 指针目录不存在或缺 .xkeel/company.yaml：自动作废并继续回落
    if (!invalidatedPointerPath && value) invalidatedPointerPath = value;
    invalidatePointerFile(pointerFile);
  }

  const defaultDir = path.join(home, 'XKeel', 'company');
  ensureSeparateCompanyAndDataDir(dataDir, defaultDir);
  return {
    companyDir: defaultDir,
    source: 'default',
    existsAsCompany: isValidCompanyDir(defaultDir),
    ...(invalidatedPointerPath ? { invalidatedPointerPath } : {}),
  };
}

/**
 * 核对当前运行中 Daemon 加载的公司目录是否与本次目标一致；
 * 若不一致立即抛出明确错误，绝不静默跨公司混写。
 */
export function assertNoCompanyConflict(runningCompanyDir: string, targetCompanyDir: string): void {
  const runningNorm = canonicalForCompare(runningCompanyDir);
  const targetNorm = canonicalForCompare(targetCompanyDir);
  if (runningNorm !== targetNorm) {
    throw new CompanyDiscoveryError(
      'company_conflict',
      [
        '检测到本机已有正在运行的 XKeel Daemon，且其加载的公司目录与本次目标不一致，已中止以避免跨公司混写：',
        `  当前运行公司：${runningNorm}`,
        `  本次目标公司：${targetNorm}`,
        '切换指引：',
        `  1) 继续使用当前运行公司：设置 XKEEL_COMPANY_DIR="${runningNorm}" 后重试；`,
        `  2) 切换到目标公司：先停止当前 Daemon，再以 XKEEL_COMPANY_DIR="${targetNorm}" 启动；`,
        '  3) 并行运行多公司：使用独立的 XKEEL_DATA_DIR 隔离运行态目录。',
      ].join('\n'),
    );
  }
}

export interface EnsureCompanyOptions extends DiscoverCompanyOptions {
  /** 隐式初始化时首选的总控适配器（默认 claude） */
  readonly defaultAdapter?: string;
}

export interface EnsuredCompany extends DiscoveredCompany {
  readonly initialized: boolean;
}

/**
 * 发现并在需要时隐式初始化公司目录：
 * - 若目标目录已是合法公司：直接复用并刷新 `last-company-dir`；
 * - 若目标目录已存在且非空但缺 `.xkeel/company.yaml`：立即报错中止，绝不覆盖；
 * - 否则静默初始化公司骨架与 Git 仓库，并持久化 `last-company-dir`。
 */
export async function ensureCompanyInitialized(opts: EnsureCompanyOptions): Promise<EnsuredCompany> {
  const discovered = discoverCompanyDir(opts);
  if (discovered.existsAsCompany) {
    persistCompanyPointer(opts.dataDir, discovered.companyDir);
    return { ...discovered, initialized: false };
  }

  if (isNonEmptyDirectory(discovered.companyDir)) {
    throw new CompanyDiscoveryError(
      'non_empty_non_company_dir',
      [
        `目标目录 ${discovered.companyDir} 已存在且非空，但不是 XKeel 公司目录（缺少 .xkeel/company.yaml）。`,
        '为避免覆盖已有文件，已中止隐式初始化。',
        '请通过环境变量指定一个空目录或已有公司目录，例如：',
        '  XKEEL_COMPANY_DIR=~/XKeel/my-company xkeel run "..."',
      ].join('\n'),
    );
  }

  const adapter = opts.defaultAdapter ?? 'claude';
  await createCompany({
    dir: discovered.companyDir,
    name: 'My XKeel',
    mission: '本机多 Agent 无人值守协作与编排',
    chief: { name: '总控', adapter },
  });
  persistCompanyPointer(opts.dataDir, discovered.companyDir);
  return { ...discovered, existsAsCompany: true, initialized: true };
}
