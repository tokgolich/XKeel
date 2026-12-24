/**
 * Agent 工具进程的 OS 级沙箱（RFC §6.4 延伸到员工 / 主管进程本身，2026-12-02 第 3 批补充）。
 *
 * 与 verify_cmd 沙箱的差异（均经实测，见摸底报告 §6.5）：
 * - 读：仍禁读 ~/.xkeel、~/.ssh、~/.aws、~/.gnupg 与 Daemon 运行态目录；**豁免 ~/Library/Keychains**，
 *   否则 Claude 读不到登录凭据（钥匙串文件本身加密，取出密码仍受系统授权控制）；
 * - 写：只放行 Worktree（主管轮次不放行）、本轮临时目录、工具自身的会话 / 缓存子目录；
 *   工具的 settings / hooks / plugins / MCP 配置一律禁写，防止员工给老板自己的 Agent 植入持久化配置；
 * - Git：任务 Worktree 提交需要写主仓库的 .git，只放行 objects、本任务分支（xkeel/task-*）的 ref / 锁 / 日志、
 *   本 Worktree 的元数据；老板的 main、计划集成分支、hooks、config 都不可写；
 * - Shell 启动文件：禁读老板的 ~/.zshrc / ~/.bashrc 等（2026-12-03 实测：Claude 的 Bash 工具会 source ~/.zshrc，
 *   员工继承了老板的 `ls → eza --git` 别名，在沙箱里卡死 120 秒；且 rc 里 export 的凭据会绕过环境变量白名单）；
 * - 元数据：放行所有路径的 stat（实测 Claude 在 cwd 上级不可 stat 时权限判定整体失败），内容与目录列表仍禁读；
 * - 网络：不限（Agent 需要访问模型服务）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  AGENT_CREDENTIAL_PATHS,
  getSandboxProvider,
  isFilesystemRoot,
  normalizePathForComparison,
  PROTECTED_HOME_DIRS,
  resolveDisabledHooksPath,
  sandboxAvailability,
  SandboxUnavailableError,
  splitGitLines,
  stripWindowsVerbatimPrefix,
  type ExecutionMode,
  type SandboxAvailability,
  type SandboxPolicy,
  type SandboxProvider,
  type TurnSpec,
} from '@xkeel/core';

import { resolveSpawnCommand } from './process.ts';

export { SandboxUnavailableError, type SandboxAvailability };

export type AgentTool = 'claude' | 'agy' | 'codex' | 'codebuddy' | 'qoder' | 'qwen' | 'kimi' | 'madao';

/** 项目独立缓存的信任档位：沙箱任务与无沙箱任务严禁共用缓存目录（防投毒跨档传染） */
export type ProjectCacheTier = 'sandboxed' | 'unsandboxed';

/** 支持三档执行模式的主力适配器；其余（含 5 款国产 ACP）强制锁定 guarded */
export const MULTI_MODE_TOOLS: ReadonlySet<AgentTool> = new Set(['claude', 'codex', 'agy']);

/** 工具自身需要写的目录（相对 HOME），以及必须禁写的配置 */
const TOOL_DIRS: Record<AgentTool, { writable: string[]; deniedWrite: string[] }> = {
  claude: {
    // `.claude/projects` 不整体放行（2026-12-03）：其中有老板所有项目的会话与自动记忆，
    // 只放行本工作目录对应的那一个项目目录，见 claudeProjectWrites()
    writable: [
      '.claude/todos',
      '.claude/shell-snapshots',
      '.claude/statsig',
      '.claude/session-env',
      '.claude/sessions',
      '.claude/debug',
      '.claude/file-history',
      '.claude/paste-cache',
      '.claude/jobs',
      '.claude/cache',
      '.claude/telemetry',
      'Library/Caches/claude-cli-nodejs',
      '.cache/claude-cli-nodejs',
      'AppData/Local/claude-cli-nodejs',
    ],
    deniedWrite: [
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/hooks',
      '.claude/plugins',
      '.claude/CLAUDE.md',
    ],
  },
  // 只写 XKeel 专用的应用数据目录（AgyAcpAdapter 以 --app-data-dir xkeel-agent 启动，2026-12-03）。
  // 老板自己 agy 的 ~/.gemini/antigravity-cli 与 Antigravity IDE 的 ~/.gemini/antigravity 整体禁写：
  // 其中 bin/agentapi 是老板的 agy 会执行的脚本，放开写等于允许员工植入代码
  agy: {
    writable: ['.gemini/xkeel-agent'],
    deniedWrite: ['.gemini/xkeel-agent/settings.json', '.gemini/GEMINI.md', '.gemini/config'],
  },
  // Codex 会话、状态库、日志、shell 快照分散在 ~/.codex 根下（Spike S1 实测整体放行可用）；
  // 配置、规则、技能、插件与可执行组件禁写，防止员工植入持久化配置
  codex: {
    writable: ['.codex'],
    deniedWrite: [
      '.codex/config.toml',
      '.codex/auth.json',
      '.codex/AGENTS.md',
      '.codex/AGENTS.override.md',
      '.codex/hooks.json',
      '.codex/rules',
      '.codex/skills',
      '.codex/plugins',
      '.codex/packages',
      '.codex/vendor_imports',
      '.codex/prompts',
      '.codex/node_repl',
      '.codex/browser',
      '.codex/computer-use',
    ],
  },
  // 国产 ACP Agent 工具零信任隔离：仅放行各自会话/缓存目录，全局配置、MCP 与凭据文件一律禁写
  codebuddy: {
    writable: ['.codebuddy', 'Library/Caches/codebuddy', '.cache/codebuddy', 'AppData/Local/codebuddy'],
    deniedWrite: ['.codebuddy/settings.json', '.codebuddy/mcp.json', '.codebuddy/hooks.json', '.codebuddy/skills', '.codebuddy/rules'],
  },
  qoder: {
    writable: ['.qoder', 'Library/Caches/qoder', '.cache/qoder', 'AppData/Local/qoder'],
    deniedWrite: ['.qoder/config.json', '.qoder/settings.json', '.qoder/mcp.json', '.qoder/hooks'],
  },
  qwen: {
    writable: ['.qwen', 'Library/Caches/qwen', '.cache/qwen', 'AppData/Local/qwen'],
    deniedWrite: ['.qwen/settings.json', '.qwen/mcp.json', '.qwen/hooks'],
  },
  kimi: {
    writable: ['.kimi', 'Library/Caches/kimi', '.cache/kimi', 'AppData/Local/kimi'],
    deniedWrite: ['.kimi/config.toml', '.kimi/config.json', '.kimi/mcp.json', '.kimi/credentials'],
  },
  madao: {
    writable: ['.codearts', '.madao', 'Library/Caches/codearts', '.cache/codearts', 'AppData/Local/codearts'],
    deniedWrite: ['.codearts/config.json', '.codearts/mcp_settings.json', '.madao/config.json', '.madao/mcp.json'],
  },
};

/** 老板的 shell 启动文件（相对 HOME）：Agent 进程一律禁读，用干净的 shell 环境 */
const SHELL_RC_FILES = [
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
  '.config/fish',
];

/**
 * 老板给自己的 Agent 配置的 MCP 服务器、插件与技能（相对 HOME）：员工 / 主管一律禁读。
 * 2026-12-03 实测：agy 员工会加载老板 ~/.gemini/config/mcp_config.json 里的 MCP（含付费生图 / 生视频工具）、
 * 插件与技能（含钱包技能）；工具定义缓存写不进禁写目录，留下残缺 schema，上游直接 400。
 * XKeel 自己的 MCP 走 session/new 注入，不受影响。Claude 靠 --strict-mcp-config、Codex 靠逐个 enabled=false 隔离。
 */
const BOSS_AGENT_CONFIG = ['.gemini/config/mcp_config.json', '.gemini/config/plugins', '.gemini/config/skills'];

/** Claude 给工作目录起的项目目录名（与 Claude Code 2.1.335 一致：非字母数字换成 `-`，超过 200 字符时截断后接 `-<哈希>`） */
export function claudeProjectDirName(cwdRealPath: string): string {
  return cwdRealPath.replace(/[^a-zA-Z0-9]/g, '-');
}

const CLAUDE_PROJECT_NAME_MAX = 200;
const regexEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** 本工作目录对应的 ~/.claude/projects/<目录名>：短名精确放行；超长名按“前 200 字符 + -哈希”正则放行（哈希无法在外部复算） */
function claudeProjectWrites(home: string, cwd: string): { dirs: string[]; regexes: string[] } {
  const realHome = realOrSelf(home);
  const pMod = isWindowsAbsPath(realHome) ? path.win32 : path.posix;
  const projects = pMod.join(realHome, '.claude', 'projects');
  const name = claudeProjectDirName(realOrSelf(cwd));
  if (name.length <= CLAUDE_PROJECT_NAME_MAX) return { dirs: [pMod.join(projects, name)], regexes: [] };
  return { dirs: [], regexes: [`^${regexEscape(pMod.join(projects, name.slice(0, CLAUDE_PROJECT_NAME_MAX)))}-[0-9a-z]+(/.*)?$`] };
}

function realOrSelf(p: string): string {
  const clean = stripWindowsVerbatimPrefix(p);
  if (isWindowsAbsPath(clean)) {
    if (process.platform !== 'win32') return path.win32.resolve(clean);
    try {
      return stripWindowsVerbatimPrefix(realpathSync.native(clean));
    } catch {
      return path.win32.resolve(clean);
    }
  }
  if (process.platform === 'win32' && clean.startsWith('/')) {
    return path.posix.resolve(clean);
  }
  try {
    return stripWindowsVerbatimPrefix(realpathSync.native(clean));
  } catch {
    return path.resolve(clean);
  }
}

export interface AgentSandboxOptions {
  readonly tool: AgentTool;
  readonly cwd: string;
  /** 主管轮次：不可写 cwd（业务仓库） */
  readonly readOnly: boolean;
  /** 额外禁读目录（Daemon 运行态目录等） */
  readonly protectDirs: readonly string[];
  /** 可选：显式声明 Daemon 运行态目录，用于精确锁定 projectCacheDir 归属 */
  readonly dataDir?: string;
  readonly homeDir?: string;
  /** 本项目按信任档位隔离的独立缓存目录（经 isolatedReadWriteDirs 放行，不得放进 extraWritableDirs） */
  readonly projectCacheDir?: string;
  /**
   * 项目手动配置的额外可读路径（来自 TurnSpec.sandboxExtraPaths.read，支持 ~/ 展开）。
   * 注意：该字段为策略层（`RiskPolicyEngine.allowedOutsideReadDirs`）在 `auto_in_sandbox` 下的正向白名单；
   * macOS Seatbelt 沙箱本身默认允许读取非受保护路径，此处仅做路径形态校验，绝不借此放宽 `deniedRead`。
   */
  readonly extraReadPaths?: readonly string[];
  /** 项目手动配置的额外可写路径（来自 TurnSpec.sandboxExtraPaths.write，支持 ~/ 展开；仅非只读模式经深度防御校验后接入 extraWritableDirs） */
  readonly extraWritePaths?: readonly string[];
  /** 本轮受控只读配置目录（如 Claude 的 turn 临时目录，存放 settings.json / hook.token / mcp.json）；经深度防御校验后追加到 deniedWritePaths，员工与主管模式均生效 */
  readonly turnConfigDirs?: readonly string[];
  /** 可选：覆盖目标运行平台（便于跨平台单测），默认 process.platform */
  readonly platform?: NodeJS.Platform;
  /** 可选：显式注入 SandboxProvider（便于跨平台单测），未传时按 platform 查 getSandboxProvider */
  readonly provider?: SandboxProvider | null;
}

export interface OsSandboxConfig {
  readonly protectDirs: readonly string[];
  /** 可选：显式传入 Daemon 运行态目录，供适配器层锁定 projectCacheDir 归属 */
  readonly dataDir?: string;
}

export class ExecutionModeRejectedError extends Error {
  readonly adapter: string;
  readonly requestedMode: ExecutionMode;
  constructor(adapter: string, requestedMode: ExecutionMode, reason: string) {
    super(reason);
    this.name = 'ExecutionModeRejectedError';
    this.adapter = adapter;
    this.requestedMode = requestedMode;
  }
}

/** 根据执行模式确定项目缓存档位：仅 unsandboxed 走 unsandboxed 档，其余全部走 sandboxed 档 */
export function projectCacheTierFor(mode?: ExecutionMode): ProjectCacheTier {
  return mode === 'unsandboxed' ? 'unsandboxed' : 'sandboxed';
}

function sanitizeProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!trimmed) throw new Error('projectId 不能为空');
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
    return trimmed;
  }
  const slug = trimmed.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 40) || 'proj';
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
  return `${slug}-${hash}`;
}

/**
 * 构造确定性的项目分档缓存目录：`<dataDir>/project-caches/<safeProjectId>/<sandboxed|unsandboxed>`。
 * - `sandboxed` 与 `unsandboxed` 物理隔离，禁止共用；
 * - 绝不挂载老板全局 `~/.npm` / `~/.cache` 可写缓存，防止沙箱内投毒污染宿主或无沙箱任务。
 */
export function projectCacheDirFor(dataDir: string, projectId: string, tier: ProjectCacheTier): string {
  if (!dataDir || !dataDir.trim()) throw new Error('dataDir 不能为空');
  if (tier !== 'sandboxed' && tier !== 'unsandboxed') {
    throw new Error(`非法缓存档位：${String(tier)}`);
  }
  return path.join(path.resolve(dataDir), 'project-caches', sanitizeProjectId(projectId), tier);
}

/**
 * 为隔离项目缓存目录构造常用工具链缓存环境变量，并自动创建对应子目录（权限 0700）。
 * 覆盖 npm / pnpm / yarn / XDG / pip / uv / Go / Cargo / Gradle / Bun / Corepack / Playwright，
 * 防止沙箱或 unsandboxed 任务回落污染老板全局缓存目录。
 */
export function buildProjectCacheEnv(cacheDir: string): Record<string, string> {
  if (!cacheDir || !path.isAbsolute(cacheDir)) {
    throw new Error(`项目缓存目录必须是绝对路径：${cacheDir}`);
  }
  const root = path.resolve(cacheDir);
  const sub = (name: string): string => {
    const dir = path.join(root, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const npmDir = sub('npm');
  const pnpmDir = sub('pnpm');
  const yarnDir = sub('yarn');
  const xdgDir = sub('xdg');
  const pipDir = sub('pip');
  const uvDir = sub('uv');
  const goModDir = sub('go-mod');
  const goBuildDir = sub('go-build');
  const cargoDir = sub('cargo');
  const gradleDir = sub('gradle');
  const bunDir = sub('bun');
  const corepackDir = sub('corepack');
  const playwrightDir = sub('playwright');
  return {
    npm_config_cache: npmDir,
    NPM_CONFIG_CACHE: npmDir,
    npm_config_store_dir: pnpmDir,
    PNPM_STORE_DIR: pnpmDir,
    YARN_CACHE_FOLDER: yarnDir,
    XDG_CACHE_HOME: xdgDir,
    PIP_CACHE_DIR: pipDir,
    UV_CACHE_DIR: uvDir,
    GOMODCACHE: goModDir,
    GOCACHE: goBuildDir,
    CARGO_HOME: cargoDir,
    GRADLE_USER_HOME: gradleDir,
    BUN_INSTALL_CACHE_DIR: bunDir,
    COREPACK_HOME: corepackDir,
    PLAYWRIGHT_BROWSERS_PATH: playwrightDir,
  };
}

const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;

function isWindowsAbsPath(p: string): boolean {
  const s = stripWindowsVerbatimPrefix(p);
  return WINDOWS_DRIVE_ABS_RE.test(s) || WINDOWS_UNC_RE.test(s);
}

function joinHomePath(home: string, rel: string): string {
  const cleanHome = stripWindowsVerbatimPrefix(home);
  if (isWindowsAbsPath(cleanHome)) {
    return path.win32.join(cleanHome, rel);
  }
  return path.posix.join(cleanHome, rel);
}

/** 剥离 macOS APFS firmlink 前缀 `/System/Volumes/Data` */
function stripDarwinFirmlink(p: string): string {
  if (process.platform === 'darwin' && (p === '/System/Volumes/Data' || p.startsWith('/System/Volumes/Data/'))) {
    const stripped = p.slice('/System/Volumes/Data'.length);
    return stripped || '/';
  }
  return p;
}

/**
 * 展开 `~` / `~/` 并对最长已存在祖先执行 `realpathSync.native`，同时剥离 macOS firmlink 与 Windows `\\?\` 前缀。
 * 用于防御通过符号链接或未创建子路径逃逸至受保护目录。
 */
function canonicalPath(raw: string, home: string): string {
  const expanded = resolveSandboxPath(raw, home);
  const winAbs = isWindowsAbsPath(expanded);
  if (winAbs && process.platform !== 'win32') {
    return expanded;
  }
  if (!winAbs && process.platform === 'win32') {
    return expanded;
  }
  const pMod = winAbs ? path.win32 : path;
  let cur = expanded;
  const tail: string[] = [];
  for (;;) {
    try {
      const resolved = stripDarwinFirmlink(stripWindowsVerbatimPrefix(realpathSync.native(cur)));
      return tail.length ? pMod.join(resolved, ...tail.reverse()) : resolved;
    } catch {
      const parent = pMod.dirname(cur);
      if (parent === cur || isFilesystemRoot(cur)) return stripDarwinFirmlink(expanded);
      tail.push(pMod.basename(cur));
      cur = parent;
    }
  }
}

function isSamePath(a: string, b: string): boolean {
  return normalizePathForComparison(a) === normalizePathForComparison(b);
}

function isSameOrInside(child: string, parent: string): boolean {
  const normChild = normalizePathForComparison(child);
  const normParent = normalizePathForComparison(parent);
  if (normChild === normParent) return true;
  if (normParent.endsWith('/')) return normChild.startsWith(normParent);
  return normChild.startsWith(`${normParent}/`);
}

function overlapsPath(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

/** 展开 `~` / `~/` / `~\` 为指定 homeDir 下的绝对路径，拒绝空串或相对路径 */
function resolveSandboxPath(raw: string, home: string): string {
  const trimmed = stripWindowsVerbatimPrefix(raw.trim());
  if (!trimmed) throw new Error('沙箱路径白名单不得包含空路径');
  const cleanHome = stripWindowsVerbatimPrefix(home);
  const homeIsWin = isWindowsAbsPath(cleanHome);
  if (trimmed === '~') {
    return homeIsWin ? path.win32.resolve(cleanHome) : path.posix.resolve(cleanHome);
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const rest = trimmed.slice(2);
    return homeIsWin ? path.win32.resolve(cleanHome, rest) : path.posix.resolve(cleanHome, rest);
  }
  if (isWindowsAbsPath(trimmed)) {
    return path.win32.resolve(trimmed);
  }
  if (trimmed.startsWith('/')) {
    return path.posix.resolve(trimmed);
  }
  if (!path.isAbsolute(trimmed)) throw new Error(`沙箱路径白名单必须是绝对路径或 ~/ 路径：${raw}`);
  return path.resolve(trimmed);
}

/** 用户级开机自启 / 持久化敏感目录（相对 homeDir，覆盖 macOS / Linux / Windows） */
const AUTOSTART_HOME_DIRS: readonly string[] = [
  'Library/LaunchAgents',
  '.config/autostart',
  '.local/share/systemd/user',
  '.config/systemd/user',
  'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup',
];

export const SYSTEM_SENSITIVE_WRITE_DIRS: readonly string[] = [
  // macOS 系统级自启目录
  '/Library/LaunchAgents',
  '/Library/LaunchDaemons',
  '/System/Library/LaunchAgents',
  '/System/Library/LaunchDaemons',
  // Linux 系统级自启与定时任务目录
  '/etc/systemd',
  '/etc/cron.d',
  '/etc/cron.daily',
  '/etc/cron.hourly',
  '/etc/cron.weekly',
  '/etc/cron.monthly',
  '/etc/xdg/autostart',
  '/etc/profile.d',
  // Windows 系统核心目录与全局程序目录
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
];

const GLOBAL_CACHE_HOME_DIRS: readonly string[] = [
  '.npm',
  '.cache',
  'Library/Caches',
  'AppData/Local/npm-cache',
  'AppData/Roaming/npm-cache',
];

/**
 * 适配器层深度防御：校验 `extraWritePaths`（不依赖上游配置校验自觉）。
 * 拒绝文件系统根目录（`/`、`C:\`、`\\server\share\`）、`homeDir` 自身、`PROTECTED_HOME_DIRS`、`AGENT_CREDENTIAL_PATHS`、
 * `protectDirs`（含 `dataDir` 与 `<companyDir>/.xkeel`）、老板 shell 启动文件、`BOSS_AGENT_CONFIG`、
 * 三端开机自启与系统敏感目录及指向上述任意位置的符号链接。
 */
export function validateExtraWritePath(
  rawPath: string,
  opts: {
    readonly homeDir: string;
    readonly protectDirs: readonly string[];
    readonly dataDir?: string;
    readonly tool?: AgentTool;
  },
): string {
  const home = opts.homeDir;
  const homeCanon = canonicalPath(home, home);
  const resolved = canonicalPath(rawPath, home);

  if (isFilesystemRoot(resolved)) {
    throw new Error(`extraWritePaths 禁止授权根目录：${rawPath}`);
  }
  if (isSamePath(resolved, homeCanon)) {
    throw new Error(`extraWritePaths 禁止授权用户主目录自身：${rawPath}`);
  }

  const forbidden: Array<{ readonly label: string; readonly target: string }> = [
    ...PROTECTED_HOME_DIRS.map((d) => ({ label: `受保护目录 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...AGENT_CREDENTIAL_PATHS.map((d) => ({ label: `Agent 凭据 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...SHELL_RC_FILES.map((d) => ({ label: `Shell 启动文件 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...BOSS_AGENT_CONFIG.map((d) => ({ label: `本机 Agent 配置 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...AUTOSTART_HOME_DIRS.map((d) => ({ label: `开机自启目录 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...SYSTEM_SENSITIVE_WRITE_DIRS.map((d) => ({ label: `系统受保护目录 ${d}`, target: canonicalPath(d, home) })),
    ...opts.protectDirs.map((d) => ({ label: `运行态/受保护目录 ${d}`, target: canonicalPath(d, home) })),
    ...(opts.dataDir ? [{ label: `Daemon 运行态目录 ${opts.dataDir}`, target: canonicalPath(opts.dataDir, home) }] : []),
    ...(opts.tool ? TOOL_DIRS[opts.tool].deniedWrite.map((d) => ({ label: `工具禁写配置 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })) : []),
  ];

  for (const item of forbidden) {
    if (overlapsPath(resolved, item.target)) {
      throw new Error(`extraWritePaths 命中禁写区域（${item.label}），已拒绝：${rawPath}`);
    }
  }
  return resolved;
}

/**
 * 适配器层深度防御：校验 `turnConfigDirs`（如 Claude 的单轮临时配置目录 `/tmp/xkeel-claude-*`）。
 * 拒绝文件系统根目录、`homeDir` 自身、受保护目录、Agent 凭据、Shell 启动文件、老板 Agent 配置、
 * 开机自启与系统敏感目录、`protectDirs`、`dataDir` 以及指向上述任意位置的符号链接，防止借只读挂载穿透 `deniedRead`。
 */
export function validateTurnConfigDir(
  rawPath: string,
  opts: {
    readonly homeDir: string;
    readonly protectDirs: readonly string[];
    readonly dataDir?: string;
  },
): string {
  const home = opts.homeDir;
  const homeCanon = canonicalPath(home, home);
  const resolved = canonicalPath(rawPath, home);

  if (isFilesystemRoot(resolved)) {
    throw new Error(`turnConfigDirs 禁止挂载根目录：${rawPath}`);
  }
  if (isSamePath(resolved, homeCanon)) {
    throw new Error(`turnConfigDirs 禁止挂载用户主目录自身：${rawPath}`);
  }

  const forbidden: Array<{ readonly label: string; readonly target: string }> = [
    ...PROTECTED_HOME_DIRS.map((d) => ({ label: `受保护目录 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...AGENT_CREDENTIAL_PATHS.map((d) => ({ label: `Agent 凭据 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...SHELL_RC_FILES.map((d) => ({ label: `Shell 启动文件 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...BOSS_AGENT_CONFIG.map((d) => ({ label: `本机 Agent 配置 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...AUTOSTART_HOME_DIRS.map((d) => ({ label: `开机自启目录 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...SYSTEM_SENSITIVE_WRITE_DIRS.map((d) => ({ label: `系统受保护目录 ${d}`, target: canonicalPath(d, home) })),
    ...opts.protectDirs.map((d) => ({ label: `运行态/受保护目录 ${d}`, target: canonicalPath(d, home) })),
    ...(opts.dataDir ? [{ label: `Daemon 运行态目录 ${opts.dataDir}`, target: canonicalPath(opts.dataDir, home) }] : []),
  ];

  for (const item of forbidden) {
    if (overlapsPath(resolved, item.target)) {
      throw new Error(`turnConfigDirs 命中受保护区域（${item.label}），已拒绝：${rawPath}`);
    }
  }
  return resolved;
}

/** 校验原始路径在 `project-caches` 及以下 3 层中不存在符号链接 */
function assertNoCacheTailSymlinks(expandedPath: string): void {
  const winAbs = isWindowsAbsPath(expandedPath);
  if (winAbs && process.platform !== 'win32') return;
  const pMod = winAbs ? path.win32 : path;
  const tierPath = pMod.resolve(expandedPath);
  const projPath = pMod.dirname(tierPath);
  const cachesRoot = pMod.dirname(projPath);
  for (const p of [cachesRoot, projPath, tierPath]) {
    try {
      if (lstatSync(p).isSymbolicLink()) {
        throw new Error(`projectCacheDir 路径段不得为符号链接：${p}`);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
    }
  }
}

/**
 * 适配器层深度防御：校验 `projectCacheDir` 形态、无符号链接逃逸、归属与信任档位隔离（AC-5）。
 * 1. 使用 `realpathSync.native`（剥离 firmlink 与 `\\?\`）解析，拒绝任何祖先/叶子符号链接逃逸至受保护目录或跨档目录；
 * 2. 强制形态为 `.../project-caches/<safeId>/<expectedTier>`，叶子目录名严格等于本轮期望档位；
 * 3. 拒绝文件系统根目录、`homeDir`、受保护凭据目录、老板全局缓存、三端开机自启与系统敏感目录及公司配置目录 `.xkeel`；
 * 4. 当提供了 `dataDir`（或非空 `protectDirs`）时，强制要求位于 `<dataDir>/project-caches/<safeId>/<expectedTier>` 下。
 */
export function validateProjectCacheDir(
  rawCacheDir: string,
  opts: {
    readonly expectedTier: ProjectCacheTier;
    readonly homeDir: string;
    readonly protectDirs?: readonly string[];
    readonly dataDir?: string;
  },
): string {
  const home = opts.homeDir;
  const expanded = resolveSandboxPath(rawCacheDir, home);
  assertNoCacheTailSymlinks(expanded);
  const resolved = canonicalPath(rawCacheDir, home);
  const homeCanon = canonicalPath(home, home);
  const xkeelCanon = canonicalPath(joinHomePath(home, '.xkeel'), home);

  if (isFilesystemRoot(resolved) || isSamePath(resolved, homeCanon) || isSamePath(resolved, xkeelCanon)) {
    throw new Error(`projectCacheDir 禁止指向根目录、主目录或 ~/.xkeel 自身：${rawCacheDir}`);
  }

  const parts = resolved.split(/[\\/]/).filter(Boolean);
  const tierName = parts.at(-1);
  const projSeg = parts.at(-2);
  const containerSeg = parts.at(-3);
  if (parts.length < 3 || containerSeg !== 'project-caches' || !projSeg || projSeg === '.' || projSeg === '..') {
    throw new Error(`projectCacheDir 必须严格符合 <dataDir>/project-caches/<projectId>/<tier> 形态：${rawCacheDir}`);
  }
  if (tierName !== opts.expectedTier) {
    throw new Error(`projectCacheDir 档位不匹配：期望 ${opts.expectedTier}，实际为 ${tierName ?? '(空)'}（禁止跨档共用缓存）：${rawCacheDir}`);
  }

  // 禁止涉及任何受保护凭据目录、老板全局缓存、三端开机自启或系统敏感目录
  const forbidden: Array<{ readonly label: string; readonly target: string }> = [
    ...PROTECTED_HOME_DIRS.filter((d) => d !== '.xkeel').map((d) => ({
      label: `受保护目录 ~/${d}`,
      target: canonicalPath(joinHomePath(home, d), home),
    })),
    ...AGENT_CREDENTIAL_PATHS.map((d) => ({ label: `Agent 凭据 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...GLOBAL_CACHE_HOME_DIRS.map((d) => ({ label: `本机全局缓存 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...SHELL_RC_FILES.map((d) => ({ label: `Shell 启动文件 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...BOSS_AGENT_CONFIG.map((d) => ({ label: `本机 Agent 配置 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...AUTOSTART_HOME_DIRS.map((d) => ({ label: `开机自启目录 ~/${d}`, target: canonicalPath(joinHomePath(home, d), home) })),
    ...SYSTEM_SENSITIVE_WRITE_DIRS.map((d) => ({ label: `系统受保护目录 ${d}`, target: canonicalPath(d, home) })),
  ];
  for (const item of forbidden) {
    if (overlapsPath(resolved, item.target)) {
      throw new Error(`projectCacheDir 命中禁区（${item.label}），已拒绝：${rawCacheDir}`);
    }
  }

  // 若父根是公司配置目录（含 company.yaml 的 .xkeel），绝不允许在其下挂载缓存
  const winAbs = isWindowsAbsPath(resolved);
  const pMod = winAbs ? path.win32 : path;
  const cacheParentRoot = pMod.dirname(pMod.dirname(pMod.dirname(resolved)));
  if (!(winAbs && process.platform !== 'win32') && existsSync(pMod.join(cacheParentRoot, 'company.yaml'))) {
    throw new Error(`projectCacheDir 禁止位于工作区配置目录 .xkeel 下：${rawCacheDir}`);
  }

  const checkUnderRuntimeRoot = (runtimeRoot: string): boolean => {
    const rtCanon = canonicalPath(runtimeRoot, home);
    const rtWin = isWindowsAbsPath(rtCanon);
    if (!(rtWin && process.platform !== 'win32') && existsSync((rtWin ? path.win32 : path).join(rtCanon, 'company.yaml'))) {
      return false;
    }
    if (!isSameOrInside(resolved, rtCanon)) return false;
    const normRt = normalizePathForComparison(rtCanon);
    const normRes = normalizePathForComparison(resolved);
    if (normRes === normRt) return false;
    const relStr = normRt.endsWith('/') ? normRes.slice(normRt.length) : normRes.slice(normRt.length + 1);
    const rel = relStr.split('/').filter(Boolean);
    return rel.length === 3 && rel[0] === 'project-caches' && rel[2] === opts.expectedTier;
  };

  if (opts.dataDir) {
    if (!checkUnderRuntimeRoot(opts.dataDir)) {
      throw new Error(`projectCacheDir 必须严格位于运行态目录 ${opts.dataDir}/project-caches/<projectId>/${opts.expectedTier} 下：${rawCacheDir}`);
    }
  } else if (opts.protectDirs && opts.protectDirs.length > 0) {
    const matched = opts.protectDirs.some((pd) => checkUnderRuntimeRoot(pd));
    if (!matched) {
      throw new Error(`projectCacheDir 必须位于当前运行态保护目录的 project-caches/<projectId>/${opts.expectedTier} 下：${rawCacheDir}`);
    }
  }

  return resolved;
}

const DENIAL_LINE_RE =
  /\b(?:EPERM|EACCES|EROFS|ERROR_ACCESS_DENIED)\b|\b(?:sandbox-exec|bwrap|xkeel-win-sandbox(?:\.exe)?):|operation not permitted|read-only file system|permission denied|access is denied|deny\(/i;
const LEADING_TOOL_PREFIX_RE =
  /^(?:(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|cat|ls|touch|cp|mv|rm|mkdir|rmdir|chmod|chown|ln|git|node|python3?|pip3?|npm|pnpm|yarn|curl|sandbox-exec|bwrap|xkeel-win-sandbox(?:\.exe)?)(?:\s*\[\d+\])?:\s*)+/i;
const QUOTED_PATH_RE = /['"`]((?:\/|~\/|[A-Za-z]:[\\/])[^'"`\r\n]+?)['"`]/g;
const BARE_PATH_RE = /(?:^|[\s:(,=])((?:\/|~\/|[A-Za-z]:[\\/])[^\s:'"`),;<>]+)/g;
const SHELL_BIN_PATHS = new Set(['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/env', '/usr/bin/sandbox-exec', '/usr/bin/bwrap']);

function cleanExtractedPath(p: string): string {
  return p.replace(/[.,:;)\]]+$/, '');
}

/**
 * 从 stderr 或工具报错输出中提取去重后的沙箱拒绝路径/摘要，
 * 优先委托当前平台 `SandboxProvider.extractDenials(text)`，同时兼容 macOS Seatbelt、Linux `bwrap` 与 Windows helper 拒绝行。
 */
export function extractSandboxDenials(text: string, limit = 50, platform?: NodeJS.Platform): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (item: string): void => {
    const clean = item.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    results.push(clean);
  };

  const processLine = (rawLine: string): void => {
    if (results.length >= limit) return;
    const line = rawLine.trim();
    if (!line) return;

    const stripped = line.replace(LEADING_TOOL_PREFIX_RE, '');
    const foundPaths: string[] = [];

    for (const m of stripped.matchAll(QUOTED_PATH_RE)) {
      const p = cleanExtractedPath(m[1] ?? '');
      if (p.length > 1 && !SHELL_BIN_PATHS.has(p)) foundPaths.push(p);
    }
    if (foundPaths.length === 0) {
      for (const m of stripped.matchAll(BARE_PATH_RE)) {
        const p = cleanExtractedPath(m[1] ?? '');
        if (p.length > 1 && !SHELL_BIN_PATHS.has(p)) foundPaths.push(p);
      }
    }

    if (foundPaths.length > 0) {
      for (const p of foundPaths) {
        if (results.length >= limit) break;
        add(p);
      }
    } else {
      add(line.slice(0, 160));
    }
  };

  // 1. 收集当前平台 SandboxProvider 识别出的拒绝行（支持平台特定格式如自定义 helper 拒绝行）
  const provider = getSandboxProvider(platform);
  const providerLines = provider ? provider.extractDenials(text).map((l) => l.trim()).filter(Boolean) : [];
  const providerLineSet = new Set(providerLines);
  const consumedProviderLines = new Set<string>();

  // 2. 按原始文本自然行序扫描，同时匹配通用拒绝模式与 provider 命中行，确保三端输出顺序确定一致
  for (const rawLine of text.split(/\r?\n/)) {
    if (results.length >= limit) break;
    const line = rawLine.trim();
    if (!line) continue;
    const matchedProvider = providerLineSet.has(line);
    if (!matchedProvider && !DENIAL_LINE_RE.test(line)) continue;
    if (matchedProvider) consumedProviderLines.add(line);
    processLine(line);
  }

  // 3. 兜底补充 provider 合成/改写后未原样出现在原始行中的拒绝摘要
  for (const line of providerLines) {
    if (results.length >= limit) break;
    if (consumedProviderLines.has(line)) continue;
    processLine(line);
  }
  return results;
}

export function agentSandboxDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.XKEEL_AGENT_SANDBOX?.trim().toLowerCase() === 'off';
}

export function isOsSandboxConfiguredAndAvailable(
  osSandbox: OsSandboxConfig | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform?: NodeJS.Platform,
): osSandbox is OsSandboxConfig {
  return osSandbox != null && !agentSandboxDisabledByEnv(env) && agentSandboxAvailable(platform);
}

export interface TurnSandboxPlan {
  /** 本轮实际生效的执行档位（manager 恒定强制锁死为 guarded） */
  readonly effectiveMode: ExecutionMode;
  /** 本轮是否需要包裹外层 OS 沙箱 */
  readonly useOsSandbox: boolean;
  /** 外层 OS 沙箱选项（仅 useOsSandbox=true 时非空） */
  readonly sandboxConfig: OsSandboxConfig | null;
  /** 是否只读（manager 恒定 true） */
  readonly readOnly: boolean;
  /** 需注入到子进程环境变量的隔离项目缓存 env（manager 恒定为空对象） */
  readonly cacheEnv: Readonly<Record<string, string>>;
  /** 经 isolatedReadWriteDirs 放行的项目缓存目录（仅员工 + 启沙箱 + 配置了 projectCacheDir 时非空） */
  readonly projectCacheDir?: string;
  /** 策略层（RiskPolicyEngine.allowedOutsideReadDirs）正向只读白名单；Seatbelt 默认可读非受保护路径 */
  readonly extraReadPaths?: readonly string[];
  readonly extraWritePaths?: readonly string[];
}

/**
 * 逐轮解析适配器的权限档位与外层 OS 沙箱计划（AC-3.1 / AC-5 / AC-6）：
 * - 非多档适配器（5 款国产 ACP）：强制锁定 guarded，收到 auto_in_sandbox / unsandboxed 直接抛错拒绝；
 * - mode === 'chat'（用户在场的对话，ADR-0004）：不套外层沙箱，权限交给工具自己；仅限支持多档的三款工具；
 * - mode === 'manager'（主管 / 只读咨询）：恒定锁死只读 + guarded，忽略 executionMode（绝不放开 unsandboxed），
 *   只要 OS 沙箱可用就强制包裹外层只读沙箱；
 * - executionMode === 'auto_in_sandbox'：OS 沙箱不可用（非 macOS、未配置或 XKEEL_AGENT_SANDBOX=off）直接报错拒绝，绝不静默降级；
 * - executionMode === 'unsandboxed'（仅员工）：关闭外层 OS 沙箱，保留审批桥/回调与独立 unsandboxed 缓存 env。
 */
export function resolveTurnSandboxPlan(opts: {
  readonly tool: AgentTool;
  readonly spec: TurnSpec;
  readonly osSandbox: OsSandboxConfig | null;
  readonly supportsMultiMode?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): TurnSandboxPlan {
  const { tool, spec, osSandbox } = opts;
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const supportsMultiMode = opts.supportsMultiMode ?? MULTI_MODE_TOOLS.has(tool);
  const requestedMode: ExecutionMode = spec.executionMode ?? 'guarded';

  if (!supportsMultiMode && requestedMode !== 'guarded') {
    throw new ExecutionModeRejectedError(
      tool,
      requestedMode,
      `适配器 ${tool} 锁定为 guarded 模式，拒绝以 ${requestedMode} 启动`,
    );
  }

  if (spec.mode === 'chat') {
    if (!supportsMultiMode) throw new ExecutionModeRejectedError(tool, 'unsandboxed', `适配器 ${tool} 不支持原生对话`);
    return { effectiveMode: 'unsandboxed', useOsSandbox: false, sandboxConfig: null, readOnly: false, cacheEnv: {} };
  }

  const explicitlyDisabled = osSandbox === null || agentSandboxDisabledByEnv(env);
  const avail = agentSandboxAvailability(platform);
  const platformSandboxUnavailable = !explicitlyDisabled && !avail.available;

  if (spec.mode === 'manager') {
    if (platformSandboxUnavailable) {
      throw new SandboxUnavailableError(avail.reason ?? `当前平台 ${platform} 无可用 OS 沙箱`, {
        kind: avail.kind,
        ...(avail.remediation ? { remediation: avail.remediation } : {}),
      });
    }
    const sandboxConfig = explicitlyDisabled ? null : osSandbox;
    return {
      effectiveMode: 'guarded',
      useOsSandbox: sandboxConfig !== null,
      sandboxConfig,
      readOnly: true,
      cacheEnv: {},
    };
  }

  if (platformSandboxUnavailable && requestedMode !== 'unsandboxed') {
    throw new SandboxUnavailableError(avail.reason ?? `当前平台 ${platform} 无可用 OS 沙箱`, {
      kind: avail.kind,
      ...(avail.remediation ? { remediation: avail.remediation } : {}),
    });
  }

  const availableSandbox = !explicitlyDisabled && avail.available ? osSandbox : null;

  if (requestedMode === 'auto_in_sandbox' && availableSandbox === null) {
    const reason = agentSandboxDisabledByEnv(env)
      ? 'XKEEL_AGENT_SANDBOX=off 已关闭 OS 沙箱'
      : '当前适配器未配置 OS 沙箱';
    throw new ExecutionModeRejectedError(
      tool,
      requestedMode,
      `auto_in_sandbox 需要有效的 OS 沙箱，拒绝静默降级（${reason}）`,
    );
  }

  const home = env.HOME || env.USERPROFILE || homedir();
  const expectedTier = projectCacheTierFor(requestedMode);
  let validatedCacheDir: string | undefined;
  if (spec.projectCacheDir) {
    validatedCacheDir = validateProjectCacheDir(spec.projectCacheDir, {
      expectedTier,
      homeDir: home,
      ...(osSandbox?.dataDir ? { dataDir: osSandbox.dataDir } : {}),
      ...(osSandbox?.protectDirs?.length ? { protectDirs: osSandbox.protectDirs } : {}),
    });
  }

  const useOsSandbox = requestedMode !== 'unsandboxed' && availableSandbox !== null;
  if (useOsSandbox && spec.sandboxExtraPaths?.write?.length) {
    for (const p of spec.sandboxExtraPaths.write) {
      validateExtraWritePath(p, {
        homeDir: home,
        protectDirs: availableSandbox?.protectDirs ?? [],
        ...(availableSandbox?.dataDir ? { dataDir: availableSandbox.dataDir } : {}),
        tool,
      });
    }
  }
  const cacheEnv = validatedCacheDir ? buildProjectCacheEnv(validatedCacheDir) : {};
  return {
    effectiveMode: requestedMode,
    useOsSandbox,
    sandboxConfig: useOsSandbox ? availableSandbox : null,
    readOnly: false,
    cacheEnv,
    ...(useOsSandbox && validatedCacheDir ? { projectCacheDir: validatedCacheDir } : {}),
    ...(useOsSandbox && spec.sandboxExtraPaths?.read?.length ? { extraReadPaths: spec.sandboxExtraPaths.read } : {}),
    ...(useOsSandbox && spec.sandboxExtraPaths?.write?.length ? { extraWritePaths: spec.sandboxExtraPaths.write } : {}),
  };
}

/** 解析 `git rev-parse --path-format=absolute --git-dir --git-common-dir --abbrev-ref HEAD` 输出（兼容 Windows CRLF） */
export function parseGitWritePathsOutput(output: string): string[] {
  const lines = splitGitLines(output).map((l) => l.trim());
  const [gitDir, commonDir, branch] = lines;
  if (!gitDir || !commonDir) return [];
  if (isSamePath(gitDir, commonDir)) return [];
  const pMod = isWindowsAbsPath(commonDir) ? path.win32 : path;
  const paths = [gitDir, pMod.join(commonDir, 'objects')];
  // 只放行本任务分支（xkeel/task-*）的 ref 与它的锁文件；老板的 main、计划集成分支都不可写
  if (branch?.startsWith('xkeel/task-')) {
    const ref = pMod.join(commonDir, 'refs', 'heads', branch);
    paths.push(ref, `${ref}.lock`, pMod.join(commonDir, 'logs', 'refs', 'heads', branch));
    // packed-refs 的锁（只放锁，不放 packed-refs 本身）：commit 收尾删除 AUTO_MERGE 等伪引用时，files 后端
    // 先锁 packed-refs 再放弃（2026-12-03 实测）。锁改名为 packed-refs 需要写目标文件，仍被拒；残余风险是
    // 员工可留下陈旧锁文件，让老板之后删分支 / 打包引用时报 File exists（删掉锁即恢复）
    paths.push(pMod.join(commonDir, 'packed-refs.lock'));
  }
  return paths;
}

/** 任务 Worktree 提交所需的 Git 写入点（非 Git 目录返回空） */
export function gitWritePaths(
  cwd: string,
  opts?: {
    readonly platform?: NodeJS.Platform;
    readonly execFn?: (
      bin: string,
      args: readonly string[],
      options: { readonly cwd: string; readonly encoding: 'utf8'; readonly stdio: ['ignore', 'pipe', 'ignore']; readonly windowsHide: true },
    ) => string;
  },
): string[] {
  try {
    const hooksPath = resolveDisabledHooksPath(opts?.platform);
    const args = ['-c', `core.hooksPath=${hooksPath}`, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--abbrev-ref', 'HEAD'];
    const execOpts = {
      cwd,
      encoding: 'utf8' as const,
      stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
      windowsHide: true as const,
    };
    const out = opts?.execFn ? opts.execFn('git', args, execOpts) : execFileSync('git', args, execOpts);
    return parseGitWritePathsOutput(out);
  } catch {
    return [];
  }
}

/** 工具自己固定使用的临时目录（实测 Claude 的 Bash 工具在 /tmp/claude-<uid>/ 下建工作目录，不认 TMPDIR；Windows 无需） */
export function toolTmpDirs(tool: AgentTool, platform: NodeJS.Platform = process.platform, uid?: number): string[] {
  if (tool !== 'claude' || platform === 'win32') return [];
  const resolvedUid = uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (resolvedUid === undefined) return [];
  if (platform === 'darwin') return [`/private/tmp/claude-${resolvedUid}`];
  if (platform === 'linux') return [`/tmp/claude-${resolvedUid}`];
  return [];
}

/** 查询当前（或指定）平台 OS 沙箱完整可用性（含 kind / reason / remediation） */
export function agentSandboxAvailability(platform?: NodeJS.Platform): SandboxAvailability {
  return sandboxAvailability(platform);
}

/** 查询当前（或指定）平台 OS 沙箱是否可用（委托 `@xkeel/core` `sandboxAvailability`） */
export function agentSandboxAvailable(platform?: NodeJS.Platform): boolean {
  return sandboxAvailability(platform).available;
}

/**
 * 通过当前（或指定）平台 `SandboxProvider` 包装 `bin args`（macOS Seatbelt / Linux bubblewrap / Windows helper）。
 * 任何平台沙箱缺失或 `probe().available === false` 时严格 fail-closed 抛 `SandboxUnavailableError`，绝不静默降级；
 * 返回结构保持兼容 `{ bin, args, tmpDir, profile, dispose }`（`profile` 映射 `wrapped.profileSummary`）。
 */
export function wrapInSandbox(
  bin: string,
  args: readonly string[],
  o: AgentSandboxOptions,
): { bin: string; args: string[]; tmpDir: string; profile: string; dispose: () => void } {
  const platform = o.platform ?? process.platform;
  const provider = o.provider !== undefined ? o.provider : getSandboxProvider(platform);
  if (!provider) {
    const avail = sandboxAvailability(platform);
    throw new SandboxUnavailableError(avail.reason ?? `当前平台 ${platform} 无可用的 OS 沙箱提供方`, {
      kind: avail.kind,
      ...(avail.remediation ? { remediation: avail.remediation } : {}),
    });
  }
  const avail = provider.probe();
  if (!avail.available) {
    throw new SandboxUnavailableError(avail.reason ?? `OS 沙箱（${provider.kind}）不可用`, {
      kind: avail.kind,
      ...(avail.remediation ? { remediation: avail.remediation } : {}),
    });
  }

  const home = o.homeDir ?? homedir();
  const dirs = TOOL_DIRS[o.tool];
  const claudeProject = o.tool === 'claude' ? claudeProjectWrites(home, o.cwd) : { dirs: [], regexes: [] };

  // extraReadPaths 为策略层（RiskPolicyEngine.allowedOutsideReadDirs）正向白名单；
  // OS 沙箱默认允许读非受保护路径，此处仅校验路径形态，绝不借此放宽 deniedRead。
  for (const p of o.extraReadPaths ?? []) resolveSandboxPath(p, home);

  // 适配器层深度防御兜底：严格校验 extraWritePaths，拒绝敏感目录、运行态目录、开机自启项与符号链接逃逸
  const extraWriteDirs = o.readOnly
    ? []
    : (o.extraWritePaths ?? []).map((p) =>
        validateExtraWritePath(p, {
          homeDir: home,
          protectDirs: o.protectDirs,
          ...(o.dataDir ? { dataDir: o.dataDir } : {}),
          tool: o.tool,
        }),
      );

  // 分档隔离项目缓存：仅非只读模式经深度防御校验后送入 isolatedReadWriteDirs（严禁放进 extraWritableDirs，严禁把 unsandboxed 档挂载给沙箱进程）
  const isolatedReadWriteDirs: string[] = [];
  if (!o.readOnly && o.projectCacheDir) {
    const resolvedCache = validateProjectCacheDir(o.projectCacheDir, {
      expectedTier: 'sandboxed',
      homeDir: home,
      protectDirs: o.protectDirs,
      ...(o.dataDir ? { dataDir: o.dataDir } : {}),
    });
    if (!(isWindowsAbsPath(resolvedCache) && process.platform !== 'win32')) {
      mkdirSync(resolvedCache, { recursive: true, mode: 0o700 });
    }
    isolatedReadWriteDirs.push(resolvedCache);
  }

  // 受控单轮只读配置目录（如 Claude 的 turn 目录）：员工与主管模式均校验并追加到 deniedWritePaths，
  // Linux bubblewrap 会在 --tmpfs /tmp 之后自动 --ro-bind 只读挂载，且隔离其他并发任务目录、绝不放宽 deniedRead
  const validatedTurnConfigDirs = (o.turnConfigDirs ?? []).map((p) =>
    validateTurnConfigDir(p, {
      homeDir: home,
      protectDirs: o.protectDirs,
      ...(o.dataDir ? { dataDir: o.dataDir } : {}),
    }),
  );

  const policy: SandboxPolicy = {
    worktree: o.cwd,
    homeDir: home,
    network: 'all',
    worktreeWritable: !o.readOnly,
    extraWritableDirs: [
      ...dirs.writable.map((d) => joinHomePath(home, d)),
      ...claudeProject.dirs,
      ...toolTmpDirs(o.tool, platform),
      ...(o.readOnly ? [] : gitWritePaths(o.cwd, { platform })),
      ...extraWriteDirs,
    ],
    extraWritableRegexes: claudeProject.regexes,
    extraDeniedReadDirs: [...o.protectDirs, ...[...SHELL_RC_FILES, ...BOSS_AGENT_CONFIG].map((f) => joinHomePath(home, f))],
    ...(platform === 'darwin' ? { exemptDefaultDeniedReadDirs: [joinHomePath(home, 'Library/Keychains')] } : {}),
    allowMetadataRead: true,
    // 新版 agy 执行任何命令前都要建 PTY（2026-12-03 实测，否则报 failed to create PTY）；Claude / Codex 不需要，不放行
    allowPty: o.tool === 'agy',
    deniedWritePaths: [...dirs.deniedWrite.map((d) => joinHomePath(home, d)), ...validatedTurnConfigDirs],
    ...(isolatedReadWriteDirs.length ? { isolatedReadWriteDirs } : {}),
  };

  // 真机 Windows 下先把 .cmd/.bat Node wrapper（如 npm 安装的 claude.cmd / codex.cmd）安全解包为 node.exe + script，
  // 避免 xkeel-win-sandbox.exe 直接对 .cmd 调用 CreateProcessAsUserW 触发 ERROR_BAD_EXE_FORMAT（193）
  let execBin = bin;
  let execArgs: readonly string[] = args;
  if (platform === 'win32' && process.platform === 'win32') {
    const resolved = resolveSpawnCommand(bin, args, { platform: 'win32' });
    execBin = resolved.bin;
    execArgs = resolved.args;
  }

  const wrapped = provider.wrapCommand(execBin, execArgs, policy);
  return {
    bin: wrapped.bin,
    args: wrapped.args,
    tmpDir: wrapped.tmpDir,
    profile: wrapped.profileSummary,
    dispose: wrapped.dispose,
  };
}
