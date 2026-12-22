/**
 * OS 级沙箱（Windows 原生沙箱辅助程序 `xkeel-win-sandbox.exe`）—— 对应多平台规格 AC-3 与 design.md §3.1。
 *
 * 严格 fail-closed：
 * - 非 Windows 平台或缺少 `xkeel-win-sandbox.exe` / `--version` 探针失败时返回 `available: false` 并抛 `SandboxUnavailableError`，
 *   绝不静默降级为无沙箱运行；
 * - 策略通过 `runTmpDir/policy.json`（权限 0600，随 `dispose()` 清理）以 `--run-policy <file>` 参数数组传给 helper，
 *   避免 Windows 32KB 命令行上限与 Shell 拼接注入；
 * - Helper 在 Windows 上创建受限令牌（剥离管理员 SID 与特权 + Low Integrity `S-1-16-4096`）与绑定 `KILL_ON_JOB_CLOSE` 的 Job Object，
 *   阻断对 Worktree 与白名单外路径的未授权写入，并在超时或终止时一次性清空整棵进程树。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isFilesystemRoot,
  normalizePathForComparison,
  PROTECTED_HOME_DIRS,
  stripWindowsVerbatimPrefix,
} from '../risk/risk-policy.ts';
import type { SandboxAvailability, SandboxProvider, WrappedSandboxCommand } from './provider.ts';
import {
  SandboxUnavailableError,
  type NetworkPolicy,
  type SandboxPolicy,
  type SandboxRunOptions,
  type SandboxRunResult,
} from './seatbelt.ts';

export const WIN_SANDBOX_BIN_NAME = 'xkeel-win-sandbox.exe';
export const WIN_SANDBOX_MAX_TIMEOUT_MS = 86_400_000;

/** Windows 宿主机额外敏感凭据目录（相对 homeDir，与 PROTECTED_HOME_DIRS 去重合并） */
export const WINDOWS_SENSITIVE_HOME_DIRS: readonly string[] = [
  'AppData/Roaming/Microsoft/Credentials',
  'AppData/Local/Microsoft/Credentials',
  'AppData/Roaming/Microsoft/Protect',
  'AppData/Roaming/GitHub CLI',
  'AppData/Roaming/gnupg',
];

export interface WindowsSandboxPolicyJson {
  readonly mode: 'run';
  readonly cwd: string;
  readonly bin: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly writableDirs: readonly string[];
  readonly deniedReadDirs: readonly string[];
  readonly deniedWritePaths: readonly string[];
  readonly network: NetworkPolicy;
  readonly timeoutMs?: number;
}

export interface WindowsSandboxProbeExecResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export interface WindowsSandboxDeps {
  readonly helperBin?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly repoRoot?: string;
  readonly existsFn?: (p: string) => boolean;
  readonly realpathFn?: (p: string) => string;
  readonly probeExecFn?: (bin: string, args: readonly string[]) => WindowsSandboxProbeExecResult;
  readonly shellBin?: string;
  /** 是否强制所有路径必须为严格 Windows 盘符/UNC 绝对路径（默认在 win32 宿主机自动开启） */
  readonly strictWindowsPaths?: boolean;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;
const WINDOWS_DEVICE_NS_RE = /^(?:\\\\\.\\|\/\/\.\/|\\\\\?\\\.\\)/;
const WINDOWS_ILLEGAL_SEG_CHAR_RE = /[<>:"|?*]/;
const WINDOWS_TIMEOUT_LINE_RE = /\[xkeel-win-sandbox\]\s+error:\s+process timed out/i;
const WINDOWS_DENIAL_LINE_RE =
  /\[xkeel-win-sandbox\]|access is denied|ERROR_ACCESS_DENIED|\b(?:EACCES|EPERM)\b|拒绝访问|权限不足/i;

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const HELPER_REMEDIATION =
  '请安装包含 xkeel-win-sandbox.exe 的 XKeel Windows 版本，或在 packages/desktop/win-sandbox 执行 `cargo build --release`，或设置环境变量 XKEEL_WIN_SANDBOX_BIN 指向辅助程序';

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

function isWindowsAbsStyle(p: string): boolean {
  const s = stripWindowsVerbatimPrefix(p);
  return WINDOWS_DRIVE_ABS_RE.test(s) || WINDOWS_UNC_RE.test(s);
}

function joinMaybeWin(base: string, ...segments: string[]): string {
  return isWindowsAbsStyle(base) ? path.win32.join(base, ...segments) : path.join(base, ...segments);
}

/** 剥离 macOS APFS firmlink 前缀，避免在 macOS 单测时出现 `/System/Volumes/Data/...` 偏移 */
function stripDarwinFirmlink(p: string): string {
  if (process.platform === 'darwin' && (p === '/System/Volumes/Data' || p.startsWith('/System/Volumes/Data/'))) {
    const stripped = p.slice('/System/Volumes/Data'.length);
    return stripped || '/';
  }
  return p;
}

function assertValidWindowsSegments(raw: string, segments: readonly string[], label: string): void {
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error(`Windows 沙箱 ${label} 不得包含路径穿越段（. 或 ..）：${raw}`);
    }
    if (WINDOWS_ILLEGAL_SEG_CHAR_RE.test(seg)) {
      throw new Error(`Windows 沙箱 ${label} 包含非法字符或 NTFS ADS 冒号：${raw}`);
    }
  }
}

/**
 * 归一化并校验 Windows 沙箱路径：
 * - 拒绝空串、首尾空白、控制字符、Win32 设备命名空间（`\\.\` / `\\?\GLOBALROOT\` 等）、相对路径与 `..` 穿越段；
 * - 剥离合法 `\\?\` 与 `\\?\UNC\` 前缀；
 * - 在真机 Windows 或注入 `realpathFn` 时向上解析最长已存在祖先的 realpath，阻断符号链接/挂载点逃逸。
 */
export function normalizeWindowsSandboxPath(
  raw: string,
  label: string,
  opts?: {
    readonly realpathFn?: (p: string) => string;
    readonly strictWindowsPaths?: boolean;
  },
): string {
  if (!raw || !raw.trim()) {
    throw new Error(`Windows 沙箱 ${label} 不能为空`);
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`Windows 沙箱 ${label} 含控制字符：${JSON.stringify(raw)}`);
  }
  if (raw !== raw.trim()) {
    throw new Error(`Windows 沙箱 ${label} 不得包含首尾空白：${JSON.stringify(raw)}`);
  }
  if (WINDOWS_DEVICE_NS_RE.test(raw)) {
    throw new Error(`Windows 沙箱 ${label} 禁止使用 Win32 设备命名空间路径：${raw}`);
  }
  if (raw.startsWith('//?/')) {
    throw new Error(`Windows 沙箱 ${label} 含非法 verbatim 前缀：${raw}`);
  }

  let stripped: string;
  if (/^\\\\\?\\UNC\\/i.test(raw)) {
    stripped = `\\\\${raw.slice(8)}`;
  } else if (raw.startsWith('\\\\?\\')) {
    const rest = raw.slice(4);
    if (!WINDOWS_DRIVE_ABS_RE.test(rest)) {
      throw new Error(`Windows 沙箱 ${label} 含不支持的 verbatim 路径前缀：${raw}`);
    }
    stripped = rest;
  } else {
    stripped = raw;
  }

  const strictWin = opts?.strictWindowsPaths ?? process.platform === 'win32';
  const isWinAbs = WINDOWS_DRIVE_ABS_RE.test(stripped) || WINDOWS_UNC_RE.test(stripped);

  if (isWinAbs) {
    const unified = stripped.replaceAll('/', '\\');
    let normalized: string;
    if (WINDOWS_DRIVE_ABS_RE.test(unified)) {
      const drive = unified[0]!.toUpperCase();
      const tail = unified.slice(3);
      const segs = tail.split('\\').filter((s) => s.length > 0);
      assertValidWindowsSegments(raw, segs, label);
      normalized = segs.length === 0 ? `${drive}:\\` : `${drive}:\\${segs.join('\\')}`;
    } else {
      const rest = unified.slice(2);
      if (rest.startsWith('\\')) {
        throw new Error(`Windows 沙箱 ${label} UNC 路径格式非法：${raw}`);
      }
      const segs = rest.split('\\').filter((s) => s.length > 0);
      if (segs.length < 2) {
        throw new Error(`Windows 沙箱 ${label} UNC 路径缺少主机或共享名：${raw}`);
      }
      assertValidWindowsSegments(raw, segs, label);
      if (segs[0]!.startsWith('.') || segs[1]!.startsWith('.')) {
        throw new Error(`Windows 沙箱 ${label} UNC 主机或共享名非法：${raw}`);
      }
      normalized = `\\\\${segs.join('\\')}`;
    }

    if (opts?.realpathFn || process.platform === 'win32') {
      const resolved = canonicalizeWinOrPosix(normalized, true, opts?.realpathFn);
      if (resolved !== normalized) {
        return normalizeWindowsSandboxPath(resolved, label, {
          strictWindowsPaths: strictWin,
        });
      }
    }
    return normalized;
  }

  if (strictWin || !stripped.startsWith('/')) {
    throw new Error(`Windows 沙箱 ${label} 只接受绝对路径：${raw}`);
  }

  // 非 Windows 宿主机单测允许 POSIX 绝对路径（例如 wrapCommand 使用本机 mkdtempSync 临时目录），仍严格防穿越
  const posixSegs = stripped.split('/').filter((s) => s.length > 0);
  for (const seg of posixSegs) {
    if (seg === '.' || seg === '..') {
      throw new Error(`Windows 沙箱 ${label} 不得包含路径穿越段（. 或 ..）：${raw}`);
    }
  }
  const canonicalPosix = canonicalizeWinOrPosix(path.posix.normalize(stripped), false, opts?.realpathFn);
  if (CONTROL_CHAR_RE.test(canonicalPosix)) {
    throw new Error(`Windows 沙箱 ${label} 解析后含控制字符：${JSON.stringify(canonicalPosix)}`);
  }
  return canonicalPosix;
}

function canonicalizeWinOrPosix(
  absPath: string,
  winStyle: boolean,
  realpathFn?: (p: string) => string,
): string {
  const resolveReal = realpathFn ?? realpathSync;
  const pathMod = winStyle ? path.win32 : path.posix;
  let cur = absPath;
  const tail: string[] = [];
  for (;;) {
    try {
      const rawReal = resolveReal(cur);
      const cleaned = winStyle
        ? stripWindowsVerbatimPrefix(rawReal)
        : realpathFn
          ? rawReal
          : stripDarwinFirmlink(rawReal);
      return tail.length ? pathMod.join(cleaned, ...tail.reverse()) : cleaned;
    } catch {
      const parent = pathMod.dirname(cur);
      if (parent === cur || isFilesystemRoot(cur)) return absPath;
      tail.push(pathMod.basename(cur));
      cur = parent;
    }
  }
}

function isProtectedWindowsSystemPath(p: string): boolean {
  const norm = normalizePathForComparison(p, { caseInsensitive: true, platform: 'win32' });
  const m = /^[a-z]:\/(.*)$/.exec(norm);
  if (!m) return false;
  const rel = m[1] ?? '';
  if (!rel) return true;
  const segs = rel.split('/').filter(Boolean);
  const first = segs[0] ?? '';
  if (
    first === 'windows' ||
    first === 'program files' ||
    first === 'program files (x86)' ||
    first === 'programdata' ||
    first === 'system volume information' ||
    first === '$recycle.bin'
  ) {
    return true;
  }
  return first === 'users' && segs.length === 1;
}

function cmpPath(p: string): string {
  return normalizePathForComparison(p, { caseInsensitive: true, platform: 'win32' });
}

function isSamePathCI(a: string, b: string): boolean {
  return cmpPath(a) === cmpPath(b);
}

function isSameOrInsideCI(child: string, parent: string): boolean {
  const normChild = cmpPath(child);
  const normParent = cmpPath(parent);
  if (normChild === normParent) return true;
  if (normParent.endsWith('/')) return normChild.startsWith(normParent);
  return normChild.startsWith(`${normParent}/`);
}

function dedupPathsCI(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const key = cmpPath(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/** 大小写不敏感合并环境变量，防止 Windows 下 `Temp` / `TEMP` 或 `Path` / `PATH` 产生重复键 */
function normalizeWinEnv(
  base: Readonly<Record<string, string>>,
  overrides?: Readonly<Record<string, string>>,
): Record<string, string> {
  const byLower = new Map<string, { key: string; value: string }>();
  for (const [k, v] of Object.entries(base)) {
    byLower.set(k.toLowerCase(), { key: k, value: v });
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      byLower.set(k.toLowerCase(), { key: k, value: v });
    }
  }
  const out: Record<string, string> = {};
  for (const { key, value } of byLower.values()) {
    out[key] = value;
  }
  return out;
}

/** Windows 默认受保护禁读路径（合并 PROTECTED_HOME_DIRS 与 Windows 敏感目录并去重） */
export function defaultWindowsDeniedReadDirs(homeDir: string): string[] {
  const rels = [...new Set([...PROTECTED_HOME_DIRS, ...WINDOWS_SENSITIVE_HOME_DIRS])];
  return rels.map((rel) => joinMaybeWin(homeDir, ...rel.split('/')));
}

/**
 * 查找 Windows 沙箱辅助程序 `xkeel-win-sandbox.exe`：
 * 1. 显式注入 `deps.helperBin`；
 * 2. 环境变量 `XKEEL_WIN_SANDBOX_BIN`（若显式设置但指向不存在路径则返回 null，绝不静默回落）；
 * 3. 仓库构建与打包产物候选路径（`packages/desktop/win-sandbox/target/{release,debug}/xkeel-win-sandbox.exe` 等）。
 */
export function resolveWinSandboxBin(deps?: WindowsSandboxDeps): string | null {
  const existsFn = deps?.existsFn ?? existsSync;

  if (deps?.helperBin !== undefined) {
    const trimmed = deps.helperBin.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
    const cleaned = stripWindowsVerbatimPrefix(trimmed);
    return existsFn(cleaned) ? cleaned : null;
  }

  const env = deps?.env ?? process.env;
  const fromEnv = getEnvCaseInsensitive(env, 'XKEEL_WIN_SANDBOX_BIN')?.trim();
  if (fromEnv !== undefined && fromEnv !== '') {
    if (CONTROL_CHAR_RE.test(fromEnv)) return null;
    const cleaned = stripWindowsVerbatimPrefix(fromEnv);
    return existsFn(cleaned) ? cleaned : null;
  }

  const root = deps?.repoRoot ?? REPO_ROOT;
  const candidates = [
    joinMaybeWin(root, 'packages', 'desktop', 'win-sandbox', 'target', 'release', WIN_SANDBOX_BIN_NAME),
    joinMaybeWin(
      root,
      'packages',
      'desktop',
      'win-sandbox',
      'target',
      'x86_64-pc-windows-msvc',
      'release',
      WIN_SANDBOX_BIN_NAME,
    ),
    joinMaybeWin(root, 'packages', 'desktop', 'win-sandbox', 'target', 'debug', WIN_SANDBOX_BIN_NAME),
    joinMaybeWin(
      root,
      'packages',
      'desktop',
      'win-sandbox',
      'target',
      'x86_64-pc-windows-msvc',
      'debug',
      WIN_SANDBOX_BIN_NAME,
    ),
    joinMaybeWin(root, 'packages', 'desktop', 'src-tauri', 'bundle-resources', WIN_SANDBOX_BIN_NAME),
    joinMaybeWin(root, 'packages', 'desktop', 'src-tauri', 'target', 'release', WIN_SANDBOX_BIN_NAME),
    joinMaybeWin(root, 'packages', 'desktop', 'src-tauri', 'target', 'debug', WIN_SANDBOX_BIN_NAME),
  ];

  for (const candidate of candidates) {
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

function defaultProbeExec(bin: string, args: readonly string[]): WindowsSandboxProbeExecResult {
  const res = spawnSync(bin, [...args], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    ...(res.error ? { error: res.error } : {}),
  };
}

/** 探测 Windows 原生沙箱辅助程序是否可用（检查存在性并执行 `--version` 探针，严格 fail-closed） */
export function probeWindowsSandbox(deps?: WindowsSandboxDeps): SandboxAvailability {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      available: false,
      kind: 'windows-sandbox',
      reason: `当前平台 ${platform} 不支持 Windows 原生沙箱（需要 ${WIN_SANDBOX_BIN_NAME}）`,
      remediation: HELPER_REMEDIATION,
    };
  }

  const helperBin = resolveWinSandboxBin(deps);
  if (!helperBin) {
    const envVal = getEnvCaseInsensitive(deps?.env ?? process.env, 'XKEEL_WIN_SANDBOX_BIN')?.trim();
    const reason = envVal
      ? `环境变量 XKEEL_WIN_SANDBOX_BIN 指向的辅助程序不可用：${envVal}`
      : `未找到 Windows 原生沙箱辅助程序 ${WIN_SANDBOX_BIN_NAME}`;
    return {
      available: false,
      kind: 'windows-sandbox',
      reason,
      remediation: HELPER_REMEDIATION,
    };
  }

  const execFn = deps?.probeExecFn ?? defaultProbeExec;
  const probeRes = execFn(helperBin, ['--version']);
  if (!probeRes.error && probeRes.status === 0) {
    return { available: true, kind: 'windows-sandbox' };
  }

  const detail = [probeRes.stderr, probeRes.stdout, probeRes.error?.message]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(' | ');
  return {
    available: false,
    kind: 'windows-sandbox',
    reason: `${WIN_SANDBOX_BIN_NAME} --version 探针失败（exit=${probeRes.status ?? 'null'}）：${detail || '未知错误'}`,
    remediation: HELPER_REMEDIATION,
  };
}

function assertWindowsSandboxAvailable(deps?: WindowsSandboxDeps): string {
  const avail = probeWindowsSandbox(deps);
  if (!avail.available) {
    throw new SandboxUnavailableError(avail.reason ?? 'Windows 原生沙箱不可用', {
      kind: 'windows-sandbox',
      ...(avail.remediation ? { remediation: avail.remediation } : {}),
    });
  }
  const bin = resolveWinSandboxBin(deps);
  if (!bin) {
    throw new SandboxUnavailableError(`未找到 Windows 原生沙箱辅助程序 ${WIN_SANDBOX_BIN_NAME}`, {
      kind: 'windows-sandbox',
      remediation: HELPER_REMEDIATION,
    });
  }
  return bin;
}

export interface BuildWindowsPolicyOptions extends Pick<WindowsSandboxDeps, 'realpathFn' | 'strictWindowsPaths'> {
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

/**
 * 构造传给 `xkeel-win-sandbox.exe --run-policy` 的强校验策略 JSON 对象：
 * - 剥离 `\\?\` 前缀、拒绝相对路径/设备路径/控制字符/路径穿越；
 * - 整合 `PROTECTED_HOME_DIRS` + `WINDOWS_SENSITIVE_HOME_DIRS` + `extraDeniedReadDirs`（`exemptDefaultDeniedReadDirs` 仅豁免默认项）；
 * - 严防 `extraWritableDirs` 与 `isolatedReadWriteDirs` 绕过（与 `seatbelt.ts` / `bubblewrap.ts` 同等安全边界 + 大小写不敏感校验）。
 */
export function buildWindowsSandboxPolicy(
  policy: SandboxPolicy,
  runTmpDir: string,
  bin: string,
  args: readonly string[],
  opts?: BuildWindowsPolicyOptions,
): WindowsSandboxPolicyJson {
  for (const arg of args) {
    if (arg.includes('\u0000')) {
      throw new Error('Windows 沙箱命令参数不得包含 NUL 控制字符');
    }
  }

  if (opts?.timeoutMs !== undefined) {
    if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1 || opts.timeoutMs > WIN_SANDBOX_MAX_TIMEOUT_MS) {
      throw new Error(`Windows 沙箱 timeoutMs 越界（须为 1..${WIN_SANDBOX_MAX_TIMEOUT_MS} 的整数）：${opts.timeoutMs}`);
    }
  }

  const normOpts = {
    ...(opts?.realpathFn ? { realpathFn: opts.realpathFn } : {}),
    ...(opts?.strictWindowsPaths !== undefined ? { strictWindowsPaths: opts.strictWindowsPaths } : {}),
  };
  const norm = (p: string, label: string): string => normalizeWindowsSandboxPath(p, label, normOpts);

  const binCanon = norm(bin, 'bin');
  if (isFilesystemRoot(binCanon)) {
    throw new Error(`Windows 沙箱 bin 不得指向文件系统根目录：${binCanon}`);
  }
  const worktreeCanon = norm(policy.worktree, 'worktree');
  if (isFilesystemRoot(worktreeCanon) || isProtectedWindowsSystemPath(worktreeCanon)) {
    throw new Error(`Windows 沙箱 worktree 不得指向根目录或系统目录：${worktreeCanon}`);
  }
  const homeCanon = norm(policy.homeDir, 'homeDir');
  const runTmpCanon = norm(runTmpDir, 'runTmpDir');
  if (isFilesystemRoot(runTmpCanon) || isProtectedWindowsSystemPath(runTmpCanon)) {
    throw new Error(`Windows 沙箱 runTmpDir 不得指向根目录或系统目录：${runTmpCanon}`);
  }

  const exemptSet = new Set(
    (policy.exemptDefaultDeniedReadDirs ?? []).map((p) => cmpPath(norm(p, 'exemptDefaultDeniedReadDirs'))),
  );
  const defaultDenied = defaultWindowsDeniedReadDirs(homeCanon)
    .map((p) => norm(p, 'defaultDeniedReadDirs'))
    .filter((p) => !exemptSet.has(cmpPath(p)));
  const extraDenied = (policy.extraDeniedReadDirs ?? []).map((p) => norm(p, 'extraDeniedReadDirs'));
  const deniedReadDirs = dedupPathsCI([...defaultDenied, ...extraDenied]);

  const explicitDeniedWrite = dedupPathsCI(
    (policy.deniedWritePaths ?? []).map((p) => norm(p, 'deniedWritePaths')),
  );
  const allDeniedWrite = dedupPathsCI([...deniedReadDirs, ...explicitDeniedWrite]);

  // 与 seatbelt.ts / bubblewrap.ts 等价的 isolatedReadWriteDirs 安全边界校验（叠加大小写不敏感与 Windows 系统目录防护）
  const isolatedRW = dedupPathsCI(
    (policy.isolatedReadWriteDirs ?? []).map((p) => norm(p, 'isolatedReadWriteDirs')),
  );
  const credRelDirs = [...new Set([...PROTECTED_HOME_DIRS, ...WINDOWS_SENSITIVE_HOME_DIRS])].filter(
    (d) => d !== '.xkeel',
  );
  const credDenied = credRelDirs.map((rel) => norm(joinMaybeWin(homeCanon, ...rel.split('/')), 'credDenied'));
  const runtimeDeniedRoots = dedupPathsCI([norm(joinMaybeWin(homeCanon, '.xkeel'), 'runtimeRoot'), ...extraDenied]);

  if (credDenied.some((c) => isSameOrInsideCI(c, worktreeCanon))) {
    throw new Error(`Windows 沙箱 worktree 不得包含受保护凭据目录：${worktreeCanon}`);
  }

  for (const iso of isolatedRW) {
    if (isFilesystemRoot(iso) || isSamePathCI(iso, homeCanon) || isProtectedWindowsSystemPath(iso)) {
      throw new Error(`isolatedReadWriteDirs 不得指向根目录、系统目录或用户主目录：${iso}`);
    }
    if (credDenied.some((c) => isSameOrInsideCI(iso, c) || isSameOrInsideCI(c, iso))) {
      throw new Error(`isolatedReadWriteDirs 不得涉及受保护凭据目录：${iso}`);
    }
    if (explicitDeniedWrite.some((d) => isSameOrInsideCI(iso, d) || isSameOrInsideCI(d, iso))) {
      throw new Error(`isolatedReadWriteDirs 不得涉及禁写路径：${iso}`);
    }
    if (allDeniedWrite.some((d) => isSameOrInsideCI(d, iso))) {
      throw new Error(`isolatedReadWriteDirs 不得包含禁读/禁写根目录或禁写路径：${iso}`);
    }
    for (const rt of runtimeDeniedRoots) {
      if (isSameOrInsideCI(iso, rt)) {
        const rel = cmpPath(iso).slice(cmpPath(rt).length).replace(/^\/+/, '');
        const relParts = rel.split('/').filter(Boolean);
        if (relParts.length < 3 || relParts[0] !== 'project-caches') {
          throw new Error(
            `isolatedReadWriteDirs 位于运行态目录内时仅允许 <dataDir>/project-caches/<projectId>/<tier> 叶子路径：${iso}`,
          );
        }
      }
    }
  }

  // extraWritableDirs：拒绝根目录、系统目录、用户主目录及任意包含 deniedReadDirs 的父目录（如 AppData / .config），
  // 跳过落在禁读/禁写路径内部的项
  const extraWritableRaw = dedupPathsCI(
    (policy.extraWritableDirs ?? []).map((p) => norm(p, 'extraWritableDirs')),
  );
  const filteredExtraWritable: string[] = [];
  for (const dir of extraWritableRaw) {
    if (isFilesystemRoot(dir) || isSamePathCI(dir, homeCanon) || isProtectedWindowsSystemPath(dir)) {
      throw new Error(`extraWritableDirs 不得指向根目录、系统目录或用户主目录：${dir}`);
    }
    if (isSamePathCI(dir, worktreeCanon) || isSamePathCI(dir, runTmpCanon)) continue;
    if (deniedReadDirs.some((d) => isSameOrInsideCI(dir, d))) continue;
    if (explicitDeniedWrite.some((d) => isSameOrInsideCI(dir, d))) continue;
    if (deniedReadDirs.some((d) => isSameOrInsideCI(d, dir))) {
      throw new Error(`extraWritableDirs 不得包含禁读目录（禁止将父目录降级为可写）：${dir}`);
    }
    filteredExtraWritable.push(dir);
  }

  const writableDirs = dedupPathsCI([
    ...(policy.worktreeWritable === false ? [] : [worktreeCanon]),
    runTmpCanon,
    ...filteredExtraWritable,
    ...isolatedRW,
  ]);

  return {
    mode: 'run',
    cwd: worktreeCanon,
    bin: binCanon,
    args: [...args],
    ...(opts?.env ? { env: normalizeWinEnv(opts.env) } : {}),
    writableDirs,
    deniedReadDirs,
    deniedWritePaths: explicitDeniedWrite,
    network: policy.network,
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
}

/** 提取 Windows 原生沙箱（`[xkeel-win-sandbox]` / `Access is denied` / `ERROR_ACCESS_DENIED`）拒绝诊断行 */
export function extractWindowsSandboxDenials(text: string, limit = 50): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    if (results.length >= limit) break;
    const line = rawLine.trim();
    if (!line || !WINDOWS_DENIAL_LINE_RE.test(line)) continue;
    const clipped = line.slice(0, 240);
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    results.push(clipped);
  }
  return results;
}

function summarizePolicy(policyJson: WindowsSandboxPolicyJson): string {
  return JSON.stringify({
    mode: policyJson.mode,
    cwd: policyJson.cwd,
    bin: policyJson.bin,
    writableDirs: policyJson.writableDirs,
    deniedReadDirs: policyJson.deniedReadDirs,
    deniedWritePaths: policyJson.deniedWritePaths,
    network: policyJson.network,
    ...(policyJson.timeoutMs !== undefined ? { timeoutMs: policyJson.timeoutMs } : {}),
  });
}

function wrapWindowsCommandInternal(
  bin: string,
  args: readonly string[],
  policy: SandboxPolicy,
  opts?: {
    readonly runTmpDir?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
  },
  deps?: WindowsSandboxDeps,
): WrappedSandboxCommand {
  const helperBin = assertWindowsSandboxAvailable(deps);
  const ownsTmpDir = opts?.runTmpDir === undefined;
  const runTmp = opts?.runTmpDir ?? mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-sbx-'));
  const policyFile = path.join(runTmp, 'policy.json');

  let policyJson: WindowsSandboxPolicyJson;
  try {
    policyJson = buildWindowsSandboxPolicy(policy, runTmp, bin, args, {
      ...(deps?.realpathFn ? { realpathFn: deps.realpathFn } : {}),
      ...(deps?.strictWindowsPaths !== undefined ? { strictWindowsPaths: deps.strictWindowsPaths } : {}),
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    writeFileSync(policyFile, JSON.stringify(policyJson), { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    if (ownsTmpDir) {
      rmSync(runTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } else {
      rmSync(policyFile, { force: true, maxRetries: 5, retryDelay: 50 });
    }
    throw e;
  }

  return {
    bin: helperBin,
    args: ['--run-policy', policyFile],
    tmpDir: runTmp,
    profileSummary: summarizePolicy(policyJson),
    dispose: () => {
      if (ownsTmpDir) {
        rmSync(runTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } else {
        rmSync(policyFile, { force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  };
}

function resolveWindowsShellBin(
  optsEnv: Readonly<Record<string, string>>,
  deps?: WindowsSandboxDeps,
): string {
  if (deps?.shellBin?.trim()) return deps.shellBin.trim();
  const comspec =
    getEnvCaseInsensitive(optsEnv, 'ComSpec')?.trim() ||
    getEnvCaseInsensitive(deps?.env ?? process.env, 'ComSpec')?.trim();
  if (comspec && isWindowsAbsStyle(comspec)) {
    return stripWindowsVerbatimPrefix(comspec);
  }
  const sysRoot =
    getEnvCaseInsensitive(optsEnv, 'SystemRoot')?.trim() ||
    getEnvCaseInsensitive(deps?.env ?? process.env, 'SystemRoot')?.trim() ||
    'C:\\Windows';
  return path.win32.join(stripWindowsVerbatimPrefix(sysRoot), 'System32', 'cmd.exe');
}

/**
 * 在 Windows 原生沙箱（`xkeel-win-sandbox.exe`）中通过 `cmd.exe /d /s /c <command>` 运行一条命令：
 * - 支持超时自动经 Job Object 清理整棵进程树与临时目录回收；
 * - Helper 缺失或初始化失败时严格 fail-closed 抛 `SandboxUnavailableError`。
 */
export async function runWindowsSandboxShell(
  command: string,
  options: SandboxRunOptions,
  deps?: WindowsSandboxDeps,
): Promise<SandboxRunResult> {
  const shellBin = resolveWindowsShellBin(options.env, deps);
  const runTmp = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-sbx-'));
  const childEnv = normalizeWinEnv(options.env, {
    TEMP: runTmp,
    TMP: runTmp,
    TMPDIR: runTmp,
  });

  let wrapped: WrappedSandboxCommand;
  try {
    wrapped = wrapWindowsCommandInternal(
      shellBin,
      ['/d', '/s', '/c', command],
      options.policy,
      {
        runTmpDir: runTmp,
        env: childEnv,
        timeoutMs: options.timeoutMs,
      },
      deps,
    );
  } catch (e) {
    rmSync(runTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    throw e;
  }

  const limit = options.maxOutputBytes ?? 64 * 1024;
  const started = Date.now();

  try {
    return await new Promise<SandboxRunResult>((resolve, reject) => {
      const child = spawn(wrapped.bin, wrapped.args, {
        cwd: options.policy.worktree,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let truncated = false;
      const capture = (chunks: Buffer[], size: number, chunk: Buffer): number => {
        const room = limit - size;
        if (room <= 0) {
          truncated = true;
          return size;
        }
        if (chunk.length > room) truncated = true;
        chunks.push(chunk.subarray(0, room));
        return size + Math.min(chunk.length, room);
      };
      child.stdout.on('data', (c: Buffer) => (outBytes = capture(out, outBytes, c)));
      child.stderr.on('data', (c: Buffer) => (errBytes = capture(err, errBytes, c)));

      // 兜底定时器：主超时由 helper 内部 WaitForSingleObject + TerminateJobObject 执行，
      // 兜底定时器防止 helper 自身异常挂起（终止 helper 后内核立即关闭 Job 句柄清空整棵进程树）
      let hostTimedOut = false;
      const backupDelayMs = options.timeoutMs + 3_000;
      const timer = setTimeout(() => {
        hostTimedOut = true;
        try {
          child.kill();
        } catch {
          // 进程已退出
        }
      }, backupDelayMs);

      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8');
        const helperTimedOut = code === 124 && WINDOWS_TIMEOUT_LINE_RE.test(stderr);
        resolve({
          exitCode: code,
          signal,
          timedOut: hostTimedOut || helperTimedOut,
          stdout,
          stderr,
          truncated,
          durationMs: Date.now() - started,
        });
      });
    });
  } finally {
    wrapped.dispose();
    rmSync(runTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/** 构造 Windows 原生沙箱 SandboxProvider（支持全量依赖注入，在 macOS/Linux 亦可零副作用单测） */
export function createWindowsSandboxProvider(deps?: WindowsSandboxDeps): SandboxProvider {
  return {
    kind: 'windows-sandbox',
    probe(): SandboxAvailability {
      return probeWindowsSandbox(deps);
    },
    wrapCommand(
      bin: string,
      args: readonly string[],
      policy: SandboxPolicy,
      opts?: { readonly runTmpDir?: string },
    ): WrappedSandboxCommand {
      return wrapWindowsCommandInternal(bin, args, policy, opts, deps);
    },
    runShell(command: string, opts: SandboxRunOptions): Promise<SandboxRunResult> {
      return runWindowsSandboxShell(command, opts, deps);
    },
    extractDenials(text: string): string[] {
      return extractWindowsSandboxDenials(text);
    },
  };
}

/** 默认 Windows 原生沙箱提供方 */
export const windowsSandboxProvider: SandboxProvider = createWindowsSandboxProvider();
