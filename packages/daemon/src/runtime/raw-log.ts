/**
 * 原始事件日志（第 7 批，RFC §5「原始事件流日志」）：每个 Agent 轮次一个 JSONL 文件，
 * 记录 XKeel 与 CLI 之间收发的原始帧，用于排错与回放（不用重跑、不再花额度）。
 *
 * 位置：<运行态目录>/runs/<YYYYMMDD>/<turnId>.jsonl（目录 0700、文件 0600）。运行态目录在 Agent OS 沙箱的禁读名单里，员工读不到。
 * 每行：{ ts, dir: 'in' | 'out' | 'stderr', line }；dir 以 XKeel 为视角：out = 发给 CLI，in = CLI 输出。
 *
 * 脱敏是硬要求（AGENTS §3.4-4）：原始帧里有 MCP Bearer（agy session/new 的 headers、Codex thread/start 的 http_headers）。
 * 写盘前两道处理：① JSON 行按字段名把凭据类字段的值整体替换；② 再按值兜底，把本轮签发的 Bearer 原文和任何 `Bearer xxx` 替换掉。
 */
import { closeSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';

export type RawDirection = 'in' | 'out' | 'stderr';

export interface RawLogWriter {
  readonly file: string;
  write(dir: RawDirection, line: string): void;
  close(): void;
}

export interface RawLogOptions {
  /** 运行态目录；日志写在其下的 runs/ */
  readonly dataDir: string;
  /** XKEEL_RAW_LOG=off 时为 false */
  readonly enabled?: boolean;
  /** 保留天数（XKEEL_RAW_LOG_DAYS），默认 14 */
  readonly retentionDays?: number;
  readonly maxLineChars?: number;
  readonly maxFileBytes?: number;
}

export const REDACTED = '[已脱敏]';
const SECRET_KEY = /^(authorization|proxy-authorization|bearer|token|access_token|refresh_token|id_token|api_key|apikey|x-api-key|password|secret|cookie|set-cookie|http_headers|headers|env)$/i;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
/** 常见密钥值级兜底正则（捕获夹在普通文本/命令/JSON 字符串中的凭据） */
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\\n|[\s\S])*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
];
const DAY_DIR = /^\d{8}$/;

function redactValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = SECRET_KEY.test(k) ? REDACTED : redactValue(x);
    return out;
  }
  return v;
}

/** 脱敏一行原始帧（导出供测试） */
export function redactLine(line: string, secrets: readonly string[]): string {
  let out = line;
  const t = line.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      out = JSON.stringify(redactValue(JSON.parse(line)));
    } catch {
      // 不是完整 JSON：只做按值兜底
    }
  }
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join(REDACTED);
  out = out.replace(BEARER_RE, `$1${REDACTED}`);
  for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, REDACTED);
  return out;
}

const dayOf = (d: Date): string => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

export class RawLog {
  readonly root: string;
  readonly enabled: boolean;
  readonly retentionDays: number;
  private readonly maxLineChars: number;
  private readonly maxFileBytes: number;

  constructor(opts: RawLogOptions) {
    this.root = path.join(opts.dataDir, 'runs');
    this.enabled = opts.enabled ?? true;
    this.retentionDays = opts.retentionDays ?? 14;
    this.maxLineChars = opts.maxLineChars ?? 64 * 1024;
    this.maxFileBytes = opts.maxFileBytes ?? 20 * 1024 * 1024;
  }

  /**
   * 从环境变量构造：
   * - `XKEEL_RAW_LOG=off` 强制关闭，`on` 显式开启；
   * - 未设置 `XKEEL_RAW_LOG` 时，按 M1.5 P0 默认关闭（仅 `XKEEL_AUDIT_LEVEL=full` 时开启）；
   * - `XKEEL_RAW_LOG_DAYS` 保留天数（正整数，默认 14）。
   */
  static fromEnv(dataDir: string, env: NodeJS.ProcessEnv = process.env): RawLog {
    const days = env.XKEEL_RAW_LOG_DAYS;
    const n = days === undefined || days === '' ? 14 : Number(days);
    if (!Number.isInteger(n) || n <= 0) throw new Error('环境变量 XKEEL_RAW_LOG_DAYS 必须是正整数');
    const flag = env.XKEEL_RAW_LOG?.trim();
    if (flag !== undefined && flag !== '' && flag !== 'on' && flag !== 'off') {
      throw new Error(`环境变量 XKEEL_RAW_LOG 仅支持 on | off，当前值：${JSON.stringify(env.XKEEL_RAW_LOG)}`);
    }
    const enabled = flag === 'off' ? false : flag === 'on' ? true : env.XKEEL_AUDIT_LEVEL?.trim() === 'full';
    return new RawLog({ dataDir, enabled, retentionDays: n });
  }

  /** 某个轮次日志文件的路径（未开启或 turnId 不合法时为 null）；文件按开始日期归档 */
  pathFor(turnId: string, now = new Date()): string | null {
    if (!this.enabled || !/^[\w-]{1,128}$/.test(turnId)) return null;
    return path.join(this.root, dayOf(now), `${turnId}.jsonl`);
  }

  /** 打开一个轮次的日志；secrets 为本轮签发的凭据原文（按值兜底脱敏） */
  open(turnId: string, secrets: readonly string[] = []): RawLogWriter | null {
    const file = this.pathFor(turnId);
    if (!file) return null;
    let fd: number | null;
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fd = openSync(file, 'a', 0o600);
    } catch (e) {
      // 日志是排错辅助：打不开不影响轮次本身，但要留痕
      console.error('[xkeel] 原始事件日志无法打开：', e);
      return null;
    }
    let bytes = 0;
    const { maxLineChars, maxFileBytes } = this;
    const put = (obj: unknown): void => {
      if (fd === null) return;
      const s = `${JSON.stringify(obj)}\n`;
      writeSync(fd, s);
      bytes += Buffer.byteLength(s);
    };
    return {
      file,
      write(dir, raw) {
        if (fd === null) return;
        if (bytes >= maxFileBytes) return;
        let line = redactLine(raw, secrets);
        if (line.length > maxLineChars) line = `${line.slice(0, maxLineChars)}…[已截断，原长 ${line.length} 字符]`;
        put({ ts: new Date().toISOString(), dir, line });
        if (bytes >= maxFileBytes) put({ ts: new Date().toISOString(), dir: 'note', line: `日志达到上限 ${maxFileBytes} 字节，之后的帧不再记录` });
      },
      close() {
        if (fd === null) return;
        closeSync(fd);
        fd = null;
      },
    };
  }

  /** 删除超过保留天数的日期目录；返回删除的目录数 */
  cleanup(now = new Date(), retentionDays = this.retentionDays): number {
    let entries: string[];
    try {
      entries = readdirSync(this.root);
    } catch {
      return 0;
    }
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (retentionDays - 1));
    const keepFrom = dayOf(cutoff);
    let removed = 0;
    for (const name of entries) {
      if (!DAY_DIR.test(name) || name >= keepFrom) continue;
      rmSync(path.join(this.root, name), { recursive: true, force: true });
      removed++;
    }
    return removed;
  }
}
