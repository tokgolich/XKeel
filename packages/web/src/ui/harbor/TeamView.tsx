/**
 * Harbor 团队总览页（T019 / AC-7）：
 * 展示团队全员真实卡片（头像首字/色相、岗位、引擎与模型、在线/忙碌/离线状态、进行中任务与待办数、
 * 快捷进入「对话」与「员工档案」），顶栏提供「招募新员工」（拉起 HireEmployeeModal 14 预设）与「工具与模型」入口。
 */
import '../../styles/harbor-chat-settings.css';

import { useContext, useMemo, useState } from 'react';

import { adapterLabel, isMcpAdapter } from '../../lib/adapters.ts';
import type { Overview, OverviewEmployee } from '../../lib/types.ts';
import { CanWrite, fmtTime } from '../common.tsx';
import { CoordinatorCard } from './Coordinator.tsx';
import { HireEmployeeModal } from '../HireEmployeeModal.tsx';
import { go } from '../hooks.tsx';
import {
  avatarTone,
  IconBlocks,
  IconMessage,
  IconPlug,
  IconPlus,
  IconSearch,
  IconUsers,
} from '../Icons.tsx';

export interface TeamViewProps {
  readonly overview: Overview;
}

type StatusFilter = 'all' | 'idle' | 'busy' | 'offline';

function statusMeta(emp: OverviewEmployee): { readonly label: string; readonly tone: 'green' | 'gold' | 'hot'; readonly dot: string } {
  if (emp.status === 'offline') return { label: '离线', tone: 'hot', dot: 'is-offline' };
  if (emp.status === 'busy' || emp.chatBusy) return { label: '忙碌', tone: 'gold', dot: 'is-busy' };
  return { label: '在线', tone: 'green', dot: '' };
}

export function TeamView(props: TeamViewProps) {
  const { overview: o } = props;
  const canWrite = useContext(CanWrite);
  const [hireOpen, setHireOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [query, setQuery] = useState('');

  const chiefId = o.chief?.id ?? null;

  const sortedEmployees = useMemo(() => {
    return [...o.employees].sort((a, b) => {
      if (a.id === chiefId) return -1;
      if (b.id === chiefId) return 1;
      if (b.attentionCount !== a.attentionCount) return b.attentionCount - a.attentionCount;
      if (b.activeTasks !== a.activeTasks) return b.activeTasks - a.activeTasks;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
  }, [o.employees, chiefId]);

  const counts = useMemo(() => {
    let busy = 0;
    let offline = 0;
    let attention = 0;
    for (const e of sortedEmployees) {
      if (e.status === 'offline') offline++;
      else if (e.status === 'busy' || e.chatBusy) busy++;
      attention += e.attentionCount;
    }
    return {
      total: sortedEmployees.length,
      busy,
      idle: Math.max(0, sortedEmployees.length - busy - offline),
      offline,
      attention,
    };
  }, [sortedEmployees]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortedEmployees.filter((e) => {
      if (statusFilter === 'offline' && e.status !== 'offline') return false;
      if (statusFilter === 'busy' && !(e.status === 'busy' || e.chatBusy)) return false;
      if (statusFilter === 'idle' && (e.status === 'offline' || e.status === 'busy' || e.chatBusy)) return false;
      if (!q) return true;
      const hay = `${e.name} ${e.id} ${e.roleName} ${e.adapter} ${adapterLabel(e.adapter)} ${e.model ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [sortedEmployees, statusFilter, query]);

  return (
    <div className="hb-team-view" data-testid="harbor-team-view">
      <div className="hb-title hb-spread">
        <div>
          <h1>团队</h1>
          <p>
            共 {counts.total} 个 Bot · {counts.busy} 位工作中 · {counts.idle} 位在线待命
            {counts.offline > 0 ? ` · ${counts.offline} 位引擎离线` : ''}
            {counts.attention > 0 ? ` · ${counts.attention} 项待你处理` : ''}
          </p>
        </div>
        <div className="hb-wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="hb-btn hb-btn-outline"
            data-testid="team-tools-btn"
            onClick={() => go({ view: 'tools' })}
          >
            <IconBlocks size={15} />
            工具与模型
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="team-hire-btn"
            disabled={!canWrite}
            title={canWrite ? '从 14 套内置岗位身份模板或自定义配置添加 Bot' : '只读访问或离线状态已锁定写操作'}
            onClick={() => setHireOpen(true)}
          >
            <IconPlus size={15} />
            添加 Bot
          </button>
        </div>
      </div>

      <CoordinatorCard overview={o} />

      <div className="hb-toolbar hb-spread">
        <div className="hb-tabs" role="tablist" aria-label="Bot 状态筛选">
          {(
            [
              ['all', `全部 (${counts.total})`],
              ['busy', `忙碌 (${counts.busy})`],
              ['idle', `在线 (${counts.idle})`],
              ['offline', `离线 (${counts.offline})`],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={statusFilter === k}
              className={`hb-btn ${statusFilter === k ? 'is-chosen' : ''}`}
              onClick={() => setStatusFilter(k)}
            >
              {label}
            </button>
          ))}
        </div>

        <label className="hb-search-field">
          <IconSearch size={14} className="hb-dim" />
          <input
            type="search"
            aria-label="搜索 Bot"
            placeholder="搜索姓名、岗位或引擎…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>

      {filtered.length === 0 ? (
        <div className="hb-card hb-empty">
          <IconUsers size={28} />
          <h3>{sortedEmployees.length === 0 ? '还没有 Bot' : '没有匹配的 Bot'}</h3>
          <p>{sortedEmployees.length === 0 ? '点击右上角「添加 Bot」，从内置 14 套岗位模板或自定义配置添加团队成员。' : '可以清空关键词或切换状态筛选查看全部成员。'}</p>
        </div>
      ) : (
        <div className="hb-team-grid">
          {filtered.map((emp) => {
            const isChief = emp.id === chiefId;
            const st = statusMeta(emp);
            const mcp = isMcpAdapter(emp.adapter);
            return (
              <article key={emp.id} className="hb-card hb-team-card" data-testid={`team-card-${emp.id}`}>
                <div className="hb-team-card-head">
                  <span className={`hb-av hb-av-lg ${avatarTone(emp.id, isChief)}`} aria-hidden="true">
                    {emp.name.slice(0, 1)}
                    <span className={`hb-presence ${st.dot}`} />
                  </span>
                  <div className="hb-fill">
                    <div className="hb-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <strong className="hb-team-name">{emp.name}</strong>
                      {isChief ? <span className="hb-badge tone-green">协调 Agent</span> : <span className="hb-badge tone-dim">{emp.roleName}</span>}
                      {mcp ? (
                        <span className="hb-badge tone-cold">
                          <IconPlug size={11} />
                          MCP
                        </span>
                      ) : null}
                    </div>
                    <div className="hb-fine hb-clip" title={`${adapterLabel(emp.adapter)}${emp.model ? ` · ${emp.model}` : ''}`}>
                      {adapterLabel(emp.adapter)}
                      {emp.model ? ` · ${emp.model}` : ' · 默认模型'}
                    </div>
                  </div>
                  <span className={`hb-pill tone-${st.tone}`}>{st.label}</span>
                </div>

                <div className="hb-team-metrics hb-tabular">
                  <div className="hb-team-metric">
                    <span className="hb-fine">进行中任务</span>
                    <strong>{emp.activeTasks}</strong>
                  </div>
                  <div className="hb-team-metric">
                    <span className="hb-fine">待你处理</span>
                    <strong className={emp.attentionCount > 0 ? 'hb-tone-hot' : undefined}>{emp.attentionCount}</strong>
                  </div>
                </div>

                <div className="hb-team-preview">
                  {emp.lastPreview ? (
                    <>
                      <div className="hb-fine hb-clamp-2">{emp.lastPreview}</div>
                      {emp.lastActivityAt ? <span className="hb-team-time hb-tabular">{fmtTime(emp.lastActivityAt)}</span> : null}
                    </>
                  ) : (
                    <div className="hb-fine">暂无最近动态</div>
                  )}
                </div>

                <div className="hb-team-actions">
                  <button
                    type="button"
                    className="hb-btn hb-btn-primary hb-fill"
                    data-testid={`team-chat-${emp.id}`}
                    onClick={() => go(isChief ? { view: 'chat' } : { view: 'bot', id: emp.id })}
                  >
                    <IconMessage size={14} />
                    对话
                  </button>
                  <button
                    type="button"
                    className="hb-btn hb-btn-outline hb-fill"
                    data-testid={`team-profile-${emp.id}`}
                    onClick={() => go({ view: 'profile', id: emp.id })}
                  >
                    Bot 档案
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <HireEmployeeModal open={hireOpen} overview={o} onClose={() => setHireOpen(false)} />
    </div>
  );
}
