/**
 * 定时自动化的时间计算（docs/20261203-定时自动化设计.md §3、§4）：纯函数，不依赖时钟。
 * - cron 只支持 5 段受限子集：数字、*、a-b、a,b、* /n、a-b/n；周几 0~7 或 mon~sun；不支持 L / W / # / ?
 * - 时区用 Intl 换算，不引依赖；夏令时：不存在的墙上时间跳过，重复的墙上时间只触发第一次
 */

export type Preset = 'hourly' | 'daily' | 'weekdays' | 'weekly';

export interface ScheduleSpec {
  readonly preset?: Preset | undefined;
  /** daily / weekdays / weekly 用，HH:MM */
  readonly at?: string | undefined;
  /** hourly 用，0~59 */
  readonly minute?: number | undefined;
  /** weekly 用 */
  readonly weekday?: Weekday | undefined;
  readonly cron?: string | undefined;
  /** IANA 时区；不填由调用方补上机器时区 */
  readonly timezone: string;
}

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleError';
  }
}

export interface CronFields {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /** 日、周两段都受限时按 cron 惯例取「或」 */
  readonly dayRestricted: boolean;
  readonly weekdayRestricted: boolean;
}

const FIELD_RANGES: ReadonlyArray<readonly [string, number, number]> = [
  ['分', 0, 59],
  ['时', 0, 23],
  ['日', 1, 31],
  ['月', 1, 12],
  ['周', 0, 7],
];

function parseField(raw: string, idx: number): { values: number[]; restricted: boolean } {
  const [label, lo, hi] = FIELD_RANGES[idx] as readonly [string, number, number];
  const out = new Set<number>();
  const num = (s: string): number => {
    const w = idx === 4 ? WEEKDAYS.indexOf(s.toLowerCase() as Weekday) : -1;
    if (w >= 0) return w;
    if (!/^\d{1,2}$/.test(s)) throw new ScheduleError(`cron 第 ${idx + 1} 段（${label}）「${raw}」无效`);
    const n = Number(s);
    if (n < lo || n > hi) throw new ScheduleError(`cron 第 ${idx + 1} 段（${label}）的 ${n} 超出 ${lo}~${hi}`);
    return n;
  };
  for (const part of raw.split(',')) {
    const m = /^(\*|[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) throw new ScheduleError(`cron 第 ${idx + 1} 段（${label}）「${raw}」无效（只支持数字、*、a-b、a,b、*/n）`);
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) throw new ScheduleError(`cron 第 ${idx + 1} 段（${label}）步长必须 ≥ 1`);
    let a: number;
    let b: number;
    if (m[1] === '*') [a, b] = [lo, idx === 4 ? 6 : hi];
    else if ((m[1] as string).includes('-')) {
      const [x, y] = (m[1] as string).split('-') as [string, string];
      [a, b] = [num(x), num(y)];
      if (a > b) throw new ScheduleError(`cron 第 ${idx + 1} 段（${label}）范围「${m[1]}」倒序`);
    } else {
      a = num(m[1] as string);
      b = m[2] === undefined ? a : idx === 4 ? 6 : hi;
    }
    for (let v = a; v <= b; v += step) out.add(idx === 4 && v === 7 ? 0 : v);
  }
  return { values: [...out].sort((x, y) => x - y), restricted: raw !== '*' };
}

export function parseCron(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new ScheduleError(`cron 必须是 5 段（分 时 日 月 周），收到 ${parts.length} 段`);
  const f = parts.map((p, i) => parseField(p, i));
  return {
    minutes: f[0]!.values,
    hours: f[1]!.values,
    days: new Set(f[2]!.values),
    months: new Set(f[3]!.values),
    weekdays: new Set(f[4]!.values),
    dayRestricted: f[2]!.restricted,
    weekdayRestricted: f[4]!.restricted,
  };
}

function parseAt(at: string | undefined): [number, number] {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at ?? '');
  if (!m) throw new ScheduleError(`时间「${at ?? ''}」必须是 HH:MM（24 小时制）`);
  return [Number(m[1]), Number(m[2])];
}

/** 预设展开为等价 cron；cron 原样返回 */
export function cronOf(s: ScheduleSpec): string {
  if (s.cron !== undefined && s.preset !== undefined) throw new ScheduleError('preset 与 cron 只能二选一');
  if (s.cron !== undefined) return s.cron;
  switch (s.preset) {
    case 'hourly': {
      const m = s.minute ?? 0;
      if (!Number.isInteger(m) || m < 0 || m > 59) throw new ScheduleError('hourly 的 minute 必须是 0~59');
      return `${m} * * * *`;
    }
    case 'daily': {
      const [h, m] = parseAt(s.at);
      return `${m} ${h} * * *`;
    }
    case 'weekdays': {
      const [h, m] = parseAt(s.at);
      return `${m} ${h} * * 1-5`;
    }
    case 'weekly': {
      const [h, m] = parseAt(s.at);
      if (!s.weekday) throw new ScheduleError('weekly 必须指定 weekday（mon~sun）');
      return `${m} ${h} * * ${WEEKDAYS.indexOf(s.weekday)}`;
    }
    default:
      throw new ScheduleError('必须指定 preset 或 cron');
  }
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false; // Intl 对未知时区抛 RangeError：这里就是校验本身
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    fmtCache.set(tz, f);
  }
  return f;
}

export interface WallTime {
  readonly y: number;
  readonly mo: number;
  readonly d: number;
  readonly h: number;
  readonly mi: number;
}

/** UTC 毫秒 → 目标时区的墙上时间 */
export function wallOf(ms: number, tz: string): WallTime {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { y: p.year as number, mo: p.month as number, d: p.day as number, h: (p.hour as number) % 24, mi: p.minute as number };
}

const asUtc = (w: WallTime) => Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
const sameWall = (a: WallTime, b: WallTime) => a.y === b.y && a.mo === b.mo && a.d === b.d && a.h === b.h && a.mi === b.mi;

/** 墙上时间 → UTC 毫秒；不存在（夏令时拨快）返回 null；重复（拨慢）取较早的那个 */
export function utcOfWall(w: WallTime, tz: string): number | null {
  const naive = asUtc(w);
  const offsetAt = (t: number) => asUtc(wallOf(t, tz)) - t;
  const candidates = [naive - offsetAt(naive - 12 * 3600_000), naive - offsetAt(naive + 12 * 3600_000)].filter((t) => sameWall(wallOf(t, tz), w));
  return candidates.length ? Math.min(...candidates) : null;
}

function dayMatches(c: CronFields, y: number, mo: number, d: number): boolean {
  if (!c.months.has(mo)) return false;
  const wd = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const dayOk = c.days.has(d);
  const wdOk = c.weekdays.has(wd);
  if (c.dayRestricted && c.weekdayRestricted) return dayOk || wdOk;
  if (c.dayRestricted) return dayOk;
  if (c.weekdayRestricted) return wdOk;
  return true;
}

/** 最多向后找 5 年（2 月 29 日这类每 4 年一次的也能找到） */
const MAX_DAYS = 366 * 5;

/**
 * (fromMs, toMs] 之间的触发点（UTC 毫秒，升序），最多 limit 个。
 * toMs 可以是 Infinity，靠 limit 截止。
 */
export function firesBetween(spec: ScheduleSpec, fromMs: number, toMs: number, limit = 1000): number[] {
  const c = parseCron(cronOf(spec));
  const out: number[] = [];
  const start = wallOf(fromMs, spec.timezone);
  let day = Date.UTC(start.y, start.mo - 1, start.d);
  for (let i = 0; i < MAX_DAYS && out.length < limit; i++, day += 86_400_000) {
    const dt = new Date(day);
    const y = dt.getUTCFullYear();
    const mo = dt.getUTCMonth() + 1;
    const d = dt.getUTCDate();
    if (!dayMatches(c, y, mo, d)) continue;
    for (const h of c.hours) {
      for (const mi of c.minutes) {
        const t = utcOfWall({ y, mo, d, h, mi }, spec.timezone);
        if (t === null || t <= fromMs) continue;
        if (t > toMs) return out;
        out.push(t);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

export const nextFireTimes = (spec: ScheduleSpec, fromMs: number, count: number): number[] => firesBetween(spec, fromMs, Infinity, count);

/** 一天内（含跨午夜）相邻触发的最小间隔（分钟），只看结构，不依赖当前时间 */
export function minIntervalMinutes(spec: ScheduleSpec): number {
  const c = parseCron(cronOf(spec));
  const times = c.hours.flatMap((h) => c.minutes.map((m) => h * 60 + m)).sort((a, b) => a - b);
  let min = Infinity;
  for (let i = 1; i < times.length; i++) min = Math.min(min, (times[i] as number) - (times[i - 1] as number));
  if (times.length) min = Math.min(min, (times[0] as number) + 1440 - (times[times.length - 1] as number));
  return min;
}

const pad = (n: number) => String(n).padStart(2, '0');
const dateOf = (w: WallTime) => `${w.y}-${pad(w.mo)}-${pad(w.d)}`;

/** 人话版的时间（列表与启用确认用） */
export function describeSchedule(spec: ScheduleSpec): string {
  const tz = `（${spec.timezone}）`;
  if (spec.cron !== undefined) return `cron：${spec.cron}${tz}`;
  switch (spec.preset) {
    case 'hourly':
      return `每小时第 ${spec.minute ?? 0} 分${tz}`;
    case 'daily':
      return `每天 ${spec.at}${tz}`;
    case 'weekdays':
      return `工作日（周一至周五）${spec.at}${tz}`;
    case 'weekly':
      return `每${WEEKDAY_CN[WEEKDAYS.indexOf(spec.weekday as Weekday)]} ${spec.at}${tz}`;
    default:
      return '未配置';
  }
}

export const TEMPLATE_VARS = ['date', 'weekday', 'since'] as const;

/** 提示词里用到的未知变量（配置检查报告用） */
export function unknownTemplateVars(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\{\{\s*([^}\s]+)\s*\}\}/g)) if (!(TEMPLATE_VARS as readonly string[]).includes(m[1] as string)) out.add(m[1] as string);
  return [...out];
}

/** 确定性替换模板变量；未知变量原样保留。sinceMs 为上次成功运行的触发点，没有则等于本次 */
export function renderTemplate(text: string, scheduledForMs: number, sinceMs: number | null, tz: string): string {
  const w = wallOf(scheduledForMs, tz);
  const vars: Record<string, string> = {
    date: dateOf(w),
    weekday: WEEKDAY_CN[new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay()] as string,
    since: dateOf(wallOf(sinceMs ?? scheduledForMs, tz)),
  };
  return text.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (all, k: string) => vars[k] ?? all);
}
