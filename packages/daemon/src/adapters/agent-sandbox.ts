/**
 * Agent 工具进程的 OS 级沙箱（RFC §6.4 延伸到员工 / 主管进程本身，2026-12-02 第 3 批补充）。
 *
 * 与 verify_cmd 沙箱的差异（均经实测，见摸底报告 §6.5）：
 * - 读：仍禁读 ~/.minkgo、~/.ssh、~/.aws、~/.gnupg 与 Daemon 运行态目录；**豁免 ~/Library/Keychains**，
 *   否则 Claude 读不到登录凭据（钥匙串文件本身加密，取出密码仍受系统授权控制）；
 * - 写：只放行 Worktree（主管轮次不放行）、本轮临时目录、工具自身的会话 / 缓存子目录；
 *   工具的 settings / hooks / plugins / MCP 配置一律禁写，防止员工给老板自己的 Agent 植入持久化配置；
 * - Git：任务 Worktree 提交需要写主仓库的 .git，只放行 objects、本任务分支（minkgo/task-*）的 ref / 锁 / 日志、
 *   本 Worktree 的元数据；老板的 main、计划集成分支、hooks、config 都不可写；
 * - Shell 启动文件：禁读老板的 ~/.zshrc / ~/.bashrc 等（2026-12-03 实测：Claude 的 Bash 工具会 source ~/.zshrc，
 *   员工继承了老板的 `ls → eza --git` 别名，在沙箱里卡死 120 秒；且 rc 里 export 的凭据会绕过环境变量白名单）；
 * - 元数据：放行所有路径的 stat（实测 Claude 在 cwd 上级不可 stat 时权限判定整体失败），内容与目录列表仍禁读；
 * - 网络：不限（Agent 需要访问模型服务）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { buildSeatbeltProfile, SANDBOX_EXEC } from '@minkgo/core';

export type AgentTool = 'claude' | 'agy' | 'codex' | 'codebuddy' | 'qoder' | 'qwen' | 'kimi' | 'madao';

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
  // 只写 MinkGo 专用的应用数据目录（AgyAcpAdapter 以 --app-data-dir minkgo-agent 启动，2026-12-03）。
  // 老板自己 agy 的 ~/.gemini/antigravity-cli 与 Antigravity IDE 的 ~/.gemini/antigravity 整体禁写：
  // 其中 bin/agentapi 是老板的 agy 会执行的脚本，放开写等于允许员工植入代码
  agy: {
    writable: ['.gemini/minkgo-agent'],
    deniedWrite: ['.gemini/minkgo-agent/settings.json', '.gemini/GEMINI.md', '.gemini/config'],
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
 * MinkGo 自己的 MCP 走 session/new 注入，不受影响。Claude 靠 --strict-mcp-config、Codex 靠逐个 enabled=false 隔离。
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
  readonly homeDir?: string;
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
    // 只放行本任务分支（minkgo/task-*）的 ref 与它的锁文件；老板的 main、计划集成分支都不可写
    if (branch?.startsWith('minkgo/task-')) {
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
): { bin: string; args: string[]; tmpDir: string; dispose: () => void } {
  const home = o.homeDir ?? homedir();
  const runTmp = mkdtempSync(path.join(realpathSync(tmpdir()), 'minkgo-agent-'));
  const dirs = TOOL_DIRS[o.tool];
  const claudeProject = o.tool === 'claude' ? claudeProjectWrites(home, o.cwd) : { dirs: [], regexes: [] };
  const profile = buildSeatbeltProfile(
    {
      worktree: o.cwd,
      homeDir: home,
      network: 'all',
      worktreeWritable: !o.readOnly,
      extraWritableDirs: [...dirs.writable.map((d) => path.join(home, d)), ...claudeProject.dirs, ...toolTmpDirs(o.tool), ...(o.readOnly ? [] : gitWritePaths(o.cwd))],
      extraWritableRegexes: claudeProject.regexes,
      extraDeniedReadDirs: [...o.protectDirs, ...[...SHELL_RC_FILES, ...BOSS_AGENT_CONFIG].map((f) => path.join(home, f))],
      exemptDefaultDeniedReadDirs: [path.join(home, 'Library/Keychains')],
      allowMetadataRead: true,
      // 新版 agy 执行任何命令前都要建 PTY（2026-12-03 实测，否则报 failed to create PTY）；Claude / Codex 不需要，不放行
      allowPty: o.tool === 'agy',
      deniedWritePaths: dirs.deniedWrite.map((d) => path.join(home, d)),
    },
    runTmp,
  );
  return {
    bin: SANDBOX_EXEC,
    args: ['-p', profile, bin, ...args],
    tmpDir: runTmp,
    dispose: () => rmSync(runTmp, { recursive: true, force: true }),
  };
}
