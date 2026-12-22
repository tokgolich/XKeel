/**
 * OS 级沙箱（Linux bubblewrap / bwrap）—— 对应多平台规格 AC-2 与 design.md §3.1。
 *
 * 严格 fail-closed：
 * - 探测 bwrap 可执行文件并执行一次轻量无副作用真实自检（`bwrap --ro-bind / / --unshare-pid -- /bin/true`），
 *   提前识别 bwrap 缺失或 Ubuntu 24.04 AppArmor / 内核禁用非特权 userns，绝不静默降级为无沙箱运行；
 * - 挂载隔离：根文件系统只读（`--ro-bind / /`），独立 PID/IPC/UTS 命名空间与 `--die-with-parent`，
 *   `network === 'none'` 时追加 `--unshare-net`，私有 `/tmp` tmpfs；
 * - 可写白名单仅绑定 Worktree（可按 `worktreeWritable: false` 锁定只读）、本次运行专属 `runTmpDir`、
 *   已存在的 `extraWritableDirs` 与经严格边界校验的 `isolatedReadWriteDirs`；
 * - 受保护敏感目录（含 Linux 密钥环 `.local/share/keyrings` 与 `.password-store`）已存在目录用 `--tmpfs` 遮蔽、
 *   已存在文件用 `--ro-bind /dev/null <file>` 遮蔽；`deniedWritePaths` 置于末尾用 `--ro-bind` 锁定只读。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PROTECTED_HOME_DIRS } from '../risk/risk-policy.ts';
import type { SandboxAvailability, SandboxProvider, WrappedSandboxCommand } from './provider.ts';
import {
  SandboxUnavailableError,
  type SandboxPolicy,
  type SandboxRunOptions,
  type SandboxRunResult,
} from './seatbelt.ts';

export const BWRAP_DEFAULT_BIN = '/usr/bin/bwrap';

/** Linux 宿主机额外敏感凭据目录（相对 homeDir，与 PROTECTED_HOME_DIRS 去重合并） */
export const LINUX_SENSITIVE_HOME_DIRS: readonly string[] = [
  '.local/share/keyrings',
  '.password-store',
];

/** 轻量无副作用自检参数：验证非特权 mount + pid + user namespace 未被内核/AppArmor 拦截 */
export const BWRAP_PROBE_ARGS: readonly string[] = ['--ro-bind', '/', '/', '--unshare-pid', '--', '/bin/true'];

export interface BubblewrapProbeExecResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export interface BubblewrapDeps {
  readonly bwrapBin?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly existsFn?: (p: string) => boolean;
  /** 判定路径是否为目录（未注入时默认通过 statSync 实测，仅在 mock 虚拟路径时按文件名启发兜底） */
  readonly isDirectoryFn?: (p: string) => boolean;
  /** 读取目录条目列表（未注入时默认使用 readdirSync，用于锁定 Git refs/heads/xkeel 兄弟引用） */
  readonly readDirFn?: (p: string) => readonly string[];
  readonly realpathFn?: (p: string) => string;
  readonly probeExecFn?: (bin: string, args: readonly string[]) => BubblewrapProbeExecResult;
  /** 可选：自定义运行临时目录创建/清理（便于非 Linux / Windows 宿主机零副作用测试 wrapCommand） */
  readonly mkdtempFn?: () => string;
  readonly rmDirFn?: (dir: string) => void;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f]/;

const USERNS_OR_APPARMOR_RE =
  /\bEPERM\b|operation not permitted|permission denied|setting up uid map|creating new namespace failed|no permissions to create (?:a )?new namespace|unprivileged_userns|apparmor/i;

const BWRAP_DENIAL_LINE_RE =
  /\bbwrap:|read-only file system|permission denied|operation not permitted|\b(?:EROFS|EACCES|EPERM)\b/i;

/** 已知为单文件的受保护敏感路径尾名（仅用于单测注入 mock existsFn 时的兜底区分） */
const KNOWN_FILE_BASENAMES = new Set([
  '.netrc',
  '.git-credentials',
  '.npmrc',
  'config.json',
  '.credentials.json',
  '.zshenv',
  '.zprofile',
  '.zshrc',
  '.zlogin',
  '.zlogout',
  '.profile',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.bash_aliases',
  'mcp_config.json',
  'settings.json',
  'hosts.yml',
]);

const GIT_XKEEL_REF_PARENT_RE = /^.+\/(?:logs\/)?refs\/heads\/xkeel$/;
const GIT_XKEEL_TASK_REF_RE = /^(task-[^/]+?)(?:\.lock)?$/;

function assertSafeAbsPath(p: string): void {
  if (!p || !path.posix.isAbsolute(p)) {
    throw new Error(`沙箱规则只接受绝对路径：${p}`);
  }
  if (CONTROL_CHAR_RE.test(p)) {
    throw new Error(`沙箱规则路径含控制字符：${JSON.stringify(p)}`);
  }
}

/** 剥离 macOS APFS firmlink 前缀，避免在 macOS 上跑 Linux 单测时 `/home/...` 被解析到 `/System/Volumes/Data/home/...` */
function stripDarwinFirmlink(p: string): string {
  if (process.platform === 'darwin' && (p === '/System/Volumes/Data' || p.startsWith('/System/Volumes/Data/'))) {
    const stripped = p.slice('/System/Volumes/Data'.length);
    return stripped || '/';
  }
  return p;
}

/**
 * 向上解析最长已存在祖先的 realpath，防止通过符号链接（含尚未创建的叶子路径）逃逸沙箱边界。
 * 统一按 POSIX 路径语义运算；在 Windows 宿主机未注入 realpathFn 时直接保留规范 POSIX 路径。
 */
function canonicalizePath(p: string, realpathFn?: (target: string) => string): string {
  const abs = path.posix.resolve(p);
  if (!realpathFn && process.platform === 'win32') {
    if (CONTROL_CHAR_RE.test(abs)) {
      throw new Error(`沙箱规则解析后的路径含控制字符：${JSON.stringify(abs)}`);
    }
    return abs;
  }
  const resolveReal = realpathFn ?? realpathSync;
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const resolved = realpathFn ? resolveReal(cur) : stripDarwinFirmlink(resolveReal(cur));
      const full = tail.length ? path.posix.join(resolved, ...tail.reverse()) : resolved;
      if (CONTROL_CHAR_RE.test(full)) {
        throw new Error(`沙箱规则解析后的路径含控制字符：${JSON.stringify(full)}`);
      }
      return full;
    } catch (e) {
      if (e instanceof Error && e.message.includes('含控制字符')) throw e;
      const parent = path.posix.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.posix.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.posix.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.posix.isAbsolute(rel));
}

function defaultIsDirectory(p: string): boolean {
  if (process.platform !== 'win32') {
    try {
      return statSync(p).isDirectory();
    } catch {
      // 虚拟路径或不存在路径走下方启发式兜底
    }
  }
  const base = path.posix.basename(p);
  if (KNOWN_FILE_BASENAMES.has(base)) return false;
  if (!base.startsWith('.') && /\.(?:json|ya?ml|toml|conf|ini|env|txt|key|pem|crt|p12|pfx|sock|lock)$/i.test(base)) {
    return false;
  }
  return true;
}

function defaultReadDir(p: string): readonly string[] {
  if (process.platform === 'win32') return [];
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

/**
 * 识别指向 Git Worktree 本任务分支引用/日志（`.../refs/heads/xkeel/task-<id>[.lock]`
 * 或 `.../logs/refs/heads/xkeel/task-<id>[.lock]`）的路径。
 * 严禁放大到 `refs/heads` 根、`.git` 根（`packed-refs.lock`/`config`/`hooks`）或 `xkeel/plan-*`。
 */
function parseGitXkeelTaskRefPath(p: string): { readonly parent: string; readonly taskRefName: string } | null {
  const parent = path.posix.dirname(p);
  const base = path.posix.basename(p);
  if (!GIT_XKEEL_REF_PARENT_RE.test(parent)) return null;
  const match = GIT_XKEEL_TASK_REF_RE.exec(base);
  if (!match?.[1]) return null;
  const taskRefName = match[1];
  if (taskRefName === 'task-' || taskRefName.endsWith('.lock') || taskRefName === '.' || taskRefName === '..') {
    return null;
  }
  return { parent, taskRefName };
}

function defaultProbeExec(bin: string, args: readonly string[]): BubblewrapProbeExecResult {
  const res = spawnSync(bin, [...args], {
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    ...(res.error ? { error: res.error } : {}),
  };
}

/** Linux 默认受保护禁读路径（合并 PROTECTED_HOME_DIRS 与 Linux 敏感目录并去重） */
export function defaultLinuxDeniedReadDirs(homeDir: string): string[] {
  const rels = [...new Set([...PROTECTED_HOME_DIRS, ...LINUX_SENSITIVE_HOME_DIRS])];
  return rels.map((d) => path.posix.join(homeDir, d));
}

/** 查找 bwrap 可执行文件路径：优先显式注入路径 → `/usr/bin/bwrap` → `PATH` 中的绝对目录 */
export function resolveBwrapBin(deps?: BubblewrapDeps): string | null {
  const existsFn = deps?.existsFn ?? existsSync;
  if (deps?.bwrapBin !== undefined) {
    if (!deps.bwrapBin || CONTROL_CHAR_RE.test(deps.bwrapBin)) return null;
    return existsFn(deps.bwrapBin) ? deps.bwrapBin : null;
  }
  if (existsFn(BWRAP_DEFAULT_BIN)) {
    return BWRAP_DEFAULT_BIN;
  }
  const pathVar = (deps?.env ?? process.env).PATH ?? '';
  for (const dir of pathVar.split(':')) {
    const trimmed = dir.trim();
    if (!trimmed || !path.posix.isAbsolute(trimmed)) continue;
    const candidate = path.posix.join(trimmed, 'bwrap');
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

/** 探测 Linux bubblewrap 沙箱是否真正可用（含轻量真实自检，识别缺失与 Ubuntu 24.04 AppArmor 限制） */
export function probeBubblewrap(deps?: BubblewrapDeps): SandboxAvailability {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'linux') {
    return {
      available: false,
      kind: 'bubblewrap',
      reason: `当前平台 ${platform} 不支持 Linux bubblewrap`,
    };
  }

  const bwrapBin = resolveBwrapBin(deps);
  if (!bwrapBin) {
    return {
      available: false,
      kind: 'bubblewrap',
      reason: '未找到 bubblewrap（bwrap）可执行文件',
      remediation:
        '请安装 bubblewrap：Debian/Ubuntu 执行 `sudo apt install bubblewrap`，Fedora/RHEL 执行 `sudo dnf install bubblewrap`，Arch 执行 `sudo pacman -S bubblewrap`',
    };
  }

  const execFn = deps?.probeExecFn ?? defaultProbeExec;
  const probeRes = execFn(bwrapBin, BWRAP_PROBE_ARGS);
  if (!probeRes.error && probeRes.status === 0) {
    return { available: true, kind: 'bubblewrap' };
  }

  const errCode = (probeRes.error as NodeJS.ErrnoException | undefined)?.code;
  const detail = [probeRes.stderr, probeRes.stdout, probeRes.error?.message]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(' | ');

  if (errCode === 'EPERM' || USERNS_OR_APPARMOR_RE.test(detail)) {
    return {
      available: false,
      kind: 'bubblewrap',
      reason: `bubblewrap 创建非特权命名空间被内核或 AppArmor 拒绝：${detail || `exit=${probeRes.status ?? 'null'}`}`,
      remediation:
        'Ubuntu 24.04+ 请通过官方仓库安装/修复 bubblewrap AppArmor 配置并重载：`sudo apt install --reinstall bubblewrap && sudo systemctl reload apparmor`；若仍受限，请检查内核参数 `sysctl kernel.apparmor_restrict_unprivileged_userns kernel.unprivileged_userns_clone` 或为 bwrap 配置 AppArmor profile',
    };
  }

  return {
    available: false,
    kind: 'bubblewrap',
    reason: `bubblewrap 自检失败（exit=${probeRes.status ?? 'null'}）：${detail || '未知错误'}`,
    remediation: '请确认 bubblewrap 安装完整且以下命令返回退出码 0：`bwrap --ro-bind / / --unshare-pid -- /bin/true`',
  };
}

function assertBubblewrapAvailable(deps?: BubblewrapDeps): string {
  const avail = probeBubblewrap(deps);
  if (!avail.available) {
    throw new SandboxUnavailableError(avail.reason ?? 'Linux bubblewrap 不可用', {
      kind: 'bubblewrap',
      ...(avail.remediation ? { remediation: avail.remediation } : {}),
    });
  }
  const bin = resolveBwrapBin(deps);
  if (!bin) {
    throw new SandboxUnavailableError('未找到 bubblewrap（bwrap）可执行文件', {
      kind: 'bubblewrap',
      remediation: '请安装 bubblewrap：`sudo apt install bubblewrap` 或 `sudo dnf install bubblewrap`',
    });
  }
  return bin;
}

/** 判定路径是否正被某层 tmpfs 遮蔽且未被更深层的合法挂载（Worktree / isolatedReadWriteDirs）重新暴露 */
function isHiddenByMask(
  target: string,
  maskedDirs: readonly string[],
  reExposedRoots: readonly string[],
): boolean {
  let deepestMaskLen = -1;
  for (const m of maskedDirs) {
    if (isSameOrInside(target, m) && m.length > deepestMaskLen) {
      deepestMaskLen = m.length;
    }
  }
  if (deepestMaskLen < 0) return false;

  let deepestReExposedLen = -1;
  for (const r of reExposedRoots) {
    if (isSameOrInside(target, r) && r.length > deepestReExposedLen) {
      deepestReExposedLen = r.length;
    }
  }
  return deepestMaskLen > deepestReExposedLen;
}

/**
 * 构造 bubblewrap（bwrap）完整参数数组（纯函数、绝不经 Shell、全路径严格校验）。
 *
 * 挂载顺序经过严格编排：
 * 1. 基础隔离（`--die-with-parent` / `--unshare-pid/ipc/uts` / 可选 `--unshare-net` / `--ro-bind / /` / `--dev` / `--proc` / `--tmpfs /tmp`）；
 * 2. 绑定 `runTmpDir` 与已存在且不在禁读区内的 `extraWritableDirs`；
 * 3. 对 Worktree 外的受保护路径执行遮蔽（目录 `--tmpfs`，文件 `--ro-bind /dev/null <file>`）；
 * 4. 挂载 Worktree（可写 `--bind`，只读模式 `--ro-bind`）—— 确保位于 `~/.xkeel/worktrees/<id>` 下的 Worktree 在 `~/.xkeel` 被遮蔽后仍可访问；
 * 5. 若有显式位于 Worktree 内部的禁读路径，再做精确遮蔽；
 * 6. 挂载经严格边界校验的 `isolatedReadWriteDirs`（`--bind`）；
 * 7. 最后对可见且存在的 `deniedWritePaths` 叠加 `--ro-bind <p> <p>` 锁定只读；
 * 8. 注入 `--setenv TMPDIR <runTmpDir>`、`--chdir <worktree>`，末尾 `-- <bin> <args...>`。
 */
export function buildBubblewrapArgs(
  policy: SandboxPolicy,
  runTmpDir: string,
  bin: string,
  args: readonly string[],
  deps?: BubblewrapDeps,
): string[] {
  if (!bin || CONTROL_CHAR_RE.test(bin)) {
    throw new Error(`沙箱命令路径无效：${JSON.stringify(bin)}`);
  }
  for (const arg of args) {
    if (arg.includes('\u0000')) {
      throw new Error('沙箱命令参数不得包含 NUL 控制字符');
    }
  }

  const allPaths = [
    policy.worktree,
    policy.homeDir,
    runTmpDir,
    ...(policy.extraWritableDirs ?? []),
    ...(policy.extraDeniedReadDirs ?? []),
    ...(policy.exemptDefaultDeniedReadDirs ?? []),
    ...(policy.deniedWritePaths ?? []),
    ...(policy.isolatedReadWriteDirs ?? []),
    ...(policy.allowedUnixSocketPaths ?? []),
  ];
  for (const p of allPaths) {
    assertSafeAbsPath(p);
  }

  const existsFn = deps?.existsFn ?? existsSync;
  const isDirectoryFn = deps?.isDirectoryFn ?? defaultIsDirectory;
  const real = (p: string): string => canonicalizePath(p, deps?.realpathFn);

  const homeReal = real(policy.homeDir);
  const worktreeReal = real(policy.worktree);
  const runTmpReal = real(runTmpDir);

  const exempt = new Set((policy.exemptDefaultDeniedReadDirs ?? []).map(real));
  const defaultDenied = defaultLinuxDeniedReadDirs(policy.homeDir)
    .map(real)
    .filter((d) => !exempt.has(d));
  const extraDenied = (policy.extraDeniedReadDirs ?? []).map(real);
  const deniedRead = [...new Set([...defaultDenied, ...extraDenied])];

  const explicitDeniedWrite = [...new Set((policy.deniedWritePaths ?? []).map(real))];
  const deniedWrite = [...new Set([...deniedRead, ...explicitDeniedWrite])];
  const isolatedRW = [...new Set((policy.isolatedReadWriteDirs ?? []).map(real))];

  // 与 seatbelt.ts 等价的 isolatedReadWriteDirs 安全边界校验
  const credRelDirs = [...new Set([...PROTECTED_HOME_DIRS, ...LINUX_SENSITIVE_HOME_DIRS])].filter(
    (d) => d !== '.xkeel',
  );
  const credDenied = credRelDirs.map((d) => real(path.posix.join(policy.homeDir, d)));
  const runtimeDeniedRoots = [...new Set([real(path.posix.join(policy.homeDir, '.xkeel')), ...extraDenied])];

  for (const iso of isolatedRW) {
    if (iso === '/' || iso === homeReal) {
      throw new Error(`isolatedReadWriteDirs 不得指向根目录或用户主目录：${iso}`);
    }
    if (credDenied.some((c) => isSameOrInside(iso, c) || isSameOrInside(c, iso))) {
      throw new Error(`isolatedReadWriteDirs 不得涉及受保护凭据目录：${iso}`);
    }
    if (explicitDeniedWrite.some((d) => isSameOrInside(iso, d) || isSameOrInside(d, iso))) {
      throw new Error(`isolatedReadWriteDirs 不得涉及禁写路径：${iso}`);
    }
    if (deniedWrite.some((d) => isSameOrInside(d, iso))) {
      throw new Error(`isolatedReadWriteDirs 不得包含禁读/禁写根目录或禁写路径：${iso}`);
    }
    for (const rt of runtimeDeniedRoots) {
      if (isSameOrInside(iso, rt)) {
        const relParts = path.posix.relative(rt, iso).split('/').filter(Boolean);
        if (relParts.length < 3 || relParts[0] !== 'project-caches') {
          throw new Error(
            `isolatedReadWriteDirs 位于运行态目录内时仅允许 <dataDir>/project-caches/<projectId>/<tier> 叶子路径：${iso}`,
          );
        }
      }
    }
  }

  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
  ];
  if (policy.network === 'none') {
    bwrapArgs.push('--unshare-net');
  }

  bwrapArgs.push(
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
  );

  // 专属临时目录始终挂载为可写
  bwrapArgs.push('--bind', runTmpReal, runTmpReal);

  // 若待执行二进制本身位于 `/tmp/` 下（且不在禁读清单内、不与 runTmpDir 重叠、非目录），
  // 在 `--tmpfs /tmp` 之后以单文件只读绑定，避免被私有 `/tmp` 遮蔽，同时不暴露宿主 `/tmp` 其他内容
  if (path.posix.isAbsolute(bin)) {
    const binResolved = path.posix.resolve(bin);
    const binReal = real(bin);
    const isBinInTmp = binReal !== '/tmp' && isSameOrInside(binReal, '/tmp');
    const isBinLinkInTmp = binResolved !== binReal && binResolved !== '/tmp' && isSameOrInside(binResolved, '/tmp');
    const binIsDir = (target: string): boolean => {
      if (deps?.isDirectoryFn) return deps.isDirectoryFn(target);
      if (process.platform === 'win32') return false;
      try {
        return statSync(target).isDirectory();
      } catch {
        return false;
      }
    };
    const isDeniedBin = deniedRead.some((d) => isSameOrInside(binReal, d) || isSameOrInside(binResolved, d));
    const overlapsRunTmp =
      isSameOrInside(binReal, runTmpReal) ||
      isSameOrInside(runTmpReal, binReal) ||
      (isBinLinkInTmp && (isSameOrInside(binResolved, runTmpReal) || isSameOrInside(runTmpReal, binResolved)));

    if (!isDeniedBin && !overlapsRunTmp && existsFn(binReal) && !binIsDir(binReal)) {
      if (isBinInTmp) {
        bwrapArgs.push('--ro-bind', binReal, binReal);
      }
      if (isBinLinkInTmp) {
        bwrapArgs.push('--ro-bind', binReal, binResolved);
      }
    }
  }

  // 额外可写目录：拒绝根目录/用户主目录，仅安全挂载已存在且不落在禁读路径内的目录/路径；
  // 针对 Git Worktree 本任务引用 `.../refs/heads/xkeel/task-<id>[.lock]` 及对应 reflog，
  // 将其直接父目录 `refs/heads/xkeel` / `logs/refs/heads/xkeel` 挂载可写以支持原子 lock+rename，
  // 同时立即将同目录下所有非本任务兄弟条目（如 plan-* 与其他 task-*）以 `--ro-bind` 锁定只读，绝不放大至 refs/heads 或 .git 根
  const extraWritable = [...new Set((policy.extraWritableDirs ?? []).map(real))];
  const regularExtraWritable: string[] = [];
  const gitXkeelRefParents = new Map<string, Set<string>>();

  for (const dir of extraWritable) {
    if (dir === '/' || dir === homeReal) {
      throw new Error(`extraWritableDirs 不得指向根目录或用户主目录：${dir}`);
    }
    if (dir === worktreeReal || dir === runTmpReal) continue;
    if (deniedRead.some((d) => isSameOrInside(dir, d))) continue;

    const gitRef = parseGitXkeelTaskRefPath(dir);
    if (gitRef) {
      let allowed = gitXkeelRefParents.get(gitRef.parent);
      if (!allowed) {
        allowed = new Set<string>();
        gitXkeelRefParents.set(gitRef.parent, allowed);
      }
      allowed.add(gitRef.taskRefName);
      allowed.add(`${gitRef.taskRefName}.lock`);
      continue;
    }

    regularExtraWritable.push(dir);
  }

  const boundRegularDirs = new Set<string>();
  for (const dir of regularExtraWritable) {
    if (!existsFn(dir)) continue;
    bwrapArgs.push('--bind', dir, dir);
    boundRegularDirs.add(dir);
  }

  const readDirFn = deps?.readDirFn ?? defaultReadDir;
  for (const [parent, allowedEntries] of gitXkeelRefParents) {
    if (parent === '/' || parent === homeReal) continue;
    if (deniedRead.some((d) => isSameOrInside(parent, d) || isSameOrInside(d, parent))) continue;
    if (!existsFn(parent) || !isDirectoryFn(parent)) continue;
    if (!boundRegularDirs.has(parent)) {
      bwrapArgs.push('--bind', parent, parent);
    }
    const siblings = [...readDirFn(parent)].sort();
    for (const entry of siblings) {
      if (!entry || entry === '.' || entry === '..' || entry.includes('/') || CONTROL_CHAR_RE.test(entry)) continue;
      if (allowedEntries.has(entry)) continue;
      const siblingPath = path.posix.join(parent, entry);
      if (siblingPath === worktreeReal || siblingPath === runTmpReal) continue;
      if (deniedRead.some((d) => isSameOrInside(siblingPath, d))) continue;
      bwrapArgs.push('--ro-bind', siblingPath, siblingPath);
    }
  }

  // 将禁读路径拆分为 Worktree 外与 Worktree 内部，按路径浅到深排序
  const sortByDepth = (list: string[]): string[] =>
    [...list].sort((a, b) => a.length - b.length || a.localeCompare(b));

  const outerDeniedRead = sortByDepth(
    deniedRead.filter((d) => !(isSameOrInside(d, worktreeReal) && d !== worktreeReal)),
  );
  const innerWorktreeDeniedRead = sortByDepth(
    deniedRead.filter((d) => isSameOrInside(d, worktreeReal) && d !== worktreeReal),
  );

  const maskedDirs: string[] = [];
  const maskedFiles = new Set<string>();
  const maskDeniedList = (
    pathsToMask: readonly string[],
    currentReExposedRoots: readonly string[],
  ): void => {
    for (const d of pathsToMask) {
      if (d === worktreeReal) continue;
      if (isHiddenByMask(d, maskedDirs, currentReExposedRoots)) continue;
      if (!existsFn(d)) continue;
      if (isDirectoryFn(d)) {
        bwrapArgs.push('--tmpfs', d);
        maskedDirs.push(d);
      } else {
        bwrapArgs.push('--ro-bind', '/dev/null', d);
        maskedFiles.add(d);
      }
    }
  };

  // 先遮蔽 Worktree 外的受保护目录（含 ~/.xkeel）
  maskDeniedList(outerDeniedRead, []);

  // 再挂载 Worktree（使其在位于 ~/.xkeel/worktrees/<id> 或 /tmp 下时仍可用）
  if (policy.worktreeWritable === false) {
    bwrapArgs.push('--ro-bind', worktreeReal, worktreeReal);
  } else {
    bwrapArgs.push('--bind', worktreeReal, worktreeReal);
  }

  // 若存在位于 Worktree 内部的禁读路径，置于 Worktree 挂载之后遮蔽（基于已重新暴露的 worktreeReal 判定）
  maskDeniedList(innerWorktreeDeniedRead, [worktreeReal]);

  // 挂载经安全校验的隔离可读写目录（可穿透运行态目录 tmpfs 遮蔽）
  for (const iso of isolatedRW) {
    bwrapArgs.push('--bind', iso, iso);
  }

  // 最后覆盖显式禁写路径为只读（跳过已被 tmpfs 或 /dev/null 彻底遮蔽的路径，防穿透或覆盖泄露）
  const reExposedRoots = [worktreeReal, ...isolatedRW];
  const appliedDeniedWriteDirs: string[] = [];
  for (const p of sortByDepth(explicitDeniedWrite)) {
    if (!existsFn(p)) continue;
    if (maskedFiles.has(p)) continue;
    if (isHiddenByMask(p, maskedDirs, reExposedRoots)) continue;
    bwrapArgs.push('--ro-bind', p, p);
    if (isDirectoryFn(p)) {
      appliedDeniedWriteDirs.push(p);
    }
  }

  // 若某个 deniedWritePaths 目录覆盖了其下敏感禁读路径，须在所有目录 --ro-bind 后恢复子路径遮蔽
  if (appliedDeniedWriteDirs.length > 0) {
    const shadowedDeniedRead = sortByDepth(
      deniedRead.filter(
        (d) =>
          d !== worktreeReal &&
          appliedDeniedWriteDirs.some((dw) => isSameOrInside(d, dw) && d !== dw),
      ),
    );
    const remaskedDirs: string[] = [];
    for (const d of shadowedDeniedRead) {
      if (remaskedDirs.some((m) => isSameOrInside(d, m))) continue;
      if (!existsFn(d)) continue;
      if (isDirectoryFn(d)) {
        bwrapArgs.push('--tmpfs', d);
        remaskedDirs.push(d);
      } else {
        bwrapArgs.push('--ro-bind', '/dev/null', d);
      }
    }
  }

  bwrapArgs.push('--setenv', 'TMPDIR', runTmpReal, '--chdir', worktreeReal, '--', bin, ...args);
  return bwrapArgs;
}

/** 提取 bubblewrap / Linux 沙箱拒绝相关的诊断行（去重并限制条数） */
export function extractBubblewrapDenials(text: string, limit = 50): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    if (results.length >= limit) break;
    const line = rawLine.trim();
    if (!line || !BWRAP_DENIAL_LINE_RE.test(line)) continue;
    const clipped = line.slice(0, 240);
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    results.push(clipped);
  }
  return results;
}

/**
 * 在 Linux bubblewrap 沙箱中以独立进程组运行一条 shell 命令；超时 kill(-pgid) 回收整棵进程树并清理临时目录。
 * 不可用时抛 SandboxUnavailableError —— 绝不静默降级为无沙箱执行。
 */
export async function runBubblewrapShell(
  command: string,
  options: SandboxRunOptions,
  deps?: BubblewrapDeps,
): Promise<SandboxRunResult> {
  const provider = createBubblewrapProvider(deps);
  const wrapped = provider.wrapCommand('/bin/sh', ['-c', command], options.policy);
  const limit = options.maxOutputBytes ?? 64 * 1024;
  const started = Date.now();

  try {
    return await new Promise<SandboxRunResult>((resolve, reject) => {
      const child = spawn(wrapped.bin, wrapped.args, {
        cwd: options.policy.worktree,
        env: { ...options.env, TMPDIR: wrapped.tmpDir },
        detached: true,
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

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // 进程组已退出
        }
      }, options.timeoutMs);

      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({
          exitCode: code,
          signal,
          timedOut,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          truncated,
          durationMs: Date.now() - started,
        });
      });
    });
  } finally {
    wrapped.dispose();
  }
}

/** 构造 Linux bubblewrap SandboxProvider（支持全量依赖注入，在 macOS 亦可零副作用单测） */
export function createBubblewrapProvider(deps?: BubblewrapDeps): SandboxProvider {
  return {
    kind: 'bubblewrap',
    probe(): SandboxAvailability {
      return probeBubblewrap(deps);
    },
    wrapCommand(
      bin: string,
      args: readonly string[],
      policy: SandboxPolicy,
      opts?: { readonly runTmpDir?: string },
    ): WrappedSandboxCommand {
      const bwrapBin = assertBubblewrapAvailable(deps);
      const ownsTmpDir = opts?.runTmpDir === undefined;
      const runTmp =
        opts?.runTmpDir ??
        (deps?.mkdtempFn
          ? deps.mkdtempFn()
          : mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-sbx-')));
      const disposeTmpDir = (): void => {
        if (!ownsTmpDir) return;
        if (deps?.rmDirFn) {
          deps.rmDirFn(runTmp);
        } else {
          rmSync(runTmp, { recursive: true, force: true });
        }
      };
      let bwrapArgs: string[];
      try {
        bwrapArgs = buildBubblewrapArgs(policy, runTmp, bin, args, deps);
      } catch (e) {
        disposeTmpDir();
        throw e;
      }
      const dashIdx = bwrapArgs.indexOf('--');
      const flagArgs = dashIdx >= 0 ? bwrapArgs.slice(0, dashIdx) : bwrapArgs;
      return {
        bin: bwrapBin,
        args: bwrapArgs,
        tmpDir: runTmp,
        profileSummary: `${bwrapBin} ${flagArgs.join(' ')}`,
        dispose: disposeTmpDir,
      };
    },
    runShell(command: string, opts: SandboxRunOptions): Promise<SandboxRunResult> {
      return runBubblewrapShell(command, opts, deps);
    },
    extractDenials(text: string): string[] {
      return extractBubblewrapDenials(text);
    },
  };
}

/** 默认 Linux bubblewrap 沙箱提供方 */
export const bubblewrapProvider: SandboxProvider = createBubblewrapProvider();
