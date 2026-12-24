import './styles/harbor-base.css';

import { useCallback, useContext, useEffect, useRef, useState } from 'react';

import { adapterLabel } from './lib/adapters.ts';
import { apiGet, apiPost } from './lib/api.ts';
import { harborInvalidationsFor } from './lib/invalidate.ts';
import { host } from './lib/host.ts';
import { defaultBotId, isPersonalProject } from './lib/bots.ts';
import { botOf, parseHarborHash, type HarborRoute } from './lib/route.ts';
import { connectEvents } from './lib/sse.ts';
import type {
  Overview,
  PlanRow,
  ProjectCreateRequest,
  ProjectCreateResponse,
  SetupInfo,
} from './lib/types.ts';
import { AutomationsView } from './ui/Automations.tsx';
import { CommandPalette } from './ui/CommandPalette.tsx';
import { ContextMenu } from './ui/ContextMenu.tsx';
import { CanWrite, ErrorBox, Loadable } from './ui/common.tsx';
import { HireEmployeeModal } from './ui/HireEmployeeModal.tsx';
import { go, useAction, useCache, useCommandHotkey, useQuery } from './ui/hooks.tsx';
import { IconHarborLogo, IconX } from './ui/Icons.tsx';
import { Setup } from './ui/Setup.tsx';
import { UsageView } from './ui/Usage.tsx';
import { ActivityView } from './ui/harbor/ActivityView.tsx';
import { BoardView } from './ui/harbor/BoardView.tsx';
import { CoordinatorNotice, needsCoordinator } from './ui/harbor/Coordinator.tsx';
import { ChatView } from './ui/harbor/ChatView.tsx';
import { DeliverablesView } from './ui/harbor/DeliverablesView.tsx';
import { FlowView } from './ui/harbor/FlowView.tsx';
import { HarborShell } from './ui/harbor/HarborShell.tsx';
import { HomeView } from './ui/harbor/HomeView.tsx';
import { InboxView } from './ui/harbor/InboxView.tsx';
import { KnowledgeView } from './ui/harbor/KnowledgeView.tsx';
import { NightDispatchView } from './ui/harbor/NightDispatchView.tsx';
import { PlanDetailView } from './ui/harbor/PlanDetailView.tsx';
import { ProfileView } from './ui/harbor/ProfileView.tsx';
import { ProjectDetailView, ProjectsView } from './ui/harbor/ProjectsView.tsx';
import { ReviewWorkspace } from './ui/harbor/ReviewWorkspace.tsx';
import { ScheduleView } from './ui/harbor/ScheduleView.tsx';
import { SettingsModal } from './ui/harbor/SettingsModal.tsx';
import { HarborShellProvider, useHarborShell } from './ui/harbor/shell-context.tsx';
import { TaskModal } from './ui/harbor/TaskModal.tsx';
import { TeamView } from './ui/harbor/TeamView.tsx';
import { ToolsView } from './ui/harbor/ToolsView.tsx';
import { TrustView } from './ui/harbor/TrustView.tsx';
import { UncommittedNotice } from './ui/UncommittedNotice.tsx';

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Harbor 路由订阅：空 Hash 默认 'home'，100% 兼容全部历史 Hash 路由与 ?task= / ?tab= */
function useHarborRoute(): HarborRoute {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onHashChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  return parseHarborHash(hash);
}

/** 入口：先问 /api/setup 判断是正常模式还是需要换目录；未登录时只显示登录提示 */
export function App() {
  const setup = useQuery<SetupInfo>('setup', () => apiGet<SetupInfo>('/api/setup'));
  const cache = useCache();
  if (setup.status === 'error' && setup.data === undefined) {
    return <Unauthed error={setup.error} retry={() => cache.invalidate('setup')} />;
  }
  return (
    <>
      <Loadable entry={setup} label="Daemon 状态" retry={() => cache.invalidate('setup')}>
        {(s) => (s.mode === 'setup' ? <Setup info={s} /> : <Main />)}
      </Loadable>
      {setup.status === 'ok' && setup.data.mode === 'setup' ? <ContextMenu /> : null}
    </>
  );
}

function Unauthed(props: { error: string; retry: () => void }) {
  const unauth = /未登录|unauthenticated/.test(props.error);
  return (
    <div className="xkharbor xkharbor-setup">
      <div className="center-page hb-unauthed">
        <div className="hb-card hb-pad hb-stack" style={{ gap: 12 }}>
          <div className="hb-row" style={{ gap: 10 }}>
            <span className="hb-logo" style={{ width: 34, height: 34, borderRadius: 10 }} aria-hidden="true">
              <IconHarborLogo size={21} />
            </span>
            <div>
              <h1 style={{ fontSize: 20 }}>XKeel</h1>
              <div className="hb-fine">{unauth ? '需要登录' : '本机 AI 工作台'}</div>
            </div>
          </div>
          {unauth ? (
            <LoginHint retry={props.retry} />
          ) : (
            <ErrorBox message={props.error} onRetry={props.retry} />
          )}
        </div>
      </div>
    </div>
  );
}

/** 登录凭据只来自一次性链接；这里说明原因与办法，不能替用户登录 */
function LoginHint(props: { retry: () => void }) {
  const { hostname, port } = window.location;
  const steps = host()
    ? ['点系统托盘（菜单栏）里的 XKeel 图标，选「重新登录」。']
    : [
        '在别的浏览器登录过：到那里打开「设置」，点「在其他浏览器登录」复制链接，再粘贴到这里的地址栏。',
        '第一次打开：用启动 XKeel 时终端里显示的登录链接。链接只能用一次，10 分钟内有效。',
        '都没有：在终端重启 XKeel，会显示新的链接。',
      ];
  return (
    <div className="hb-stack" style={{ gap: 12 }} data-testid="login-hint">
      <p>这个浏览器还没有登录，或者登录已过期。为了防止别人操作你的电脑，XKeel 只认登录过的浏览器。</p>
      {hostname === 'localhost' ? (
        <p>
          你打开的是 localhost，它和 127.0.0.1 的登录不通用。先试试 <a href={`http://127.0.0.1:${port}/`}>127.0.0.1:{port}</a>。
        </p>
      ) : null}
      <ul style={{ margin: 0, paddingLeft: 20, lineHeight: 1.7 }}>
        {steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ul>
      <div>
        <button type="button" className="hb-btn hb-btn-outline" onClick={props.retry}>
          我已登录，刷新
        </button>
      </div>
    </div>
  );
}

function Main() {
  const cache = useCache();
  const route = useHarborRoute();
  const overview = useQuery<Overview>('overview', () => apiGet<Overview>('/api/overview'));
  const [sse, setSse] = useState<'connecting' | 'open' | 'reconnecting'>('connecting');
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const startSeq = overview.status === 'ok' ? overview.data.seq : null;

  // SSE：从概览的事件序号开始订阅；事件只用来让相关 Harbor 缓存失效重拉
  useEffect(() => {
    if (startSeq === null) return;
    const h = connectEvents({
      afterSeq: startSeq,
      onEvent: (e) => {
        for (const k of harborInvalidationsFor(e)) cache.invalidate(k);
      },
      onStatus: setSse,
      onReconnected: () => cache.invalidateAll(),
    });
    return () => h.close();
    // 仅在首次拿到序号或用户主动点“立即重试”时重建连接
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startSeq === null, reconnectSeq]);

  // Daemon 换成目录冲突模式重启时：重新判断模式
  const needSetup = overview.status === 'error' && overview.data === undefined && /还没有可用的工作区/.test(overview.error);
  useEffect(() => {
    if (needSetup) cache.invalidate('setup');
  }, [needSetup, cache]);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  useCommandHotkey(openPalette);

  const handleReconnect = useCallback(() => {
    cache.invalidateAll();
    setReconnectSeq((n) => n + 1);
  }, [cache]);

  return (
    <Loadable entry={overview} label="工作区概览" retry={() => cache.invalidate('overview')}>
      {(o) => {
        const canWrite = o.access === 'boss' && sse !== 'reconnecting';
        const fullBleed = route.view === 'chat' || route.view === 'bot';
        return (
          <CanWrite.Provider value={canWrite}>
            <HarborShellProvider routeTask={route.task} sseStatus={sse} onOpenPalette={openPalette}>
              <StartViewBootstrap overview={o} />
              <HarborShell
                overview={o}
                route={route}
                sse={sse}
                fullBleed={fullBleed}
                onReconnect={handleReconnect}
              >
                <HarborPageRouter overview={o} route={route} />
              </HarborShell>
              <HarborGlobalModals
                overview={o}
                sse={sse}
                paletteOpen={paletteOpen}
                onOpenPalette={openPalette}
                onClosePalette={closePalette}
              />
            </HarborShellProvider>
          </CanWrite.Provider>
        );
      }}
    </Loadable>
  );
}

/** 仅在以空 Hash 进入控制台时重定向一次：用户设置的启动页；什么都还没有时直接进 Bot 对话 */
function StartViewBootstrap(props: { overview: Overview }) {
  const { prefs } = useHarborShell();
  const applied = useRef(false);
  const fresh = props.overview.projects.every(isPersonalProject) && props.overview.plans.length === 0;
  useEffect(() => {
    if (applied.current) return;
    applied.current = true;
    const raw = window.location.hash;
    if (raw !== '' && raw !== '#' && raw !== '#/') return;
    if (prefs.startView !== 'home') go({ view: prefs.startView });
    else if (fresh) go({ view: 'chat' });
  }, [prefs.startView, fresh]);
  return null;
}

/** 全部 Harbor 真实业务页面路由分发（含所有旧 Hash 向后兼容） */
function HarborPageRouter(props: { overview: Overview; route: HarborRoute }) {
  const { overview: o, route } = props;
  switch (route.view) {
    case 'home':
      return <HomeView overview={o} />;
    case 'inbox':
      return <InboxView overview={o} />;
    case 'projects':
    case 'plans':
      return <ProjectsView overview={o} />;
    case 'project':
      return route.id ? (
        <ProjectDetailView key={`${route.id}:${route.tab ?? ''}`} id={route.id} overview={o} />
      ) : (
        <ProjectsView overview={o} />
      );
    case 'board':
      return <BoardView overview={o} />;
    case 'plan':
      return route.id ? <PlanDetailView key={route.id} id={route.id} overview={o} /> : <ProjectsView overview={o} />;
    case 'flow':
      return <FlowView overview={o} initialPlanId={route.id} />;
    case 'schedule':
      return <ScheduleView overview={o} />;
    case 'night':
      return <NightDispatchView overview={o} />;
    case 'files':
      return <DeliverablesView overview={o} />;
    case 'review':
      return route.id ? <ReviewWorkspace taskId={route.id} overview={o} /> : <DeliverablesView overview={o} />;
    case 'chat':
    case 'bot': {
      const botId = botOf(route, defaultBotId(o)) ?? '';
      return <ChatView overview={o} employeeId={botId} threadId={route.thread} />;
    }
    case 'team':
      return <TeamView overview={o} />;
    case 'profile':
      return route.id ? <ProfileView id={route.id} overview={o} initialTab={route.tab} /> : <TeamView overview={o} />;
    case 'kb':
      return <KnowledgeView overview={o} />;
    case 'auto':
    case 'automations':
      return <AutomationsView overview={o} />;
    case 'usage':
      return <UsageView overview={o} />;
    case 'tools':
      return <ToolsView overview={o} />;
    case 'trust':
      return <TrustView overview={o} projectId={route.id} />;
    case 'activity':
      return <ActivityView overview={o} />;
  }
}

/** 全局模态框统一挂载：设置（⌘,）、任务详情（?task= 与 openTask）、⌘K、右键菜单与 + 新建全分支 */
function HarborGlobalModals(props: {
  overview: Overview;
  sse: 'connecting' | 'open' | 'reconnecting';
  paletteOpen: boolean;
  onOpenPalette: () => void;
  onClosePalette: () => void;
}) {
  const { overview: o, sse, paletteOpen, onOpenPalette, onClosePalette } = props;
  const shell = useHarborShell();

  useEffect(() => {
    if (shell.createModal === 'night') {
      shell.closeCreate();
      go({ view: 'night' });
    }
  }, [shell]);

  return (
    <>
      <SettingsModal overview={o} sse={sse} />
      <TaskModal taskId={shell.taskModalId} open={shell.taskModalId !== null} onClose={shell.closeTask} />
      <CommandPalette overview={o} open={paletteOpen} onClose={onClosePalette} />
      <ContextMenu onOpenPalette={onOpenPalette} />
      <HireEmployeeModal open={shell.createModal === 'hire'} overview={o} onClose={shell.closeCreate} />
      <GlobalCreateProjectModal
        overview={o}
        open={shell.createModal === 'project'}
        onClose={shell.closeCreate}
      />
      <GlobalCreateWorkModal
        overview={o}
        mode={shell.createModal === 'plan' || shell.createModal === 'dispatch' ? shell.createModal : null}
        onClose={shell.closeCreate}
      />
    </>
  );
}

/** 全局「新建项目」弹窗：响应顶栏 / 侧栏 / 工作台的 openCreate('project')，对接真实 POST /api/projects */
function GlobalCreateProjectModal(props: { overview: Overview; open: boolean; onClose: () => void }) {
  const { overview: o, open, onClose } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const canWrite = useContext(CanWrite);
  const { run, pending, error, clearError } = useAction();

  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'managed' | 'external'>('managed');
  const [repo, setRepo] = useState('');
  const [targetBranch, setTargetBranch] = useState('main');
  /** 空：交给协调 Agent；没有协调 Agent 时项目只能直接派活 */
  const [manager, setManager] = useState('');
  const [executionMode, setExecutionMode] = useState<'guarded' | 'auto_in_sandbox'>('guarded');
  const [verifyCmd, setVerifyCmd] = useState('');

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      clearError();
      setManager('');
      if (!dlg.open) {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute('open', '');
        }
      }
    } else if (dlg.open) {
      dlg.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleClose = () => {
    if (dialogRef.current?.open) dialogRef.current.close();
    onClose();
  };

  const idValid = PROJECT_ID_RE.test(id.trim());
  const canSubmit =
    canWrite &&
    !pending &&
    idValid &&
    name.trim().length > 0 &&
    (kind === 'managed' || repo.trim().length > 0);

  const submit = async () => {
    if (!canSubmit) return;
    const body: ProjectCreateRequest = {
      id: id.trim(),
      name: name.trim(),
      kind,
      ...(kind === 'external' ? { repo: repo.trim() } : {}),
      ...(targetBranch.trim() ? { targetBranch: targetBranch.trim() } : {}),
      ...(manager ? { manager } : {}),
      executionMode,
      ...(verifyCmd.trim() ? { verifyCmd: verifyCmd.trim() } : {}),
    };
    const res = await run(
      () => apiPost<ProjectCreateResponse>('/api/projects', body),
      ['company', 'company-config', 'overview', 'project-trust'],
    );
    if (res) {
      setId('');
      setName('');
      setRepo('');
      setVerifyCmd('');
      handleClose();
      go({ view: 'project', id: res.project.id });
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="xkharbor-modal hb-modal"
      data-testid="global-create-project-modal"
      aria-label="新建项目"
      onCancel={(e) => {
        e.preventDefault();
        handleClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) handleClose();
      }}
    >
      {open ? (
        <>
          <div className="hb-modal-head">
            <h2>新建项目</h2>
            <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭新建项目弹窗" onClick={handleClose}>
              <IconX size={16} />
            </button>
          </div>
          <form
            className="hb-modal-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="hb-modal-body hb-stack">
              <div className="hb-tabs" style={{ margin: 0 }}>
                <button
                  type="button"
                  className={`hb-btn ${kind === 'managed' ? 'is-chosen' : ''}`}
                  onClick={() => setKind('managed')}
                >
                  新建托管工作区（managed）
                </button>
                <button
                  type="button"
                  className={`hb-btn ${kind === 'external' ? 'is-chosen' : ''}`}
                  onClick={() => setKind('external')}
                >
                  关联已有 Git 仓库（external）
                </button>
              </div>
              <div className="hb-form-grid">
                <label className="hb-field">
                  <span>项目 ID（唯一标识）</span>
                  <input
                    aria-label="项目 ID"
                    placeholder="例如 web-site"
                    value={id}
                    onChange={(e) => setId(e.target.value)}
                    disabled={pending}
                  />
                  <small>仅小写字母、数字和连字符。</small>
                </label>
                <label className="hb-field">
                  <span>项目名称</span>
                  <input
                    aria-label="项目名称"
                    placeholder="例如 官网"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={100}
                    disabled={pending}
                  />
                </label>
                {kind === 'external' ? (
                  <label className="hb-field hb-form-span">
                    <span>本地 Git 仓库绝对路径</span>
                    <input
                      aria-label="本地仓库绝对路径"
                      placeholder="/Users/you/workspace/my-repo"
                      value={repo}
                      onChange={(e) => setRepo(e.target.value)}
                      disabled={pending}
                    />
                  </label>
                ) : null}
                <label className="hb-field">
                  <span>目标分支</span>
                  <input
                    aria-label="目标分支"
                    value={targetBranch}
                    onChange={(e) => setTargetBranch(e.target.value)}
                    placeholder="main"
                    disabled={pending}
                  />
                </label>
                <label className="hb-field">
                  <span>协调 Agent</span>
                  <select
                    aria-label="协调 Agent"
                    value={manager}
                    onChange={(e) => setManager(e.target.value)}
                    disabled={pending}
                  >
                    <option value="">{o.chief ? `${o.chief.name}（协调 Agent）` : '不用协调 Agent（直接派活）'}</option>
                    {o.employees
                      .filter((e) => e.id !== o.chief?.id)
                      .map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.name}（{e.roleName}）
                        </option>
                      ))}
                  </select>
                </label>
                <label className="hb-field">
                  <span>初始执行模式</span>
                  <select
                    aria-label="初始执行模式"
                    value={executionMode}
                    onChange={(e) => setExecutionMode(e.target.value as 'guarded' | 'auto_in_sandbox')}
                    disabled={pending}
                  >
                    <option value="guarded">受控沙箱（guarded）</option>
                    <option value="auto_in_sandbox">沙箱免打扰（auto_in_sandbox）</option>
                  </select>
                </label>
                <label className="hb-field">
                  <span>基线验证命令（可选）</span>
                  <input
                    aria-label="验证命令"
                    placeholder="例如 npm run check"
                    value={verifyCmd}
                    onChange={(e) => setVerifyCmd(e.target.value)}
                    disabled={pending}
                  />
                </label>
              </div>
              {error ? <ErrorBox message={error} /> : null}
            </div>
            <div className="hb-modal-foot">
              <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={handleClose}>
                取消
              </button>
              <button type="submit" className="hb-btn hb-btn-primary" disabled={!canSubmit}>
                {pending ? '创建中…' : '创建项目'}
              </button>
            </div>
          </form>
        </>
      ) : null}
    </dialog>
  );
}

/** 全局「新建计划 / 直派任务」弹窗：响应顶栏 + 新建与协作画布的 openCreate('plan' | 'dispatch') */
function GlobalCreateWorkModal(props: {
  overview: Overview;
  mode: 'plan' | 'dispatch' | null;
  onClose: () => void;
}) {
  const { overview: o, mode, onClose } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const canWrite = useContext(CanWrite);
  const { run, pending, error, clearError } = useAction();

  const [projectId, setProjectId] = useState(o.projects[0]?.id ?? '');
  const [employeeId, setEmployeeId] = useState(
    o.employees.find((e) => e.id !== o.chief?.id)?.id ?? o.employees[0]?.id ?? '',
  );
  const [title, setTitle] = useState('');
  const [bodyText, setBodyText] = useState('');

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (mode) {
      clearError();
      if (!projectId && o.projects[0]) setProjectId(o.projects[0].id);
      if (!employeeId && o.employees[0]) {
        setEmployeeId(o.employees.find((e) => e.id !== o.chief?.id)?.id ?? o.employees[0].id);
      }
      if (!dlg.open) {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute('open', '');
        }
      }
    } else if (dlg.open) {
      dlg.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const handleClose = () => {
    if (dialogRef.current?.open) dialogRef.current.close();
    onClose();
  };

  const submit = async () => {
    if (!mode || !projectId || !title.trim() || !bodyText.trim()) return;
    if (mode === 'plan') {
      const created = await run(
        () => apiPost<{ plan: PlanRow }>('/api/plans', { projectId, title: title.trim(), goal: bodyText.trim() }),
        ['overview'],
      );
      if (!created) return;
      const started = await run(
        () => apiPost(`/api/plans/${encodeURIComponent(created.plan.id)}/events`, { type: 'BOSS_REQUEST' }),
        ['overview', 'inbox'],
      );
      if (started !== undefined) {
        setTitle('');
        setBodyText('');
        handleClose();
        go({ view: 'plan', id: created.plan.id });
      }
      return;
    }
    if (!employeeId) return;
    const res = await run(
      () =>
        apiPost<{ plan: PlanRow; task: { id: string } }>('/api/direct-dispatch', {
          projectId,
          title: title.trim(),
          brief: bodyText.trim(),
          employeeId,
        }),
      ['overview', 'inbox'],
    );
    if (res) {
      setTitle('');
      setBodyText('');
      handleClose();
      go({ view: 'plan', id: res.plan.id, task: res.task.id });
    }
  };

  const noProjects = o.projects.length === 0;
  const blocked = mode === 'plan' && needsCoordinator(o, projectId);

  return (
    <dialog
      ref={dialogRef}
      className="xkharbor-modal hb-modal"
      data-testid={mode === 'dispatch' ? 'global-dispatch-modal' : 'global-plan-modal'}
      aria-label={mode === 'dispatch' ? '直派任务' : '新建计划'}
      onCancel={(e) => {
        e.preventDefault();
        handleClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) handleClose();
      }}
    >
      {mode ? (
        <>
          <div className="hb-modal-head">
            <h2>{mode === 'dispatch' ? '直派任务（单兵执行）' : '新建项目计划'}</h2>
            <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭弹窗" onClick={handleClose}>
              <IconX size={16} />
            </button>
          </div>
          <form
            className="hb-modal-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="hb-modal-body hb-stack">
              {noProjects ? (
                <div className="hb-info small">当前工作区还没有项目，请先新建或关联一个项目仓库。</div>
              ) : (
                <>
                  <label className="hb-field">
                    <span>目标项目</span>
                    <select
                      aria-label="目标项目"
                      value={projectId}
                      onChange={(e) => setProjectId(e.target.value)}
                      disabled={pending}
                    >
                      {o.projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {blocked ? <CoordinatorNotice onNavigate={handleClose} /> : null}
                  {mode === 'dispatch' ? (
                    <label className="hb-field">
                      <span>指派 Bot</span>
                      <select
                        aria-label="指派 Bot"
                        value={employeeId}
                        onChange={(e) => setEmployeeId(e.target.value)}
                        disabled={pending}
                      >
                        {o.employees.map((e) => (
                          <option key={e.id} value={e.id}>
                            {e.name}（{e.roleName} · {adapterLabel(e.adapter)}）
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <label className="hb-field">
                    <span>{mode === 'dispatch' ? '任务标题' : '计划标题'}</span>
                    <input
                      aria-label={mode === 'dispatch' ? '任务标题' : '计划标题'}
                      placeholder={mode === 'dispatch' ? '例如 修复登录页焦点样式' : '例如 官网首页改版'}
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      maxLength={200}
                      disabled={pending}
                    />
                  </label>
                  <label className="hb-field">
                    <span>{mode === 'dispatch' ? '任务说明与验收标准' : '计划目标'}</span>
                    <textarea
                      aria-label={mode === 'dispatch' ? '任务说明' : '计划目标'}
                      placeholder="写明要完成的交付范围、约束与验证要求…"
                      value={bodyText}
                      onChange={(e) => setBodyText(e.target.value)}
                      rows={4}
                      disabled={pending}
                    />
                  </label>
                  <div className="hb-info small">
                    {mode === 'dispatch'
                      ? '直派任务将在所选项目的独立 Git Worktree 中由指定 Bot 执行，完成后由你验收。'
                      : '创建后将立即交由协调 Agent 拆解任务 DAG 并在执行前提交 Plan Gate 供你审阅。'}
                  </div>
                  {mode === 'dispatch' ? <UncommittedNotice projectId={projectId} /> : null}
                </>
              )}
              {error ? <ErrorBox message={error} /> : null}
            </div>
            <div className="hb-modal-foot">
              <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={handleClose}>
                取消
              </button>
              <button
                type="submit"
                className="hb-btn hb-btn-primary"
                disabled={!canWrite || pending || blocked || noProjects || !projectId || !title.trim() || !bodyText.trim()}
              >
                {pending ? '提交中…' : mode === 'dispatch' ? '确认直派' : '创建并交给协调 Agent'}
              </button>
            </div>
          </form>
        </>
      ) : null}
    </dialog>
  );
}
