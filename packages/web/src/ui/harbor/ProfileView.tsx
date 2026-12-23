/**
 * Harbor 员工档案全页（T019 / AC-7）：
 * 5 Tab（概览 / 能力与边界 / 会话 / 文件与工作区 / 人设与记忆），对接真实
 * GET /api/employees/:id/workspace、GET /api/employees/:id/threads 与 GET /api/employees/:id/profile；
 * 第 5 Tab 整块复用 ProfileTab（双 Markdown 编辑、baseSha 锁、dirty 保护、14 预设套用、Git 历史与一键恢复），
 * 概览页无损保留在线编辑员工配置与归档停用能力（PATCH /api/employees/:id）。
 */
import '../../styles/harbor-chat-settings.css';

import { useEffect, useState } from 'react';

import { adapterLabel, isMcpAdapter } from '../../lib/adapters.ts';
import { apiGet } from '../../lib/api.ts';
import type { EmployeeWorkspace, Overview } from '../../lib/types.ts';
import { useThreads } from '../BotChatPane.tsx';
import { ErrorBox, Loadable } from '../common.tsx';
import {
  CapabilityTab,
  FilesTab,
  OverviewTab,
  ThreadsTab,
  type InspectorTab,
} from '../EmployeeInspector.tsx';
import { go, useCache, useQuery } from '../hooks.tsx';
import { avatarTone, IconArrowLeft, IconBlocks, IconMessage, IconPlug } from '../Icons.tsx';
import { ProfileTab } from '../ProfileTab.tsx';

export interface ProfileViewProps {
  readonly id: string;
  readonly overview: Overview;
  readonly initialTab?: string | null;
}

const PROFILE_TABS: ReadonlyArray<readonly [InspectorTab, string]> = [
  ['overview', '概览'],
  ['capability', '能力与边界'],
  ['threads', '会话'],
  ['files', '文件与工作区'],
  ['profile', '人设与记忆'],
];

function normalizeTab(raw: string | null | undefined): InspectorTab {
  if (raw === 'capability' || raw === 'threads' || raw === 'files' || raw === 'profile' || raw === 'overview') {
    return raw;
  }
  if (raw === 'memory' || raw === 'persona') return 'profile';
  return 'overview';
}

export function ProfileView(props: ProfileViewProps) {
  const { id, overview: o } = props;
  const [tab, setTab] = useState<InspectorTab>(() => normalizeTab(props.initialTab));
  const cache = useCache();

  useEffect(() => {
    setTab(normalizeTab(props.initialTab));
  }, [id, props.initialTab]);

  const emp = o.employees.find((e) => e.id === id) ?? null;
  const isChief = Boolean(emp && emp.id === o.chief?.id);

  const threads = useThreads(id);
  const threadList = threads.status === 'ok' ? threads.data.threads : [];
  const primaryThread = threadList.find((t) => t.isPrimary) ?? threadList[0] ?? null;
  const projectId = primaryThread?.projectId ?? null;
  const wsKey = `workspace:${id}:${projectId ?? '-'}`;
  const ws = useQuery<EmployeeWorkspace>(wsKey, () =>
    apiGet<EmployeeWorkspace>(`/api/employees/${encodeURIComponent(id)}/workspace${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  );

  if (!emp) {
    return (
      <div className="hb-profile-view" data-testid="harbor-profile-view">
        <div className="hb-stack">
          <div>
            <button type="button" className="hb-btn hb-btn-quiet" onClick={() => go({ view: 'team' })}>
              <IconArrowLeft size={14} />
              返回团队
            </button>
          </div>
          <ErrorBox message={`Bot「${id}」不存在或已归档`} />
        </div>
      </div>
    );
  }

  const mcp = isMcpAdapter(emp.adapter);
  const statusLabel = emp.status === 'offline' ? '离线' : emp.status === 'busy' || emp.chatBusy ? '忙碌' : '在线';
  const statusTone = emp.status === 'offline' ? 'hot' : emp.status === 'busy' || emp.chatBusy ? 'gold' : 'green';
  const presenceClass = emp.status === 'offline' ? 'is-offline' : emp.status === 'busy' || emp.chatBusy ? 'is-busy' : '';

  return (
    <div className="hb-profile-view" data-testid="harbor-profile-view">
      <div className="hb-profile-back">
        <button type="button" className="hb-btn hb-btn-quiet" onClick={() => go({ view: 'team' })}>
          <IconArrowLeft size={14} />
          返回团队
        </button>
      </div>

      <div className="hb-card hb-pad hb-profile-hero">
        <div className="hb-spread" style={{ gap: 16 }}>
          <div className="hb-row" style={{ gap: 14, flex: '1 1 260px' }}>
            <span className={`hb-av hb-av-xl ${avatarTone(emp.id, isChief)}`} aria-hidden="true">
              {emp.name.slice(0, 1)}
              <span className={`hb-presence ${presenceClass}`} />
            </span>
            <div className="hb-fill">
              <div className="hb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <h1>{emp.name}</h1>
                {isChief ? <span className="hb-badge tone-green">协调 Agent</span> : <span className="hb-badge tone-dim">{emp.roleName}</span>}
                {mcp ? (
                  <span className="hb-badge tone-cold">
                    <IconPlug size={11} />
                    IDE / MCP
                  </span>
                ) : null}
                <span className={`hb-pill tone-${statusTone}`}>{statusLabel}</span>
              </div>
              <p className="hb-fine" style={{ marginTop: 4 }}>
                ID：<code>{emp.id}</code> · 运行引擎：{adapterLabel(emp.adapter)}
                {emp.model ? ` · ${emp.model}` : ' · 默认模型'}
                {emp.activeTasks > 0 ? ` · 进行中 ${emp.activeTasks} 项` : ''}
                {emp.attentionCount > 0 ? ` · 待你处理 ${emp.attentionCount} 项` : ''}
              </p>
            </div>
          </div>

          <div className="hb-wrap" style={{ gap: 8 }}>
            <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'tools' })}>
              <IconBlocks size={14} />
              工具与模型
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-primary"
              data-testid="profile-start-chat"
              onClick={() => go(isChief ? { view: 'chat' } : { view: 'bot', id: emp.id })}
            >
              <IconMessage size={14} />
              开始对话
            </button>
          </div>
        </div>
      </div>

      <div className="hb-tabs" role="tablist" aria-label="Bot 档案分区">
        {PROFILE_TABS.map(([k, label]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            className={`hb-btn ${tab === k ? 'is-chosen' : ''}`}
            data-testid={`inspector-tab-${k}`}
            onClick={() => setTab(k)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="hb-card hb-pad hb-profile-panel" data-testid={`inspector-panel-${tab}`}>
        {tab === 'profile' ? (
          <ProfileTab employeeId={emp.id} name={emp.name} />
        ) : tab === 'threads' ? (
          <Loadable entry={threads} label="会话" retry={() => cache.invalidate(`threads:${emp.id}`)}>
            {(d) => <ThreadsTab employeeId={emp.id} threads={d.threads} current={primaryThread?.id ?? null} />}
          </Loadable>
        ) : (
          <Loadable entry={ws} label="Bot 档案" retry={() => cache.invalidate(wsKey)}>
            {(w) =>
              tab === 'overview' ? (
                <OverviewTab w={w} onArchived={() => go({ view: 'team' })} />
              ) : tab === 'capability' ? (
                <CapabilityTab w={w} />
              ) : (
                <FilesTab w={w} projectId={projectId} />
              )
            }
          </Loadable>
        )}
      </div>
    </div>
  );
}
