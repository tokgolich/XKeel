/**
 * 定时自动化的时间计算（docs/20261203-定时自动化设计.md §3、§4）：cron 子集、预设、时区与夏令时、最小间隔、模板变量。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  cronOf,
  describeSchedule,
  firesBetween,
  minIntervalMinutes,
  nextFireTimes,
  parseCron,
  renderTemplate,
  ScheduleError,
  unknownTemplateVars,
  utcOfWall,
  type ScheduleSpec,
} from '../src/runtime/automation-schedule.ts';

const iso = (ts: readonly number[]) => ts.map((t) => new Date(t).toISOString());
const at = (s: string) => Date.parse(s);

describe('parseCron', () => {
  it('合法写法', () => {
    const cases: Array<[string, Partial<Record<'minutes' | 'hours', number[]>> & { weekdays?: number[]; days?: number[] }]> = [
      ['0 9 * * 1-5', { minutes: [0], hours: [9], weekdays: [1, 2, 3, 4, 5] }],
      ['15,45 */6 * * *', { minutes: [15, 45], hours: [0, 6, 12, 18] }],
      ['0 8-18/5 * * *', { hours: [8, 13, 18] }],
      ['0 9 * * mon,FRI', { weekdays: [1, 5] }],
      ['0 9 * * 7', { weekdays: [0] }],
      ['0 9 * * 5/1', { weekdays: [5, 6] }],
      ['0 0 1,15 * *', { days: [1, 15] }],
    ];
    for (const [expr, want] of cases) {
      const c = parseCron(expr);
      if (want.minutes) assert.deepEqual(c.minutes, want.minutes, expr);
      if (want.hours) assert.deepEqual(c.hours, want.hours, expr);
      if (want.weekdays) assert.deepEqual([...c.weekdays].sort(), want.weekdays, expr);
      if (want.days) assert.deepEqual([...c.days].sort((a, b) => a - b), want.days, expr);
    }
  });

  it('非法写法：段数、越界、倒序、不支持的语法、步长 0', () => {
    for (const expr of ['0 9 * *', '0 9 * * * *', '60 9 * * *', '0 24 * * *', '0 9 0 * *', '0 9 * 13 *', '0 9 * * 8', '0 18-9 * * *', '0 9 L * *', '0 9 ? * *', '0 9 * * 1#2', '*/0 * * * *', 'a 9 * * *', '0 9 * * xyz']) {
      assert.throws(() => parseCron(expr), ScheduleError, expr);
    }
  });
});

describe('预设', () => {
  it('展开为等价 cron；参数缺失时报错', () => {
    const tz = 'UTC';
    assert.equal(cronOf({ preset: 'hourly', minute: 5, timezone: tz }), '5 * * * *');
    assert.equal(cronOf({ preset: 'daily', at: '07:30', timezone: tz }), '30 7 * * *');
    assert.equal(cronOf({ preset: 'weekdays', at: '09:00', timezone: tz }), '0 9 * * 1-5');
    assert.equal(cronOf({ preset: 'weekly', at: '10:00', weekday: 'mon', timezone: tz }), '0 10 * * 1');
    assert.throws(() => cronOf({ preset: 'daily', at: '9:00', timezone: tz }), /HH:MM/);
    assert.throws(() => cronOf({ preset: 'daily', at: '24:00', timezone: tz }), /HH:MM/);
    assert.throws(() => cronOf({ preset: 'weekly', at: '10:00', timezone: tz }), /weekday/);
    assert.throws(() => cronOf({ preset: 'daily', at: '09:00', cron: '0 9 * * *', timezone: tz }), /二选一/);
    assert.throws(() => cronOf({ timezone: tz }), /preset 或 cron/);
  });

  it('人话描述', () => {
    assert.equal(describeSchedule({ preset: 'weekdays', at: '09:00', timezone: 'Asia/Shanghai' }), '工作日（周一至周五）09:00（Asia/Shanghai）');
    assert.equal(describeSchedule({ preset: 'weekly', at: '10:00', weekday: 'mon', timezone: 'UTC' }), '每周一 10:00（UTC）');
    assert.equal(describeSchedule({ cron: '0 9 1 * *', timezone: 'UTC' }), 'cron：0 9 1 * *（UTC）');
  });
});

describe('nextFireTimes / firesBetween', () => {
  it('上海时区工作日 9 点：跳过周末', () => {
    // 2026-12-04 是周五，上海 10:00
    assert.deepEqual(iso(nextFireTimes({ preset: 'weekdays', at: '09:00', timezone: 'Asia/Shanghai' }, at('2026-12-04T02:00:00Z'), 2)), ['2026-12-07T01:00:00.000Z', '2026-12-08T01:00:00.000Z']);
    // 恰好在触发点上：不含起点
    assert.deepEqual(iso(nextFireTimes({ preset: 'daily', at: '09:00', timezone: 'Asia/Shanghai' }, at('2026-12-04T01:00:00Z'), 1)), ['2026-12-05T01:00:00.000Z']);
  });

  it('纽约夏令时：拨快那天不存在的 02:30 跳过；拨慢那天重复的 01:30 只触发一次（较早那个）', () => {
    const ny = 'America/New_York';
    assert.deepEqual(iso(nextFireTimes({ cron: '30 2 * * *', timezone: ny }, at('2027-03-13T12:00:00Z'), 2)), ['2027-03-15T06:30:00.000Z', '2027-03-16T06:30:00.000Z']);
    assert.deepEqual(iso(nextFireTimes({ cron: '30 1 * * *', timezone: ny }, at('2027-11-06T12:00:00Z'), 2)), ['2027-11-07T05:30:00.000Z', '2027-11-08T06:30:00.000Z']);
    assert.equal(utcOfWall({ y: 2027, mo: 3, d: 14, h: 2, mi: 30 }, ny), null);
  });

  it('月末 31 日只在大月触发；2 月 29 日要等到闰年', () => {
    assert.deepEqual(iso(nextFireTimes({ cron: '0 0 31 * *', timezone: 'UTC' }, at('2027-01-31T12:00:00Z'), 2)), ['2027-03-31T00:00:00.000Z', '2027-05-31T00:00:00.000Z']);
    assert.deepEqual(iso(nextFireTimes({ cron: '0 9 29 2 *', timezone: 'Asia/Shanghai' }, at('2027-01-01T00:00:00Z'), 1)), ['2028-02-29T01:00:00.000Z']);
  });

  it('日与周都受限时取「或」（cron 惯例）', () => {
    // 每月 1 日或每周一：2027-02-01 是周一，之后是 02-08、02-15、…、03-01
    const r = iso(nextFireTimes({ cron: '0 0 1 * 1', timezone: 'UTC' }, at('2027-01-30T00:00:00Z'), 3));
    assert.deepEqual(r, ['2027-02-01T00:00:00.000Z', '2027-02-08T00:00:00.000Z', '2027-02-15T00:00:00.000Z']);
  });

  it('firesBetween 是左开右闭区间', () => {
    const s: ScheduleSpec = { preset: 'hourly', minute: 0, timezone: 'UTC' };
    assert.deepEqual(iso(firesBetween(s, at('2027-01-01T00:00:00Z'), at('2027-01-01T03:00:00Z'))), ['2027-01-01T01:00:00.000Z', '2027-01-01T02:00:00.000Z', '2027-01-01T03:00:00.000Z']);
  });
});

describe('最小间隔', () => {
  it('只看结构：一天内相邻与跨午夜', () => {
    assert.equal(minIntervalMinutes({ preset: 'hourly', timezone: 'UTC' }), 60);
    assert.equal(minIntervalMinutes({ cron: '*/30 * * * *', timezone: 'UTC' }), 30);
    assert.equal(minIntervalMinutes({ cron: '0 9,10 * * *', timezone: 'UTC' }), 60);
    assert.equal(minIntervalMinutes({ cron: '50 23 * * *', timezone: 'UTC' }), 1440);
    assert.equal(minIntervalMinutes({ cron: '0 0,23 * * *', timezone: 'UTC' }), 60);
    assert.equal(minIntervalMinutes({ cron: '* * * * *', timezone: 'UTC' }), 1);
  });
});

describe('模板变量', () => {
  it('确定性替换 date / weekday / since；未知变量原样保留并能被找出', () => {
    const t = at('2026-12-07T01:00:00Z'); // 上海周一 09:00
    const since = at('2026-12-04T01:00:00Z');
    assert.equal(renderTemplate('日报 {{date}}（{{ weekday }}），自 {{since}} 起，{{who}}', t, since, 'Asia/Shanghai'), '日报 2026-12-07（周一），自 2026-12-04 起，{{who}}');
    assert.equal(renderTemplate('{{since}}', t, null, 'Asia/Shanghai'), '2026-12-07', '第一次运行 since = 当天');
    // 时区决定日期：UTC 16:30 是上海次日
    assert.equal(renderTemplate('{{date}}', at('2026-12-06T16:30:00Z'), null, 'Asia/Shanghai'), '2026-12-07');
    assert.deepEqual(unknownTemplateVars('{{date}} {{who}} {{ x }} {{who}}'), ['who', 'x']);
  });
});
