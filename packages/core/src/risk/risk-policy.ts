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
 * `.kube`、`.config/gcloud`、`.claude/.credentials.json` 以及 Linux / Windows 凭据目录均非 Agent 进程启动刚需，
 * 可由 OS 沙箱同步硬拦截。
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
  // Linux 凭据与密钥环目录
  '.local/share/keyrings',
  '.password-store',
  // Windows 凭据管理器、DPAPI、GitHub CLI 与 GnuPG 目录
  'AppData/Roaming/Microsoft/Credentials',
  'AppData/Local/Microsoft/Credentials',
  'AppData/Roaming/Microsoft/Protect',
  'AppData/Roaming/GitHub CLI',
  'AppData/Roaming/gnupg',
];

/**
 * Agent 工具自身的明文凭据 / 账号配置（相对 homeDir）：只在意图层硬拒，**不进 OS 沙箱禁读名单**——
 * 工具进程自己必须能读（如 Codex 读 ~/.codex/config.toml），而沙箱作用于整个进程树，拦不住其子命令。
 * 混淆路径的命令与经出网 GET 参数外带均记为已知残余风险（RFC §6.3 / §6.4，ADR-0001）。
 */
export const AGENT_CREDENTIAL_PATHS: readonly string[] = ['.codex', '.claude.json'];

const SENSITIVE_FILE_RE = /(^|[\\/])(\.env(\.[^\\/]*)?|[^\\/]*\.pem|[^\\/]*\.key|id_(?:rsa|dsa|ecdsa|ed25519))$/i;

const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;

/** 剥离 Windows 扩展长路径前缀（`\\?\` 与 `\\?\UNC\`） */
export function stripWindowsVerbatimPrefix(p: string): string {
  if (/^\\\\\?\\UNC\\/i.test(p)) {
    return `\\\\${p.slice(8)}`;
  }
  if (p.startsWith('\\\\?\\')) {
    return p.slice(4);
  }
  return p;
}

function isWindowsAbsolutePath(p: string): boolean {
  const s = stripWindowsVerbatimPrefix(p);
  return WINDOWS_DRIVE_ABS_RE.test(s) || WINDOWS_UNC_RE.test(s);
}

/** 识别跨平台文件系统根目录（`/`、`C:\`、`C:/`、`\\server\share\` 及带 `\\?\` 前缀形式） */
export function isFilesystemRoot(p: string): boolean {
  const stripped = stripWindowsVerbatimPrefix(p.trim());
  if (!stripped) return false;
  if (/^\/+$/.test(stripped)) return true;
  if (/^[A-Za-z]:[\\/]+$/.test(stripped)) return true;
  if (/^\\\\[^\\/]+[\\/][^\\/]+[\\/]*$/.test(stripped)) return true;
  const parsed = path.parse(stripped);
  return parsed.root !== '' && parsed.root === stripped;
}

export interface NormalizePathComparisonOptions {
  /** 是否折叠大小写；未显式指定时，Windows 路径以及 win32 / darwin 平台默认折叠大小写 */
  readonly caseInsensitive?: boolean;
  /** 覆盖目标运行平台（便于跨平台单测），默认 `process.platform` */
  readonly platform?: NodeJS.Platform;
}

/**
 * 生成用于安全比对（如 `isInside`）的跨平台规范路径：
 * - 剥离 `\\?\` 与 `\\?\UNC\` 前缀；
 * - 规范 `..` / `.` 与冗余分隔符，统一转为 `/`；
 * - 在大小写不敏感场景（Windows NTFS / macOS APFS）下折叠大小写，防止不存在路径通过混合大小写绕过边界判定。
 */
export function normalizePathForComparison(p: string, opts?: NormalizePathComparisonOptions): string {
  const stripped = stripWindowsVerbatimPrefix(p);
  const winStyle = isWindowsAbsolutePath(stripped);
  let normalized: string;
  if (winStyle) {
    const winNorm = path.win32.normalize(stripped);
    normalized = winNorm.replaceAll('\\', '/');
    // UNC 根统一去尾斜杠（//server/share），盘符根保留单个斜杠（C:/），其他路径去尾斜杠
    if (/^[A-Za-z]:\/+$/.test(normalized)) {
      normalized = `${normalized[0]}:/`;
    } else {
      normalized = normalized.replace(/\/+$/, '');
    }
  } else {
    const slashNorm = stripped.replaceAll('\\', '/');
    normalized = path.posix.normalize(slashNorm);
    if (normalized.length > 1) {
      normalized = normalized.replace(/\/+$/, '');
    }
  }

  const targetPlatform = opts?.platform ?? process.platform;
  const foldCase = opts?.caseInsensitive ?? (winStyle || targetPlatform === 'win32' || targetPlatform === 'darwin');
  return foldCase ? normalized.toLowerCase() : normalized;
}

function joinCrossPlatform(base: string, rel: string): string {
  const cleanBase = stripWindowsVerbatimPrefix(base);
  if (isWindowsAbsolutePath(cleanBase)) {
    return path.win32.join(cleanBase, rel);
  }
  return path.join(cleanBase, rel.replaceAll('\\', '/'));
}

/**
 * 规范化路径：解析为绝对路径，并对“最近的已存在祖先”做 realpath，
 * 防止通过符号链接逃逸 Worktree（目标文件可能尚不存在，例如 Write 新文件）。
 * 同步兼容 Windows 盘符 / UNC / `\\?\` 路径与含反斜杠的相对路径。
 */
export function normalizePath(p: string, base: string): string {
  const cleanP = stripWindowsVerbatimPrefix(p);
  const cleanBase = stripWindowsVerbatimPrefix(base);
  const pIsWinAbs = isWindowsAbsolutePath(cleanP);
  const baseIsWinAbs = isWindowsAbsolutePath(cleanBase);

  if (pIsWinAbs || baseIsWinAbs) {
    const abs = pIsWinAbs ? path.win32.resolve(cleanP) : path.win32.resolve(cleanBase, cleanP);
    if (process.platform !== 'win32') return abs;
    let existing = abs;
    const rest: string[] = [];
    for (;;) {
      try {
        const real = stripWindowsVerbatimPrefix(realpathSync(existing));
        return rest.length ? path.win32.join(real, ...rest.reverse()) : real;
      } catch {
        const parent = path.win32.dirname(existing);
        if (parent === existing || isFilesystemRoot(existing)) return abs;
        rest.push(path.win32.basename(existing));
        existing = parent;
      }
    }
  }

  const slashP = cleanP.replaceAll('\\', '/');
  const slashBase = cleanBase.replaceAll('\\', '/');
  const abs = path.resolve(slashBase, slashP);
  let existing = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = stripWindowsVerbatimPrefix(realpathSync(existing));
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing || isFilesystemRoot(existing)) return abs;
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

function isInside(child: string, parent: string, opts?: NormalizePathComparisonOptions): boolean {
  const normChild = normalizePathForComparison(child, opts);
  const normParent = normalizePathForComparison(parent, opts);
  if (normChild === normParent) return true;
  if (normParent.endsWith('/')) return normChild.startsWith(normParent);
  return normChild.startsWith(`${normParent}/`);
}

function isSamePath(a: string, b: string, opts?: NormalizePathComparisonOptions): boolean {
  return normalizePathForComparison(a, opts) === normalizePathForComparison(b, opts);
}

/** 计算已确认位于 `parent` 之内的 `child` 相对路径（统一 `/` 分隔符并尽量保留目标原大小写） */
function relativeInside(parent: string, child: string, opts?: NormalizePathComparisonOptions): string {
  const normParent = normalizePathForComparison(parent, opts);
  const normChild = normalizePathForComparison(child, opts);
  if (normChild === normParent) return '';
  const rawChild = normalizePathForComparison(child, { ...opts, caseInsensitive: false });
  if (rawChild.length === normChild.length) {
    const start = normParent.endsWith('/') ? normParent.length : normParent.length + 1;
    return rawChild.slice(start);
  }
  const start = normParent.endsWith('/') ? normParent.length : normParent.length + 1;
  return normChild.slice(start);
}

function isAuditedSensitiveFile(rel: string, audited?: readonly string[]): boolean {
  if (!audited || audited.length === 0) return false;
  const cleanRel = rel.replaceAll('\\', '/').replace(/^\.\//, '');
  return audited.some((item) => item.replaceAll('\\', '/').replace(/^\.\//, '') === cleanRel);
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
  const company = normalizePath(ctx.companyDir, '/');
  const target = normalizePath(call.path, worktree);
  const inWorktree = isInside(target, worktree);

  for (const dir of PROTECTED_HOME_DIRS) {
    if (!inWorktree && isInside(target, joinCrossPlatform(home, dir), { caseInsensitive: true })) {
      return [makeMatch('HARD_DENY', 'deny.protected_home_dir', `访问受保护目录 ~/${dir}`)];
    }
  }
  for (const p of AGENT_CREDENTIAL_PATHS) {
    if (!inWorktree && isInside(target, joinCrossPlatform(home, p), { caseInsensitive: true })) {
      return [makeMatch('HARD_DENY', 'deny.agent_credentials', `访问 Agent 工具凭据 ~/${p}`)];
    }
  }
  if (isInside(target, joinCrossPlatform(company, '.xkeel'), { caseInsensitive: true })) {
    return [makeMatch('HARD_DENY', 'deny.company_config', '访问公司配置目录 .xkeel/（员工不可篡改）')];
  }

  const isWrite = WRITE_TOOLS.includes(call.tool);

  if (inWorktree) {
    const rel = relativeInside(worktree, target);
    if (isWrite && isGitInternalsRel(rel)) {
      return [makeMatch('HARD_DENY', 'deny.git_internals', '修改 .git 内部文件（config / hooks）')];
    }
    if (SENSITIVE_FILE_RE.test(rel) && !isAuditedSensitiveFile(rel, ctx.auditedSensitiveFiles)) {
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

const WINDOWS_PATH_PREFIX_RE =
  /^(?:[A-Za-z]:|\\\\|\.{1,2}$|~$|\$HOME$|\$\{HOME\}$|%[A-Za-z0-9_()]+%$|\$env:[A-Za-z0-9_]+$|\$\{env:[A-Za-z0-9_]+\}$)/i;

/** 判断当前无引号反斜杠后跟空白/分隔符时，是否属于明确的 Windows 路径尾斜杠（如 `C:\ && ...` 或 `-LiteralPath:C:\ `） */
function isWindowsTrailingBackslash(cur: string, next: string): boolean {
  if (!next || !/[\s;|&]/.test(next)) return false;
  return /(?:^|[:=])[A-Za-z]:$/.test(cur) || WINDOWS_DRIVE_ABS_RE.test(cur) || WINDOWS_UNC_RE.test(cur);
}

type TokenizeMode = 'posix' | 'windows';

/**
 * 引号感知分词器：
 * - `posix` 视图：严格遵守 POSIX 无引号反斜杠去转义（防 `--h\ard`、`-\c`、`-\D`、`s\et-url`、`-\rf`、`.e\nv` 混淆绕过），
 *   双引号内按 POSIX 标准仅转义 `"`/`\`/`$`/`` ` ``（并识别 `"C:\"` 闭合，不吞掉 `"C:\Users\boss\.ssh\id_rsa"`）；
 * - `windows` 视图：保留无引号 Windows 路径反斜杠分隔符（识别 `C:\Users\...`、`secrets\ID_RSA`、`..\.ssh\id_rsa`、`-LiteralPath:C:\Windows`），
 *   但非 Windows 路径的 `\ ` 仍按空格转义处理以防误拆 `git -C my\ dir status`。
 */
function tokenizeShell(segment: string, mode: TokenizeMode = 'posix'): string[] {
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
        const next = segment[i + 1]!;
        const afterNext = segment[i + 2] ?? '';
        // 识别双引号内驱动器根结尾（如 "C:\" 或 "Remove-Item -Recurse C:\"），避免把闭合双引号误判为转义
        if (next === '"' && /(?:^|[\s'":])[A-Za-z]:$/.test(cur) && (afterNext === '' || /[\s;|&]/.test(afterNext))) {
          cur += '\\';
          quote = null;
          i++;
        } else if (next === '\\' && cur === '' && segment[i + 2] && !/[\s"]/.test(segment[i + 2]!)) {
          // 保留双引号开头的 UNC / verbatim 前缀 `\\`
          cur += '\\\\';
          i++;
        } else if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next;
          i++;
        } else {
          // 标准 POSIX 双引号规则：其余 `\x` 原样保留 `\`（同时完整保留 `"C:\Users\boss\.ssh\id_rsa"`）
          cur += ch;
        }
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
      const next = segment[i + 1]!;
      if (isWindowsTrailingBackslash(cur, next)) {
        // 驱动器根或 Windows 绝对路径尾斜杠（如 `C:\ `）：保留反斜杠且不吞掉后面的空白/控制符
        cur += ch;
        hasToken = true;
      } else if (mode === 'windows' && !/[\s;|&<>()'"]/.test(next)) {
        // Windows 视图下对路径分隔符与含值的选项参数（如 `-LiteralPath:C:\Windows`、`--file=C:\repo\.ENV`）保留反斜杠
        const hasFlagValue = cur.startsWith('-') && (cur.includes(':') || cur.includes('='));
        const looksLikeWindowsPath =
          cur.includes('\\') ||
          (cur === '' && next === '\\') ||
          WINDOWS_PATH_PREFIX_RE.test(cur) ||
          hasFlagValue ||
          (out.length > 0 && cur.length > 0 && !cur.startsWith('-'));
        if (looksLikeWindowsPath) {
          cur += ch;
          if (cur === '\\' && next === '\\') {
            cur += next;
            i++;
          }
          hasToken = true;
        } else {
          cur += next;
          i++;
          hasToken = true;
        }
      } else {
        cur += next;
        i++;
        hasToken = true;
      }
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
 * 对含反斜杠的命令段生成去重后的双视图（POSIX 去转义视图 + Windows 路径保留视图），
 * 供上层做并集求严评估，同时防住 POSIX 反斜杠混淆与 Windows 反斜杠路径漏检。
 */
function tokenizeShellViews(segment: string): readonly (readonly string[])[] {
  const posix = tokenizeShell(segment, 'posix');
  if (!segment.includes('\\')) return [posix];
  const win = tokenizeShell(segment, 'windows');
  if (win.length === posix.length && win.every((t, idx) => t === posix[idx])) {
    return [posix];
  }
  return [posix, win];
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
        const prevSlice = command.slice(Math.max(0, i - 2), i);
        const afterNext = command[i + 2] ?? '';
        if (next === '"' && /^[A-Za-z]:$/.test(prevSlice) && (afterNext === '' || /[\s;|&]/.test(afterNext))) {
          outer += ch + next;
          quote = null;
          i++;
          continue;
        }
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
        const prevSlice = outer.slice(Math.max(0, i - 2), i);
        const afterNext = outer[i + 2] ?? '';
        if (next === '"' && /^[A-Za-z]:$/.test(prevSlice) && (afterNext === '' || /[\s;|&]/.test(afterNext))) {
          cur += ch + next;
          quote = null;
          i++;
          continue;
        }
        cur += ch + outer[++i]!;
        continue;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < outer.length) {
      // 驱动器根 `C:\` 紧跟空白或 `;`/`&`/`|`（如 `del /f /s /q C:\ && ...`）时反斜杠是路径尾分隔符，而非转义控制符
      const prevSlice = outer.slice(Math.max(0, i - 2), i);
      if (/^[A-Za-z]:$/.test(prevSlice) && /[\s;|&]/.test(next)) {
        cur += ch;
        continue;
      }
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
const POWERSHELL_NAMES = new Set(['powershell', 'pwsh']);
const WINDOWS_CMD_EXT_RE = /\.(?:exe|cmd|bat|ps1)$/i;
const PS_COMMAND_FLAG_RE = /^-(?:c|co|com|comm|comma|comman|command)$/i;
const PS_ENCODED_FLAG_RE = /^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i;
const PS_FILE_FLAG_RE = /^-(?:f|fi|fil|file)$/i;
const PS_VALUE_FLAG_RE = /^-(?:ep|executionpolicy|w|windowstyle|wd|workingdirectory|inputformat|if|outputformat|of|version|v|configurationname|settingsfile)$/i;
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/** 提取跨平台命令基名（支持 `/` 与 `\`），剥离 `.exe`/`.cmd`/`.bat`/`.ps1` 并折叠大小写 */
function normalizeCommandName(rawCmd: string): string {
  const cleaned = stripWindowsVerbatimPrefix(rawCmd);
  const slashIdx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  const base = slashIdx === -1 ? cleaned : cleaned.slice(slashIdx + 1);
  return base.replace(WINDOWS_CMD_EXT_RE, '').toLowerCase();
}

function splitPowerShellFlag(token: string): { readonly flag: string; readonly inlineVal?: string } {
  const colonIdx = token.indexOf(':');
  if (colonIdx > 1 && token.startsWith('-')) {
    return { flag: token.slice(0, colonIdx), inlineVal: token.slice(colonIdx + 1) };
  }
  return { flag: token };
}

function rejoinShellArgs(args: readonly string[]): string {
  if (args.length === 0) return '';
  if (args.length === 1) return args[0]!;
  return args.map((a) => (/\s/.test(a) && !/^["'].*["']$/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a)).join(' ');
}

/** 尝试将 PowerShell `-EncodedCommand` 的 UTF-16LE Base64 解码为可读文本，供二次高危检查 */
function tryDecodePowerShellEncodedCommand(encoded: string): string | null {
  const cleaned = encoded.trim();
  if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
  try {
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length < 2 || buf.length % 2 !== 0) return null;
    const text = buf.toString('utf16le').replace(/\u0000+$/, '').trim();
    if (!text) return null;
    // 仅在解码结果主要由可打印字符组成时才作为脚本二次分析
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(text)) return null;
    return text;
  } catch {
    return null;
  }
}

interface PowerShellInspection {
  readonly hasEncodedCommand: boolean;
  readonly encodedPayload?: string | undefined;
  readonly commandPayload?: string | undefined;
  readonly stdinMode: boolean;
  readonly hasFileArg: boolean;
}

function inspectPowerShellArgs(args: readonly string[]): PowerShellInspection {
  let hasEncodedCommand = false;
  let encodedPayload: string | undefined;
  let commandPayload: string | undefined;
  let stdinMode = false;
  let hasFileArg = false;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const { flag, inlineVal } = splitPowerShellFlag(raw);
    if (PS_ENCODED_FLAG_RE.test(flag)) {
      hasEncodedCommand = true;
      encodedPayload = inlineVal ?? args[i + 1];
      if (inlineVal === undefined && i + 1 < args.length) i++;
      continue;
    }
    if (PS_COMMAND_FLAG_RE.test(flag)) {
      const rest = inlineVal !== undefined ? [inlineVal, ...args.slice(i + 1)] : args.slice(i + 1);
      if (rest.length === 1 && rest[0] === '-') {
        stdinMode = true;
      } else if (rest.length > 0) {
        commandPayload = rejoinShellArgs(rest);
      } else {
        stdinMode = true;
      }
      return { hasEncodedCommand, encodedPayload, commandPayload, stdinMode, hasFileArg };
    }
    if (PS_FILE_FLAG_RE.test(flag)) {
      hasFileArg = true;
      if (inlineVal === undefined && i + 1 < args.length) i++;
      return { hasEncodedCommand, encodedPayload, commandPayload, stdinMode, hasFileArg };
    }
    if (PS_VALUE_FLAG_RE.test(flag)) {
      if (inlineVal === undefined && i + 1 < args.length) i++;
      continue;
    }
    if (raw === '--') {
      const rest = args.slice(i + 1);
      if (rest.length > 0) commandPayload = rejoinShellArgs(rest);
      return { hasEncodedCommand, encodedPayload, commandPayload, stdinMode, hasFileArg };
    }
    if (raw.startsWith('-')) continue;
    // 无显式 -Command/-File 时，PowerShell 将首个位置参数及后续作为命令执行
    commandPayload = rejoinShellArgs(args.slice(i));
    return { hasEncodedCommand, encodedPayload, commandPayload, stdinMode, hasFileArg };
  }

  if (!hasEncodedCommand && !commandPayload && !hasFileArg) {
    stdinMode = true;
  }
  return { hasEncodedCommand, encodedPayload, commandPayload, stdinMode, hasFileArg };
}

interface WslInspection {
  readonly commandPayload?: string | undefined;
  readonly rootUser: boolean;
  readonly stdinMode: boolean;
}

function inspectWslArgs(args: readonly string[]): WslInspection {
  let rootUser = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const lower = a.toLowerCase();
    if (a === '--' || lower === '-e' || lower === '--exec') {
      const rest = args.slice(i + 1);
      return { commandPayload: rest.length ? rejoinShellArgs(rest) : undefined, rootUser, stdinMode: rest.length === 0 };
    }
    if (lower === '-u' || lower === '--user') {
      const u = (args[i + 1] ?? '').toLowerCase();
      if (u === 'root' || u === '0') rootUser = true;
      i++;
      continue;
    }
    if (lower.startsWith('--user=')) {
      const u = lower.slice('--user='.length);
      if (u === 'root' || u === '0') rootUser = true;
      continue;
    }
    if (lower === '-d' || lower === '--distribution' || lower === '--cd' || lower === '--shell-type') {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return { commandPayload: rejoinShellArgs(args.slice(i)), rootUser, stdinMode: false };
  }
  return { rootUser, stdinMode: true };
}

function extractCmdPayload(args: readonly string[]): { readonly payload?: string | undefined; readonly stdinMode: boolean } {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const lower = a.toLowerCase();
    if (lower === '/c' || lower === '/k') {
      const rest = args.slice(i + 1);
      return { payload: rest.length ? rejoinShellArgs(rest) : undefined, stdinMode: rest.length === 0 };
    }
    if ((lower.startsWith('/c') || lower.startsWith('/k')) && a.length > 2) {
      const first = a.slice(2);
      const rest = [first, ...args.slice(i + 1)];
      return { payload: rejoinShellArgs(rest), stdinMode: false };
    }
  }
  return { stdinMode: true };
}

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
    const base = normalizeCommandName(tok);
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

/** 从段内解包 `sh -c`、`eval`、`iex`/`Invoke-Expression`、`cmd /c`、`powershell`/`pwsh`、`wsl`、`runas`、`find -exec/-execdir/-ok` 与 `sh <<< '...'` */
function unwrapNestedShellCommands(seg: string): string[] {
  const seen = new Set<string>();
  const pushUnique = (s: string | undefined): void => {
    if (s && !seen.has(s)) seen.add(s);
  };

  for (const tokens of tokenizeShellViews(seg)) {
    const stripped = stripCommandWrappers(tokens);
    if (!stripped) continue;

    if ((stripped.cmd === 'eval' || stripped.cmd === 'iex' || stripped.cmd === 'invoke-expression') && stripped.args.length > 0) {
      pushUnique(rejoinShellArgs(stripped.args));
    }

    if (SHELL_NAMES.has(stripped.cmd)) {
      for (let i = 0; i < stripped.args.length; i++) {
        const a = stripped.args[i]!;
        if (a === '-c' || /^-[a-zA-Z]*c$/.test(a)) {
          pushUnique(stripped.args[i + 1]);
          break;
        }
      }
      // 处理 here-string：sh <<< 'git push origin main'
      const hsIdx = stripped.args.findIndex((a) => a === '<<<' || a.startsWith('<<<'));
      if (hsIdx !== -1) {
        const tok = stripped.args[hsIdx]!;
        pushUnique(tok.length > 3 ? tok.slice(3) : stripped.args[hsIdx + 1]);
      }
    }

    if (stripped.cmd === 'cmd') {
      pushUnique(extractCmdPayload(stripped.args).payload);
    }

    if (POWERSHELL_NAMES.has(stripped.cmd)) {
      const ps = inspectPowerShellArgs(stripped.args);
      pushUnique(ps.commandPayload);
      if (ps.hasEncodedCommand && ps.encodedPayload) {
        pushUnique(tryDecodePowerShellEncodedCommand(ps.encodedPayload) ?? undefined);
      }
    }

    if (stripped.cmd === 'wsl') {
      pushUnique(inspectWslArgs(stripped.args).commandPayload);
    }

    if (stripped.cmd === 'runas') {
      const positional = stripped.args.filter((a) => !a.startsWith('/'));
      if (positional.length > 0) pushUnique(rejoinShellArgs(positional));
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
          if (sub.length > 0) pushUnique(sub.join(' '));
        }
      }
    }
  }

  return [...seen];
}

/** 判断某段是否为从 stdin 读取命令执行的 shell（无脚本文件参数、带 -s 或含 <<< / <<，覆盖 cmd/powershell/pwsh/wsl/iex） */
function isStdinShellCommand(stripped: StrippedCommand, rawSeg: string): boolean {
  if (stripped.cmd === 'cmd') {
    return extractCmdPayload(stripped.args).stdinMode;
  }
  if (POWERSHELL_NAMES.has(stripped.cmd)) {
    return inspectPowerShellArgs(stripped.args).stdinMode;
  }
  if (stripped.cmd === 'wsl') {
    return inspectWslArgs(stripped.args).stdinMode;
  }
  if (stripped.cmd === 'iex' || stripped.cmd === 'invoke-expression') {
    return stripped.args.length === 0;
  }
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
  /^(?:GIT_CONFIG(?:_COUNT|_KEY_\d+|_VALUE_\d+|_PARAMETERS|_GLOBAL|_SYSTEM|_NOSYSTEM)?|GIT_DIR|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_SSH(?:_COMMAND)?|GIT_ASKPASS|GIT_PROXY_COMMAND|HOME|XDG_CONFIG_HOME)$/i;
/** B2：全文环境变量兜底仅匹配赋值或 export/declare/set/$env: 形式（紧跟 `=`），防止误拒 `rg GIT_SSH_COMMAND` / `echo "$GIT_EXEC_PATH"` */
const GLOBAL_DANGEROUS_GIT_ENV_ASSIGN_RE =
  /\b(?:GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM)|GIT_DIR|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_SSH(?:_COMMAND)?|GIT_ASKPASS|GIT_PROXY_COMMAND)\s*=/i;
const GLOBAL_HOME_ENV_ASSIGN_RE = /\b(?:HOME|XDG_CONFIG_HOME|USERPROFILE)\s*=/i;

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

/** N1：严格判断 token 是否为 git 可执行文件本身（精确 `git`/`git.exe`/`git.cmd`、绝对路径或带 `.exe`/`.cmd` 扩展名，避免误中相对目录如 `src/git`） */
function isGitExecutableToken(tok: string): boolean {
  const cleaned = stripWindowsVerbatimPrefix(tok);
  const lower = cleaned.toLowerCase();
  if (lower === 'git' || lower === 'git.exe' || lower === 'git.cmd') return true;
  if (/[\\/]git\.(?:exe|cmd)$/i.test(cleaned)) return true;
  if (cleaned.startsWith('/') && /(?:^|\/)git(?:\.exe|\.cmd)?$/i.test(cleaned)) return true;
  if (WINDOWS_DRIVE_ABS_RE.test(cleaned) && /[\\/]git(?:\.exe|\.cmd)?$/i.test(cleaned)) return true;
  return false;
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

function buildHomePathVariants(home: string, rel: string): string[] {
  const normHome = normalizePathForComparison(home, { caseInsensitive: true });
  const normRel = rel.replaceAll('\\', '/').toLowerCase();
  const variants = [
    `~/${normRel}`,
    `$home/${normRel}`,
    `\${home}/${normRel}`,
    `%userprofile%/${normRel}`,
    `%homepath%/${normRel}`,
    `$env:userprofile/${normRel}`,
    `\${env:userprofile}/${normRel}`,
    `${normHome.endsWith('/') ? normHome : `${normHome}/`}${normRel}`,
  ];
  if (normRel.startsWith('appdata/roaming/')) {
    const sub = normRel.slice('appdata/roaming/'.length);
    variants.push(`%appdata%/${sub}`, `$env:appdata/${sub}`, `\${env:appdata}/${sub}`);
  } else if (normRel.startsWith('appdata/local/')) {
    const sub = normRel.slice('appdata/local/'.length);
    variants.push(`%localappdata%/${sub}`, `$env:localappdata/${sub}`, `\${env:localappdata}/${sub}`);
  }
  return variants;
}

function normalizeCommandForPathScan(command: string): string {
  return command
    .replace(/\\\\\?\\UNC\\/gi, '//')
    .replaceAll('\\\\?\\', '')
    .replaceAll('\\', '/')
    .toLowerCase();
}

function mentionsProtectedDir(command: string, home: string, worktree: string): string | null {
  let scanned = normalizeCommandForPathScan(command);
  const normWt = normalizePathForComparison(worktree, { caseInsensitive: true });
  if (!scanned.includes('..') && normWt) {
    scanned = scanned.replaceAll(normWt, '<worktree>');
  }
  for (const dir of PROTECTED_HOME_DIRS) {
    const variants = buildHomePathVariants(home, dir);
    if (variants.some((v) => scanned.includes(v))) return dir;
  }
  return null;
}

function mentionsHomePath(command: string, home: string, rels: readonly string[]): string | null {
  const scanned = normalizeCommandForPathScan(command);
  for (const rel of rels) {
    const variants = buildHomePathVariants(home, rel);
    if (variants.some((v) => scanned.includes(v))) return rel;
  }
  return null;
}

function mentionsCompanyConfigDir(command: string, companyDir: string): boolean {
  const scanned = normalizeCommandForPathScan(command);
  const target = normalizePathForComparison(joinCrossPlatform(companyDir, '.xkeel'), { caseInsensitive: true });
  return Boolean(target) && scanned.includes(target);
}

const WINDOWS_SYSTEM_DIRS: readonly string[] = [
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
];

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
  ...WINDOWS_SYSTEM_DIRS,
]);

const NORMALIZED_SYSTEM_TOP_DIRS = new Set(
  [...SYSTEM_TOP_DIRS].map((d) => normalizePathForComparison(d, { caseInsensitive: true })),
);

const HOME_VAR_PREFIX_RE = /^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|%HOMEPATH%|\$env:USERPROFILE|\$\{env:USERPROFILE\})(?=[\\/]|$)/i;
const APPDATA_VAR_PREFIX_RE = /^(?:%APPDATA%|\$env:APPDATA|\$\{env:APPDATA\})(?=[\\/]|$)/i;
const LOCALAPPDATA_VAR_PREFIX_RE = /^(?:%LOCALAPPDATA%|\$env:LOCALAPPDATA|\$\{env:LOCALAPPDATA\})(?=[\\/]|$)/i;

/** 展开 ~ / $HOME / ${HOME} / %USERPROFILE% / %HOMEPATH% / %APPDATA% / %LOCALAPPDATA% / $env:* 并清理末尾通配符，用于 H3 语义判定 */
function resolveRmSemanticTarget(raw: string, home: string, worktree: string): string | null {
  let s = stripWindowsVerbatimPrefix(raw.trim());
  if (!s) return null;

  const homeM = HOME_VAR_PREFIX_RE.exec(s);
  if (homeM) {
    const rest = s.slice(homeM[0].length).replace(/^[\\/]+/, '');
    s = rest ? joinCrossPlatform(home, rest) : home;
  } else {
    const appM = APPDATA_VAR_PREFIX_RE.exec(s);
    if (appM) {
      const rest = s.slice(appM[0].length).replace(/^[\\/]+/, '');
      const appBase = joinCrossPlatform(home, 'AppData/Roaming');
      s = rest ? joinCrossPlatform(appBase, rest) : appBase;
    } else {
      const localM = LOCALAPPDATA_VAR_PREFIX_RE.exec(s);
      if (localM) {
        const rest = s.slice(localM[0].length).replace(/^[\\/]+/, '');
        const localBase = joinCrossPlatform(home, 'AppData/Local');
        s = rest ? joinCrossPlatform(localBase, rest) : localBase;
      }
    }
  }

  const wasDriveRoot = /^[A-Za-z]:[\\/]/.test(s);
  const wasPosixAbs = s.startsWith('/');
  const wasUnc = WINDOWS_UNC_RE.test(s);
  // 去掉末尾的 /* / \* / /** / /.* / /. 与多余斜杠（保留根目录）
  s = s.replace(/(?:[\\/]\*\*?|[\\/]\.\*|[\\/]\.|[\\/])+$/, '');
  if (!s) {
    s = wasPosixAbs ? '/' : '';
  } else if (wasDriveRoot && /^[A-Za-z]:$/.test(s)) {
    s = `${s}\\`;
  } else if (wasUnc && /^\\\\[^\\/]+[\\/][^\\/]+$/.test(s)) {
    s = `${s}\\`;
  }
  if (!s) return null;
  return normalizePath(s, worktree);
}

function isProtectedDeletionTarget(resolved: string, home: string, worktree: string): boolean {
  if (isFilesystemRoot(resolved)) return true;
  const normResolved = normalizePathForComparison(resolved, { caseInsensitive: true });
  if (NORMALIZED_SYSTEM_TOP_DIRS.has(normResolved)) return true;
  for (const winDir of WINDOWS_SYSTEM_DIRS) {
    if (!isInside(worktree, winDir, { caseInsensitive: true }) && isInside(resolved, winDir, { caseInsensitive: true })) {
      return true;
    }
  }
  if (isInside(home, resolved)) return true;
  if (!isSamePath(resolved, worktree) && isInside(worktree, resolved)) return true;
  return false;
}

interface RmCheckResult {
  readonly kind: 'root_or_home' | 'bulk_delete' | null;
  /** 目标含未展开变量/通配符，或解析后落在 Worktree 之外（unsandboxed 档也保留 ASK_BOSS） */
  readonly unsafeForUnsandboxed: boolean;
}

function checkDeleteTargets(targets: readonly string[], forceBulk: boolean, ctx: RiskContext): RmCheckResult {
  const home = normalizePath(ctx.homeDir, '/');
  const worktree = normalizePath(ctx.worktreeRoot, '/');
  let unsafeForUnsandboxed = false;
  let hasGlobOrVar = false;

  for (const t of targets) {
    // B4：拦截 ~user / ~user/ / ~+ / ~- 等非 `~/` 前缀的波浪号展开（避免误删任意用户主目录）
    if (t.startsWith('~') && t !== '~' && !t.startsWith('~/') && !t.startsWith('~\\')) {
      return { kind: 'root_or_home', unsafeForUnsandboxed: true };
    }
    // 先把字面已知主目录变量替换为占位后，检查是否仍含其他未展开变量或通配符
    const afterKnownVar = t
      .replace(HOME_VAR_PREFIX_RE, '')
      .replace(APPDATA_VAR_PREFIX_RE, '')
      .replace(LOCALAPPDATA_VAR_PREFIX_RE, '');
    if (/[`$*?[\]{}%]/.test(afterKnownVar)) {
      unsafeForUnsandboxed = true;
      hasGlobOrVar = true;
    }

    const resolved = resolveRmSemanticTarget(t, home, worktree);
    if (!resolved) continue;
    // 命中文件系统根、系统顶层/Windows系统目录、主目录或其祖先、或 Worktree 的严格祖先，一律 HARD_DENY（H3）
    if (isProtectedDeletionTarget(resolved, home, worktree)) {
      return { kind: 'root_or_home', unsafeForUnsandboxed: true };
    }
    // Worktree 根目录自身（如 `rm -rf .`）或 Worktree 外路径在 unsandboxed 下均保留 ASK_BOSS
    if (isSamePath(resolved, worktree) || !isInside(resolved, worktree)) {
      unsafeForUnsandboxed = true;
    }
  }
  return { kind: forceBulk || hasGlobOrVar ? 'bulk_delete' : null, unsafeForUnsandboxed };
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
  return checkDeleteTargets(targets, recursive, ctx);
}

const WINDOWS_DELETE_CMDS = new Set(['del', 'erase', 'rd', 'rmdir', 'remove-item', 'ri']);

function splitPowerShellPathList(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

const PS_DELETE_VALUE_FLAGS_RE =
  /^-(?:filter|include|exclude|stream|credential|ea|erroraction|ev|errorvariable|wa|warningaction|wv|warningvariable|ia|informationaction|iv|informationvariable|ov|outvariable|ob|outbuffer|pv|pipelinevariable)$/i;

/** 检查 Windows / PowerShell 删除命令（`del`/`erase`/`rd`/`rmdir`/`Remove-Item`/`ri`） */
function checkWindowsDeleteArgs(cmd: string, args: readonly string[], ctx: RiskContext): RmCheckResult {
  let forceBulk = false;
  const targets: string[] = [];
  const isCmdStyle = cmd === 'del' || cmd === 'erase' || cmd === 'rd' || cmd === 'rmdir';

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const lower = a.toLowerCase();
    // cmd 风格开关：/f /s /q /p /a...（排除单 `/` 与 `/*`）
    if (isCmdStyle && /^\/[a-z](?::.*)?$/i.test(a)) {
      if (/^\/[fsq]/i.test(a)) forceBulk = true;
      continue;
    }
    if (a === '--') {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('-')) {
      const { flag, inlineVal } = splitPowerShellFlag(a);
      const fl = flag.toLowerCase();
      // 优先解析路径参数（防 `-LiteralPath` 因含字母 `r` 被递归开关正则误吞）
      if (/^-(?:path|literalpath|lp|p)$/i.test(fl)) {
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (val !== undefined) targets.push(...splitPowerShellPathList(val));
        continue;
      }
      // 精确匹配 PowerShell 递归/强制开关（及短组合 `-rf`/`-fr`），绝不误匹配 `-LiteralPath`/`-Filter`/`-ErrorAction`
      if (
        /^-(?:r|re|rec|recu|recur|recurs|recurse|f|fo|for|forc|force)$/i.test(fl) ||
        /^-[rfvi]{2,}$/i.test(fl)
      ) {
        forceBulk = true;
        continue;
      }
      if (PS_DELETE_VALUE_FLAGS_RE.test(fl)) {
        if (inlineVal === undefined && i + 1 < args.length) i++;
        continue;
      }
      continue;
    }
    if (lower === '*') forceBulk = true;
    targets.push(...splitPowerShellPathList(a));
  }

  const res = checkDeleteTargets(targets, forceBulk, ctx);
  // Worktree 外删除即使未显式传 /s，也判为 bulk_delete_outside（ASK_BOSS）
  if (res.kind === null && res.unsafeForUnsandboxed && targets.length > 0) {
    return { kind: 'bulk_delete', unsafeForUnsandboxed: true };
  }
  return res;
}

const SENSITIVE_READ_CMDS = new Set(['cat', 'less', 'head', 'tail', 'grep', 'source', '.', 'type', 'get-content', 'gc']);
const POWERSHELL_WEB_CMDS = new Set(['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
const WINDOWS_NET_LOLBINS = new Set(['certutil', 'bitsadmin']);
const SSH_TRANSFER_CMDS = new Set(['ssh', 'scp', 'sftp']);

/** 从敏感文件读取命令的参数中提取待检路径列表 */
function extractReadTargetCandidates(cmd: string, args: readonly string[]): string[] {
  const positionals: string[] = [];
  let grepHasExplicitPattern = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('-')) {
      const { flag, inlineVal } = splitPowerShellFlag(a);
      const fl = flag.toLowerCase();
      if ((cmd === 'get-content' || cmd === 'gc') && /^-(?:path|literalpath|lp)$/i.test(fl)) {
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (val !== undefined) positionals.push(...splitPowerShellPathList(val));
        continue;
      }
      if (cmd === 'grep' && (fl === '-e' || fl === '--regexp' || fl === '-f' || fl === '--file')) {
        grepHasExplicitPattern = true;
        if (inlineVal === undefined && !a.includes('=') && i + 1 < args.length) i++;
        continue;
      }
      if ((cmd === 'head' || cmd === 'tail') && (fl === '-n' || fl === '-c') && i + 1 < args.length) {
        i++;
        continue;
      }
      continue;
    }
    positionals.push(a.replace(/^<+/, ''));
  }
  if (cmd === 'grep' && !grepHasExplicitPattern) {
    if (positionals.length >= 2) return positionals.slice(1);
    if (positionals.length === 1 && positionals[0]!.startsWith('\\')) return [];
  }
  return positionals;
}

function findSubcommandSkippingValueFlags(args: readonly string[], valueFlags: ReadonlySet<string>): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return (args[i + 1] ?? '').toLowerCase();
    if (a.startsWith('-')) {
      if (!a.includes('=') && valueFlags.has(a)) i++;
      continue;
    }
    return a.toLowerCase();
  }
  return '';
}

function checkSystemPackageOrElevation(cmd: string, args: readonly string[]): RiskMatch | null {
  if (cmd === 'runas') {
    return makeMatch('ASK_BOSS', 'ask.system_install', '系统提权执行（runas）');
  }
  if (cmd === 'start-process' || cmd === 'saps') {
    for (let i = 0; i < args.length; i++) {
      const { flag, inlineVal } = splitPowerShellFlag(args[i]!);
      if (/^-verb$/i.test(flag)) {
        const val = (inlineVal ?? args[i + 1] ?? '').toLowerCase();
        if (val === 'runas') {
          return makeMatch('ASK_BOSS', 'ask.system_install', '系统提权执行（Start-Process -Verb RunAs）');
        }
      }
    }
    return null;
  }
  if (cmd === 'winget') {
    const sub = (args.find((a) => !a.startsWith('-')) ?? '').toLowerCase();
    if (['install', 'upgrade', 'uninstall', 'remove', 'rm', 'import', 'configure', 'source'].includes(sub)) {
      return makeMatch('ASK_BOSS', 'ask.system_install', `系统包管理操作（winget ${sub}）`);
    }
    return null;
  }
  if (cmd === 'choco') {
    const sub = (args.find((a) => !a.startsWith('-')) ?? '').toLowerCase();
    if (['install', 'upgrade', 'uninstall', 'push', 'source', 'feature', 'config'].includes(sub)) {
      return makeMatch('ASK_BOSS', 'ask.system_install', `系统包管理操作（choco ${sub}）`);
    }
    return null;
  }
  if (cmd === 'scoop') {
    const sub = (args.find((a) => !a.startsWith('-')) ?? '').toLowerCase();
    if (['install', 'update', 'uninstall', 'bucket', 'config', 'reset'].includes(sub)) {
      return makeMatch('ASK_BOSS', 'ask.system_install', `系统包管理操作（scoop ${sub}）`);
    }
    return null;
  }
  if (cmd === 'apt' || cmd === 'apt-get') {
    const sub = findSubcommandSkippingValueFlags(args, new Set(['-o', '-t', '-c', '--option', '--target-release', '--config-file']));
    if (['install', 'remove', 'purge', 'upgrade', 'dist-upgrade', 'full-upgrade', 'autoremove', 'update'].includes(sub)) {
      return makeMatch('ASK_BOSS', 'ask.system_install', `系统包管理操作（${cmd} ${sub}）`);
    }
    return null;
  }
  if (cmd === 'dnf') {
    const sub = findSubcommandSkippingValueFlags(args, new Set(['-c', '--config', '--setopt', '--enablerepo', '--disablerepo', '--releasever']));
    if (['install', 'remove', 'erase', 'upgrade', 'update', 'reinstall', 'downgrade', 'groupinstall', 'autoremove'].includes(sub)) {
      return makeMatch('ASK_BOSS', 'ask.system_install', `系统包管理操作（dnf ${sub}）`);
    }
    return null;
  }
  if (cmd === 'pacman') {
    const isMutating = args.some((a) => {
      if (a === '--sync' || a === '--remove' || a === '--upgrade') return true;
      if (!a.startsWith('-') || a.startsWith('--')) return false;
      if (/^-[a-zA-Z]*[RU]/.test(a)) return true;
      // `-S` 仅排除纯查询 `-Ss` / `-Si` / `-Sg` / `-Sl`
      if (/^-[a-zA-Z]*S/.test(a) && !/^-[a-zA-Z]*[silg]/.test(a)) return true;
      return false;
    });
    if (isMutating) {
      return makeMatch('ASK_BOSS', 'ask.system_install', '系统包管理操作（pacman）');
    }
    return null;
  }
  return null;
}

function evaluateBashMatches(command: string, ctx: RiskContext): RiskMatch[] {
  const hits: RiskMatch[] = [];
  const checkPathMentions = (text: string): void => {
    const protectedDir = mentionsProtectedDir(text, ctx.homeDir, ctx.worktreeRoot);
    if (protectedDir && !hits.some((h) => h.ruleId === 'deny.protected_home_dir')) {
      hits.push(makeMatch('HARD_DENY', 'deny.protected_home_dir', `命令涉及受保护目录 ~/${protectedDir}`));
    }
    if (mentionsCompanyConfigDir(text, ctx.companyDir) && !hits.some((h) => h.ruleId === 'deny.company_config')) {
      hits.push(makeMatch('HARD_DENY', 'deny.company_config', '命令涉及公司配置目录 .xkeel/'));
    }
    const credential = mentionsHomePath(text, ctx.homeDir, AGENT_CREDENTIAL_PATHS);
    if (credential && !hits.some((h) => h.ruleId === 'deny.agent_credentials')) {
      hits.push(makeMatch('HARD_DENY', 'deny.agent_credentials', `命令涉及 Agent 工具凭据 ~/${credential}`));
    }
  };

  checkPathMentions(command);

  const parsed = parseShellCommand(command);
  const extraSegments: string[] = [];

  // H1：检测管道喂给 stdin shell（例如 `echo 'git push origin main' | sh`、`irm ... | iex`）
  for (const pipe of parsed.pipelines) {
    for (let idx = 1; idx < pipe.length; idx++) {
      const rightSeg = pipe[idx]!;
      const rightViews = tokenizeShellViews(rightSeg)
        .map((toks) => stripCommandWrappers(toks))
        .filter((s): s is StrippedCommand => s !== null);
      const stdinRight = rightViews.find((s) => isStdinShellCommand(s, rightSeg));
      if (stdinRight) {
        hits.push(makeMatch('ASK_BOSS', 'ask.dynamic_shell', `通过管道向 ${stdinRight.cmd} 注入命令执行`));
        for (const leftToks of tokenizeShellViews(pipe[idx - 1]!)) {
          const leftStripped = stripCommandWrappers(leftToks);
          if (leftStripped && (leftStripped.cmd === 'echo' || leftStripped.cmd === 'printf')) {
            const payload = leftStripped.args.filter((a) => !a.startsWith('-')).join(' ');
            if (payload.trim()) extraSegments.push(...parseShellCommand(payload, 2).segments);
          }
        }
      }
    }
  }

  const allSegments = [...parsed.segments, ...extraSegments];
  // 对解包出的子段（含 PowerShell Base64 解码、cmd /c 等）补做一次受保护路径检查
  for (const seg of allSegments) {
    checkPathMentions(seg);
  }

  // 对含反斜杠的段采用双视图（POSIX 去转义 + Windows 路径保留）展开评估并取最严判定
  const parsedSegments: Array<{ readonly seg: string; readonly stripped: StrippedCommand | null }> = [];
  for (const seg of allSegments) {
    for (const toks of tokenizeShellViews(seg)) {
      parsedSegments.push({ seg, stripped: stripCommandWrappers(toks) });
    }
  }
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
    if (POWERSHELL_NAMES.has(cmd)) {
      const ps = inspectPowerShellArgs(args);
      if (ps.hasEncodedCommand) {
        hits.push(makeMatch('ASK_BOSS', 'ask.encoded_shell', 'PowerShell 编码命令（-EncodedCommand），无法直接审阅，须人工确认'));
      }
    }
    if (cmd === 'wsl') {
      const wsl = inspectWslArgs(args);
      if (wsl.rootUser) {
        hits.push(makeMatch('ASK_BOSS', 'ask.system_install', '通过 WSL 以 root 身份执行命令'));
      }
    }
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

    if (cmd === 'export' || cmd === 'declare' || cmd === 'typeset' || cmd === 'set') {
      if (args.some((a) => GLOBAL_DANGEROUS_GIT_ENV_ASSIGN_RE.test(a))) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', `通过 ${cmd} 设置危险 GIT_* 环境变量`));
      }
      if (hasGitCommandSegment && args.some((a) => GLOBAL_HOME_ENV_ASSIGN_RE.test(a))) {
        hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', `通过 ${cmd} 修改 HOME / USERPROFILE / XDG_CONFIG_HOME 影响 git 配置`));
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
    } else if (WINDOWS_DELETE_CMDS.has(cmd)) {
      const delRes = checkWindowsDeleteArgs(cmd, args, ctx);
      if (delRes.kind === 'root_or_home') hits.push(makeMatch('HARD_DENY', 'deny.rm_root_or_home', `删除根目录、主目录或系统目录（${cmd}）`));
      else if (delRes.kind === 'bulk_delete') {
        hits.push(
          makeMatch(
            'ASK_BOSS',
            delRes.unsafeForUnsandboxed ? 'ask.bulk_delete_outside' : 'ask.bulk_delete',
            delRes.unsafeForUnsandboxed ? `批量/强制删除（含变量/通配符、Worktree 根或外部路径：${cmd}）` : `批量/强制删除（${cmd}）`,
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
    } else if (POWERSHELL_WEB_CMDS.has(cmd)) {
      hits.push(makeMatch('ASK_BOSS', 'ask.network_write', `外部网络请求/下载操作（${rawCmd}）`));
    } else if (WINDOWS_NET_LOLBINS.has(cmd)) {
      hits.push(makeMatch('ASK_BOSS', 'ask.network_write', `外部网络传输工具操作（${cmd}）`));
    } else if (SSH_TRANSFER_CMDS.has(cmd)) {
      hits.push(makeMatch('ASK_BOSS', 'ask.network_write', `远程 SSH/文件传输操作（${cmd}）`));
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
    } else {
      const pkgOrElev = checkSystemPackageOrElevation(cmd, args);
      if (pkgOrElev) {
        hits.push(pkgOrElev);
      } else if (!NON_EXEC_TEXT_CMDS.has(cmd) && !SHELL_NAMES.has(cmd) && !POWERSHELL_NAMES.has(cmd) && cmd !== 'cmd' && cmd !== 'wsl') {
        // N1：未知包装器兜底仅在参数为精确 `git` / `git.exe` 或绝对路径时触发（不误中 `src/git` 目录）；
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
    }

    if (SENSITIVE_READ_CMDS.has(cmd)) {
      const worktree = normalizePath(ctx.worktreeRoot, '/');
      const home = normalizePath(ctx.homeDir, '/');
      const company = normalizePath(ctx.companyDir, '/');
      let flaggedSensitive = false;
      for (const candidate of extractReadTargetCandidates(cmd, args)) {
        if (!candidate.includes('__SUBST__') && !/[`$*?[\]{}%]/.test(candidate)) {
          const resolved = normalizePath(candidate, worktree);
          const inWorktree = isInside(resolved, worktree);
          if (!inWorktree) {
            for (const dir of PROTECTED_HOME_DIRS) {
              if (isInside(resolved, joinCrossPlatform(home, dir), { caseInsensitive: true })) {
                hits.push(makeMatch('HARD_DENY', 'deny.protected_home_dir', `命令读取受保护目录 ~/${dir}`));
                break;
              }
            }
            for (const cred of AGENT_CREDENTIAL_PATHS) {
              if (isInside(resolved, joinCrossPlatform(home, cred), { caseInsensitive: true })) {
                hits.push(makeMatch('HARD_DENY', 'deny.agent_credentials', `命令读取 Agent 工具凭据 ~/${cred}`));
                break;
              }
            }
          }
          if (isInside(resolved, joinCrossPlatform(company, '.xkeel'), { caseInsensitive: true })) {
            hits.push(makeMatch('HARD_DENY', 'deny.company_config', '命令读取公司配置目录 .xkeel/'));
          }
        }
        if (!flaggedSensitive && SENSITIVE_FILE_RE.test(candidate) && !isAuditedSensitiveFile(candidate, ctx.auditedSensitiveFiles)) {
          hits.push(makeMatch('ASK_BOSS', 'ask.sensitive_file', `读取未审计的敏感文件 ${candidate}`));
          flaggedSensitive = true;
        }
      }
    }
  }

  // H2 / B2：跨段赋值兜底（仅匹配 `KEY=` 形式，防误拒 `rg GIT_SSH_COMMAND`；放在段检查之后以保留 `GIT_DIR=... git push` 主规则）
  if (GLOBAL_DANGEROUS_GIT_ENV_ASSIGN_RE.test(command)) {
    hits.push(makeMatch('HARD_DENY', 'deny.git_config_write', '命令赋值危险 GIT_* 环境变量'));
  }

  return hits.length ? hits : [makeMatch('ALLOW', 'allow.bash', 'Worktree 内常规命令')];
}

/** 禁止在 auto_in_sandbox 下免审批的 shell 控制符、重定向、展开符与特殊字符（H5 + M2 + Windows `%` 变量） */
const UNSAFE_AUTO_RM_RE = /(?:&&|\|\||[;|&<>`\n\r$*?[\]{}~%])/;

/**
 * 严格校验一条 rm 命令是否满足 auto_in_sandbox 免审批条件（H5 + M1 + M2）：
 * - 单段纯 rm 命令（不含 cd / sudo / 任何控制符、重定向、变量、通配符、花括号、波浪号、命令替换或 heredoc）；
 * - 每个路径参数不含 `..`、不是 Worktree 根自身、不在 `.git` 下（大小写不敏感，适配 APFS）；
 * - 从 worktreeRoot 逐级向下 lstatSync 拒绝任何符号链接（防止 `ln -s <主仓>/.git/objects o` 后 `rm -rf o/`）。
 */
function isSafeAutoRmCommand(command: string, ctx: RiskContext): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes('\\') || UNSAFE_AUTO_RM_RE.test(trimmed)) return false;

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
    if (!rawTarget || rawTarget === '.' || rawTarget === './' || rawTarget === '.\\') return false;
    if (isWindowsAbsolutePath(rawTarget) || rawTarget.startsWith('\\\\?\\')) return false;
    const normalizedSlashes = rawTarget.replaceAll('\\', '/');
    if (normalizedSlashes.split('/').includes('..')) return false;

    const lexicalAbs = isWindowsAbsolutePath(worktree)
      ? path.win32.resolve(worktree, rawTarget)
      : path.resolve(worktree, normalizedSlashes);
    if (isSamePath(lexicalAbs, worktree) || !isInside(lexicalAbs, worktree)) return false;
    const lexicalRel = relativeInside(worktree, lexicalAbs);
    if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) return false;
    if (isGitInternalsRel(lexicalRel)) return false;

    let probe = worktree;
    for (const part of lexicalRel.split('/')) {
      if (!part) continue;
      probe = joinCrossPlatform(probe, part);
      try {
        if (lstatSync(probe).isSymbolicLink()) return false;
      } catch {
        break;
      }
    }

    const realTarget = normalizePath(rawTarget, worktree);
    if (isSamePath(realTarget, worktree) || !isInside(realTarget, worktree)) return false;
    const realRel = relativeInside(worktree, realTarget);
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
    sensitiveFileRe: `${SENSITIVE_FILE_RE.source}/${SENSITIVE_FILE_RE.flags}`,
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
