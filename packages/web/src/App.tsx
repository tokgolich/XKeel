import { useCallback, useEffect, useState } from 'react';

import { apiGet } from './lib/api.ts';
import { invalidationsFor } from './lib/invalidate.ts';
import { connectEvents } from './lib/sse.ts';
import type { Overview, SetupInfo } from './lib/types.ts';
import { botOf } from './lib/route.ts';
import { BotChatPane } from './ui/BotChatPane.tsx';
import { BotSidebar } from './ui/BotSidebar.tsx';
import { CommandPalette } from './ui/CommandPalette.tsx';
import { ContextMenu } from './ui/ContextMenu.tsx';
import { CanWrite, ErrorBox, Loadable } from './ui/common.tsx';
import { Inspector } from './ui/EmployeeInspector.tsx';
import { useCache, useCommandHotkey, useQuery, useRoute, useStoredFlag } from './ui/hooks.tsx';
import { IconChevronRight } from './ui/Icons.tsx';
import { Inbox } from './ui/Inbox.tsx';
import { PlansOverview, PlanView, ProjectView } from './ui/Plans.tsx';
import { ReviewView } from './ui/ReviewView.tsx';
import { AutomationsView } from './ui/Automations.tsx';
import { Setup } from './ui/Setup.tsx';
import { StatusBar } from './ui/StatusBar.tsx';
import { UsageView } from './ui/Usage.tsx';

/** 入口：先问 /api/setup 判断是向导模式还是正常模式；未登录时只显示登录提示 */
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
    <div className="center-page">
      <h1>MinkGo</h1>
      {unauth ? <p data-testid="login-hint">请用 Daemon 终端里打印的登录链接打开控制台。</p> : <ErrorBox message={props.error} onRetry={props.retry} />}
    </div>
  );
}

function Main() {
  const cache = useCache();
  const route = useRoute();
  const overview = useQuery<Overview>('overview', () => apiGet<Overview>('/api/overview'));
  const [sse, setSse] = useState<'connecting' | 'open' | 'reconnecting'>('connecting');
  const startSeq = overview.status === 'ok' ? overview.data.seq : null;

  // SSE：从概览的事件序号开始订阅；事件只用来让相关数据失效重拉
  useEffect(() => {
    if (startSeq === null) return;
    const h = connectEvents({
      afterSeq: startSeq,
      onEvent: (e) => {
        for (const k of invalidationsFor(e)) cache.invalidate(k);
      },
      onStatus: setSse,
      onReconnected: () => cache.invalidateAll(),
    });
    return () => h.close();
    // 只在首次拿到序号时连接；之后由 SSE 自己续传
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startSeq === null]);

  // 公司配置被移走等情况下接口回到向导模式：重新判断模式
  const needSetup = overview.status === 'error' && overview.data === undefined && /还没有公司/.test(overview.error);
  useEffect(() => {
    if (needSetup) cache.invalidate('setup');
  }, [needSetup, cache]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  useCommandHotkey(openPalette);
  const [inspectorOpen, setInspectorOpen] = useStoredFlag('minkgo_inspector_open', true);
  const [sidebarOpen, setSidebarOpen] = useStoredFlag('minkgo_sidebar_open', true);
  return (
    <Loadable entry={overview} label="公司概览" retry={() => cache.invalidate('overview')}>
      {(o) => {
        const bot = botOf(route, o.chief?.id ?? null);
        // 右栏：对话视图按开关显示员工检查器；任意视图带 ?task= 时显示任务详情
        const showInspector = route.task !== null || (bot !== null && inspectorOpen);
        return (
          <CanWrite.Provider value={o.access === 'boss'}>
            <div className={`shell ${sidebarOpen ? '' : 'no-sidebar'} ${showInspector ? 'with-inspector' : ''}`}>
              {sidebarOpen ? <BotSidebar overview={o} route={route} onSearch={openPalette} onCollapse={() => setSidebarOpen(false)} /> : null}
              <main className="center">
                {o.access !== 'boss' ? <div className="warn">只读访问：所有写操作已禁用。</div> : null}
                {bot !== null ? (
                  <BotChatPane
                    overview={o}
                    employeeId={bot}
                    threadId={route.thread}
                    inspectorOpen={inspectorOpen}
                    onToggleInspector={() => setInspectorOpen(!inspectorOpen)}
                    sidebarCollapsed={!sidebarOpen}
                    onExpandSidebar={() => setSidebarOpen(true)}
                  />
                ) : (
                  <div className="page-scroll">
                    {!sidebarOpen ? (
                      <button type="button" className="icon-btn" aria-label="展开左栏" onClick={() => setSidebarOpen(true)}>
                        <IconChevronRight size={15} />
                      </button>
                    ) : null}
                    {route.view === 'inbox' ? <Inbox overview={o} /> : null}
                    {route.view === 'plans' ? <PlansOverview overview={o} /> : null}
                    {route.view === 'plan' && route.id ? <PlanView id={route.id} overview={o} /> : null}
                    {route.view === 'project' && route.id ? <ProjectView id={route.id} overview={o} /> : null}
                    {route.view === 'usage' ? <UsageView overview={o} /> : null}
                    {route.view === 'review' && route.id ? <ReviewView taskId={route.id} /> : null}
                    {route.view === 'automations' ? <AutomationsView overview={o} /> : null}
                  </div>
                )}
              </main>
              {showInspector ? <Inspector route={route} employeeId={bot} threadId={route.thread} /> : null}
              <StatusBar overview={o} sse={sse} />
            </div>
            <CommandPalette overview={o} open={paletteOpen} onClose={() => setPaletteOpen(false)} />
            <ContextMenu onOpenPalette={openPalette} />
          </CanWrite.Provider>
        );
      }}
    </Loadable>
  );
}

