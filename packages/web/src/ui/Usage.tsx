import { useState } from 'react';

import { apiGet } from '../lib/api.ts';
import type { Overview, UsageGroupBy, UsageRange, UsageReport, UsageTotals } from '../lib/types.ts';
import { Loadable } from './common.tsx';
import { go, useCache, useQuery } from './hooks.tsx';
import { IconChart, IconClock, IconCpu, IconZap } from './Icons.tsx';

/** 1.2 万 / 356 */
export function fmtTokens(n: number): string {
  return n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : String(n);
}

/** 金额只来自工具自报（目前只有 Claude）；没有金额不估价 */
export function fmtCost(t: Pick<UsageTotals, 'turns' | 'costUsd' | 'costedTurns'>): string {
  if (t.costUsd === null) return t.turns ? '不提供金额' : '$0';
  const s = `$${t.costUsd.toFixed(2)}`;
  return t.costedTurns < t.turns ? `${s}（部分工具不提供金额）` : s;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} 分 ${s % 60} 秒` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

const RANGES: ReadonlyArray<[UsageRange, string]> = [
  ['today', '今天'],
  ['7d', '近 7 天'],
  ['30d', '近 30 天'],
  ['all', '全部'],
];
const GROUPS: ReadonlyArray<[UsageGroupBy, string]> = [
  ['adapter', '按工具'],
  ['employee', '按员工'],
  ['project', '按项目'],
  ['kind', '按角色'],
  ['day', '按日期'],
];
const KIND: Record<string, string> = { chief: '总控对话', manager: '主管统筹', employee: '员工执行', employee_chat: '员工咨询' };

/** 用量页（第 7 批）：数据全部来自 /api/usage，不做本地估算 */
export function UsageView(props: { overview: Overview }) {
  const [range, setRange] = useState<UsageRange>('today');
  const [groupBy, setGroupBy] = useState<UsageGroupBy>('adapter');
  const key = `usage:${range}:${groupBy}`;
  const cache = useCache();
  const data = useQuery<UsageReport>(key, () => apiGet<UsageReport>(`/api/usage?range=${range}&groupBy=${groupBy}`));
  const o = props.overview;
  const label = (k: string | null): string => {
    if (groupBy === 'employee') return k ? (o.employees.find((e) => e.id === k)?.name ?? `${k}（已不在花名册）`) : '—';
    if (groupBy === 'project') return k ? (o.projects.find((p) => p.id === k)?.name ?? k) : '总控对话（不属于项目）';
    if (groupBy === 'kind') return k ? (KIND[k] ?? k) : '—';
    if (groupBy === 'adapter') return k ?? '未知（历史回填）';
    return k ?? '—';
  };
  return (
    <div className="usage">
      <div className="page-header">
        <div>
          <h2><IconChart size={20} />用量</h2>
          <div className="page-sub">全链路 Token 消耗、工具自报成本与执行耗时台账（不做虚假估价）</div>
        </div>
      </div>
      <div className="usage-controls">
        <div className="seg" role="group" aria-label="时间范围">
          {RANGES.map(([r, l]) => (
            <button key={r} type="button" className={range === r ? 'active' : ''} aria-pressed={range === r} onClick={() => setRange(r)}>{l}</button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="分组">
          {GROUPS.map(([g, l]) => (
            <button key={g} type="button" className={groupBy === g ? 'active' : ''} aria-pressed={groupBy === g} onClick={() => setGroupBy(g)}>{l}</button>
          ))}
        </div>
      </div>
      <Loadable entry={data} label="用量" retry={() => cache.invalidate(key)} empty={(d) => d.totals.turns === 0} emptyText="这个时间范围内还没有 Agent 轮次">
        {(d) => {
          const maxTok = Math.max(1, ...d.groups.map((g) => g.inputTokens + g.outputTokens));
          return (
            <>
              <div className="kpi-grid">
                <div className="kpi-card accent">
                  <span className="kpi-label"><IconZap size={13} />执行轮次</span>
                  <span className="kpi-value">{d.totals.turns}</span>
                  <span className="kpi-note">全部 Agent 有效轮次</span>
                </div>
                <div className="kpi-card">
                  <span className="kpi-label"><IconCpu size={13} />总 Token</span>
                  <span className="kpi-value">{fmtTokens(d.totals.inputTokens + d.totals.outputTokens)}</span>
                  <span className="kpi-note">输入 {fmtTokens(d.totals.inputTokens)} · 输出 {fmtTokens(d.totals.outputTokens)}</span>
                </div>
                <div className="kpi-card">
                  <span className="kpi-label"><IconChart size={13} />累计费用</span>
                  <span className="kpi-value">
                    {d.totals.costUsd === null ? (d.totals.turns ? '不提供金额' : '$0') : `$${d.totals.costUsd.toFixed(2)}`}
                  </span>
                  <span className="kpi-note">
                    {d.totals.costUsd !== null && d.totals.costedTurns < d.totals.turns ? '仅统计工具自报（部分工具不提供金额）' : '仅统计工具自报金额'}
                  </span>
                </div>
                <div className="kpi-card">
                  <span className="kpi-label"><IconClock size={13} />累计耗时</span>
                  <span className="kpi-value">{fmtDuration(d.totals.durationMs)}</span>
                  <span className="kpi-note">按本机时区汇总</span>
                </div>
              </div>
              <div className="small muted" style={{ marginBottom: 10 }} data-testid="usage-totals">
                合计 {d.totals.turns} 个轮次 · 输入 {fmtTokens(d.totals.inputTokens)} / 输出 {fmtTokens(d.totals.outputTokens)} Token · {fmtCost(d.totals)} · 耗时 {fmtDuration(d.totals.durationMs)}
              </div>
              <table className="table" data-testid="usage-table">
                <thead>
                  <tr>
                    <th>{GROUPS.find(([g]) => g === groupBy)?.[1].replace('按', '')}</th>
                    <th>轮次</th>
                    <th>输入 Token</th>
                    <th>输出 Token</th>
                    <th>占比</th>
                    <th>金额</th>
                    <th>耗时</th>
                  </tr>
                </thead>
                <tbody>
                  {d.groups.map((g) => {
                    const share = Math.max(3, Math.round(((g.inputTokens + g.outputTokens) / maxTok) * 100));
                    return (
                      <tr key={g.key ?? '(null)'}>
                        <td>
                          {groupBy === 'project' && g.key && o.projects.some((p) => p.id === g.key) ? (
                            <button type="button" className="link" onClick={() => go({ view: 'project', id: g.key })}>{label(g.key)}</button>
                          ) : (
                            label(g.key)
                          )}
                        </td>
                        <td>{g.turns}</td>
                        <td>{fmtTokens(g.inputTokens)}</td>
                        <td>{fmtTokens(g.outputTokens)}</td>
                        <td>
                          <div className="share-bar-cell">
                            <div className="share-bar-track">
                              <div className="share-bar-fill" style={{ width: `${share}%` }} />
                            </div>
                          </div>
                        </td>
                        <td>{fmtCost(g)}</td>
                        <td>{fmtDuration(g.durationMs)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <p className="muted small">
                时间按 Daemon 所在电脑的时区计算。金额只有 Claude 自报，Codex、agy 只记 Token，不估价。耗时为空的是升级前的历史记录（从旧事件回填）或 Daemon 异常退出时中断的轮次。
              </p>
            </>
          );
        }}
      </Loadable>
    </div>
  );
}
