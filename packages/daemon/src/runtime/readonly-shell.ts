/**
 * 主管 / 总控轮次的只读命令判定（RFC §3.4 判定 25）。
 *
 * Codex（以及 agy）没有独立的读文件工具，只能用 shell 读仓库。主管轮次仍然物理只读，这里只放行
 * 一份严格白名单里的只读命令，并且命令里出现的每个路径参数都必须通过风控的 Read 判定（仓库内、非敏感文件）。
 * 规则偏保守：解析不了、带重定向 / 命令替换 / 变量展开 / 后台执行的，一律拒绝。
 * 这是意图层判定，写入与读取受保护目录的硬隔离仍由 OS 沙箱承担（主管进程整体只读）。
 */
import path from 'node:path';

import type { RiskContext, RiskPolicyEngine } from '@minkgo/core';

const SIMPLE = new Set([
  'cd',
  'pwd',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'nl',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'tree',
  'file',
  'stat',
  'du',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'basename',
  'dirname',
  'realpath',
  'echo',
  'printf',
  'true',
  'test',
  'jq',
  'find',
  'sed',
  'git',
]);

const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'ls-files', 'ls-tree', 'rev-parse', 'blame', 'grep', 'shortlog', 'describe', 'branch', 'tag']);
const FIND_BAD = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);

/** 按 POSIX 规则切单词（支持单双引号与反斜杠）；引号不配对返回 null */
function splitWords(seg: string): string[] | null {
  const words: string[] = [];
  let cur = '';
  let has = false;
  let i = 0;
  while (i < seg.length) {
    const c = seg[i] as string;
    if (/\s/.test(c)) {
      if (has) words.push(cur);
      cur = '';
      has = false;
      i++;
    } else if (c === "'") {
      const end = seg.indexOf("'", i + 1);
      if (end < 0) return null;
      cur += seg.slice(i + 1, end);
      has = true;
      i = end + 1;
    } else if (c === '"') {
      const end = seg.indexOf('"', i + 1);
      if (end < 0) return null;
      cur += seg.slice(i + 1, end);
      has = true;
      i = end + 1;
    } else if (c === '\\' && i + 1 < seg.length) {
      cur += seg[i + 1];
      has = true;
      i += 2;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  if (has) words.push(cur);
  return words;
}

/** 切成命令段：`&&`、`||`、`;`、`|`、换行；引号内的分隔符不切（先按引号扫描） */
function splitSegments(command: string): string[] | null {
  const segs: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segs.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (c === ';' || c === '|' || c === '\n') {
      segs.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  if (quote) return null;
  segs.push(cur);
  return segs.map((s) => s.trim()).filter(Boolean);
}

const HARMLESS_REDIRECT = /(?<=\s)(?:[12]?>\s*\/dev\/null|2>&1)(?=\s|$|;|\||&&)/g;

export interface ReadOnlyShellVerdict {
  readonly allow: boolean;
  readonly reason: string;
}

const deny = (reason: string): ReadOnlyShellVerdict => ({ allow: false, reason: `主管轮次只读：${reason}` });

/** 每段命令的专项检查；返回 null 表示通过，否则返回拒绝原因。paths 收集需要按 Read 判定的路径参数 */
function checkSegment(words: string[], paths: string[]): string | null {
  const [prog, ...args] = words as [string, ...string[]];
  if (!SIMPLE.has(prog)) return `不在只读命令白名单中：${prog}`;
  let operands = args.filter((a) => !a.startsWith('-'));
  switch (prog) {
    case 'git': {
      const sub = args[0];
      if (!sub || sub.startsWith('-')) return 'git 只允许直接跟只读子命令（不允许 -c / -C 等全局参数）';
      if (!GIT_READ.has(sub)) return `git ${sub} 不是只读子命令`;
      const rest = args.slice(1);
      if ((sub === 'branch' || sub === 'tag') && rest.some((a) => !/^-(a|r|v|vv|l|-list|-all|-remotes|-show-current)$/.test(a))) return `git ${sub} 只允许列出`;
      if (rest.some((a) => /^--(output|ext-diff|textconv|exec)/.test(a))) return 'git 参数可能写文件或执行外部程序';
      // `HEAD:README.md`、`HEAD~1` 这类修订号不是路径
      operands = rest.filter((a) => !a.startsWith('-') && !/^[\w./~^-]*[:~^@]/.test(a) && a !== '--');
      break;
    }
    case 'find':
      if (args.some((a) => FIND_BAD.has(a))) return 'find 带执行 / 删除 / 写文件参数';
      // find 的 -name / -path 等的值不是路径
      operands = args.filter((a, i) => !a.startsWith('-') && !(args[i - 1] ?? '').startsWith('-'));
      break;
    case 'sed': {
      if (!args.includes('-n') || args.some((a) => a === '-i' || a.startsWith('--in-place') || /^-[a-zA-Z]*i/.test(a))) return 'sed 只允许 -n 打印';
      const script = operands[0] ?? '';
      if (!/^(\d+|\$)?(,(\d+|\$))?p$/.test(script)) return 'sed 只允许形如 1,200p 的打印脚本';
      operands = operands.slice(1);
      break;
    }
    case 'rg':
      if (args.some((a) => a.startsWith('--pre'))) return 'rg --pre 会执行外部程序';
      break;
    case 'sort':
      if (args.some((a) => a === '-o' || a.startsWith('--output'))) return 'sort -o 会写文件';
      break;
    case 'grep':
    case 'egrep':
    case 'fgrep':
    case 'jq':
    case 'tr':
    case 'echo':
    case 'printf':
    case 'test':
      // 第一个操作数是模式 / 过滤器 / 文本，不是路径；echo / printf / test / tr 的参数都不当路径
      operands = ['echo', 'printf', 'test', 'tr'].includes(prog) ? [] : operands.slice(1);
      break;
    default:
      break;
  }
  if (prog === 'rg') operands = args.includes('--files') ? operands : operands.slice(1);
  paths.push(...operands);
  return null;
}

/**
 * 只读命令判定：白名单 + 路径参数逐个按 Read 交风控 + 整条命令按 Bash 交风控，全部 ALLOW 才放行。
 * `cd` 会改变后续相对路径的基准，因此按顺序跟踪当前目录。
 */
export function readOnlyShellVerdict(risk: RiskPolicyEngine, rawCommand: string, ctx: RiskContext): ReadOnlyShellVerdict {
  // 只丢弃输出的重定向不写任何文件，先去掉：`2>/dev/null`、`>/dev/null`、`1>/dev/null`、`2>&1`（其余重定向一律拒绝）
  const command = rawCommand.replace(HARMLESS_REDIRECT, ' ');
  if (/[<>`$&]/.test(command.replaceAll('&&', ''))) return deny('命令含重定向、命令替换、变量展开或后台执行');
  const segs = splitSegments(command);
  if (!segs) return deny('引号不配对，无法解析');
  let cwd = ctx.worktreeRoot;
  for (const seg of segs) {
    const words = splitWords(seg);
    if (!words?.length) return deny('无法解析命令');
    if (words[0]?.includes('/')) return deny('不允许用路径调用程序');
    const paths: string[] = [];
    const why = checkSegment(words, paths);
    if (why) return deny(why);
    if (words[0] === 'cd' && paths.length !== 1) return deny('cd 必须且只能带一个目录参数');
    for (const p of paths) {
      if (p.startsWith('~')) return deny(`路径 ${p} 在仓库之外`);
      const abs = path.resolve(cwd, p);
      // 通配符本身不是路径，按其所在目录判定
      const target = /[*?[]/.test(abs) ? path.dirname(abs.slice(0, abs.search(/[*?[]/) + 1)) : abs;
      const v = risk.evaluate({ kind: 'file', tool: 'Read', path: target }, ctx);
      if (v.decision !== 'ALLOW') return deny(`读取 ${p} 未通过风控：${v.reason}`);
    }
    if (words[0] === 'cd') cwd = path.resolve(cwd, paths[0] ?? ctx.worktreeRoot);
  }
  const v = risk.evaluate({ kind: 'bash', command }, ctx);
  if (v.decision !== 'ALLOW') return deny(`命令未通过风控：${v.reason}`);
  return { allow: true, reason: '仓库内只读命令' };
}
