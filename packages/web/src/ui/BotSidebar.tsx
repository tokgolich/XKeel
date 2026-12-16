/**
 * 左栏（多 Bot 聊天工作台设计 §2、§4.1）：搜索 / 跳转（⌘K）→ 收件箱 / 计划与任务 / 用量 → 「员工 / 项目」两种视图：
 * 员工视图 = 员工（总控置顶，单行紧凑）+ 项目列表；项目视图 = 项目 → 任务树（docs/20261203-竞品调研-Orca.md §4 P1）。选择记在 localStorage。
 */
import { useContext, useState } from 'react';

import { adapterLabel, isMcpAdapter } from '../lib/adapters.ts';
import { apiPost } from '../lib/api.ts';
import { botOf, type Route } from '../lib/route.ts';
import { frozenPlansCountOf } from '../lib/trust.ts';
import type { Overview, OverviewEmployee, PlanRow } from '../lib/types.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { go, useAction } from './hooks.tsx';
import { HireEmployeeModal } from './HireEmployeeModal.tsx';
import { avatarTone, IconBrand, IconChart, IconChevronLeft, IconFolder, IconInbox, IconLayers, IconPlus, IconSearch, IconZap } from './Icons.tsx';
import { useCachedProjectTrusts } from './ProjectTrust.tsx';
import { ProjectTree } from './SidebarProjects.tsx';

type SidebarMode = 'bots' | 'projects';
const MODE_KEY = 'xkeel_sidebar_mode';
function loadMode(): SidebarMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'projects' ? 'projects' : 'bots';
  } catch {
    return 'bots'; // 存储不可用（隐私模式等）时用默认视图
  }
}

const STATUS: Record<string, string> = { idle: '空闲', busy: '干活中', offline: '离线' };
/** 左栏预览去掉 Markdown 标记符号 */
const plain = (s: string) => s.replace(/[#*`>_]+/g, '').replace(/\s+/g, ' ').trim();
const ACTIVE = (p: PlanRow) => !['MERGED', 'CANCELLED', 'FAILED'].includes(p.state);

export function BotSidebar(props: { overview: Overview; route: Route; onSearch: () => void; onCollapse: () => void }) {
  const o = props.overview;
  const r = props.route;
  const current = botOf(r, o.chief?.id ?? null);
  const chiefId = o.chief?.id ?? null;
  const employees = [...o.employees].sort((a, b) => (a.id === chiefId ? -1 : b.id === chiefId ? 1 : 0));
  const frozenCount = frozenPlansCountOf(o);
  const { views: trustViews, errors: trustErrors } = useCachedProjectTrusts(o);
  const [newPlan, setNewPlan] = useState(false);
  const [hireOpen, setHireOpen] = useState(false);
  const [mode, setModeState] = useState<SidebarMode>(loadMode);
  const setMode = (m: SidebarMode) => {
    setModeState(m);
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      // 存不下只影响下次打开时的默认视图
    }
  };
  const newPlanButton = o.projects.length ? (
    <button type="button" className="icon-btn" aria-label="新建计划" title="在项目里新建计划" onClick={() => setNewPlan(!newPlan)}>
      <IconPlus size={14} />
    </button>
  ) : null;
  return (
    <nav className="sidebar" aria-label="导航">
      <div className="sidebar-head" data-tauri-drag-region="">
        <div className="brand-wrap">
          <IconBrand size={22} />
          <div className="brand-meta">
            <strong className="brand truncate" title={o.company.mission ?? ''}>{o.company.name}</strong>
            <span className="brand-sub">OPC 总控台</span>
          </div>
        </div>
        <button type="button" className="icon-btn" aria-label="收起左栏" title="收起左栏" onClick={props.onCollapse}>
          <IconChevronLeft size={15} />
        </button>
      </div>
      <button type="button" className="search-trigger" data-testid="open-palette" onClick={props.onSearch}>
        <span className="search-trigger-left">
          <IconSearch size={13} />
          <span>搜索 / 跳转</span>
        </span>
        <kbd>⌘K</kbd>
      </button>

      <div className="nav-group">
        <button type="button" className={`nav ${r.view === 'inbox' ? 'active' : ''}`} data-testid="inbox-count" onClick={() => go({ view: 'inbox' })}>
          <IconInbox size={15} />
          <span>收件箱</span>{' '}
          <span className="count">{o.inboxCount.total}</span>
          {o.inboxCount.approvals ? <span className="count hot" title="高危审批">{o.inboxCount.approvals} 审批</span> : null}
          {frozenCount ? <span className="count hot" title="安全冻结计划待核查解冻">{frozenCount} 冻结</span> : null}
        </button>
        <button type="button" className={`nav ${r.view === 'plans' || r.view === 'plan' ? 'active' : ''}`} data-testid="nav-plans" onClick={() => go({ view: 'plans' })}>
          <IconLayers size={15} />
          <span>计划与任务</span>{' '}
          {o.plans.filter(ACTIVE).length ? <span className="count">{o.plans.filter(ACTIVE).length}</span> : null}
        </button>
        <button type="button" className={`nav ${r.view === 'automations' ? 'active' : ''}`} data-testid="nav-automations" onClick={() => go({ view: 'automations' })}>
          <IconZap size={15} />
          <span>自动化</span>{' '}
          {o.automations.tripped ? <span className="count hot" title="有自动化因连续失败已熔断">{o.automations.tripped} 熔断</span> : null}
          {!o.automations.enabled && o.automations.count ? <span className="tag-mini" title="公司配置里关闭了全部自动化">已全停</span> : null}
        </button>
        <button type="button" className={`nav ${r.view === 'usage' ? 'active' : ''}`} data-testid="nav-usage" onClick={() => go({ view: 'usage' })}>
          <IconChart size={15} />
          <span>用量</span>
        </button>
      </div>

      <div className="view-switch" role="group" aria-label="左栏视图">
        <button type="button" aria-pressed={mode === 'bots'} data-testid="sidebar-mode-bots" onClick={() => setMode('bots')}>员工</button>
        <button type="button" aria-pressed={mode === 'projects'} data-testid="sidebar-mode-projects" onClick={() => setMode('projects')}>项目</button>
      </div>

      {mode === 'projects' ? (
        <>
          <div className="section-head">
            <h3>项目与任务</h3>
            {newPlanButton}
          </div>
          {newPlan ? <NewPlanInline overview={o} onDone={() => setNewPlan(false)} /> : null}
          <ProjectTree overview={o} route={r} />
        </>
      ) : (
        <>
          <div className="section-head">
            <h3>员工</h3>
            <button
              type="button"
              className="icon-btn"
              data-testid="open-hire-modal"
              aria-label="招聘员工"
              title="从内置身份库招募新 AI 员工或自定义身份"
              onClick={() => setHireOpen(true)}
            >
              <IconPlus size={14} />
            </button>
          </div>
          {employees.length === 0 ? <div className="muted small empty">还没有员工</div> : null}
          {employees.map((e) => (
            <BotRow key={e.id} e={e} isChief={e.id === chiefId} active={current === e.id} />
          ))}

          <div className="section-head">
            <h3>项目</h3>
            {newPlanButton}
          </div>
          {newPlan ? <NewPlanInline overview={o} onDone={() => setNewPlan(false)} /> : null}
          {o.projects.length === 0 ? <div className="muted small empty">还没有项目：和总控聊聊要做什么</div> : null}
          {o.projects.map((p) => {
            const trust = trustViews.get(p.id);
            const trustErr = trustErrors.get(p.id);
            return (
              <button key={p.id} type="button" className={`nav ${r.view === 'project' && r.id === p.id ? 'active' : ''}`} onClick={() => go({ view: 'project', id: p.id })}>
                <IconFolder size={14} />
                <span className="truncate">{p.name}</span>
                {trust?.isUnsandboxed ? (
                  <span className="tag-mini danger" data-testid={`sidebar-unsandboxed-${p.id}`} title={`无沙箱模式生效中${trust.remainingLabel ? ` · 剩 ${trust.remainingLabel}` : ''}`}>
                    无沙箱
                  </span>
                ) : trustErr ? (
                  <span className="tag-mini warn" title={`权限状态未知：${trustErr}`}>权限未知</span>
                ) : (
                  <span className="tag-mini">{p.kind === 'managed' ? '托管' : '关联'}</span>
                )}
                {p.activePlans ? <span className="count">{p.activePlans}</span> : null}
              </button>
            );
          })}
        </>
      )}
      <HireEmployeeModal open={hireOpen} overview={o} onClose={() => setHireOpen(false)} />
    </nav>
  );
}

function BotRow(props: { e: OverviewEmployee; isChief: boolean; active: boolean }) {
  const e = props.e;
  const mcp = isMcpAdapter(e.adapter);
  const engineName = adapterLabel(e.adapter);
  const dot = e.chatBusy || e.status === 'busy' ? 'busy' : e.status;
  return (
    <button
      type="button"
      className={`bot-row ${props.active ? 'active' : ''}`}
      data-testid={`bot-${e.id}`}
      title={`${e.name} · ${e.roleName} · ${engineName}${e.model ? ` · ${e.model}` : ''} · ${STATUS[e.status]}`}
      onClick={() => go({ view: 'bot', id: e.id })}
    >
      <span className={`avatar ${avatarTone(e.id, props.isChief)}`} aria-hidden="true">{e.name.slice(0, 1)}</span>
      <span className="bot-main">
        <span className="bot-name">
          <span className="truncate">{e.name}</span>
          {props.isChief ? <span className="tag-mini accent">总控</span> : <span className="tag-mini">{e.roleName}</span>}
          {mcp ? <span className="tag-mini accent">MCP</span> : null}
        </span>
        <span className="bot-preview truncate">{e.chatBusy ? '正在回复…' : e.lastPreview ? plain(e.lastPreview) : `${engineName}${e.model ? ` · ${e.model}` : ''}`}</span>
      </span>
      <span className="bot-side">
        <span className={`dot ${dot}`} aria-label={STATUS[e.status]} />
        {e.attentionCount ? <span className="count hot" title="需要你处理">{e.attentionCount}</span> : null}
      </span>
    </button>
  );
}

/** 在任一项目里新建计划并直接交给主管拆解 */
function NewPlanInline(props: { overview: Overview; onDone: () => void }) {
  const canWrite = useContext(CanWrite);
  const [projectId, setProjectId] = useState(props.overview.projects[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const { run, pending, error } = useAction();
  return (
    <form
      className="card compact"
      onSubmit={(e) => {
        e.preventDefault();
        void (async () => {
          const created = await run(() => apiPost<{ plan: PlanRow }>('/api/plans', { projectId, title, goal }), ['overview']);
          if (!created) return;
          const ok = await run(() => apiPost(`/api/plans/${created.plan.id}/events`, { type: 'BOSS_REQUEST' }), ['overview']);
          if (ok) {
            props.onDone();
            go({ view: 'plan', id: created.plan.id });
          }
        })();
      }}
    >
      <select aria-label="项目" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
        {props.overview.projects.map((p) => (
          <option key={p.id} value={p.id}>{p.name}</option>
        ))}
      </select>
      <input aria-label="计划标题" placeholder="计划标题" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
      <textarea aria-label="计划目标" placeholder="目标：要做成什么样" value={goal} onChange={(e) => setGoal(e.target.value)} rows={2} />
      {error ? <ErrorBox message={error} /> : null}
      <div className="row">
        <button type="submit" className="primary" disabled={!canWrite || pending || !title.trim() || !goal.trim()}>{pending ? '提交中…' : '创建并交给主管'}</button>
        <button type="button" onClick={props.onDone}>取消</button>
      </div>
    </form>
  );
}
