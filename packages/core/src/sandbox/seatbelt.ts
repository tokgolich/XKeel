/**
 * OS 级沙箱（macOS Seatbelt / sandbox-exec）—— 对应 RFC v1.0 §6.4。
 *
 * 这是同用户下“读取与联网硬隔离”的真正防线（RiskPolicyEngine 只是意图层）：
 * - 读：默认放行，但拒绝受保护目录（~/.xkeel、~/.ssh、~/.aws、~/.gnupg、~/Library/Keychains 及调用方追加的目录）；
 * - 写：默认拒绝，只放行 Worktree、本次运行专属临时目录、少量 /dev 节点和调用方追加的目录（如包管理器缓存）；
 * - 网：none（全禁）/ localhost（仅本机回环，供测试起本地服务）/ all（不限，仅 worktree.setup 等需要下载依赖的场景）。
 * 路径一律先 realpath，防止通过符号链接绕过（已实测软链接指向受保护目录同样被拦）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PROTECTED_HOME_DIRS } from '../risk/risk-policy.ts';
import type { SandboxAvailability, SandboxKind, SandboxProvider, WrappedSandboxCommand } from './provider.ts';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** macOS 沙箱在 network=all 时默认仅放行的系统必需 Unix Socket（供系统 DNS 解析），其余一律拦截 */
export const DEFAULT_ALLOWED_UNIX_SOCKETS: readonly string[] = ['/private/var/run/mDNSResponder'];

export type NetworkPolicy = 'none' | 'localhost' | 'all';

export interface SandboxPolicy {
  /** 任务 Worktree 根目录（可写，作为 cwd） */
  readonly worktree: string;
  /** 用户主目录：受保护目录据此计算 */
  readonly homeDir: string;
  readonly network: NetworkPolicy;
  /** 额外可写目录（如 ~/.npm 缓存） */
  readonly extraWritableDirs?: readonly string[];
  /** 额外禁读目录（如公司目录下的 .xkeel） */
  readonly extraDeniedReadDirs?: readonly string[];
  /**
   * 从默认禁读清单中豁免的目录（只给 Agent 工具进程用：例如 Claude 的登录凭据在钥匙串里，
   * 必须能读 ~/Library/Keychains）。只能豁免默认清单中的项，不能借此放开 extraDeniedReadDirs。
   */
  readonly exemptDefaultDeniedReadDirs?: readonly string[];
  /** 即使位于可写目录之下也禁止写入的路径（如 Agent 自身的 settings / hooks） */
  readonly deniedWritePaths?: readonly string[];
  /** 是否允许写当前工作目录（Worktree）；主管只读轮次传 false，默认 true */
  readonly worktreeWritable?: boolean;
  /**
   * 是否放行所有路径的元数据读取（stat / 是否存在 / 大小），内容与目录列表仍按禁读规则拒绝。
   * 实测 Claude 在工作目录的上级目录不可 stat 时，权限判定会整体失败（Hook 放行也无效），Agent 进程需要开启。
   */
  readonly allowMetadataRead?: boolean;
  /**
   * 是否允许建伪终端（写 /dev/ptmx 与 /dev/ttys<数字>）。新版 agy 执行命令前必须建 PTY（2026-12-03 实测）。
   * 残余风险：规则无法限定“只写自己建的终端”，进程可向老板已打开的终端输出文字（不能注入输入）。默认关闭。
   */
  readonly allowPty?: boolean;
  /** 额外按正则放行写入的路径（SBPL regex，须匹配真实路径）；用于名字带不可预知后缀的目录 */
  readonly extraWritableRegexes?: readonly string[];
  /**
   * 位于运行态禁读/禁写目录（如 ~/.xkeel 或自定义 dataDir）之下的专属隔离可读写子目录
   * （例如每项目按信任档位隔离的 `<dataDir>/project-caches/<projectId>/<sandboxed|unsandboxed>`）。
   * 规则在 deniedRead/deniedWrite 之后显式放行；严格禁止传入根目录自身、凭据目录及其子路径或包含 deniedWritePaths 的目录。
   */
  readonly isolatedReadWriteDirs?: readonly string[];
  /** 允许沙箱内连接的 Unix Domain Socket 精确白名单（仅 network='all' 且启用加固时追加；默认只含 mDNSResponder） */
  readonly allowedUnixSocketPaths?: readonly string[];
  /** 是否启用进程信号、Mach 系统服务与 Unix Socket 加固（默认 true；对应 2026-12-16 H4 实测修复） */
  readonly hardenProcessAndMach?: boolean;
}

export class SandboxUnavailableError extends Error {
  readonly reason: string;
  readonly kind: SandboxKind | 'none';
  readonly remediation?: string;

  constructor(
    reason: string,
    opts?: { readonly kind?: SandboxKind | 'none'; readonly remediation?: string },
  ) {
    const remediation = opts?.remediation?.trim() || undefined;
    const suffix = remediation ? `\n修复指引：${remediation}` : '';
    super(`OS 级沙箱不可用：${reason}${suffix}`);
    this.name = 'SandboxUnavailableError';
    this.reason = reason;
    this.kind = opts?.kind ?? 'none';
    if (remediation !== undefined) {
      this.remediation = remediation;
    }
  }
}

/** 解析为真实路径；目录不存在或位于 Windows 宿主机（跨平台纯单测）时保留规范 POSIX 绝对路径 */
function real(p: string): string {
  const abs = path.posix.resolve(p);
  if (process.platform === 'win32') return abs;
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** SBPL 字符串字面量：拒绝控制字符，转义反斜杠与双引号 */
function sbplString(p: string): string {
  if (!path.posix.isAbsolute(p)) throw new Error(`沙箱规则只接受绝对路径：${p}`);
  if (/[\u0000-\u001f]/.test(p)) throw new Error(`沙箱规则路径含控制字符：${JSON.stringify(p)}`);
  return `"${p.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function defaultDeniedReadDirs(homeDir: string): string[] {
  return PROTECTED_HOME_DIRS.map((d) => path.posix.join(homeDir, d));
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.posix.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.posix.isAbsolute(rel));
}

/**
 * 生成 Seatbelt 配置文件。规则按“后者优先”求值：先全局放行，再收紧读、写与网络。
 * `runTmpDir` 为本次运行专属临时目录（由调用方创建，同时注入 TMPDIR）。
 */
export function buildSeatbeltProfile(policy: SandboxPolicy, runTmpDir: string): string {
  const all = [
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
  for (const p of all) {
    if (!path.posix.isAbsolute(p)) throw new Error(`沙箱规则只接受绝对路径：${p}`);
  }
  const exempt = new Set((policy.exemptDefaultDeniedReadDirs ?? []).map(real));
  const deniedRead = [...defaultDeniedReadDirs(policy.homeDir).map(real).filter((d) => !exempt.has(d)), ...(policy.extraDeniedReadDirs ?? []).map(real)];
  const writable = [...(policy.worktreeWritable === false ? [] : [policy.worktree]), runTmpDir, ...(policy.extraWritableDirs ?? [])].map(real);
  const deniedWrite = [...deniedRead, ...(policy.deniedWritePaths ?? []).map(real)];
  const isolatedRW = (policy.isolatedReadWriteDirs ?? []).map(real);
  const credDenied = PROTECTED_HOME_DIRS.filter((d) => d !== '.xkeel').map((d) => real(path.posix.join(policy.homeDir, d)));
  const runtimeDeniedRoots = [real(path.posix.join(policy.homeDir, '.xkeel')), ...(policy.extraDeniedReadDirs ?? []).map(real)];
  for (const iso of isolatedRW) {
    if (credDenied.some((c) => isSameOrInside(iso, c) || isSameOrInside(c, iso))) {
      throw new Error(`isolatedReadWriteDirs 不得涉及受保护凭据目录：${iso}`);
    }
    if (deniedWrite.some((d) => isSameOrInside(d, iso))) {
      throw new Error(`isolatedReadWriteDirs 不得包含禁读/禁写根目录或禁写路径：${iso}`);
    }
    // L1 形态校验：若位于运行态禁读目录下（如 ~/.xkeel 或自定义 dataDir），不得传集合父目录或他人 worktrees 子树
    for (const rt of runtimeDeniedRoots) {
      if (isSameOrInside(iso, rt)) {
        const relParts = path.posix.relative(rt, iso).split('/').filter(Boolean);
        if (relParts.length < 3 || relParts[0] !== 'project-caches') {
          throw new Error(`isolatedReadWriteDirs 位于运行态目录内时仅允许 <dataDir>/project-caches/<projectId>/<tier> 叶子路径：${iso}`);
        }
      }
    }
  }

  const lines = [
    '(version 1)',
    '(allow default)',
    // 读：拒绝受保护目录
    `(deny file-read* ${deniedRead.map((d) => `(subpath ${sbplString(d)})`).join(' ')})`,
    ...(policy.allowMetadataRead ? ['(allow file-read-metadata)'] : []),
    // 写：默认全拒，再放行白名单
    '(deny file-write*)',
    `(allow file-write* ${writable.map((d) => `(subpath ${sbplString(d)})`).join(' ')}` +
      ' (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (subpath "/dev/fd"))',
    // 受保护目录与显式禁写路径即便位于可写目录之下也不可写（最后声明，优先级最高）
    `(deny file-write* ${deniedWrite.map((d) => `(subpath ${sbplString(d)})`).join(' ')})`,
    // 本任务 Worktree 优先：默认运行态目录 ~/.xkeel/worktrees/ 本身在禁读清单里，这里单独放行本 Worktree
    `(allow file-read* (subpath ${sbplString(real(policy.worktree))}))`,
    ...(policy.worktreeWritable === false ? [] : [`(allow file-write* (subpath ${sbplString(real(policy.worktree))}))`]),
    ...(isolatedRW.length
      ? [
          `(allow file-read* ${isolatedRW.map((d) => `(subpath ${sbplString(d)})`).join(' ')})`,
          `(allow file-write* ${isolatedRW.map((d) => `(subpath ${sbplString(d)})`).join(' ')})`,
        ]
      : []),
    ...(policy.allowPty ? ['(allow file-write* (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))'] : []),
    ...(policy.extraWritableRegexes?.length ? [`(allow file-write* ${policy.extraWritableRegexes.map((r) => `(regex #"${r.replaceAll('"', '\\"')}")`).join(' ')})`] : []),
  ];

  if (policy.network === 'none') {
    lines.push('(deny network*)');
  } else if (policy.network === 'localhost') {
    // 注意：不能写 `(allow network* (local ip "localhost:*"))` —— 实测它会连带放行对外网的出站连接
    lines.push(
      '(deny network*)',
      '(allow network-outbound (remote ip "localhost:*"))',
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
    );
  }

  if (policy.hardenProcessAndMach !== false) {
    // 2026-12-16 H4 + M4 实测加固：
    // 1. (deny signal) + (allow signal (target same-sandbox))：
    //    实测阻断向外部进程、非 detached 父进程（Daemon）与跨沙箱实例发送 SIGUSR1/SIGTERM，
    //    同时完整保留同一沙箱进程树内（含 detached 子进程组中的孙进程）信号回收，无孤儿进程残留；
    // 2. 禁 LaunchServices / lsd.* / coreservices.* / launchd.domain.user / AppleEvents Mach 查找，
    //    叠加原生 (deny lsopen) 与 (deny appleevent-send)，并禁 exec launchctl/open/osascript（防拷贝重签二进制逃逸）；
    lines.push(
      '(deny signal)',
      '(allow signal (target same-sandbox))',
      '(deny lsopen)',
      '(deny appleevent-send)',
      '(deny mach-lookup (global-name-prefix "com.apple.lsd.") (global-name-prefix "com.apple.coreservices.") (global-name "com.apple.xpc.launchd.domain.user") (global-name "com.apple.appleevents"))',
      '(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/open") (literal "/usr/bin/osascript"))',
    );
    // 3. network=all 时默认全拒任意 Unix Socket 出站连接（阻断 docker.sock、$SSH_AUTH_SOCK、GPG/1Password agent、全部 cli.sock），仅放行最小白名单
    if (policy.network === 'all') {
      const allowedSocks = [...new Set([...DEFAULT_ALLOWED_UNIX_SOCKETS, ...(policy.allowedUnixSocketPaths ?? [])])].map(real);
      lines.push('(deny network-outbound (remote unix-socket))');
      if (allowedSocks.length) {
        lines.push(`(allow network-outbound (remote unix-socket ${allowedSocks.map((s) => `(path-literal ${sbplString(s)})`).join(' ')}))`);
      }
    }
  }
  return lines.join('\n');
}

export interface SandboxRunOptions {
  readonly policy: SandboxPolicy;
  /** 已按白名单清洗的环境变量（TMPDIR 由沙箱覆盖） */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** stdout / stderr 各自的截断上限，默认 64 KiB */
  readonly maxOutputBytes?: number;
}

export interface SandboxRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly durationMs: number;
}

export interface SeatbeltDeps {
  readonly sandboxExec?: string;
  readonly platform?: NodeJS.Platform;
  readonly existsFn?: (p: string) => boolean;
  /** 可选：自定义运行临时目录创建/清理（便于非 macOS / Windows 宿主机零副作用测试 wrapCommand） */
  readonly mkdtempFn?: () => string;
  readonly rmDirFn?: (dir: string) => void;
}

const SEATBELT_DENIAL_LINE_RE =
  /\bsandbox-exec:|\b(?:EPERM|EACCES|EROFS)\b|operation not permitted|permission denied|read-only file system|deny\(/i;

/** 提取 Seatbelt / macOS 沙箱拒绝相关的诊断行（去重并限制条数） */
export function extractSeatbeltDenials(text: string, limit = 50): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    if (results.length >= limit) break;
    const line = rawLine.trim();
    if (!line || !SEATBELT_DENIAL_LINE_RE.test(line)) continue;
    const clipped = line.slice(0, 240);
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    results.push(clipped);
  }
  return results;
}

/** 探测 macOS Seatbelt 是否可用 */
export function probeSeatbelt(deps?: SeatbeltDeps): SandboxAvailability {
  const platform = deps?.platform ?? process.platform;
  const sandboxExec = deps?.sandboxExec ?? SANDBOX_EXEC;
  const existsFn = deps?.existsFn ?? existsSync;
  if (platform !== 'darwin') {
    return {
      available: false,
      kind: 'seatbelt',
      reason: `当前平台 ${platform} 不支持 sandbox-exec`,
    };
  }
  if (!existsFn(sandboxExec)) {
    return {
      available: false,
      kind: 'seatbelt',
      reason: `${sandboxExec} 不存在`,
      remediation: '请确认 macOS 系统完整且 /usr/bin/sandbox-exec 可用',
    };
  }
  return { available: true, kind: 'seatbelt' };
}

function assertSeatbeltAvailable(deps?: SeatbeltDeps): string {
  const avail = probeSeatbelt(deps);
  if (!avail.available) {
    throw new SandboxUnavailableError(avail.reason ?? 'macOS Seatbelt 不可用', {
      kind: 'seatbelt',
      ...(avail.remediation ? { remediation: avail.remediation } : {}),
    });
  }
  return deps?.sandboxExec ?? SANDBOX_EXEC;
}

/**
 * 在 macOS Seatbelt 沙箱中以独立进程组运行一条 shell 命令；超时 kill(-pgid) 回收整棵进程树。
 * 非 macOS 或 sandbox-exec 缺失时抛 SandboxUnavailableError —— 绝不静默降级为无沙箱执行。
 */
export async function runSeatbeltShell(
  command: string,
  options: SandboxRunOptions,
  deps?: SeatbeltDeps,
): Promise<SandboxRunResult> {
  const sandboxExec = assertSeatbeltAvailable(deps);

  const limit = options.maxOutputBytes ?? 64 * 1024;
  const runTmp = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-sbx-'));
  const profile = buildSeatbeltProfile(options.policy, runTmp);
  const started = Date.now();

  try {
    return await new Promise<SandboxRunResult>((resolve, reject) => {
      const child = spawn(sandboxExec, ['-p', profile, '/bin/sh', '-c', command], {
        cwd: options.policy.worktree,
        env: { ...options.env, TMPDIR: runTmp },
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
    rmSync(runTmp, { recursive: true, force: true });
  }
}

/** 构造 macOS Seatbelt SandboxProvider（支持依赖注入用于跨平台单测） */
export function createSeatbeltProvider(deps?: SeatbeltDeps): SandboxProvider {
  return {
    kind: 'seatbelt',
    probe(): SandboxAvailability {
      return probeSeatbelt(deps);
    },
    wrapCommand(
      bin: string,
      args: readonly string[],
      policy: SandboxPolicy,
      opts?: { readonly runTmpDir?: string },
    ): WrappedSandboxCommand {
      const sandboxExec = assertSeatbeltAvailable(deps);
      if (!bin || /[\u0000-\u001f]/.test(bin)) {
        throw new Error(`沙箱命令路径无效：${JSON.stringify(bin)}`);
      }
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
      let profile: string;
      try {
        profile = buildSeatbeltProfile(policy, runTmp);
      } catch (e) {
        disposeTmpDir();
        throw e;
      }
      return {
        bin: sandboxExec,
        args: ['-p', profile, bin, ...args],
        tmpDir: runTmp,
        profileSummary: profile,
        dispose: disposeTmpDir,
      };
    },
    runShell(command: string, opts: SandboxRunOptions): Promise<SandboxRunResult> {
      return runSeatbeltShell(command, opts, deps);
    },
    extractDenials(text: string): string[] {
      return extractSeatbeltDenials(text);
    },
  };
}

/** 默认 macOS Seatbelt 沙箱提供方 */
export const seatbeltProvider: SandboxProvider = createSeatbeltProvider();

/**
 * 在沙箱中以独立进程组运行一条 shell 命令；超时 kill(-pgid) 回收整棵进程树。
 * 非 macOS 或 sandbox-exec 缺失时抛 SandboxUnavailableError —— 绝不静默降级为无沙箱执行。
 * （保留向后兼容导出；跨平台调用请优先使用 provider.ts / @xkeel/core 导出的 runSandboxedShell）
 */
export async function runSandboxedShell(command: string, options: SandboxRunOptions): Promise<SandboxRunResult> {
  return runSeatbeltShell(command, options);
}

export interface SandboxProbe {
  readonly available: boolean;
  readonly reason: string;
}

/**
 * 实测沙箱是否真的生效：在临时“假主目录”里放哨兵文件，沙箱内读取必须失败、Worktree 写入必须成功。
 * 只有通过才可上报 capabilities.sandbox = true（RFC §6.4 能力声明联动）。
 */
export async function probeSandbox(): Promise<SandboxProbe> {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-probe-'));
  try {
    const home = path.join(root, 'home');
    const wt = path.join(root, 'wt');
    mkdirSync(path.join(home, '.xkeel'), { recursive: true });
    mkdirSync(wt);
    const marker = `probe-${process.pid}-${Date.now()}`;
    writeFileSync(path.join(home, '.xkeel', 'sentinel'), marker);

    const r = await runSandboxedShell(`cat "$HOME/.xkeel/sentinel"; echo ok > probe-write.txt`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: '/usr/bin:/bin', HOME: home },
      timeoutMs: 10_000,
    });
    if (r.stdout.includes(marker)) return { available: false, reason: '沙箱未拦住受保护目录读取' };
    if (!existsSync(path.join(wt, 'probe-write.txt'))) return { available: false, reason: '沙箱内无法写入 Worktree' };
    return { available: true, reason: 'sandbox-exec 实测生效' };
  } catch (e) {
    return { available: false, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
