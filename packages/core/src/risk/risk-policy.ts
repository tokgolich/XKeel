/**
 * RiskPolicyEngine —— 对应 RFC v1.0 §6.3 三档规则表。
 *
 * 定位：**意图层拦截（best-effort）**。对结构化文件工具（Read/Edit/Write/Glob/Grep）基于规范化路径判定，较可靠；
 * 对 Bash 只能基于命令字符串匹配，可被混淆绕过（如 `node -e` 拼路径）。读取与联网的硬隔离由 §6.4 OS 级沙箱承担。
 * 项目自定义规则只能收紧、不能放宽：最终档位取所有判定中最严格的一档。
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

export type RiskDecision = 'ALLOW' | 'ASK_BOSS' | 'HARD_DENY';

const SEVERITY: Record<RiskDecision, number> = { ALLOW: 0, ASK_BOSS: 1, HARD_DENY: 2 };

export type FileToolName = 'Read' | 'Edit' | 'Write' | 'Glob' | 'Grep' | 'List';

export type ToolCall =
  | { readonly kind: 'file'; readonly tool: FileToolName; readonly path: string }
  | { readonly kind: 'bash'; readonly command: string }
  /** 其他工具（如 WebFetch、MCP 工具）：v0.1 统一转老板确认，后续按需细化 */
  | { readonly kind: 'other'; readonly tool: string };

export interface RiskContext {
  /** 当前任务 Worktree 根目录（绝对路径） */
  readonly worktreeRoot: string;
  /** 运行 Daemon 的用户主目录 */
  readonly homeDir: string;
  /** 公司目录（其下 `.minkgo/` 为配置唯一真相，员工不可改） */
  readonly companyDir: string;
  /** 已审计、允许员工读取的敏感文件（相对 Worktree 路径，如 `.env.local`，来自 worktree.copy） */
  readonly auditedSensitiveFiles?: readonly string[];
}

export interface RiskVerdict {
  readonly decision: RiskDecision;
  readonly ruleId: string;
  readonly reason: string;
}

/** 项目级附加规则：只能返回更严格的判定（返回 null 表示不适用） */
export type ExtraRule = (call: ToolCall, ctx: RiskContext) => RiskVerdict | null;

const WRITE_TOOLS: readonly FileToolName[] = ['Edit', 'Write'];

/** HARD_DENY 的受保护目录（相对 homeDir） */
export const PROTECTED_HOME_DIRS: readonly string[] = ['.minkgo', '.ssh', '.aws', '.gnupg', 'Library/Keychains'];

/**
 * Agent 工具自身的明文凭据 / 账号配置（相对 homeDir）：只在意图层硬拒，**不进 OS 沙箱禁读名单**——
 * 工具进程自己必须能读（如 Codex 读 ~/.codex/config.toml），而沙箱作用于整个进程树，拦不住其子命令。
 * 混淆路径的命令拦不住，记为残余风险（RFC §6.3 / §6.4，第 6 批 Spike S6）。
 */
export const AGENT_CREDENTIAL_PATHS: readonly string[] = ['.codex', '.claude.json'];

const SENSITIVE_FILE_RE = /(^|\/)(\.env(\..*)?|[^/]*\.pem|[^/]*\.key)$/;

/**
 * 规范化路径：解析为绝对路径，并对“最近的已存在祖先”做 realpath，
 * 防止通过符号链接逃逸 Worktree（目标文件可能尚不存在，例如 Write 新文件）。
 */
export function normalizePath(p: string, base: string): string {
  const abs = path.resolve(base, p);
  let existing = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(existing);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return abs;
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function verdict(decision: RiskDecision, ruleId: string, reason: string): RiskVerdict {
  return { decision, ruleId, reason };
}

function evaluateFile(call: Extract<ToolCall, { kind: 'file' }>, ctx: RiskContext): RiskVerdict {
  const worktree = normalizePath(ctx.worktreeRoot, '/');
  const home = normalizePath(ctx.homeDir, '/');
  const target = normalizePath(call.path, worktree);
  const inWorktree = isInside(target, worktree);

  // 本任务 Worktree 优先：默认运行态目录下（~/.minkgo/worktrees/）的 Worktree 仍可正常读写；
  // 用 .. 逃逸出 Worktree 的路径已在 normalizePath 中解析，不会命中这里
  for (const dir of PROTECTED_HOME_DIRS) {
    if (!inWorktree && isInside(target, path.join(home, dir))) {
      return verdict('HARD_DENY', 'deny.protected_home_dir', `访问受保护目录 ~/${dir}`);
    }
  }
  for (const p of AGENT_CREDENTIAL_PATHS) {
    if (!inWorktree && isInside(target, path.join(home, p))) {
      return verdict('HARD_DENY', 'deny.agent_credentials', `访问 Agent 工具凭据 ~/${p}`);
    }
  }
  if (isInside(target, path.join(normalizePath(ctx.companyDir, '/'), '.minkgo'))) {
    return verdict('HARD_DENY', 'deny.company_config', '访问公司配置目录 .minkgo/（员工不可篡改）');
  }

  const isWrite = WRITE_TOOLS.includes(call.tool);

  if (inWorktree) {
    const rel = path.relative(worktree, target);
    if (isWrite && (rel === '.git' || rel.startsWith(`.git${path.sep}`))) {
      return verdict('HARD_DENY', 'deny.git_internals', '修改 .git 内部文件（config / hooks）');
    }
    if (SENSITIVE_FILE_RE.test(rel) && !(ctx.auditedSensitiveFiles ?? []).includes(rel)) {
      return verdict('ASK_BOSS', 'ask.sensitive_file', `访问未审计的敏感文件 ${rel}`);
    }
    return verdict('ALLOW', 'allow.worktree_file', 'Worktree 内常规文件操作');
  }

  if (isWrite) {
    return verdict('HARD_DENY', 'deny.write_outside_worktree', `写入 Worktree 之外的路径 ${target}`);
  }
  return verdict('ASK_BOSS', 'ask.read_outside_worktree', `读取 Worktree 之外的路径 ${target}`);
}

/** 按 shell 控制符粗切分命令段（best-effort，不处理引号内的控制符） */
function splitSegments(command: string): string[] {
  return command
    .split(/(?:&&|\|\||;|\||\n|\$\(|`)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function mentionsProtectedDir(command: string, home: string, worktree: string): string | null {
  // 命令里出现的本任务 Worktree 绝对路径不算“涉及受保护目录”；含 .. 时不做豁免，保守处理
  if (!command.includes('..')) command = command.replaceAll(worktree, '<WORKTREE>');
  for (const dir of PROTECTED_HOME_DIRS) {
    const variants = [`~/${dir}`, `$HOME/${dir}`, `\${HOME}/${dir}`, path.join(home, dir)];
    if (variants.some((v) => command.includes(v))) return dir;
  }
  return null;
}

/** 命令里以 ~/、$HOME/、${HOME}/ 或绝对路径形式出现的主目录下路径 */
function mentionsHomePath(command: string, home: string, rels: readonly string[]): string | null {
  for (const rel of rels) {
    const variants = [`~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`, path.join(home, rel)];
    if (variants.some((v) => command.includes(v))) return rel;
  }
  return null;
}

function evaluateBash(command: string, ctx: RiskContext): RiskVerdict {
  const protectedDir = mentionsProtectedDir(command, ctx.homeDir, ctx.worktreeRoot);
  if (protectedDir) {
    return verdict('HARD_DENY', 'deny.protected_home_dir', `命令涉及受保护目录 ~/${protectedDir}`);
  }
  if (command.includes(path.join(ctx.companyDir, '.minkgo'))) {
    return verdict('HARD_DENY', 'deny.company_config', '命令涉及公司配置目录 .minkgo/');
  }
  const credential = mentionsHomePath(command, ctx.homeDir, AGENT_CREDENTIAL_PATHS);
  if (credential) {
    return verdict('HARD_DENY', 'deny.agent_credentials', `命令涉及 Agent 工具凭据 ~/${credential}`);
  }

  let worst = verdict('ALLOW', 'allow.bash', 'Worktree 内常规命令');
  const raise = (v: RiskVerdict): void => {
    if (SEVERITY[v.decision] > SEVERITY[worst.decision]) worst = v;
  };

  for (const seg of splitSegments(command)) {
    if (/^(sudo\s+)?git\s+(-c\s+\S+\s+)*push\b/.test(seg)) {
      return verdict('HARD_DENY', 'deny.git_push', 'git push 只能由老板确认后经 Daemon 执行');
    }
    if (/^git\s+(-c\s+\S+\s+)*reset\s+.*--hard\b/.test(seg)) {
      return verdict('HARD_DENY', 'deny.git_reset_hard', 'git reset --hard');
    }
    if (/^git\s+(-c\s+\S+\s+)*config\b/.test(seg) && !/--(get|list|get-all)\b|\s-l\b/.test(seg)) {
      return verdict('HARD_DENY', 'deny.git_config_write', '修改 git 配置（含 hooksPath / remote）');
    }
    if (/^(sudo\s+)?rm\s+(-\w*[rR]\w*\s+)*-?\w*\s*\/(\s|$)/.test(seg) || /^(sudo\s+)?rm\s+.*\s(~|\$HOME)\/?(\s|$)/.test(seg)) {
      return verdict('HARD_DENY', 'deny.rm_root_or_home', '删除根目录或主目录');
    }

    if (/^curl\b/.test(seg) && /(\s-X\s*(POST|PUT|DELETE|PATCH)\b|\s(-d|--data\S*|-F|--form|-T|--upload-file)\b)/i.test(seg)) {
      raise(verdict('ASK_BOSS', 'ask.network_write', '外部网络写操作（curl）'));
    }
    if (/^wget\b.*--post-(data|file)/.test(seg)) {
      raise(verdict('ASK_BOSS', 'ask.network_write', '外部网络写操作（wget）'));
    }
    if (/^gh\s+(pr|issue|release|repo|gist|api)\b/.test(seg) && !/^gh\s+(pr|issue|release|repo)\s+(view|list|status|diff|checks)\b/.test(seg)) {
      raise(verdict('ASK_BOSS', 'ask.network_write', 'GitHub 写操作（gh）'));
    }
    if (/^(npm|pnpm|yarn)\s+publish\b/.test(seg)) {
      raise(verdict('ASK_BOSS', 'ask.network_write', '发布包'));
    }
    if (/^(sudo\s+)?rm\s+(-\w*[rR]\w*)/.test(seg)) {
      raise(verdict('ASK_BOSS', 'ask.bulk_delete', '递归删除'));
    }
    if (/^sudo\b/.test(seg) || /^(npm|pnpm)\s+(i|install|add)\b.*\s(-g|--global)\b/.test(seg) || /^brew\s+(install|upgrade|uninstall)\b/.test(seg)) {
      raise(verdict('ASK_BOSS', 'ask.system_install', '系统级安装或提权'));
    }
    if (/(^|\s)(cat|less|head|tail|grep|source|\.)\s+\S*(\.env(\.\S*)?|\.pem|\.key)(\s|$)/.test(seg)) {
      const file = /\S*(\.env(\.\S*)?|\.pem|\.key)(?=\s|$)/.exec(seg)?.[0] ?? '';
      if (!(ctx.auditedSensitiveFiles ?? []).includes(file.replace(/^\.\//, ''))) {
        raise(verdict('ASK_BOSS', 'ask.sensitive_file', `读取未审计的敏感文件 ${file}`));
      }
    }
  }
  return worst;
}

export class RiskPolicyEngine {
  private readonly extraRules: readonly ExtraRule[];

  constructor(extraRules: readonly ExtraRule[] = []) {
    this.extraRules = extraRules;
  }

  evaluate(call: ToolCall, ctx: RiskContext): RiskVerdict {
    let result: RiskVerdict;
    switch (call.kind) {
      case 'file':
        result = evaluateFile(call, ctx);
        break;
      case 'bash':
        result = evaluateBash(call.command, ctx);
        break;
      case 'other':
        result = verdict('ASK_BOSS', 'ask.unknown_tool', `未分类工具 ${call.tool}`);
        break;
    }
    // 项目附加规则只能收紧：取最严格的判定
    for (const rule of this.extraRules) {
      const v = rule(call, ctx);
      if (v && SEVERITY[v.decision] > SEVERITY[result.decision]) result = v;
    }
    return result;
  }
}
