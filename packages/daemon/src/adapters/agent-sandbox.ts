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
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import {
  AGENT_CREDENTIAL_PATHS,
  buildSeatbeltProfile,
  PROTECTED_HOME_DIRS,
  SANDBOX_EXEC,
  type ExecutionMode,
  type TurnSpec,
} from '@xkeel/core';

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
    ],
    deniedWrite: [],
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
    writable: ['.codebuddy', 'Library/Caches/codebuddy'],
    deniedWrite: ['.codebuddy/settings.json', '.codebuddy/mcp.json', '.codebuddy/hooks.json', '.codebuddy/skills', '.codebuddy/rules'],
  },
  qoder: {
    writable: ['.qoder', 'Library/Caches/qoder'],
    deniedWrite: ['.qoder/config.json', '.qoder/settings.json', '.qoder/mcp.json', '.qoder/hooks'],
  },
  qwen: {
    writable: ['.qwen', 'Library/Caches/qwen'],
    deniedWrite: ['.qwen/settings.json', '.qwen/mcp.json', '.qwen/hooks'],
  },
  kimi: {
    writable: ['.kimi', 'Library/Caches/kimi'],
    deniedWrite: ['.kimi/config.toml', '.kimi/config.json', '.kimi/mcp.json', '.kimi/credentials'],
  },
  madao: {
    writable: ['.codearts', '.madao', 'Library/Caches/codearts'],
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
  const projects = path.join(realOrSelf(home), '.claude', 'projects');
  const name = claudeProjectDirName(realOrSelf(cwd));
  if (name.length <= CLAUDE_PROJECT_NAME_MAX) return { dirs: [path.join(projects, name)], regexes: [] };
  return { dirs: [], regexes: [`^${regexEscape(path.join(projects, name.slice(0, CLAUDE_PROJECT_NAME_MAX)))}-[0-9a-z]+(/.*)?$`] };
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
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

/** 剥离 macOS APFS firmlink 前缀 `/System/Volumes/Data` */
function stripDarwinFirmlink(p: string): string {
  if (process.platform === 'darwin' && (p === '/System/Volumes/Data' || p.startsWith('/System/Volumes/Data/'))) {
    const stripped = p.slice('/System/Volumes/Data'.length);
    return stripped || '/';
  }
  return p;
}

/**
 * 展开 `~` / `~/` 并对最长已存在祖先执行 `realpathSync.native`，同时剥离 macOS firmlink 前缀。
 * 用于防御通过符号链接或未创建子路径逃逸至受保护目录。
 */
function canonicalPath(raw: string, home: string): string {
  const expanded = resolveSandboxPath(raw, home);
  let cur = expanded;
  const tail: string[] = [];
  for (;;) {
    try {
      const resolved = stripDarwinFirmlink(realpathSync.native(cur));
      return tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return stripDarwinFirmlink(expanded);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function overlapsPath(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

/** 展开 `~` / `~/` 为指定 homeDir 下的绝对路径，拒绝空串或相对路径 */
function resolveSandboxPath(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('沙箱路径白名单不得包含空路径');
  if (trimmed === '~') return path.resolve(home);
  if (trimmed.startsWith('~/')) return path.resolve(home, trimmed.slice(2));
  if (!path.isAbsolute(trimmed)) throw new Error(`沙箱路径白名单必须是绝对路径或 ~/ 路径：${raw}`);
  return path.resolve(trimmed);
}

const SYSTEM_SENSITIVE_WRITE_DIRS: readonly string[] = [
  '/Library/LaunchAgents',
  '/Library/LaunchDaemons',
  '/System/Library/LaunchAgents',
  '/System/Library/LaunchDaemons',
];

const GLOBAL_CACHE_HOME_DIRS: readonly string[] = ['.npm', '.cache', 'Library/Caches'];

/**
 * 适配器层深度防御：校验 `extraWritePaths`（不依赖上游配置校验自觉）。
 * 拒绝 `/`、`homeDir` 自身、`PROTECTED_HOME_DIRS`、`AGENT_CREDENTIAL_PATHS`、`protectDirs`（含 `dataDir` 与 `<companyDir>/.xkeel`）、
 * 老板 shell 启动文件、`BOSS_AGENT_CONFIG`、`~/Library/LaunchAgents` 及指向上述任意位置的符号链接。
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

  if (resolved === '/') {
    throw new Error(`extraWritePaths 禁止授权根目录：${rawPath}`);
  }
  if (resolved === homeCanon) {
    throw new Error(`extraWritePaths 禁止授权用户主目录自身：${rawPath}`);
  }

  const forbidden: Array<{ readonly label: string; readonly target: string }> = [
    ...PROTECTED_HOME_DIRS.map((d) => ({ label: `受保护目录 ~/${d}`, target: canonicalPath(path.join(home, d), home) })),
    ...AGENT_CREDENTIAL_PATHS.map((d) => ({ label: `Agent 凭据 ~/${d}`, target: canonicalPath(path.join(home, d), home) })),
    ...SHELL_RC_FILES.map((d) => ({ label: `Shell 启动文件 ~/${d}`, target: canonicalPath(path.join(home, d), home) })),
    ...BOSS_AGENT_CONFIG.map((d) => ({ label: `老板 Agent 配置 ~/${d}`, target: canonicalPath(path.join(home, d), home) })),
    { label: '开机自启目录 ~/Library/LaunchAgents', target: canonicalPath(path.join(home, 'Library', 'LaunchAgents'), home) },
    ...SYSTEM_SENSITIVE_WRITE_DIRS.map((d) => ({ label: `系统受保护目录 ${d}`, target: canonicalPath(d, home) })),
    ...opts.protectDirs.map((d) => ({ label: `运行态/受保护目录 ${d}`, target: canonicalPath(d, home) })),
    ...(opts.dataDir ? [{ label: `Daemon 运行态目录 ${opts.dataDir}`, target: canonicalPath(opts.dataDir, home) }] : []),
    ...(opts.tool ? TOOL_DIRS[opts.tool].deniedWrite.map((d) => ({ label: `工具禁写配置 ~/${d}`, target: canonicalPath(path.join(home, d), home) })) : []),
  ];

  for (const item of forbidden) {
    if (overlapsPath(resolved, item.target)) {
      throw new Error(`extraWritePaths 命中禁写区域（${item.label}），已拒绝：${rawPath}`);
    }
  }
  return resolved;
}

/** 校验原始路径在 `project-caches` 及以下 3 层中不存在符号链接 */
function assertNoCacheTailSymlinks(expandedPath: string): void {
  const tierPath = path.resolve(expandedPath);
  const projPath = path.dirname(tierPath);
  const cachesRoot = path.dirname(projPath);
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
 * 1. 使用 `realpathSync.native`（剥离 firmlink）解析，拒绝任何祖先/叶子符号链接逃逸至受保护目录或跨档目录；
 * 2. 强制形态为 `.../project-caches/<safeId>/<expectedTier>`，叶子目录名严格等于本轮期望档位；
 * 3. 拒绝 `/`、`homeDir`、受保护凭据目录、老板全局缓存（`~/.npm` / `~/.cache` / `~/Library/Caches`）、`~/Library/LaunchAgents` 及公司配置目录 `.xkeel`；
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
  const xkeelCanon = canonicalPath(path.join(home, '.xkeel'), home);

  if (resolved === '/' || resolved === homeCanon || resolved === xkeelCanon) {
    throw new Error(`projectCacheDir 禁止指向根目录、主目录或 ~/.xkeel 自身：${rawCacheDir}`);
  }

  const parts = resolved.split(path.sep).filter(Boolean);
  const tierName = parts.at(-1);
  const projSeg = parts.at(-2);
  const containerSeg = parts.at(-3);
  if (parts.length < 3 || containerSeg !== 'project-caches' || !projSeg || projSeg === '.' || projSeg === '..') {
    throw new Error(`projectCacheDir 必须严格符合 <dataDir>/project-caches/<projectId>/<tier> 形态：${rawCacheDir}`);
  }
  if (tierName !== opts.expectedTier) {
    throw new Error(`projectCacheDir 档位不匹配：期望 ${opts.expectedTier}，实际为 ${tierName ?? '(空)'}（禁止跨档共用缓存）：${rawCacheDir}`);
  }

  // 禁止涉及任何受保护凭据目录、老板全局缓存或开机自启目录
  const forbidden: Array<{ readonly label: string; readonly target: string }> = [
    ...PROTECTED_HOME_DIRS.filter((d) => d !== '.xkeel').map((d) => ({
      label: `受保护目录 ~/${d}`,
      target: canonicalPath(path.join(home, d), home),
    })),
    ...AGENT_CREDENTIAL_PATHS.map((d) => ({ label: `Agent 凭据 ~/${d}`, target: canonicalPath(path.join(home, d), home) })),
    ...GLOBAL_CACHE_HOME_DIRS.map((d) => ({ label: `老板全局缓存 ~/${d}`, target: canonicalPath(path.join(home, d), home) })),
    ...SHELL_RC_FILES.map((d) => ({ label: `Shell 启动文件 ~/${d}`, target: canonicalPath(path.join(home, d), home) })),
    ...BOSS_AGENT_CONFIG.map((d) => ({ label: `老板 Agent 配置 ~/${d}`, target: canonicalPath(path.join(home, d), home) })),
    { label: '开机自启目录 ~/Library/LaunchAgents', target: canonicalPath(path.join(home, 'Library', 'LaunchAgents'), home) },
    ...SYSTEM_SENSITIVE_WRITE_DIRS.map((d) => ({ label: `系统受保护目录 ${d}`, target: canonicalPath(d, home) })),
  ];
  for (const item of forbidden) {
    if (overlapsPath(resolved, item.target)) {
      throw new Error(`projectCacheDir 命中禁区（${item.label}），已拒绝：${rawCacheDir}`);
    }
  }

  // 若父根是公司配置目录（含 company.yaml 的 .xkeel），绝不允许在其下挂载缓存
  const cacheParentRoot = path.dirname(path.dirname(path.dirname(resolved)));
  if (existsSync(path.join(cacheParentRoot, 'company.yaml'))) {
    throw new Error(`projectCacheDir 禁止位于公司配置目录 .xkeel 下：${rawCacheDir}`);
  }

  const checkUnderRuntimeRoot = (runtimeRoot: string): boolean => {
    const rtCanon = canonicalPath(runtimeRoot, home);
    if (existsSync(path.join(rtCanon, 'company.yaml'))) return false;
    const rel = path.relative(rtCanon, resolved).split(path.sep).filter(Boolean);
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

const DENIAL_LINE_RE = /\b(?:EPERM|EACCES|EROFS)\b|operation not permitted|read-only file system|permission denied/i;
const LEADING_TOOL_PREFIX_RE = /^(?:(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|cat|ls|touch|cp|mv|rm|mkdir|rmdir|chmod|chown|ln|git|node|python3?|pip3?|npm|pnpm|yarn|curl|sandbox-exec)(?:\s*\[\d+\])?:\s*)+/i;
const QUOTED_PATH_RE = /['"`]((?:\/|~\/)[^'"`\r\n]+?)['"`]/g;
const BARE_PATH_RE = /(?:^|[\s:(,=])((?:\/|~\/)[^\s:'"`),;<>]+)/g;
const SHELL_BIN_PATHS = new Set(['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/env', '/usr/bin/sandbox-exec']);

function cleanExtractedPath(p: string): string {
  return p.replace(/[.,:;)\]]+$/, '');
}

/**
 * 从 stderr 或工具报错输出中提取去重后的沙箱拒绝路径/摘要，
 * 供上层记录到 `tasks.sandbox_denials_json` 并结构化回传给 Agent 告知禁止绕过重试。
 */
export function extractSandboxDenials(text: string, limit = 50): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (item: string): void => {
    const clean = item.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    results.push(clean);
  };

  for (const rawLine of text.split(/\r?\n/)) {
    if (results.length >= limit) break;
    const line = rawLine.trim();
    if (!line || !DENIAL_LINE_RE.test(line)) continue;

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
  }
  return results;
}

export function agentSandboxDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.XKEEL_AGENT_SANDBOX?.trim().toLowerCase() === 'off';
}

export function isOsSandboxConfiguredAndAvailable(
  osSandbox: OsSandboxConfig | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): osSandbox is OsSandboxConfig {
  return osSandbox != null && !agentSandboxDisabledByEnv(env) && agentSandboxAvailable();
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
}): TurnSandboxPlan {
  const { tool, spec, osSandbox } = opts;
  const env = opts.env ?? process.env;
  const supportsMultiMode = opts.supportsMultiMode ?? MULTI_MODE_TOOLS.has(tool);
  const requestedMode: ExecutionMode = spec.executionMode ?? 'guarded';

  if (!supportsMultiMode && requestedMode !== 'guarded') {
    throw new ExecutionModeRejectedError(
      tool,
      requestedMode,
      `适配器 ${tool} 锁定为 guarded 模式，拒绝以 ${requestedMode} 启动`,
    );
  }

  const availableSandbox = isOsSandboxConfiguredAndAvailable(osSandbox, env) ? osSandbox : null;

  if (spec.mode === 'manager') {
    return {
      effectiveMode: 'guarded',
      useOsSandbox: availableSandbox !== null,
      sandboxConfig: availableSandbox,
      readOnly: true,
      cacheEnv: {},
    };
  }

  if (requestedMode === 'auto_in_sandbox' && availableSandbox === null) {
    const reason = agentSandboxDisabledByEnv(env)
      ? 'XKEEL_AGENT_SANDBOX=off 已关闭 OS 沙箱'
      : !agentSandboxAvailable()
        ? `当前平台 ${process.platform} 无可用 OS 沙箱`
        : '当前适配器未配置 OS 沙箱';
    throw new ExecutionModeRejectedError(
      tool,
      requestedMode,
      `auto_in_sandbox 需要有效的 OS 沙箱，拒绝静默降级（${reason}）`,
    );
  }

  const home = env.HOME || homedir();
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

/** 任务 Worktree 提交所需的 Git 写入点（非 Git 目录返回空） */
function gitWritePaths(cwd: string): string[] {
  try {
    const out = execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .split('\n');
    const [gitDir, commonDir, branch] = out as [string, string, string];
    if (!gitDir || !commonDir || gitDir === commonDir) return [];
    const paths = [gitDir, path.join(commonDir, 'objects')];
    // 只放行本任务分支（xkeel/task-*）的 ref 与它的锁文件；老板的 main、计划集成分支都不可写
    if (branch?.startsWith('xkeel/task-')) {
      const ref = path.join(commonDir, 'refs', 'heads', branch);
      paths.push(ref, `${ref}.lock`, path.join(commonDir, 'logs', 'refs', 'heads', branch));
      // packed-refs 的锁（只放锁，不放 packed-refs 本身）：commit 收尾删除 AUTO_MERGE 等伪引用时，files 后端
      // 先锁 packed-refs 再放弃（2026-12-03 实测）。锁改名为 packed-refs 需要写目标文件，仍被拒；残余风险是
      // 员工可留下陈旧锁文件，让老板之后删分支 / 打包引用时报 File exists（删掉锁即恢复）
      paths.push(path.join(commonDir, 'packed-refs.lock'));
    }
    return paths;
  } catch {
    return [];
  }
}

/** 工具自己固定使用的临时目录（实测 Claude 的 Bash 工具在 /tmp/claude-<uid>/ 下建工作目录，不认 TMPDIR） */
function toolTmpDirs(tool: AgentTool): string[] {
  if (tool !== 'claude' || typeof process.getuid !== 'function') return [];
  return [`/private/tmp/claude-${process.getuid()}`];
}

export function agentSandboxAvailable(): boolean {
  return process.platform === 'darwin' && existsSync(SANDBOX_EXEC);
}

/** 把 `bin args` 包装成 `sandbox-exec -p <profile> bin args`；dispose 删除本轮临时目录 */
export function wrapInSandbox(
  bin: string,
  args: readonly string[],
  o: AgentSandboxOptions,
): { bin: string; args: string[]; tmpDir: string; profile: string; dispose: () => void } {
  const home = o.homeDir ?? homedir();
  const dirs = TOOL_DIRS[o.tool];
  const claudeProject = o.tool === 'claude' ? claudeProjectWrites(home, o.cwd) : { dirs: [], regexes: [] };

  // extraReadPaths 为策略层（RiskPolicyEngine.allowedOutsideReadDirs）正向白名单；
  // Seatbelt 默认允许读非受保护路径，此处仅校验路径形态，绝不借此放宽 deniedRead。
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
    mkdirSync(resolvedCache, { recursive: true, mode: 0o700 });
    isolatedReadWriteDirs.push(resolvedCache);
  }

  const runTmp = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-agent-'));
  let profile: string;
  try {
    profile = buildSeatbeltProfile(
      {
        worktree: o.cwd,
        homeDir: home,
        network: 'all',
        worktreeWritable: !o.readOnly,
        extraWritableDirs: [
          ...dirs.writable.map((d) => path.join(home, d)),
          ...claudeProject.dirs,
          ...toolTmpDirs(o.tool),
          ...(o.readOnly ? [] : gitWritePaths(o.cwd)),
          ...extraWriteDirs,
        ],
        extraWritableRegexes: claudeProject.regexes,
        extraDeniedReadDirs: [...o.protectDirs, ...[...SHELL_RC_FILES, ...BOSS_AGENT_CONFIG].map((f) => path.join(home, f))],
        exemptDefaultDeniedReadDirs: [path.join(home, 'Library/Keychains')],
        allowMetadataRead: true,
        // 新版 agy 执行任何命令前都要建 PTY（2026-12-03 实测，否则报 failed to create PTY）；Claude / Codex 不需要，不放行
        allowPty: o.tool === 'agy',
        deniedWritePaths: dirs.deniedWrite.map((d) => path.join(home, d)),
        ...(isolatedReadWriteDirs.length ? { isolatedReadWriteDirs } : {}),
      },
      runTmp,
    );
  } catch (e) {
    rmSync(runTmp, { recursive: true, force: true });
    throw e;
  }
  return {
    bin: SANDBOX_EXEC,
    args: ['-p', profile, bin, ...args],
    tmpDir: runTmp,
    profile,
    dispose: () => rmSync(runTmp, { recursive: true, force: true }),
  };
}
