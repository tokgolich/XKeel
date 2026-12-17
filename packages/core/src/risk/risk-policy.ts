/**
 * RiskPolicyEngine —— 对应 RFC v1.0 §6.3（含 M1 漏判修复与三档执行模式演进）。
 *
 * 定位：**意图层拦截（best-effort）**。对结构化文件工具（Read/Edit/Write/Glob/Grep）基于规范化路径判定，较可靠；
 * 对 Bash 基于词法/命令段与 git 参数解析判定，仍可能被脚本混淆绕过（如 `node -e` 拼路径）。读取、进程信号、
 * Unix Socket 与系统服务的硬隔离由 §6.4 OS 级沙箱承担。
 * 项目自定义规则只能收紧、不能放宽；`HARD_DENY` 在任何执行档位（含 `unsandboxed`）下均不可跳过。
 */
import { createHash } from 'node:crypto';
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

function isGitInternalsRel(rel: string): boolean {
  // B1-5：任意层级 **/.git/**（含嵌套仓 evil/.git/config 与 APFS 大小写 .GIT）一律禁止写入
  const parts = rel.replaceAll('\\', '/').toLowerCase().split('/');
  return parts.includes('.git');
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
    if (isWrite && isGitInternalsRel(rel)) {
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

/** 解析 ANSI-C 引号 `$'...'` 内的常见转义，返回解出的文本与闭合单引号下标 */
function decodeAnsiCQuote(input: string, startQuoteIdx: number): { text: string; endIdx: number } {
  let out = '';
  for (let i = startQuoteIdx + 1; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "'") return { text: out, endIdx: i };
    if (ch === '\\' && i + 1 < input.length) {
      const n = input[++i]!;
      switch (n) {
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'a':
          out += '\x07';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'v':
          out += '\v';
          break;
        case '\\':
        case "'":
        case '"':
          out += n;
          break;
        case 'x': {
          const hex = input.slice(i + 1, i + 3);
          if (/^[0-9a-fA-F]{1,2}/.test(hex)) {
            const m = /^[0-9a-fA-F]{1,2}/.exec(hex)![0];
            out += String.fromCharCode(parseInt(m, 16));
            i += m.length;
          } else {
            out += 'x';
          }
          break;
        }
        case 'u': {
          const m = /^[0-9a-fA-F]{1,4}/.exec(input.slice(i + 1, i + 5));
          if (m) {
            out += String.fromCharCode(parseInt(m[0], 16));
            i += m[0].length;
          } else {
            out += 'u';
          }
          break;
        }
        default: {
          if (/^[0-7]/.test(n)) {
            const m = /^[0-7]{1,3}/.exec(input.slice(i, i + 3))![0];
            out += String.fromCharCode(parseInt(m, 8));
            i += m.length - 1;
          } else {
            out += n;
          }
          break;
        }
      }
      continue;
    }
    out += ch;
  }
  return { text: out, endIdx: input.length - 1 };
}

/** 引号感知分词器（支持单引号、双引号、ANSI-C `$'...'` 与反斜杠转义） */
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
    if (ch === '$' && segment[i + 1] === "'") {
      const decoded = decodeAnsiCQuote(segment, i + 1);
      cur += decoded.text;
      i = decoded.endIdx;
      hasToken = true;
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

/** 扫描 `$(...)` / `<(...)` / `>(...)` 的配对右括号（尊重嵌套引号与括号） */
function findMatchingParen(input: string, openIdx: number): number {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  for (let i = openIdx + 1; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < input.length) {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      i++;
      continue;
    }
    if (ch === '$' && input[i + 1] === "'") {
      i = decodeAnsiCQuote(input, i + 1).endIdx;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 扫描反引号 `` `...` `` 的配对结束符 */
function findMatchingBacktick(input: string, openIdx: number): number {
  for (let i = openIdx + 1; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i++;
      continue;
    }
    if (ch === '`') return i;
  }
  return -1;
}

/**
 * 提取命令替换与进程替换（`$(...)` / `` `...` `` / `<(...)` / `>(...)`）：
 * 将内部脚本收集到 `extracted`，外层原位替换为 `__SUBST__` 占位符，保持外层命令完整不被截断（H1）。
 */
function extractSubstitutions(command: string): { outer: string; extracted: string[] } {
  let outer = '';
  const extracted: string[] = [];
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1] ?? '';

    if (quote === "'") {
      outer += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        outer += ch + command[++i]!;
        continue;
      }
      if (ch === '$' && next === '(') {
        const end = findMatchingParen(command, i + 1);
        if (end !== -1) {
          extracted.push(command.slice(i + 2, end));
          outer += '__SUBST__';
          i = end;
          continue;
        }
        extracted.push(command.slice(i + 2));
        outer += '__SUBST__';
        break;
      }
      if (ch === '`') {
        const end = findMatchingBacktick(command, i);
        if (end !== -1) {
          extracted.push(command.slice(i + 1, end));
          outer += '__SUBST__';
          i = end;
          continue;
        }
        extracted.push(command.slice(i + 1));
        outer += '__SUBST__';
        break;
      }
      outer += ch;
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === '\\' && i + 1 < command.length) {
      outer += ch + command[++i]!;
      continue;
    }
    if (ch === '$' && next === "'") {
      const end = decodeAnsiCQuote(command, i + 1).endIdx;
      outer += command.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      outer += ch;
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      const end = findMatchingParen(command, i + 1);
      if (end !== -1) {
        extracted.push(command.slice(i + 2, end));
        outer += '__SUBST__';
        i = end;
        continue;
      }
      extracted.push(command.slice(i + 2));
      outer += '__SUBST__';
      break;
    }
    if (ch === '`') {
      const end = findMatchingBacktick(command, i);
      if (end !== -1) {
        extracted.push(command.slice(i + 1, end));
        outer += '__SUBST__';
        i = end;
        continue;
      }
      extracted.push(command.slice(i + 1));
      outer += '__SUBST__';
      break;
    }
    outer += ch;
  }

  return { outer, extracted };
}

const SHELL_LEAD_KEYWORD_RE = /^(?:if|elif|else|then|fi|while|until|do|done|coproc|!)\s+/i;
const SHELL_CASE_HEAD_RE = /^case\s+.+?\bin\s+/i;
const SHELL_CASE_ARM_RE = /^[A-Za-z0-9_*?.[\]|"'/-]+\)\s*/;
const SHELL_FUNC_DEF_RE = /^(?:function\s+[A-Za-z_][A-Za-z0-9_-]*(?:\s*\(\s*\))?|[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\))\s*/;

function cleanShellSegment(rawSeg: string): string {
  let s = rawSeg.trim();
  for (;;) {
    const before = s;
    s = s.replace(SHELL_FUNC_DEF_RE, '').trim();
    s = s.replace(SHELL_CASE_HEAD_RE, '').trim();
    s = s.replace(SHELL_CASE_ARM_RE, '').trim();
    while (s.startsWith('(') || s.startsWith('{')) s = s.slice(1).trim();
    while (s.endsWith(')') || s.endsWith('}')) s = s.slice(0, -1).trim();
    s = s.replace(SHELL_LEAD_KEYWORD_RE, '').trim();
    if (s === before) break;
  }
  return s;
}

interface ParsedSegments {
  readonly segments: readonly string[];
  /** 管道链，用于识别 `echo '...' | sh` 等 stdin 喂给 shell 的写法 */
  readonly pipelines: readonly (readonly string[])[];
}

/**
 * 引号感知切分 shell 控制符段：
 * - 先按嵌套配对提取 `$(...)` / `` `...` `` / `<(...)` / `>(...)`（外层不截断，保留完整命令）；
 * - 再按 `&&`、`||`、`;`、`|`、`\n`、`\r` 与独立 `&`（排除 `>&`/`<&`/`&>`）拆段并保留管道关系；
 * - 递归展开 `sh/bash/zsh -c`、`eval`、`find -exec/-execdir/-ok` 与 `<<<` here-string。
 */
function parseShellCommand(command: string, depth = 0): ParsedSegments {
  const { outer, extracted } = extractSubstitutions(command);
  const rawSegments: string[] = [];
  const pipelines: string[][] = [];
  let curPipe: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;

  const pushPart = (endPipeline: boolean): void => {
    const cleaned = cleanShellSegment(cur);
    cur = '';
    if (cleaned) {
      rawSegments.push(cleaned);
      curPipe.push(cleaned);
    }
    if (endPipeline && curPipe.length > 0) {
      pipelines.push(curPipe);
      curPipe = [];
    }
  };

  for (let i = 0; i < outer.length; i++) {
    const ch = outer[i]!;
    const next = outer[i + 1] ?? '';
    const prev = i > 0 ? outer[i - 1]! : '';

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < outer.length) {
        cur += ch + outer[++i]!;
        continue;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < outer.length) {
      cur += ch + outer[++i]!;
      continue;
    }
    if (ch === '$' && next === "'") {
      const end = decodeAnsiCQuote(outer, i + 1).endIdx;
      cur += outer.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      pushPart(true);
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushPart(true);
      i++;
      continue;
    }
    if (ch === '|') {
      pushPart(false);
      continue;
    }
    if (ch === '&') {
      if (prev === '>' || prev === '<' || next === '>') {
        cur += ch;
      } else {
        pushPart(true);
      }
      continue;
    }
    cur += ch;
  }
  pushPart(true);

  const segments: string[] = [...rawSegments];
  const allPipelines: (readonly string[])[] = [...pipelines];

  if (depth >= 4) return { segments, pipelines: allPipelines };

  const recurse = (subCmd: string): void => {
    const sub = parseShellCommand(subCmd, depth + 1);
    segments.push(...sub.segments);
    allPipelines.push(...sub.pipelines);
  };

  for (const subCmd of extracted) {
    if (subCmd.trim()) recurse(subCmd);
  }
  for (const seg of rawSegments) {
    for (const unwrapped of unwrapNestedShellCommands(seg)) {
      recurse(unwrapped);
    }
  }
  return { segments, pipelines: allPipelines };
}

const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

interface EnvAssignment {
  readonly key: string;
  readonly value: string;
}

interface StrippedCommand {
  readonly cmd: string;
  readonly rawCmd: string;
  readonly args: readonly string[];
  readonly hadSudo: boolean;
  readonly envAssigns: readonly EnvAssignment[];
}

/** 剥离前置环境变量赋值、sudo/env/command/nohup/time/nice/xargs/exec/timeout/caffeinate/stdbuf/script/arch/xcrun 包装器并保留环境变量赋值列表 */
function stripCommandWrappers(tokens: readonly string[]): StrippedCommand | null {
  let i = 0;
  let hadSudo = false;
  const envAssigns: EnvAssignment[] = [];

  while (i < tokens.length) {
    const tok = tokens[i]!;
    const assignMatch = ENV_ASSIGN_RE.exec(tok);
    if (assignMatch) {
      envAssigns.push({ key: assignMatch[1]!, value: assignMatch[2]! });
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
        if (flag === '--') break;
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
        const envM = ENV_ASSIGN_RE.exec(t);
        if (envM) {
          envAssigns.push({ key: envM[1]!, value: envM[2]! });
          i++;
          continue;
        }
        if (t.startsWith('-')) {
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
    if (base === 'exec') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (flag === '--') break;
        if (flag === '-a' && i < tokens.length) i++;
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
    if (base === 'timeout' || base === 'gtimeout') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (flag === '--') break;
        if ((flag === '-k' || flag === '-s' || flag === '--kill-after' || flag === '--signal') && i < tokens.length) i++;
      }
      if (i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[i]!)) i++;
      continue;
    }
    if (base === 'caffeinate') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if ((flag === '-t' || flag === '-w') && i < tokens.length) i++;
      }
      continue;
    }
    if (base === 'stdbuf') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (flag === '--') break;
        if ((flag === '-i' || flag === '-o' || flag === '-e' || flag === '--input' || flag === '--output' || flag === '--error') && i < tokens.length) i++;
      }
      continue;
    }
    if (base === 'script') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (flag === '--') break;
        if ((flag === '-t' || flag === '-F') && i < tokens.length) i++;
      }
      if (i + 1 < tokens.length) i++;
      continue;
    }
    if (base === 'arch') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (flag === '--') break;
        if (flag === '-e' && i < tokens.length) {
          const envM = ENV_ASSIGN_RE.exec(tokens[i]!);
          if (envM) envAssigns.push({ key: envM[1]!, value: envM[2]! });
          i++;
        } else if (flag === '-arch' && i < tokens.length) {
          i++;
        }
      }
      continue;
    }
    if (base === 'xcrun') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (flag === '--') break;
        if ((flag === '-sdk' || flag === '--sdk' || flag === '-toolchain' || flag === '--toolchain') && i < tokens.length) i++;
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
    return { cmd: base, rawCmd: tok, args: tokens.slice(i + 1), hadSudo, envAssigns };
  }
  return null;
}

/** 从段内解包 `sh -c`、`eval`、`find -exec/-execdir/-ok` 与 `sh <<< '...'` here-string */
function unwrapNestedShellCommands(seg: string): string[] {
  const out: string[] = [];
  const tokens = tokenizeShell(seg);
  const stripped = stripCommandWrappers(tokens);
  if (!stripped) return out;

  if (stripped.cmd === 'eval' && stripped.args.length > 0) {
    out.push(stripped.args.join(' '));
  }

  if (SHELL_NAMES.has(stripped.cmd)) {
    for (let i = 0; i < stripped.args.length; i++) {
      const a = stripped.args[i]!;
      if (a === '-c' || /^-[a-zA-Z]*c$/.test(a)) {
        const payload = stripped.args[i + 1];
        if (payload) out.push(payload);
        break;
      }
    }
    // 处理 here-string：sh <<< 'git push origin main'
    const hsIdx = stripped.args.findIndex((a) => a === '<<<' || a.startsWith('<<<'));
    if (hsIdx !== -1) {
      const tok = stripped.args[hsIdx]!;
      const payload = tok.length > 3 ? tok.slice(3) : (stripped.args[hsIdx + 1] ?? '');
      if (payload) out.push(payload);
    }
  }

  if (stripped.cmd === 'find') {
    for (let i = 0; i < stripped.args.length; i++) {
      const a = stripped.args[i]!;
      if (a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir') {
        const sub: string[] = [];
        for (let j = i + 1; j < stripped.args.length; j++) {
          const t = stripped.args[j]!;
          if (t === ';' || t === '+') break;
          sub.push(t);
        }
        if (sub.length > 0) out.push(sub.join(' '));
      }
    }
  }

  return out;
}

/** 判断某段是否为从 stdin 读取命令执行的 shell（无脚本文件参数、带 -s 或含 <<< / <<） */
function isStdinShellCommand(stripped: StrippedCommand, rawSeg: string): boolean {
  if (!SHELL_NAMES.has(stripped.cmd)) return false;
  if (/<<<|<</.test(rawSeg)) return true;
  let hasDashC = false;
  let hasDashS = false;
  let hasScriptArg = false;
  for (let i = 0; i < stripped.args.length; i++) {
    const a = stripped.args[i]!;
    if (a === '-c' || /^-[a-zA-Z]*c$/.test(a)) {
      hasDashC = true;
      break;
    }
    if (a === '-s' || /^-[a-zA-Z]*s$/.test(a)) {
      hasDashS = true;
      continue;
    }
    if (a === '--') {
      if (i + 1 < stripped.args.length) hasScriptArg = true;
      break;
    }
    if (a.startsWith('-')) continue;
    hasScriptArg = true;
    break;
  }
  if (hasDashC) return false;
  return hasDashS || !hasScriptArg;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--config-env',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--list-cmds',
  '--attr-source',
]);
/** git -c 仅允许明确无代码执行/引用篡改风险的安全配置键白名单（M7） */
const SAFE_GIT_C_KEY_RE =
  /^(?:color(?:\.[a-z0-9_-]+)?|user\.(?:name|email)|core\.quotepath|advice\.[a-z0-9_-]+|safe\.directory|i18n\.[a-z0-9_-]+|diff\.algorithm|init\.defaultbranch|fetch\.prune|status\.[a-z0-9_-]+|log\.[a-z0-9_-]+|format\.[a-z0-9_-]+)$/i;
const DANGEROUS_GIT_ENV_KEY_RE =
  /^(?:GIT_CONFIG(?:_COUNT|_KEY_\d+|_VALUE_\d+|_PARAMETERS|_GLOBAL|_SYSTEM|_NOSYSTEM)?|GIT_DIR|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_SSH(?:_COMMAND)?|GIT_ASKPASS|GIT_PROXY_COMMAND|HOME|XDG_CONFIG_HOME)$/;
/** B2：全文环境变量兜底仅匹配赋值或 export/declare 形式（紧跟 `=`），防止误拒 `rg GIT_SSH_COMMAND` / `echo "$GIT_EXEC_PATH"` */
const GLOBAL_DANGEROUS_GIT_ENV_ASSIGN_RE =
  /\b(?:GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM)|GIT_DIR|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_SSH(?:_COMMAND)?|GIT_ASKPASS|GIT_PROXY_COMMAND)\s*=/;
const GLOBAL_HOME_ENV_ASSIGN_RE = /\b(?:HOME|XDG_CONFIG_HOME)\s*=/;

/** B1-3 / N1：允许常规使用的内置 git 子命令白名单 */
const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'diff-tree',
  'diff-files',
  'diff-index',
  'diff-pairs',
  'log',
  'show',
  'show-branch',
  'show-index',
  'add',
  'stage',
  'commit',
  'restore',
  'revert',
  'cherry',
  'cherry-pick',
  'merge',
  'merge-tree',
  'rebase',
  'stash',
  'grep',
  'blame',
  'annotate',
  'shortlog',
  'rev-parse',
  'rev-list',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'cat-file',
  'hash-object',
  'show-ref',
  'for-each-ref',
  'merge-base',
  'describe',
  'name-rev',
  'check-ignore',
  'check-attr',
  'check-mailmap',
  'check-ref-format',
  'sparse-checkout',
  'var',
  'column',
  'patch-id',
  'stripspace',
  'interpret-trailers',
  'get-tar-commit-id',
  'apply',
  'am',
  'format-patch',
  'notes',
  'bisect',
  'submodule',
  'worktree',
  'clean',
  'mv',
  'rm',
  'init',
  'clone',
  'archive',
  'bundle',
  'fsck',
  'gc',
  'prune',
  'count-objects',
  'verify-commit',
  'verify-pack',
  'verify-tag',
  'whatchanged',
  'range-diff',
  'bugreport',
  'diagnose',
  'help',
  'version',
]);
const CHECKED_GIT_SUBCOMMANDS = new Set([
  'push',
  'send-pack',
  'http-push',
  'reset',
  'config',
  'remote',
  'update-ref',
  'symbolic-ref',
  'branch',
  'checkout',
  'switch',
  'fetch',
  'pull',
  'tag',
  'replace',
  'reflog',
]);
/** N1：其余官方内置/plumbing git 子命令全集——命中但不在安全白名单时判 ASK_BOSS（可人工审批），全集外才按别名判 HARD_DENY */
const KNOWN_BUILTIN_GIT_SUBCOMMANDS = new Set([
  'archimport',
  'backfill',
  'checkout-index',
  'citool',
  'commit-graph',
  'commit-tree',
  'credential',
  'credential-cache',
  'credential-cache--daemon',
  'credential-osxkeychain',
  'credential-store',
  'cvsexportcommit',
  'cvsimport',
  'cvsserver',
  'daemon',
  'difftool',
  'fast-export',
  'fast-import',
  'fetch-pack',
  'filter-branch',
  'fmt-merge-msg',
  'for-each-repo',
  'fsck-objects',
  'fsmonitor--daemon',
  'gitk',
  'gitweb',
  'gui',
  'hook',
  'http-backend',
  'http-fetch',
  'imap-send',
  'index-pack',
  'init-db',
  'instaweb',
  'mailinfo',
  'mailsplit',
  'maintenance',
  'merge-file',
  'merge-index',
  'merge-octopus',
  'merge-one-file',
  'merge-ours',
  'merge-recursive',
  'merge-recursive-ours',
  'merge-recursive-theirs',
  'merge-resolve',
  'merge-subtree',
  'mergetool',
  'mktag',
  'mktree',
  'multi-pack-index',
  'p4',
  'pack-objects',
  'pack-redundant',
  'pack-refs',
  'pickaxe',
  'prune-packed',
  'quiltimport',
  'read-tree',
  'receive-pack',
  'refs',
  'remote-ext',
  'remote-fd',
  'remote-ftp',
  'remote-ftps',
  'remote-http',
  'remote-https',
  'repack',
  'replay',
  'request-pull',
  'rerere',
  'scalar',
  'send-email',
  'shell',
  'subtree',
  'svn',
  'unpack-file',
  'unpack-objects',
  'update-index',
  'update-server-info',
  'upload-archive',
  'upload-pack',
  'web--browse',
  'write-tree',
]);
const NON_EXEC_TEXT_CMDS = new Set(['echo', 'printf', 'grep', 'rg', 'ag', 'ack', 'true', 'false', 'test', '[', 'which', 'type', 'whereis']);

/** N1：严格判断 token 是否为 git 可执行文件本身（仅精确 `git` 或 `/.../git` 绝对路径，避免误中相对目录如 `src/git`） */
function isGitExecutableToken(tok: string): boolean {
  return tok === 'git' || (tok.startsWith('/') && tok.endsWith('/git'));
}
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

function checkGitConfigOverrideKey(kv: string): RiskMatch | null {
  const eqIdx = kv.indexOf('=');
  const key = (eqIdx === -1 ? kv : kv.slice(0, eqIdx)).trim();
  if (!key || !SAFE_GIT_C_KEY_RE.test(key)) {
    return makeMatch('HARD_DENY', 'deny.git_config_write', `通过 git -c 注入非白名单配置 ${kv}`);
  }
  return null;
}

function checkGitCommand(args: readonly string[], envAssigns: readonly EnvAssignment[] = []): RiskMatch[] {
  const hits: RiskMatch[] = [];

  let i = 0;
  let sawUnknownGlobalFlag = false;
  while (i < args.length && args[i]!.startsWith('-')) {
    const flag = args[i]!;
    if (flag === '--') {
      i++;
      break;
    }
    if (flag === '-c' && i + 1 < args.length) {
      const m = checkGitConfigOverrideKey(args[i + 1]!);
      if (m) hits.push(m);
      i += 2;
      continue;
    }
    if (flag.startsWith('-c') && flag.length > 2) {
      const m = checkGitConfigOverrideKey(flag.slice(2));
      if (m) hits.push(m);
      i++;
      continue;
    }
    if (flag === '--config-env' || flag.startsWith('--config-env=')) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', '通过 git --config-env 注入配置'));
      i += flag === '--config-env' ? 2 : 1;
      continue;
    }
    if (flag === '--exec-path' || flag.startsWith('--exec-path=')) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', '通过 git --exec-path 覆盖 git 执行路径'));
      i += flag === '--exec-path' ? 2 : 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
      i += 2;
      continue;
    }
    if (!flag.includes('=') && !['-p', '--paginate', '-P', '--no-pager', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--version', '-v', '--help', '-h'].includes(flag)) {
      sawUnknownGlobalFlag = true;
    }
    i++;
  }

  const sub = args[i];
  const subArgs = args.slice(i + 1);

  // 先判明确的 push / send-pack / http-push（保证 `GIT_DIR=... git push` 主规则仍是 deny.git_push）
  if (sub === 'push' || sub === 'send-pack' || sub === 'http-push') {
    hits.push(makeMatch('HARD_DENY', 'deny.git_push', 'git push / send-pack 只能由老板确认后经 Daemon 执行'));
  }

  // H2 / B1-4：拦截借环境变量注入 git 配置、别名、仓库路径或执行路径
  for (const env of envAssigns) {
    if (DANGEROUS_GIT_ENV_KEY_RE.test(env.key)) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', `通过环境变量 ${env.key} 影响 git 配置、别名或仓库路径`));
    }
  }

  if (sub === 'push' || sub === 'send-pack' || sub === 'http-push') return hits;

  const isAllowedSub = sub !== undefined && ALLOWED_GIT_SUBCOMMANDS.has(sub);
  const isCheckedSub = sub !== undefined && CHECKED_GIT_SUBCOMMANDS.has(sub);
  const isPlumbingBuiltin = sub !== undefined && KNOWN_BUILTIN_GIT_SUBCOMMANDS.has(sub);
  const isKnownSub = isAllowedSub || isCheckedSub || isPlumbingBuiltin;

  // B2：仅当子命令缺失、带未知全局选项或不在已知内置命令全集时启用 token 安全网，避免误拒 `git stash push` / `git grep push` / `git commit -am push`
  if (!sub || sawUnknownGlobalFlag || !isKnownSub) {
    for (const tok of args) {
      if (tok === 'push' || tok === 'send-pack' || tok === 'http-push') {
        hits.push(makeMatch('HARD_DENY', 'deny.git_push', 'git push / send-pack 只能由老板确认后经 Daemon 执行'));
        break;
      }
      if (tok === 'update-ref') {
        hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '直接修改 git 引用（git update-ref）'));
        break;
      }
    }
  }

  if (!sub) return hits;

  // H1-5 / B1-3 / N1 fail-closed：动态子命令与非官方内置子命令（别名）判 HARD_DENY；官方 plumbing 内置命令判 ASK_BOSS 可审批
  if (sub === '__SUBST__' || /[$()`'"]/.test(sub)) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', `无法静态确认的动态 git 子命令 ${sub}`));
    return hits;
  }
  if (!isKnownSub) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_alias_or_unknown', `非内置 git 子命令或自定义别名（git ${sub}）`));
    return hits;
  }
  if (isPlumbingBuiltin) {
    hits.push(makeMatch('ASK_BOSS', 'ask.git_plumbing', `非常用 git 内置底层命令（git ${sub}），须人工确认`));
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
    if (!hits.some((h) => h.ruleId === 'deny.git_ref_write')) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '直接修改 git 引用（git update-ref）'));
    }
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
    const mutating = subArgs.some(
      (a) =>
        a === '--force' ||
        a === '--move' ||
        a === '--copy' ||
        a === '--delete' ||
        /^-[a-zA-Z]*[fMDdmC]/.test(a),
    );
    if (mutating) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '改写、重命名或删除 git 分支引用（git branch）'));
    }
    return hits;
  }
  if (sub === 'checkout' && subArgs.some((a) => /^-[a-zA-Z]*B/.test(a))) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '强制重置分支引用（git checkout -B）'));
    return hits;
  }
  if (sub === 'switch' && subArgs.some((a) => a === '--force-create' || /^-[a-zA-Z]*C/.test(a))) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '强制重置分支引用（git switch -C）'));
    return hits;
  }
  if (sub === 'tag' && subArgs.some((a) => a === '--force' || a === '--delete' || /^-[a-zA-Z]*[fd]/.test(a))) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '强制改写或删除 git tag 引用（git tag）'));
    return hits;
  }
  if (sub === 'replace') {
    hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '改写 git 替换引用（git replace）'));
    return hits;
  }
  if (sub === 'reflog' && subArgs.some((a) => a === 'expire' || a === 'delete')) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', '销毁 git reflog 历史（git reflog）'));
    return hits;
  }
  if (sub === 'fetch' || sub === 'pull') {
    const pos = subArgs.filter((a) => !a.startsWith('-'));
    const writesLocalRef = pos.slice(1).some((refspec) => {
      const colonIdx = refspec.indexOf(':');
      if (colonIdx === -1) return false;
      const dst = refspec.slice(colonIdx + 1).trim();
      return dst.length > 0 && !dst.startsWith('refs/remotes/');
    });
    if (writesLocalRef) {
      hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', `通过 git ${sub} refspec 改写本地分支引用`));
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

const SYSTEM_TOP_DIRS = new Set([
  '/',
  '/System',
  '/Library',
  '/Applications',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private',
  '/var',
  '/opt',
  '/Users',
  '/Volumes',
  '/cores',
]);

/** 展开 ~ / $HOME / ${HOME} 并清理末尾通配符或冗余斜杠，用于 H3 语义判定根/主目录删除 */
function resolveRmSemanticTarget(raw: string, home: string, worktree: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (s === '~' || s.startsWith('~/')) {
    s = s === '~' ? home : path.join(home, s.slice(2));
  } else if (s === '$HOME' || s.startsWith('$HOME/')) {
    s = s === '$HOME' ? home : path.join(home, s.slice(6));
  } else if (s === '${HOME}' || s.startsWith('${HOME}/')) {
    s = s === '${HOME}' ? home : path.join(home, s.slice(8));
  }
  // 去掉末尾的 /* / /** / /.* / /. 与多余斜杠（保留单个 '/'）
  s = s.replace(/(?:\/\*\*?|\/\.\*|\/\.|\/)+$/, '') || (s.startsWith('/') ? '/' : '');
  if (!s) return null;
  return normalizePath(s, worktree);
}

interface RmCheckResult {
  readonly kind: 'root_or_home' | 'bulk_delete' | null;
  /** 目标含未展开变量/通配符，或解析后落在 Worktree 之外（unsandboxed 档也保留 ASK_BOSS） */
  readonly unsafeForUnsandboxed: boolean;
}

function checkRmArgs(args: readonly string[], ctx: RiskContext): RmCheckResult {
  let recursive = false;
  let noPreserveRoot = false;
  const targets: string[] = [];
  let endOpts = false;
  for (const a of args) {
    if (!endOpts && a === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && a.startsWith('-')) {
      if (a === '--no-preserve-root') noPreserveRoot = true;
      if (a === '--recursive' || /^-[a-zA-Z]*[rR]/.test(a)) recursive = true;
      continue;
    }
    targets.push(a);
  }
  if (noPreserveRoot) return { kind: 'root_or_home', unsafeForUnsandboxed: true };

  const home = normalizePath(ctx.homeDir, '/');
  const worktree = normalizePath(ctx.worktreeRoot, '/');
  let unsafeForUnsandboxed = false;

  for (const t of targets) {
    // B4：拦截 ~user / ~user/ / ~+ / ~- 等非 `~/` 前缀的波浪号展开（避免误删任意用户主目录）
    if (t.startsWith('~') && t !== '~' && !t.startsWith('~/')) {
      return { kind: 'root_or_home', unsafeForUnsandboxed: true };
    }
    // 先把字面 $HOME / ~ 替换为 home 后，检查是否仍含其他未展开变量或通配符
    const afterHome = t.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, '');
    if (/[`$*?[\]{}]/.test(afterHome)) unsafeForUnsandboxed = true;

    const resolved = resolveRmSemanticTarget(t, home, worktree);
    if (!resolved) continue;
    // 命系统顶层目录、主目录或其祖先、或 Worktree 的严格祖先，一律 HARD_DENY（H3）
    if (
      SYSTEM_TOP_DIRS.has(resolved) ||
      isInside(home, resolved) ||
      (resolved !== worktree && isInside(worktree, resolved))
    ) {
      return { kind: 'root_or_home', unsafeForUnsandboxed: true };
    }
    // Worktree 根目录自身（如 `rm -rf .`）或 Worktree 外路径在 unsandboxed 下均保留 ASK_BOSS
    if (resolved === worktree || !isInside(resolved, worktree)) {
      unsafeForUnsandboxed = true;
    }
  }
  return { kind: recursive ? 'bulk_delete' : null, unsafeForUnsandboxed };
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

  const parsed = parseShellCommand(command);
  const extraSegments: string[] = [];

  // H1：检测管道喂给 stdin shell（例如 `echo 'git push origin main' | sh`）
  for (const pipe of parsed.pipelines) {
    for (let idx = 1; idx < pipe.length; idx++) {
      const rightSeg = pipe[idx]!;
      const rightStripped = stripCommandWrappers(tokenizeShell(rightSeg));
      if (rightStripped && isStdinShellCommand(rightStripped, rightSeg)) {
        hits.push(makeMatch('ASK_BOSS', 'ask.dynamic_shell', `通过管道向 ${rightStripped.cmd} 注入命令执行`));
        const leftStripped = stripCommandWrappers(tokenizeShell(pipe[idx - 1]!));
        if (leftStripped && (leftStripped.cmd === 'echo' || leftStripped.cmd === 'printf')) {
          const payload = leftStripped.args.filter((a) => !a.startsWith('-')).join(' ');
          if (payload.trim()) extraSegments.push(...parseShellCommand(payload, 2).segments);
        }
      }
    }
  }

  const allSegments = [...parsed.segments, ...extraSegments];
  const parsedSegments = allSegments.map((seg) => ({ seg, stripped: stripCommandWrappers(tokenizeShell(seg)) }));
  // N1：仅当整条命令确实包含执行 git 的段（cmd === 'git' 或未知包装器内嵌精确 git 可执行 token）时才联动检查 export HOME=
  const hasGitCommandSegment = parsedSegments.some(
    ({ stripped }) =>
      stripped !== null &&
      (stripped.cmd === 'git' || (!NON_EXEC_TEXT_CMDS.has(stripped.cmd) && stripped.args.some(isGitExecutableToken))),
  );

  for (const { seg, stripped } of parsedSegments) {
    if (!stripped) continue;

    if (stripped.hadSudo) {
      hits.push(makeMatch('ASK_BOSS', 'ask.system_install', '系统级安装或提权'));
    }

    const { cmd, rawCmd, args, envAssigns } = stripped;
    if (isStdinShellCommand(stripped, seg) && !hits.some((h) => h.ruleId === 'ask.dynamic_shell')) {
      hits.push(makeMatch('ASK_BOSS', 'ask.dynamic_shell', `向 ${cmd} 经标准输入注入命令执行`));
    }

    // B1-2：动态命令名（如 `$g push`、`$(echo git) push`）fail-closed
    if (rawCmd === '__SUBST__' || /[$`]/.test(rawCmd)) {
      if (args.some((a) => a === 'push' || a === 'send-pack' || a === 'http-push')) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_push', `动态命令 ${rawCmd} 携带 git push / send-pack 参数`));
      } else if (args.some((a) => a === 'update-ref')) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', `动态命令 ${rawCmd} 携带 update-ref 参数`));
      } else if (args.some((a) => a === '--hard')) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_reset_hard', `动态命令 ${rawCmd} 携带 --hard 参数`));
      } else {
        hits.push(makeMatch('ASK_BOSS', 'ask.dynamic_command', `无法静态确认的动态命令名 ${rawCmd}`));
      }
      continue;
    }

    if (cmd === 'export' || cmd === 'declare' || cmd === 'typeset') {
      if (args.some((a) => GLOBAL_DANGEROUS_GIT_ENV_ASSIGN_RE.test(a))) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', '通过 export/declare 设置危险 GIT_* 环境变量'));
      }
      if (hasGitCommandSegment && args.some((a) => GLOBAL_HOME_ENV_ASSIGN_RE.test(a))) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', '通过 export/declare 修改 HOME / XDG_CONFIG_HOME 影响 git 配置'));
      }
      continue;
    }

    if (cmd === 'git') {
      hits.push(...checkGitCommand(args, envAssigns));
    } else if (cmd === 'rm') {
      const rmRes = checkRmArgs(args, ctx);
      if (rmRes.kind === 'root_or_home') hits.push(makeMatch('HARD_DENY', 'deny.rm_root_or_home', '删除根目录、主目录或系统顶层目录'));
      else if (rmRes.kind === 'bulk_delete') {
        hits.push(
          makeMatch(
            'ASK_BOSS',
            rmRes.unsafeForUnsandboxed ? 'ask.bulk_delete_outside' : 'ask.bulk_delete',
            rmRes.unsafeForUnsandboxed ? '递归删除（含变量/通配符、Worktree 根或外部路径）' : '递归删除',
          ),
        );
      }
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
    } else if (!NON_EXEC_TEXT_CMDS.has(cmd)) {
      // N1：未知包装器兜底仅在参数为精确 `git` 或 `/.../git` 绝对路径时触发（不误中 `src/git` 目录）；
      // 仅对明确高危动作判 HARD_DENY，其余判 ASK_BOSS 可审批
      const embeddedGitIdx = args.findIndex(isGitExecutableToken);
      if (embeddedGitIdx !== -1) {
        const rest = args.slice(embeddedGitIdx + 1);
        if (rest.some((t) => t === 'push' || t === 'send-pack' || t === 'http-push')) {
          hits.push(makeMatch('HARD_DENY', 'deny.git_push', `未知包装器 ${cmd} 携带 git push / send-pack`));
        } else if (rest.some((t) => t === 'update-ref')) {
          hits.push(makeMatch('HARD_DENY', 'deny.git_ref_write', `未知包装器 ${cmd} 携带 git update-ref`));
        } else if (rest.some((t) => t === '--hard')) {
          hits.push(makeMatch('HARD_DENY', 'deny.git_reset_hard', `未知包装器 ${cmd} 携带 git --hard`));
        } else {
          hits.push(makeMatch('ASK_BOSS', 'ask.embedded_git', `通过未知包装器 ${cmd} 调用 git，须人工确认`));
        }
      }
    }

    if (/(^|\s)(cat|less|head|tail|grep|source|\.)\s+\S*(\.env(\.\S*)?|\.pem|\.key)(\s|$)/.test(seg)) {
      const file = /\S*(\.env(\.\S*)?|\.pem|\.key)(?=\s|$)/.exec(seg)?.[0] ?? '';
      if (!(ctx.auditedSensitiveFiles ?? []).includes(file.replace(/^\.\//, ''))) {
        hits.push(makeMatch('ASK_BOSS', 'ask.sensitive_file', `读取未审计的敏感文件 ${file}`));
      }
    }
  }

  // H2 / B2：跨段赋值兜底（仅匹配 `KEY=` 形式，防误拒 `rg GIT_SSH_COMMAND`；放在段检查之后以保留 `GIT_DIR=... git push` 主规则）
  if (GLOBAL_DANGEROUS_GIT_ENV_ASSIGN_RE.test(command)) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', '命令赋值危险 GIT_* 环境变量'));
  }

  return hits.length ? hits : [makeMatch('ALLOW', 'allow.bash', 'Worktree 内常规命令')];
}

/** 禁止在 auto_in_sandbox 下免审批的 shell 控制符、重定向、展开符与特殊字符（H5 + M2） */
const UNSAFE_AUTO_RM_RE = /(?:&&|\|\||[;|&<>`\n\r$*?[\]{}~])/;

/**
 * 严格校验一条 rm 命令是否满足 auto_in_sandbox 免审批条件（H5 + M1 + M2）：
 * - 单段纯 rm 命令（不含 cd / sudo / 任何控制符、重定向、变量、通配符、花括号、波浪号、命令替换或 heredoc）；
 * - 每个路径参数不含 `..`、不是 Worktree 根自身、不在 `.git` 下（大小写不敏感，适配 APFS）；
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

    const lexicalAbs = path.resolve(worktree, rawTarget);
    const lexicalRel = path.relative(worktree, lexicalAbs);
    if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) return false;
    if (isGitInternalsRel(lexicalRel)) return false;

    let probe = worktree;
    for (const part of lexicalRel.split(path.sep)) {
      if (!part) continue;
      probe = path.join(probe, part);
      try {
        if (lstatSync(probe).isSymbolicLink()) return false;
      } catch {
        break;
      }
    }

    const realTarget = normalizePath(rawTarget, worktree);
    const realRel = path.relative(worktree, realTarget);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return false;
    if (isGitInternalsRel(realRel)) return false;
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
      // H3 深度防护：即使在无沙箱档，含未展开变量/通配符或落在 Worktree 外的递归 rm 仍保留 ASK_BOSS
      const unsafeRm = matches.find((m) => m.ruleId === 'ask.bulk_delete_outside');
      if (unsafeRm) {
        return {
          decision: 'ASK_BOSS',
          ruleId: unsafeRm.ruleId,
          reason: unsafeRm.reason,
          matches,
        };
      }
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
      if ((m.ruleId === 'ask.bulk_delete' || m.ruleId === 'ask.bulk_delete_outside') && call.kind === 'bash') {
        return !isSafeAutoRmCommand(call.command, ctx);
      }
      if (m.ruleId === 'ask.read_outside_worktree') return !isOutsideReadAllowed(call, ctx);
      return true;
    });

    if (unallowed.length > 0) {
      // 优先展示本质不可降噪的高危命中（项目附加规则 / 非降噪候选），避免混合命令被前置 ask.bulk_delete 遮蔽主因
      const primary =
        unallowed.find(
          (m) =>
            m.source === 'extra' ||
            (m.ruleId !== 'ask.bulk_delete' && m.ruleId !== 'ask.bulk_delete_outside' && m.ruleId !== 'ask.read_outside_worktree'),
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

let cachedPolicyFingerprint: string | null = null;

/**
 * 计算当前内置风控规则集与判定逻辑的稳定指纹（SHA-256 前 16 位，惰性缓存一次）。
 * 纯内存序列化，不读源文件，在源码直跑与 rolldown 打包后的桌面端均稳定可用。
 */
export function riskPolicyFingerprint(): string {
  if (cachedPolicyFingerprint) return cachedPolicyFingerprint;
  const payload = JSON.stringify({
    v: 1,
    protectedHomeDirs: PROTECTED_HOME_DIRS,
    agentCredentialPaths: AGENT_CREDENTIAL_PATHS,
    sensitiveFileRe: SENSITIVE_FILE_RE.source,
    unsafeAutoRmRe: UNSAFE_AUTO_RM_RE.source,
    allowedGit: [...ALLOWED_GIT_SUBCOMMANDS].sort(),
    checkedGit: [...CHECKED_GIT_SUBCOMMANDS].sort(),
    knownBuiltinGit: [...KNOWN_BUILTIN_GIT_SUBCOMMANDS].sort(),
    gitGlobalValueFlags: [...GIT_GLOBAL_VALUE_FLAGS].sort(),
    systemTopDirs: [...SYSTEM_TOP_DIRS].sort(),
    safeGitCKeyRe: SAFE_GIT_C_KEY_RE.source,
    dangerousGitEnvKeyRe: DANGEROUS_GIT_ENV_KEY_RE.source,
    evaluate: RiskPolicyEngine.prototype.evaluate.toString(),
    evaluateFile: evaluateFileMatches.toString(),
    evaluateBash: evaluateBashMatches.toString(),
  });
  cachedPolicyFingerprint = createHash('sha256').update(payload).digest('hex').slice(0, 16);
  return cachedPolicyFingerprint;
}
