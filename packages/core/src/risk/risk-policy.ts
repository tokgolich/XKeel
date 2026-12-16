/**
 * RiskPolicyEngine —— 对应 RFC v1.0 §6.3（含 M1 漏判修复与三档执行模式演进）。
 *
 * 定位：**意图层拦截（best-effort）**。对结构化文件工具（Read/Edit/Write/Glob/Grep）基于规范化路径判定，较可靠；
 * 对 Bash 基于词法/命令段与 git 参数解析判定，仍可能被脚本混淆绕过（如 `node -e` 拼路径）。读取、进程信号、
 * Unix Socket 与系统服务的硬隔离由 §6.4 OS 级沙箱承担。
 * 项目自定义规则只能收紧、不能放宽；`HARD_DENY` 在任何执行档位（含 `unsandboxed`）下均不可跳过。
 */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

export type RiskDecision = 'ALLOW' | 'ASK_BOSS' | 'HARD_DENY';

export type ExecutionMode = 'guarded' | 'auto_in_sandbox' | 'unsandboxed';
export type InputTrust = 'trusted_local' | 'untrusted_external';

export const MODE_STRICTNESS: Readonly<Record<ExecutionMode, number>> = {
  guarded: 2,
  auto_in_sandbox: 1,
  unsandboxed: 0,
};

/** 取两种执行模式中更严格的一档 */
export function stricterMode(a: ExecutionMode, b: ExecutionMode): ExecutionMode {
  return MODE_STRICTNESS[a] >= MODE_STRICTNESS[b] ? a : b;
}

const SEVERITY: Record<RiskDecision, number> = { ALLOW: 0, ASK_BOSS: 1, HARD_DENY: 2 };

export type FileToolName = 'Read' | 'Edit' | 'Write' | 'Glob' | 'Grep' | 'List';

export type ToolCall =
  | { readonly kind: 'file'; readonly tool: FileToolName; readonly path: string }
  | { readonly kind: 'bash'; readonly command: string }
  /** 其他工具（如 WebFetch、MCP 工具）：默认转老板确认，后续按需细化 */
  | { readonly kind: 'other'; readonly tool: string };

export interface RiskContext {
  /** 当前任务 Worktree 根目录（绝对路径） */
  readonly worktreeRoot: string;
  /** 运行 Daemon 的用户主目录 */
  readonly homeDir: string;
  /** 公司目录（其下 `.xkeel/` 为配置唯一真相，员工不可改） */
  readonly companyDir: string;
  /** 已审计、允许员工读取的敏感文件（相对 Worktree 路径，如 `.env.local`，来自 worktree.copy） */
  readonly auditedSensitiveFiles?: readonly string[];
  /** 正向白名单：auto_in_sandbox 下仅允许免审批只读这些 Worktree 外路径（来自 sandbox.extraRead） */
  readonly allowedOutsideReadDirs?: readonly string[];
  /** 当前轮次执行档位，默认 'guarded' */
  readonly mode?: ExecutionMode;
}

export interface RiskMatch {
  readonly decision: RiskDecision;
  readonly ruleId: string;
  readonly reason: string;
  readonly source: 'builtin' | 'extra';
}

export interface RiskVerdict {
  readonly decision: RiskDecision;
  readonly ruleId: string;
  readonly reason: string;
  /** 全部命中规则明细（供 auto_in_sandbox 全量校验与审计日志使用，防止同级规则遮蔽） */
  readonly matches?: readonly RiskMatch[];
}

/** 项目级附加规则：只能返回更严格的判定（返回 null 表示不适用） */
export type ExtraRule = (call: ToolCall, ctx: RiskContext) => RiskVerdict | null;

const WRITE_TOOLS: readonly FileToolName[] = ['Edit', 'Write'];

/**
 * HARD_DENY 的受保护目录 / 凭据路径（相对 homeDir，同步纳入 OS 沙箱默认禁读清单）。
 * 注意：新增的 `.config/gh`、`.netrc`、`.git-credentials`、`.npmrc`、`.docker/config.json`、
 * `.kube`、`.config/gcloud`、`.claude/.credentials.json` 均非 Agent 进程启动刚需，可由 OS 沙箱同步硬拦截。
 */
export const PROTECTED_HOME_DIRS: readonly string[] = [
  '.xkeel',
  '.ssh',
  '.aws',
  '.gnupg',
  'Library/Keychains',
  '.config/gh',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.docker/config.json',
  '.kube',
  '.config/gcloud',
  '.claude/.credentials.json',
];

/**
 * Agent 工具自身的明文凭据 / 账号配置（相对 homeDir）：只在意图层硬拒，**不进 OS 沙箱禁读名单**——
 * 工具进程自己必须能读（如 Codex 读 ~/.codex/config.toml），而沙箱作用于整个进程树，拦不住其子命令。
 * 混淆路径的命令与经出网 GET 参数外带均记为已知残余风险（RFC §6.3 / §6.4，ADR-0001）。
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

function makeMatch(decision: RiskDecision, ruleId: string, reason: string, source: 'builtin' | 'extra' = 'builtin'): RiskMatch {
  return { decision, ruleId, reason, source };
}

function verdictFromMatches(matches: readonly RiskMatch[], fallback: RiskMatch): RiskVerdict {
  let worst = fallback;
  for (const m of matches) {
    if (SEVERITY[m.decision] > SEVERITY[worst.decision]) worst = m;
  }
  return {
    decision: worst.decision,
    ruleId: worst.ruleId,
    reason: worst.reason,
    matches: matches.length ? matches : [fallback],
  };
}

function evaluateFileMatches(call: Extract<ToolCall, { kind: 'file' }>, ctx: RiskContext): RiskMatch[] {
  const worktree = normalizePath(ctx.worktreeRoot, '/');
  const home = normalizePath(ctx.homeDir, '/');
  const target = normalizePath(call.path, worktree);
  const inWorktree = isInside(target, worktree);

  for (const dir of PROTECTED_HOME_DIRS) {
    if (!inWorktree && isInside(target, path.join(home, dir))) {
      return [makeMatch('HARD_DENY', 'deny.protected_home_dir', `访问受保护目录 ~/${dir}`)];
    }
  }
  for (const p of AGENT_CREDENTIAL_PATHS) {
    if (!inWorktree && isInside(target, path.join(home, p))) {
      return [makeMatch('HARD_DENY', 'deny.agent_credentials', `访问 Agent 工具凭据 ~/${p}`)];
    }
  }
  if (isInside(target, path.join(normalizePath(ctx.companyDir, '/'), '.xkeel'))) {
    return [makeMatch('HARD_DENY', 'deny.company_config', '访问公司配置目录 .xkeel/（员工不可篡改）')];
  }

  const isWrite = WRITE_TOOLS.includes(call.tool);

  if (inWorktree) {
    const rel = path.relative(worktree, target);
    if (isWrite && (rel === '.git' || rel.startsWith(`.git${path.sep}`))) {
      return [makeMatch('HARD_DENY', 'deny.git_internals', '修改 .git 内部文件（config / hooks）')];
    }
    if (SENSITIVE_FILE_RE.test(rel) && !(ctx.auditedSensitiveFiles ?? []).includes(rel)) {
      return [makeMatch('ASK_BOSS', 'ask.sensitive_file', `访问未审计的敏感文件 ${rel}`)];
    }
    return [makeMatch('ALLOW', 'allow.worktree_file', 'Worktree 内常规文件操作')];
  }

  if (isWrite) {
    return [makeMatch('HARD_DENY', 'deny.write_outside_worktree', `写入 Worktree 之外的路径 ${target}`)];
  }
  return [makeMatch('ASK_BOSS', 'ask.read_outside_worktree', `读取 Worktree 之外的路径 ${target}`)];
}

/** 引号感知分词器（支持单引号、双引号与反斜杠转义） */
function tokenizeShell(segment: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < segment.length) {
        cur += segment[++i]!;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      cur += segment[++i]!;
      hasToken = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(cur);
        cur = '';
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken) out.push(cur);
  return out;
}

/**
 * 引号感知切分 shell 控制符段：覆盖 `&&`、`||`、`;`、`|`、`\n`、`\r`、`$()`、`` ` ``、以及单 `&`
 * （排除 `>&`、`<&`、`&>` 重定向）；同时递归解包 `bash/sh/zsh -c <payload>`。
 */
function splitSegments(command: string, depth = 0): string[] {
  const raw: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  const flush = (): void => {
    let s = cur.trim();
    cur = '';
    while (s.startsWith('(') || s.startsWith('{')) s = s.slice(1).trim();
    while (s.endsWith(')') || s.endsWith('}')) s = s.slice(0, -1).trim();
    s = s.replace(/^(?:then|do|else|elif|!)\s+/i, '').trim();
    if (s) raw.push(s);
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1] ?? '';
    const prev = i > 0 ? command[i - 1]! : '';

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        cur += ch + command[++i]!;
        continue;
      }
      if (ch === '$' && next === '(') {
        flush();
        i++;
        continue;
      }
      if (ch === '`') {
        flush();
        continue;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === '\\' && i + 1 < command.length) {
      cur += ch + command[++i]!;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '`') {
      flush();
      continue;
    }
    if (ch === '$' && next === '(') {
      flush();
      i++;
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flush();
      i++;
      continue;
    }
    if (ch === '|') {
      flush();
      continue;
    }
    if (ch === '&') {
      // 保留重定向 2>&1 / >&2 / <&0 / &>file；独立后台分隔符 `&` 切分
      if (prev === '>' || prev === '<' || next === '>') {
        cur += ch;
      } else {
        flush();
      }
      continue;
    }
    cur += ch;
  }
  flush();

  if (depth >= 3) return raw;
  const expanded: string[] = [];
  for (const seg of raw) {
    expanded.push(seg);
    const unwrapped = unwrapShellDashC(seg);
    if (unwrapped !== null) {
      for (const inner of splitSegments(unwrapped, depth + 1)) expanded.push(inner);
    }
  }
  return expanded;
}

const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface StrippedCommand {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly hadSudo: boolean;
}

/** 剥离前置环境变量赋值、sudo/env/command/nohup/time/nice/xargs 包装器并取可执行文件名 */
function stripCommandWrappers(tokens: readonly string[]): StrippedCommand | null {
  let i = 0;
  let hadSudo = false;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (ENV_ASSIGN_RE.test(tok)) {
      i++;
      continue;
    }
    const base = path.basename(tok);
    if (base === 'sudo') {
      hadSudo = true;
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if ((flag === '-u' || flag === '-g' || flag === '-C' || flag === '-p' || flag === '-h') && i < tokens.length) i++;
      }
      continue;
    }
    if (base === 'env') {
      i++;
      while (i < tokens.length) {
        const t = tokens[i]!;
        if (t === '--') {
          i++;
          break;
        }
        if (t === '-u' || t === '-C' || t === '-S') {
          i += 2;
          continue;
        }
        if (t.startsWith('-') || ENV_ASSIGN_RE.test(t)) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'command') {
      i++;
      while (i < tokens.length && (tokens[i] === '-p' || tokens[i] === '--')) {
        const isEnd = tokens[i] === '--';
        i++;
        if (isEnd) break;
      }
      continue;
    }
    if (base === 'nohup' || base === 'time') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) i++;
      continue;
    }
    if (base === 'nice') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (flag === '-n' && i < tokens.length) i++;
      }
      continue;
    }
    if (base === 'xargs') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (flag === '--') break;
        if (['-I', '-L', '-n', '-P', '-d', '-E', '-J', '-s', '-a'].includes(flag) && i < tokens.length) i++;
      }
      continue;
    }
    return { cmd: base, args: tokens.slice(i + 1), hadSudo };
  }
  return null;
}

function unwrapShellDashC(seg: string): string | null {
  const stripped = stripCommandWrappers(tokenizeShell(seg));
  if (!stripped || !SHELL_NAMES.has(stripped.cmd)) return null;
  for (let i = 0; i < stripped.args.length; i++) {
    const a = stripped.args[i]!;
    if (a === '-c' || /^-[a-zA-Z]*c$/.test(a)) {
      return stripped.args[i + 1] ?? null;
    }
  }
  return null;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--config-env', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--exec-path', '--list-cmds']);
const DANGEROUS_GIT_CONFIG_KEY_RE = /^(?:alias\.|core\.(?:hooksPath|fsmonitor|sshCommand)|remote\.|url\.|credential\.|filter\.|include\.|includeIf\.)/i;
const GIT_CONFIG_READ_FLAGS = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--list',
  '-l',
  '--show-origin',
  '--show-scope',
  '--local',
  '--global',
  '--system',
  '--worktree',
  '--null',
  '-z',
  '--name-only',
  '--bool',
  '--int',
  '--path',
  '--type',
  '-f',
  '--file',
]);
const GIT_CONFIG_READ_VALUE_FLAGS = new Set(['--type', '-f', '--file']);
const GIT_CONFIG_WRITE_FLAGS = new Set(['--add', '--replace-all', '--unset', '--unset-all', '--remove-section', '--rename-section', '--edit', '-e']);

function checkGitCommand(args: readonly string[]): RiskMatch[] {
  const hits: RiskMatch[] = [];
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const flag = args[i]!;
    if (flag === '--') {
      i++;
      break;
    }
    if (flag === '-c' && i + 1 < args.length) {
      const kv = args[i + 1]!;
      if (DANGEROUS_GIT_CONFIG_KEY_RE.test(kv)) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', `通过 git -c 注入危险配置 ${kv}`));
      }
      i += 2;
      continue;
    }
    if (flag.startsWith('-c') && flag.length > 2) {
      const kv = flag.slice(2);
      if (DANGEROUS_GIT_CONFIG_KEY_RE.test(kv)) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', `通过 git -c 注入危险配置 ${kv}`));
      }
      i++;
      continue;
    }
    if (flag === '--config-env' || flag.startsWith('--config-env=')) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', '通过 git --config-env 注入配置'));
      i += flag === '--config-env' ? 2 : 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
      i += 2;
      continue;
    }
    i++;
  }

  const sub = args[i];
  const subArgs = args.slice(i + 1);
  if (!sub) return hits;

  if (sub === 'push' || sub === 'send-pack') {
    hits.push(makeMatch('HARD_DENY', 'deny.git_push', 'git push / send-pack 只能由老板确认后经 Daemon 执行'));
    return hits;
  }
  if (sub === 'reset' && subArgs.some((a) => a === '--hard')) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_reset_hard', 'git reset --hard'));
    return hits;
  }
  if (sub === 'config') {
    let hasList = false;
    let hasGet = false;
    let hasWriteFlag = false;
    const positionals: string[] = [];
    for (let j = 0; j < subArgs.length; j++) {
      const a = subArgs[j]!;
      if (a === '--') {
        positionals.push(...subArgs.slice(j + 1));
        break;
      }
      if (a.startsWith('-')) {
        const key = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (GIT_CONFIG_WRITE_FLAGS.has(key)) hasWriteFlag = true;
        if (key === '--list' || key === '-l') hasList = true;
        if (key === '--get' || key === '--get-all' || key === '--get-regexp' || key === '--get-urlmatch') hasGet = true;
        if (!a.includes('=') && GIT_CONFIG_READ_VALUE_FLAGS.has(key)) j++;
        if (!GIT_CONFIG_READ_FLAGS.has(key) && !GIT_CONFIG_WRITE_FLAGS.has(key)) hasWriteFlag = true;
      } else {
        positionals.push(a);
      }
    }
    const isPureRead = !hasWriteFlag && ((hasList && positionals.length === 0) || (hasGet && positionals.length === 1));
    if (!isPureRead) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', '修改 git 配置（含 hooksPath / remote / fsmonitor）'));
    }
    return hits;
  }
  if (sub === 'remote') {
    const action = subArgs.find((a) => !a.startsWith('-'));
    if (action && ['set-url', 'add', 'remove', 'rm', 'rename', 'set-head', 'set-branches'].includes(action)) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', `修改 git remote 配置（git remote ${action}）`));
    }
    return hits;
  }
  if (sub === 'update-ref') {
    hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '直接修改 git 引用（git update-ref）'));
    return hits;
  }
  if (sub === 'symbolic-ref') {
    const hasDelete = subArgs.includes('-d') || subArgs.includes('--delete');
    const pos = subArgs.filter((a) => !a.startsWith('-'));
    if (hasDelete || pos.length >= 2) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '直接修改 git 符号引用（git symbolic-ref）'));
    }
    return hits;
  }
  if (sub === 'branch') {
    const mutating = subArgs.some((a) => a === '-f' || a === '--force' || a === '-M' || a === '-D' || a === '-C' || a === '--move' || a === '--copy');
    if (mutating) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '强制改写或删除 git 分支引用（git branch）'));
    }
    return hits;
  }
  return hits;
}

function mentionsProtectedDir(command: string, home: string, worktree: string): string | null {
  if (!command.includes('..')) command = command.replaceAll(worktree, '<WORKTREE>');
  for (const dir of PROTECTED_HOME_DIRS) {
    const variants = [`~/${dir}`, `$HOME/${dir}`, `\${HOME}/${dir}`, path.join(home, dir)];
    if (variants.some((v) => command.includes(v))) return dir;
  }
  return null;
}

function mentionsHomePath(command: string, home: string, rels: readonly string[]): string | null {
  for (const rel of rels) {
    const variants = [`~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`, path.join(home, rel)];
    if (variants.some((v) => command.includes(v))) return rel;
  }
  return null;
}

function checkRmArgs(args: readonly string[]): 'root_or_home' | 'bulk_delete' | null {
  let recursive = false;
  const targets: string[] = [];
  let endOpts = false;
  for (const a of args) {
    if (!endOpts && a === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && a.startsWith('-')) {
      if (a === '--recursive' || /^-[a-zA-Z]*[rR]/.test(a)) recursive = true;
      continue;
    }
    targets.push(a);
  }
  for (const t of targets) {
    if (t === '/' || t === '~' || t === '~/' || t === '$HOME' || t === '$HOME/' || t === '${HOME}' || t === '${HOME}/') {
      return 'root_or_home';
    }
  }
  return recursive ? 'bulk_delete' : null;
}

function evaluateBashMatches(command: string, ctx: RiskContext): RiskMatch[] {
  const hits: RiskMatch[] = [];
  const protectedDir = mentionsProtectedDir(command, ctx.homeDir, ctx.worktreeRoot);
  if (protectedDir) {
    hits.push(makeMatch('HARD_DENY', 'deny.protected_home_dir', `命令涉及受保护目录 ~/${protectedDir}`));
  }
  if (command.includes(path.join(ctx.companyDir, '.xkeel'))) {
    hits.push(makeMatch('HARD_DENY', 'deny.company_config', '命令涉及公司配置目录 .xkeel/'));
  }
  const credential = mentionsHomePath(command, ctx.homeDir, AGENT_CREDENTIAL_PATHS);
  if (credential) {
    hits.push(makeMatch('HARD_DENY', 'deny.agent_credentials', `命令涉及 Agent 工具凭据 ~/${credential}`));
  }

  for (const seg of splitSegments(command)) {
    const tokens = tokenizeShell(seg);
    const stripped = stripCommandWrappers(tokens);
    if (!stripped) continue;

    if (stripped.hadSudo) {
      hits.push(makeMatch('ASK_BOSS', 'ask.system_install', '系统级安装或提权'));
    }

    const { cmd, args } = stripped;
    if (cmd === 'git') {
      hits.push(...checkGitCommand(args));
    } else if (cmd === 'rm') {
      const rmKind = checkRmArgs(args);
      if (rmKind === 'root_or_home') hits.push(makeMatch('HARD_DENY', 'deny.rm_root_or_home', '删除根目录或主目录'));
      else if (rmKind === 'bulk_delete') hits.push(makeMatch('ASK_BOSS', 'ask.bulk_delete', '递归删除'));
    } else if (cmd === 'curl') {
      const hasWriteMethod = args.some((a, idx) => (a === '-X' || a === '--request') && /^(POST|PUT|DELETE|PATCH)$/i.test(args[idx + 1] ?? ''));
      const hasWriteFlag = args.some((a) => /^(?:-X(?:POST|PUT|DELETE|PATCH)|-d|--data.*|-F|--form|-T|--upload-file)$/i.test(a));
      if (hasWriteMethod || hasWriteFlag) hits.push(makeMatch('ASK_BOSS', 'ask.network_write', '外部网络写操作（curl）'));
    } else if (cmd === 'wget') {
      if (args.some((a) => a.startsWith('--post-data') || a.startsWith('--post-file'))) {
        hits.push(makeMatch('ASK_BOSS', 'ask.network_write', '外部网络写操作（wget）'));
      }
    } else if (cmd === 'gh') {
      const sub = args[0] ?? '';
      const sub2 = args[1] ?? '';
      if (['pr', 'issue', 'release', 'repo', 'gist', 'api'].includes(sub) && !(['pr', 'issue', 'release', 'repo'].includes(sub) && ['view', 'list', 'status', 'diff', 'checks'].includes(sub2))) {
        hits.push(makeMatch('ASK_BOSS', 'ask.network_write', 'GitHub 写操作（gh）'));
      }
    } else if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
      const sub = args[0] ?? '';
      if (sub === 'publish') hits.push(makeMatch('ASK_BOSS', 'ask.network_write', '发布包'));
      if ((cmd === 'npm' || cmd === 'pnpm') && ['i', 'install', 'add'].includes(sub) && args.some((a) => a === '-g' || a === '--global')) {
        hits.push(makeMatch('ASK_BOSS', 'ask.system_install', '系统级安装或提权'));
      }
    } else if (cmd === 'brew') {
      const sub = args[0] ?? '';
      if (['install', 'upgrade', 'uninstall'].includes(sub)) {
        hits.push(makeMatch('ASK_BOSS', 'ask.system_install', '系统级安装或提权'));
      }
    }

    if (/(^|\s)(cat|less|head|tail|grep|source|\.)\s+\S*(\.env(\.\S*)?|\.pem|\.key)(\s|$)/.test(seg)) {
      const file = /\S*(\.env(\.\S*)?|\.pem|\.key)(?=\s|$)/.exec(seg)?.[0] ?? '';
      if (!(ctx.auditedSensitiveFiles ?? []).includes(file.replace(/^\.\//, ''))) {
        hits.push(makeMatch('ASK_BOSS', 'ask.sensitive_file', `读取未审计的敏感文件 ${file}`));
      }
    }
  }

  return hits.length ? hits : [makeMatch('ALLOW', 'allow.bash', 'Worktree 内常规命令')];
}

/** 禁止在 auto_in_sandbox 下免审批的 shell 控制符、展开符与重定向字符 */
const UNSAFE_AUTO_RM_RE = /(?:&&|\|\||[;|&`\n\r$*?[\]{}~]|<\(|>\(|<<)/;

/**
 * 严格校验一条 rm 命令是否满足 auto_in_sandbox 免审批条件（H5 + 第 2 轮复审）：
 * - 单段纯 rm 命令（不含 cd / sudo / 任何控制符、变量、通配符、花括号、波浪号、命令替换或 heredoc）；
 * - 每个路径参数不含 `..`、不是 Worktree 根自身、不在 `.git` 下；
 * - 从 worktreeRoot 逐级向下 lstatSync 拒绝任何符号链接（防止 `ln -s <主仓>/.git/objects o` 后 `rm -rf o/`）。
 */
function isSafeAutoRmCommand(command: string, ctx: RiskContext): boolean {
  const trimmed = command.trim();
  if (!trimmed || UNSAFE_AUTO_RM_RE.test(trimmed)) return false;

  const tokens = tokenizeShell(trimmed);
  if (tokens.length < 2) return false;
  const cmdName = path.basename(tokens[0]!);
  if (cmdName !== 'rm') return false;

  const targets: string[] = [];
  let endOpts = false;
  for (let i = 1; i < tokens.length; i++) {
    const a = tokens[i]!;
    if (!endOpts && a === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && a.startsWith('-')) {
      if (!/^-(?:[rRfvdi]+|-recursive|-force|-dir|-verbose)$/.test(a)) return false;
      continue;
    }
    targets.push(a);
  }
  if (targets.length === 0) return false;

  const worktree = normalizePath(ctx.worktreeRoot, '/');
  for (const rawTarget of targets) {
    if (!rawTarget || rawTarget === '.' || rawTarget === './') return false;
    const normalizedSlashes = rawTarget.replaceAll('\\', '/');
    if (normalizedSlashes.split('/').includes('..')) return false;

    // 计算未经过 realpath 的词法目标路径，确保相对路径或绝对路径本身就在 worktree 内
    const lexicalAbs = path.resolve(worktree, rawTarget);
    const lexicalRel = path.relative(worktree, lexicalAbs);
    if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) return false;
    if (lexicalRel === '.git' || lexicalRel.startsWith(`.git${path.sep}`)) return false;

    // 逐级检查是否存在符号链接（只要任意已存在祖先或目标自身是 symlink 就拒绝自动放行）
    let probe = worktree;
    for (const part of lexicalRel.split(path.sep)) {
      if (!part) continue;
      probe = path.join(probe, part);
      try {
        if (lstatSync(probe).isSymbolicLink()) return false;
      } catch {
        // 目标不存在时，后续层级也无需继续 lstat
        break;
      }
    }

    // 二次 realpath 兜底校验
    const realTarget = normalizePath(rawTarget, worktree);
    const realRel = path.relative(worktree, realTarget);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return false;
    if (realRel === '.git' || realRel.startsWith(`.git${path.sep}`)) return false;
  }

  return true;
}

function isOutsideReadAllowed(call: ToolCall, ctx: RiskContext): boolean {
  if (call.kind !== 'file') return false;
  const whitelist = ctx.allowedOutsideReadDirs ?? [];
  if (whitelist.length === 0) return false;
  const worktree = normalizePath(ctx.worktreeRoot, '/');
  const target = normalizePath(call.path, worktree);
  return whitelist.some((dir) => isInside(target, normalizePath(dir, '/')));
}

export class RiskPolicyEngine {
  private readonly extraRules: readonly ExtraRule[];

  constructor(extraRules: readonly ExtraRule[] = []) {
    this.extraRules = extraRules;
  }

  evaluate(call: ToolCall, ctx: RiskContext): RiskVerdict {
    const matches: RiskMatch[] = [];
    let fallback: RiskMatch;
    switch (call.kind) {
      case 'file':
        matches.push(...evaluateFileMatches(call, ctx));
        fallback = makeMatch('ALLOW', 'allow.worktree_file', 'Worktree 内常规文件操作');
        break;
      case 'bash':
        matches.push(...evaluateBashMatches(call.command, ctx));
        fallback = makeMatch('ALLOW', 'allow.bash', 'Worktree 内常规命令');
        break;
      case 'other':
        matches.push(makeMatch('ASK_BOSS', 'ask.unknown_tool', `未分类工具 ${call.tool}`));
        fallback = matches[0]!;
        break;
    }

    // 项目附加规则只能收紧，并完整收集进 matches（防止同级遮蔽）
    for (const rule of this.extraRules) {
      const v = rule(call, ctx);
      if (v) matches.push(makeMatch(v.decision, v.ruleId, v.reason, 'extra'));
    }

    const base = verdictFromMatches(matches, fallback);
    const mode: ExecutionMode = ctx.mode ?? 'guarded';

    // HARD_DENY 任何执行档位绝不跳过
    if (base.decision === 'HARD_DENY' || mode === 'guarded') return base;

    if (mode === 'unsandboxed') {
      return {
        decision: 'ALLOW',
        ruleId: base.decision === 'ALLOW' ? base.ruleId : 'allow.unsandboxed',
        reason: base.decision === 'ALLOW' ? base.reason : `无沙箱模式放行：${base.reason}`,
        matches,
      };
    }

    // auto_in_sandbox：仅当全部 ASK_BOSS 命中项均满足严格降噪条件时才放行
    const asks = matches.filter((m) => m.decision === 'ASK_BOSS');
    if (asks.length === 0) return base;

    const unallowed = asks.filter((m) => {
      if (m.source === 'extra') return true;
      if (m.ruleId === 'ask.bulk_delete' && call.kind === 'bash') return !isSafeAutoRmCommand(call.command, ctx);
      if (m.ruleId === 'ask.read_outside_worktree') return !isOutsideReadAllowed(call, ctx);
      return true;
    });

    if (unallowed.length > 0) {
      // 优先展示本质不可降噪的高危命中（项目附加规则 / 非降噪候选），避免混合命令被前置 ask.bulk_delete 遮蔽主因
      const primary =
        unallowed.find(
          (m) => m.source === 'extra' || (m.ruleId !== 'ask.bulk_delete' && m.ruleId !== 'ask.read_outside_worktree'),
        ) ?? unallowed[0]!;
      return {
        decision: 'ASK_BOSS',
        ruleId: primary.ruleId,
        reason: primary.reason,
        matches,
      };
    }

    return {
      decision: 'ALLOW',
      ruleId: 'allow.auto_in_sandbox',
      reason: `沙箱免打扰放行：${asks.map((a) => a.ruleId).join(', ')}`,
      matches,
    };
  }
}
