/**
 * Harbor 真实设置大弹窗（T019 / AC-7 & AC-8）：
 * - 由 useHarborShell() 的 settingsOpen / settingsTab / closeSettings 驱动；
 * - 使用原生 <dialog className="xkharbor-modal hb-modal hb-prefbox">（窄屏 ≤635px 自动切为单栏 <select>）；
 * - 关闭时自动先退出 top layer 再触发 closeSettings() 还原原页面输入框焦点；
 * - 严格只渲染真实生效的 9 组设置，绝无每日 USD 假开关、绝无 macOS 假通知开关、绝无 M2 审查假设置。
 */
import '../../styles/harbor-chat-settings.css';

import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { adapterLabel } from '../../lib/adapters.ts';
import { apiGet, apiPatch, apiPost } from '../../lib/api.ts';
import type { SendKeyMode, StartViewMode } from '../../lib/harbor-prefs.ts';
import { getHostPlatform, sleepGuardName } from '../../lib/host.ts';
import { THEME_LABEL, type ThemeMode } from '../../lib/theme.ts';
import { EXECUTION_MODE_LABEL } from '../../lib/trust.ts';
import type {
  AuditLevel,
  AuditStatusResponse,
  CompanyPatchRequest,
  DiagnosticsResponse,
  Overview,
  ProjectConfigSummary,
} from '../../lib/types.ts';
import { CanWrite, ErrorBox, fmtTime, Loadable } from '../common.tsx';
import { go, useAction, useCache, useQuery, useTheme } from '../hooks.tsx';
import { useCachedProjectTrusts } from '../ProjectTrust.tsx';
import {
  IconActivity,
  IconAlertTriangle,
  IconBlocks,
  IconBuilding,
  IconCheck,
  IconCircleCheck,
  IconDatabase,
  IconGauge,
  IconKeyboard,
  IconMonitor,
  IconMoon,
  IconPalette,
  IconPlug,
  IconSettings,
  IconShieldCheck,
  IconSun,
  IconX,
} from '../Icons.tsx';
import { McpBridgeModal } from '../McpBridgeModal.tsx';
import { CopyButton } from '../RichText.tsx';
import { DesktopUpdate } from './DesktopUpdate.tsx';
import { useHarborShell } from './shell-context.tsx';

export interface SettingsModalProps {
  readonly overview: Overview;
  readonly sse: 'connecting' | 'open' | 'reconnecting';
}

type SettingsKey =
  | 'appearance'
  | 'company'
  | 'tools'
  | 'trust'
  | 'concurrency'
  | 'audit'
  | 'privacy'
  | 'shortcuts'
  | 'diagnostics';

interface SettingsNavSpec {
  readonly key: SettingsKey;
  readonly label: string;
  readonly group: '通用' | '工作与治理' | '审计、数据与诊断';
  readonly icon: ReactNode;
}

const SETTINGS_NAV: readonly SettingsNavSpec[] = [
  { key: 'appearance', label: '外观与交互', group: '通用', icon: <IconPalette size={15} /> },
  { key: 'company', label: '工作区', group: '通用', icon: <IconBuilding size={15} /> },
  { key: 'shortcuts', label: '快捷键', group: '通用', icon: <IconKeyboard size={15} /> },
  { key: 'tools', label: '工具与模型', group: '工作与治理', icon: <IconBlocks size={15} /> },
  { key: 'trust', label: '权限与审批', group: '工作与治理', icon: <IconShieldCheck size={15} /> },
  { key: 'concurrency', label: '用量与并发', group: '工作与治理', icon: <IconGauge size={15} /> },
  { key: 'audit', label: '审计与留存', group: '审计、数据与诊断', icon: <IconDatabase size={15} /> },
  { key: 'privacy', label: '数据与隐私', group: '审计、数据与诊断', icon: <IconShieldCheck size={15} /> },
  { key: 'diagnostics', label: '连接与诊断', group: '审计、数据与诊断', icon: <IconActivity size={15} /> },
];

/** 兼容 shell-context.tsx 的 0..6 索引契约（含 COMPANY_SETTINGS_TAB=1 与 DIAGNOSTICS_SETTINGS_TAB=6） */
const SHELL_TAB_TO_KEY: readonly SettingsKey[] = [
  'appearance',
  'company',
  'trust',
  'concurrency',
  'audit',
  'shortcuts',
  'diagnostics',
];

interface CompanyApiResponse {
  readonly company: {
    readonly name: string;
    readonly mission?: string | null;
    readonly chief?: string | null;
    readonly autonomy: { readonly approvePlans: boolean };
    readonly concurrency: {
      readonly global: number;
      readonly perAdapterDefault: number;
      readonly perAdapter: Readonly<Record<string, number>>;
    };
    readonly automations: { readonly enabled: boolean };
    readonly audit: {
      readonly level: AuditLevel;
      readonly rawLogRetentionDays: number;
      readonly eventsRetentionDays?: number | null;
    };
  };
  readonly projects: readonly ProjectConfigSummary[];
}

const AUDIT_LABEL: Readonly<Record<AuditLevel, string>> = {
  off: '关闭（off）',
  metrics: '仅指标（metrics）',
  full: '指标 + 脱敏原始帧（full）',
};

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsModal(props: SettingsModalProps) {
  const shell = useHarborShell();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [activeKey, setActiveKey] = useState<SettingsKey>('appearance');
  const [mcpOpen, setMcpOpen] = useState(false);

  // 每次打开设置或外部传入新的 settingsTab 时对齐到对应分类
  useEffect(() => {
    if (!shell.settingsOpen) return;
    const mapped = SHELL_TAB_TO_KEY[shell.settingsTab] ?? 'appearance';
    setActiveKey(mapped);
  }, [shell.settingsOpen, shell.settingsTab]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (shell.settingsOpen && !dlg.open) {
      dlg.showModal();
    } else if (!shell.settingsOpen) {
      setMcpOpen(false);
      if (dlg.open) dlg.close();
    }
  }, [shell.settingsOpen]);

  const handleClose = () => {
    setMcpOpen(false);
    if (dialogRef.current?.open) dialogRef.current.close();
    shell.closeSettings();
  };

  const navigateAndClose = (target: Parameters<typeof go>[0]) => {
    handleClose();
    go(target);
  };

  if (!shell.settingsOpen) {
    return <dialog ref={dialogRef} className="xkharbor-modal hb-modal hb-prefbox" data-testid="settings-modal" />;
  }

  return (
    <>
      <dialog
        ref={dialogRef}
        className="xkharbor-modal hb-modal hb-prefbox"
        data-testid="settings-modal"
        aria-label="设置"
        onCancel={(e) => {
          e.preventDefault();
          handleClose();
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current) handleClose();
        }}
      >
        <SettingsModalBody
          overview={props.overview}
          sse={props.sse}
          activeKey={activeKey}
          onSelectKey={setActiveKey}
          onClose={handleClose}
          onNavigate={navigateAndClose}
          onOpenMcp={() => setMcpOpen(true)}
        />
      </dialog>
      <McpBridgeModal open={mcpOpen} onClose={() => setMcpOpen(false)} />
    </>
  );
}

function SettingsModalBody(props: {
  readonly overview: Overview;
  readonly sse: 'connecting' | 'open' | 'reconnecting';
  readonly activeKey: SettingsKey;
  readonly onSelectKey: (k: SettingsKey) => void;
  readonly onClose: () => void;
  readonly onNavigate: (target: Parameters<typeof go>[0]) => void;
  readonly onOpenMcp: () => void;
}) {
  const { overview: o, activeKey, onSelectKey, onClose, onNavigate, onOpenMcp } = props;
  const shell = useHarborShell();
  const canWrite = useContext(CanWrite) && !shell.offline && o.access === 'boss';
  const cache = useCache();

  const companyQuery = useQuery<CompanyApiResponse>('company-config', () => apiGet<CompanyApiResponse>('/api/company'));
  const auditQuery = useQuery<AuditStatusResponse>('audit-status', () => apiGet<AuditStatusResponse>('/api/audit/status'));
  const diagQuery = useQuery<DiagnosticsResponse>('diagnostics', () => apiGet<DiagnosticsResponse>('/api/diagnostics'));

  // 私有缓存键 'company-config' 不在 SSE 映射内：每次打开弹窗或 overview 公司/项目配置变化时主动刷新已缓存快照（冷加载不重复双发）
  const overviewConfigSig = `${o.company.name}|${o.company.mission ?? ''}|${o.company.autonomy.approvePlans}|${o.concurrency.limit}|${o.automations.enabled}|${o.projects.map((p) => `${p.id}:${p.name}:${p.executionMode ?? ''}`).join(',')}`;
  useEffect(() => {
    if (cache.get('company-config')?.status === 'ok') {
      cache.invalidate('company-config');
    }
  }, [cache, overviewConfigSig]);

  const currentMeta = SETTINGS_NAV.find((item) => item.key === activeKey) ?? SETTINGS_NAV[0]!;

  // 按分组生成左侧导航
  const groups = useMemo(() => {
    const order: Array<SettingsNavSpec['group']> = ['通用', '工作与治理', '审计、数据与诊断'];
    return order.map((g) => ({
      group: g,
      items: SETTINGS_NAV.filter((x) => x.group === g),
    }));
  }, []);

  return (
    <div className="hb-prefbox-frame">
      <div className="hb-prefhead">
        <div className="hb-row" style={{ gap: 10 }}>
          <IconSettings size={18} style={{ color: 'var(--hb-green)' }} />
          <h2>设置</h2>
        </div>
        <span className="hb-fill" />
        {!canWrite ? (
          <span className="hb-badge tone-gold">
            {shell.offline ? '离线已锁写' : '只读模式'}
          </span>
        ) : null}
        <button
          type="button"
          className="hb-btn hb-btn-sq"
          data-testid="settings-close-btn"
          aria-label="关闭设置"
          onClick={onClose}
        >
          <IconX size={17} />
        </button>
      </div>

      <div className="hb-prefbox-split">
        <nav className="hb-prefbox-nav" aria-label="设置分类">
          {groups.map((grp) => (
            <div key={grp.group} className="hb-prefgroup-block">
              <div className="hb-prefgroup">{grp.group}</div>
              {grp.items.map((item) => {
                const chosen = item.key === activeKey;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`hb-btn hb-prefnav-item ${chosen ? 'is-chosen' : ''}`}
                    data-testid={`settings-tab-${item.key}`}
                    aria-current={chosen ? 'page' : undefined}
                    onClick={() => onSelectKey(item.key)}
                  >
                    {item.icon}
                    <span className="hb-fill hb-clip">{item.label}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="hb-prefbody" data-testid={`settings-panel-${activeKey}`}>
          {/* 窄屏（≤635px）单栏分类选择器 */}
          <label className="hb-prefselect">
            <span>设置分类</span>
            <select
              aria-label="设置分类"
              data-testid="settings-mobile-select"
              value={activeKey}
              onChange={(e) => onSelectKey(e.target.value as SettingsKey)}
            >
              {SETTINGS_NAV.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <h2 className="hb-prefbody-title">{currentMeta.label}</h2>

          {activeKey === 'appearance' ? <AppearanceSection /> : null}
          {activeKey === 'company' ? <CompanySection overview={o} canWrite={canWrite} /> : null}
          {activeKey === 'tools' ? (
            <ToolsSection overview={o} onOpenTools={() => onNavigate({ view: 'tools' })} onOpenMcp={onOpenMcp} />
          ) : null}
          {activeKey === 'trust' ? (
            <TrustSection overview={o} onOpenTrust={() => onNavigate({ view: 'trust' })} />
          ) : null}
          {activeKey === 'concurrency' ? (
            <ConcurrencySection
              overview={o}
              canWrite={canWrite}
              companyEntry={companyQuery}
              onRetry={() => cache.invalidate('company-config')}
              onOpenUsage={() => onNavigate({ view: 'usage' })}
              onOpenSchedule={() => onNavigate({ view: 'schedule' })}
            />
          ) : null}
          {activeKey === 'audit' ? (
            <AuditSection
              canWrite={canWrite}
              companyEntry={companyQuery}
              auditEntry={auditQuery}
              onRetry={() => {
                cache.invalidate('audit-status');
                cache.invalidate('company-config');
              }}
            />
          ) : null}
          {activeKey === 'privacy' ? (
            <PrivacySection
              diagEntry={diagQuery}
              onRetry={() => cache.invalidate('diagnostics')}
              onOpenAudit={() => onSelectKey('audit')}
            />
          ) : null}
          {activeKey === 'shortcuts' ? <ShortcutsSection /> : null}
          {activeKey === 'diagnostics' ? (
            <DiagnosticsSection
              overview={o}
              sse={props.sse}
              diagEntry={diagQuery}
              onRetry={() => cache.invalidate('diagnostics')}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ── 1. 外观与交互 ── */

const THEME_PREVIEW_CARDS: ReadonlyArray<{
  readonly mode: ThemeMode;
  readonly sheet: string;
  readonly icon: ReactNode;
}> = [
  { mode: 'light', sheet: '#ffffff', icon: <IconSun size={14} /> },
  { mode: 'dark', sheet: '#17212a', icon: <IconMoon size={14} /> },
  { mode: 'system', sheet: 'linear-gradient(115deg, #ffffff 50%, #17212a 50%)', icon: <IconMonitor size={14} /> },
  { mode: 'clay', sheet: '#faf1dd', icon: <IconPalette size={14} /> },
];

/** 登录只对当前浏览器有效；这里给别的浏览器要一个一次性链接。复制不了时才把链接显示出来 */
function OtherBrowserLogin() {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [copied, setCopied] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const issue = async () => {
    setCopied(false);
    setLink(null);
    const r = await run(() => apiPost<{ url: string }>('/api/auth/login-link', {}));
    if (!r) return;
    try {
      await navigator.clipboard.writeText(r.url);
      setCopied(true);
    } catch {
      setLink(r.url);
    }
  };
  return (
    <section className="hb-pref-section" data-testid="settings-login-link">
      <h3>登录</h3>
      <div className="hb-card">
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>在其他浏览器登录</strong>
            <small>复制一个登录链接，到这台电脑的另一个浏览器里打开。只能用一次，10 分钟内有效；拿到链接的人能操作你的 XKeel，不要发给别人。</small>
          </div>
          <button type="button" className="hb-btn hb-btn-outline" disabled={!canWrite || pending} onClick={() => void issue()}>
            {pending ? '生成中…' : '复制登录链接'}
          </button>
        </div>
      </div>
      {copied ? <div className="hb-inline-ok" role="status">已复制，到另一个浏览器的地址栏粘贴打开。</div> : null}
      {link ? (
        <label className="hb-field">
          <span>没能自动复制，请手动复制：</span>
          <input aria-label="登录链接" readOnly value={link} onFocus={(e) => e.target.select()} />
        </label>
      ) : null}
      {error ? <ErrorBox message={error} /> : null}
    </section>
  );
}

function AppearanceSection() {
  const [themeMode, setThemeMode] = useTheme();
  const { prefs, updatePref, resetPrefs } = useHarborShell();

  return (
    <div className="hb-stack">
      <section className="hb-pref-section">
        <h3>主题外观</h3>
        <div className="hb-theme-grid" role="radiogroup" aria-label="选择主题">
          {THEME_PREVIEW_CARDS.map((card) => {
            const chosen = themeMode === card.mode;
            return (
              <button
                key={card.mode}
                type="button"
                role="radio"
                aria-checked={chosen}
                className={`hb-btn hb-theme-card ${chosen ? 'is-chosen' : ''}`}
                data-testid={`settings-theme-${card.mode}`}
                onClick={() => setThemeMode(card.mode)}
              >
                <div className="hb-theme-sample" style={{ background: card.sheet }}>
                  <span className="hb-theme-sample-side" />
                  <span className="hb-theme-sample-body" />
                </div>
                <span className="hb-row" style={{ gap: 6, width: '100%' }}>
                  {card.icon}
                  <span className="hb-fill hb-clip">{THEME_LABEL[card.mode]}</span>
                  {chosen ? <IconCircleCheck size={14} style={{ color: 'var(--hb-green)' }} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="hb-pref-section">
        <h3>工作台与交互</h3>
        <div className="hb-card">
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>海岸插画</strong>
              <small>工作台顶部显示随主题切换的日夜海岸景观。</small>
            </div>
            <SwitchControl
              checked={prefs.land}
              label="海岸插画"
              testId="pref-land"
              onToggle={() => updatePref('land', !prefs.land)}
            />
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>交接动效</strong>
              <small>协作图与界面中展示平滑的流动与交接动画。</small>
            </div>
            <SwitchControl
              checked={prefs.motion}
              label="交接动效"
              testId="pref-motion"
              onToggle={() => updatePref('motion', !prefs.motion)}
            />
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>紧凑列表</strong>
              <small>减小列表项与规则行的上下内边距，同屏展示更多信息。</small>
            </div>
            <SwitchControl
              checked={prefs.compact}
              label="紧凑列表"
              testId="pref-compact"
              onToggle={() => updatePref('compact', !prefs.compact)}
            />
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>发送快捷键</strong>
              <small>输入法（IME）组合选词期间始终不会误发送。</small>
            </div>
            <select
              aria-label="发送快捷键"
              data-testid="pref-send-key"
              value={prefs.sendKey}
              onChange={(e) => updatePref('sendKey', e.target.value as SendKeyMode)}
            >
              <option value="cmd_enter">⌘ / Ctrl + Enter 发送</option>
              <option value="enter">Enter 发送（Shift + Enter 换行）</option>
            </select>
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>默认启动页</strong>
              <small>访问空地址或新打开控制台时默认进入的页面。</small>
            </div>
            <select
              aria-label="默认启动页"
              data-testid="pref-start-view"
              value={prefs.startView}
              onChange={(e) => updatePref('startView', e.target.value as StartViewMode)}
            >
              <option value="home">工作台</option>
              <option value="inbox">收件箱</option>
              <option value="chat">协调 Agent 对话</option>
              <option value="flow">协作编排</option>
              <option value="projects">项目与任务</option>
            </select>
          </div>
        </div>
      </section>

      <OtherBrowserLogin />

      <div className="hb-spread">
        <span className="hb-fine">界面偏好保存在当前浏览器本机存储中，实时生效。</span>
        <button type="button" className="hb-btn hb-btn-quiet" onClick={resetPrefs}>
          恢复默认界面偏好
        </button>
      </div>
    </div>
  );
}

/* ── 2. 公司与工作区 ── */

function CompanySection(props: { readonly overview: Overview; readonly canWrite: boolean }) {
  const { overview: o, canWrite } = props;
  const [name, setName] = useState(o.company.name);
  const [mission, setMission] = useState(o.company.mission ?? '');
  const [approvePlans, setApprovePlans] = useState(o.company.autonomy.approvePlans);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const { run, pending, error } = useAction();

  useEffect(() => {
    setName(o.company.name);
    setMission(o.company.mission ?? '');
    setApprovePlans(o.company.autonomy.approvePlans);
  }, [o.company.name, o.company.mission, o.company.autonomy.approvePlans]);

  const patchCompany = (body: CompanyPatchRequest, okText: string, onSuccess?: () => void) => {
    if (!canWrite) return;
    setSavedMsg(null);
    void run(() => apiPatch('/api/company', body), ['overview', 'company-config', 'audit-status', 'diagnostics']).then((res) => {
      if (res) {
        onSuccess?.();
        setSavedMsg(okText);
      }
    });
  };

  return (
    <div className="hb-stack">
      <section className="hb-pref-section">
        <h3>工作区资料（写入 .xkeel/company.yaml 并自动提交工作区 Git）</h3>
        <form
          className="hb-card hb-pad hb-stack"
          data-testid="settings-company-form"
          onSubmit={(e) => {
            e.preventDefault();
            patchCompany({ name: name.trim(), mission: mission.trim() || null }, '工作区资料已保存并热重载生效。');
          }}
        >
          <label className="hb-field">
            <span>工作区名称</span>
            <input
              aria-label="工作区名称"
              value={name}
              disabled={!canWrite || pending}
              maxLength={100}
              required
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="hb-field">
            <span>工作区说明（可选）</span>
            <textarea
              aria-label="工作区说明"
              rows={3}
              maxLength={500}
              disabled={!canWrite || pending}
              placeholder="简述工作目标与协作原则，会注入协调 Agent 与 Bot 上下文…"
              value={mission}
              onChange={(e) => setMission(e.target.value)}
            />
          </label>
          {error ? <ErrorBox message={error} /> : null}
          {savedMsg ? (
            <div className="hb-inline-ok" role="status" data-testid="settings-company-saved">
              <IconCheck size={14} />
              <span>{savedMsg}</span>
            </div>
          ) : null}
          <div className="hb-spread">
            <span className="hb-fine">修改由服务端 Zod 校验后写入工作区仓库，刷新页面持久化保留。</span>
            <button
              type="submit"
              className="hb-btn hb-btn-primary"
              data-testid="settings-company-save"
              disabled={!canWrite || pending || !name.trim()}
            >
              {pending ? '保存中…' : '保存工作区资料'}
            </button>
          </div>
        </form>
      </section>

      <section className="hb-pref-section">
        <h3>工作区与计划自主权</h3>
        <div className="hb-card">
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>计划自动审批（autonomy.approvePlans）</strong>
              <small>
                关闭时（推荐），协调 Agent 拆解完计划必须由你在收件箱批准才会开始执行；开启后新计划拆解完成即自动进入执行。
              </small>
            </div>
            <SwitchControl
              checked={approvePlans}
              disabled={!canWrite || pending}
              label="计划自动审批"
              testId="settings-approve-plans"
              onToggle={() => {
                const next = !approvePlans;
                patchCompany(
                  { autonomy: { approvePlans: next } },
                  next ? '已开启计划自动审批。' : '已切换为计划需你人工批准。',
                  () => setApprovePlans(next),
                );
              }}
            />
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>工作区仓库目录（只读）</strong>
              <small>
                <code className="hb-mono-inline">{o.company.dir}</code>
              </small>
            </div>
            <CopyButton text={o.company.dir} label="复制路径" className="hb-btn hb-btn-outline" />
          </div>
        </div>
      </section>
    </div>
  );
}

/* ── 3. 工具与模型 ── */

function ToolsSection(props: {
  readonly overview: Overview;
  readonly onOpenTools: () => void;
  readonly onOpenMcp: () => void;
}) {
  const { overview: o } = props;
  const onlineCount = o.adapters.filter((a) => a.online).length;
  const offlineCount = o.adapters.length - onlineCount;

  return (
    <div className="hb-stack">
      <div className="hb-card">
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>本机引擎与可用模型</strong>
            <small>
              已探测 {o.adapters.length} 个引擎（{onlineCount} 个在线{offlineCount > 0 ? ` · ${offlineCount} 个离线/熔断` : ''}），可查看模型目录、恢复熔断与查看 5 款国产 ACP 受控边界。
            </small>
          </div>
          <button type="button" className="hb-btn hb-btn-primary" data-testid="settings-go-tools" onClick={props.onOpenTools}>
            前往工具与模型
          </button>
        </div>
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>外部 IDE / 桌面端 MCP 接入</strong>
            <small>生成本机 /mcp/client 配置 JSON，一键复制或轮换内存凭据，接入 WorkBuddy、码道 IDE、Trae、Cursor 等。</small>
          </div>
          <button type="button" className="hb-btn hb-btn-outline" data-testid="settings-open-mcp" onClick={props.onOpenMcp}>
            <IconPlug size={14} />
            配置 MCP 接入
          </button>
        </div>
      </div>

      {o.adapters.length > 0 ? (
        <section className="hb-pref-section">
          <h3>当前引擎状态一览</h3>
          <div className="hb-card">
            {o.adapters.map((a) => (
              <div key={a.type} className="hb-rule">
                <div className="hb-fill">
                  <strong>{adapterLabel(a.type)}</strong>
                  <small>
                    <code>{a.type}</code>
                    {a.consecutiveFailures > 0 ? ` · 连续失败 ${a.consecutiveFailures} 次` : ''}
                  </small>
                </div>
                <span className={`hb-pill ${a.online ? 'tone-green' : 'tone-hot'}`}>{a.online ? '在线' : '离线 / 熔断'}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/* ── 4. 权限与审批 ── */

function TrustSection(props: { readonly overview: Overview; readonly onOpenTrust: () => void }) {
  const { overview: o } = props;
  const trustSummary = useCachedProjectTrusts(o, true);
  return (
    <div className="hb-stack">
      <div className="hb-card">
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>项目执行权限、无沙箱租期与安全冻结</strong>
            <small>管理各项目受控沙箱模式、30d/14d 无沙箱租期授权/续期/撤销，以及主仓异常变更后的安全冻结解冻。</small>
          </div>
          <button type="button" className="hb-btn hb-btn-primary" data-testid="settings-go-trust" onClick={props.onOpenTrust}>
            管理执行权限
          </button>
        </div>
      </div>

      <section className="hb-pref-section">
        <h3>全局审批与安全护栏（强制生效）</h3>
        <div className="hb-card">
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>自由咨询物理只读</strong>
              <small>Bot 对话咨询模式禁止写文件与修改工作区。</small>
            </div>
            <span className="hb-badge tone-green">强制</span>
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>任务隔离执行</strong>
              <small>所有代码任务都在独立 Git Worktree 中执行，合并主分支必须经你确认。</small>
            </div>
            <span className="hb-badge tone-green">强制</span>
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>高风险操作逐次审批</strong>
              <small>删除、发布、越权目录访问等高危操作必须由你在收件箱明确允许或拒绝。</small>
            </div>
            <span className="hb-badge tone-hot">必须审批</span>
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>无沙箱授权二次确认边界</strong>
              <small>禁止通过配置文件或 CLI 开启无沙箱模式，仅可在「执行权限」页输入项目名二次确认并绑定租期。</small>
            </div>
            <span className="hb-badge tone-gold">受控</span>
          </div>
        </div>
      </section>

      {o.projects.length > 0 ? (
        <section className="hb-pref-section">
          <h3>项目实时生效执行模式（实测 /api/projects/:id/trust）</h3>
          <div className="hb-card" data-testid="settings-trust-projects">
            {o.projects.map((p) => {
              const trust = trustSummary.views.get(p.id);
              const trustErr = trustSummary.errors.get(p.id);
              return (
                <div key={p.id} className="hb-rule" data-testid={`settings-trust-project-${p.id}`}>
                  <div className="hb-fill">
                    <strong>{p.name}</strong>
                    <small>
                      <code>{p.id}</code>
                      {trustErr
                        ? ` · 权限接口异常：${trustErr}`
                        : trust?.isUnsandboxed && trust.remainingLabel
                          ? ` · 无沙箱租期剩余 ${trust.remainingLabel}`
                          : trust && !trust.supported
                            ? ' · 仅 YAML 基线（后端未启用实时租期接口）'
                            : ''}
                    </small>
                  </div>
                  {trustErr ? (
                    <span className="hb-badge tone-gold">状态未知</span>
                  ) : !trust ? (
                    <span className="hb-badge tone-dim">核验中…</span>
                  ) : trust.isUnsandboxed ? (
                    <span className="hb-badge tone-hot">无沙箱生效中</span>
                  ) : !trust.supported ? (
                    <span className="hb-badge tone-dim">YAML 基线 · {EXECUTION_MODE_LABEL[trust.yamlMode]}</span>
                  ) : (
                    <span className="hb-badge tone-green">{EXECUTION_MODE_LABEL[trust.effectiveMode]}</span>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/* ── 5. 用量与并发 ── */

function ConcurrencySection(props: {
  readonly overview: Overview;
  readonly canWrite: boolean;
  readonly companyEntry: ReturnType<typeof useQuery<CompanyApiResponse>>;
  readonly onRetry: () => void;
  readonly onOpenUsage: () => void;
  readonly onOpenSchedule: () => void;
}) {
  const { overview: o, canWrite, companyEntry, onRetry } = props;
  const perAdapterEntries = Object.entries(o.concurrency.perAdapter ?? {});

  return (
    <div className="hb-stack">
      <div className="hb-card">
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>用量与 Token 台账</strong>
            <small>只汇总工具真实上报的 Token、耗时与已知金额（不做虚假估价或本地 USD 假告警）。</small>
          </div>
          <div className="hb-wrap" style={{ gap: 6 }}>
            <button type="button" className="hb-btn hb-btn-outline" onClick={props.onOpenSchedule}>
              运行调度
            </button>
            <button type="button" className="hb-btn hb-btn-primary" data-testid="settings-go-usage" onClick={props.onOpenUsage}>
              查看用量明细
            </button>
          </div>
        </div>
      </div>

      <section className="hb-pref-section">
        <h3>并发上限与调度开关</h3>
        <Loadable entry={companyEntry} label="工作区并发配置" retry={onRetry}>
          {(cfg) => <ConcurrencyForm overview={o} canWrite={canWrite} company={cfg.company} />}
        </Loadable>
      </section>

      {perAdapterEntries.length > 0 ? (
        <section className="hb-pref-section">
          <h3>各引擎当前槽位占用</h3>
          <div className="hb-card">
            {perAdapterEntries.map(([adapter, slot]) => (
              <div key={adapter} className="hb-rule">
                <div className="hb-fill">
                  <strong>{adapterLabel(adapter)}</strong>
                  <small><code>{adapter}</code></small>
                </div>
                <span className="hb-badge tone-dim hb-tabular">
                  {slot.used} / {slot.limit}
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

function ConcurrencyForm(props: {
  readonly overview: Overview;
  readonly canWrite: boolean;
  readonly company: CompanyApiResponse['company'];
}) {
  const { overview: o, canWrite, company } = props;
  const { run, pending, error } = useAction();

  const [globalLimit, setGlobalLimit] = useState(company.concurrency.global);
  const [perAdapterDefault, setPerAdapterDefault] = useState(company.concurrency.perAdapterDefault);
  const [autoEnabled, setAutoEnabled] = useState(company.automations.enabled);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    setGlobalLimit(company.concurrency.global);
    setPerAdapterDefault(company.concurrency.perAdapterDefault);
    setAutoEnabled(company.automations.enabled);
  }, [company.concurrency.global, company.concurrency.perAdapterDefault, company.automations.enabled]);

  const saveConcurrency = () => {
    if (!canWrite) return;
    setSavedMsg(null);
    const g = Math.min(32, Math.max(1, Math.round(globalLimit)));
    const p = Math.min(16, Math.max(1, Math.round(perAdapterDefault)));
    void run(
      () =>
        apiPatch('/api/company', {
          concurrency: { global: g, perAdapterDefault: p },
          automations: { enabled: autoEnabled },
        }),
      ['overview', 'company-config', 'automations'],
    ).then((res) => {
      if (res) setSavedMsg('并发上限与自动化调度配置已保存并生效。');
    });
  };

  return (
    <div className="hb-card">
      <div className="hb-rule">
        <div className="hb-fill">
          <strong>全局并发上限（1–32）</strong>
          <small>
            当前占用 {o.concurrency.used} / {o.concurrency.limit} 个槽位；包含协调 Agent、Bot 任务与对话轮次。
          </small>
        </div>
        <input
          type="number"
          aria-label="全局并发上限"
          data-testid="settings-concurrency-global"
          min={1}
          max={32}
          style={{ width: 92 }}
          disabled={!canWrite || pending}
          value={globalLimit}
          onChange={(e) => setGlobalLimit(Number(e.target.value))}
        />
      </div>
      <div className="hb-rule">
        <div className="hb-fill">
          <strong>单引擎默认并发上限（1–16）</strong>
          <small>同一本机工具（如 Claude Code / Codex）同时运行的槽位上限，同时受全局上限约束。</small>
        </div>
        <input
          type="number"
          aria-label="单引擎默认并发上限"
          data-testid="settings-concurrency-per-adapter"
          min={1}
          max={16}
          style={{ width: 92 }}
          disabled={!canWrite || pending}
          value={perAdapterDefault}
          onChange={(e) => setPerAdapterDefault(Number(e.target.value))}
        />
      </div>
      <div className="hb-rule">
        <div className="hb-fill">
          <strong>定时自动化全局总开关</strong>
          <small>关闭后所有定时规则暂停触发与试跑（当前共 {o.automations.count} 条规则）。</small>
        </div>
        <SwitchControl
          checked={autoEnabled}
          disabled={!canWrite || pending}
          label="定时自动化全局总开关"
          testId="settings-automations-enabled"
          onToggle={() => setAutoEnabled((v) => !v)}
        />
      </div>
      <div className="hb-rule">
        <div className="hb-fill">
          {error ? <ErrorBox message={error} /> : null}
          {savedMsg ? (
            <div className="hb-inline-ok" role="status" data-testid="settings-concurrency-saved">
              <IconCheck size={14} />
              <span>{savedMsg}</span>
            </div>
          ) : (
            <small>{canWrite ? '保存后写入 .xkeel/company.yaml 并立即热重载。' : '当前为只读或离线状态，禁止修改并发上限。'}</small>
          )}
        </div>
        <button
          type="button"
          className="hb-btn hb-btn-primary"
          data-testid="settings-concurrency-save"
          disabled={!canWrite || pending}
          onClick={saveConcurrency}
        >
          {pending ? '保存中…' : '保存并发配置'}
        </button>
      </div>
    </div>
  );
}

/* ── 6. 审计与留存 ── */

function AuditSection(props: {
  readonly canWrite: boolean;
  readonly companyEntry: ReturnType<typeof useQuery<CompanyApiResponse>>;
  readonly auditEntry: ReturnType<typeof useQuery<AuditStatusResponse>>;
  readonly onRetry: () => void;
}) {
  const { canWrite, companyEntry, auditEntry, onRetry } = props;

  return (
    <div className="hb-stack">
      <Loadable entry={auditEntry} label="审计状态" retry={onRetry}>
        {(st) => (
          <>
            {st.envLocked ? (
              <div className="hb-warn-callout" role="alert" data-testid="audit-env-locked">
                <IconAlertTriangle size={16} />
                <div>
                  <strong>环境变量急停锁已生效（XKEEL_AUDIT_LEVEL=off）</strong>
                  <p className="hb-fine" style={{ marginTop: 3 }}>
                    Daemon 启动时检测到 <code>XKEEL_AUDIT_LEVEL=off</code>，当前强制关闭全部本地审计与原始帧落盘。你可以预先编辑配置文件，但不会突破环境变量急停生效态。
                  </p>
                </div>
              </div>
            ) : null}

            <div className="hb-card">
              <div className="hb-rule">
                <div className="hb-fill">
                  <strong>当前生效审计档位</strong>
                  <small>100% 纯本地 SQLite 与脱敏文件，零云端上报，零额外 LLM Token 消耗。</small>
                </div>
                <span className={`hb-pill ${st.level === 'off' ? 'tone-dim' : st.level === 'full' ? 'tone-gold' : 'tone-green'}`}>
                  {AUDIT_LABEL[st.level]}
                </span>
              </div>
              <div className="hb-rule">
                <div className="hb-fill">
                  <strong>脱敏原始帧日志（raw-log）</strong>
                  <small>
                    保留 {st.rawLogRetentionDays} 天
                    {st.rawLogOverride ? ` · 当前被环境变量 XKEEL_RAW_LOG=${st.rawLogOverride} 覆盖` : ''}
                  </small>
                </div>
                <span className={`hb-badge ${st.rawLogEnabled ? 'tone-gold' : 'tone-dim'}`}>
                  {st.rawLogEnabled ? '记录中' : '未开启'}
                </span>
              </div>
              <div className="hb-rule">
                <div className="hb-fill">
                  <strong>运行事件保留期</strong>
                  <small>控制 SQLite 事件表保留天数</small>
                </div>
                <span className="hb-badge tone-dim">
                  {st.eventsRetentionDays ? `${st.eventsRetentionDays} 天` : '不自动清理'}
                </span>
              </div>
            </div>
          </>
        )}
      </Loadable>

      <Loadable entry={companyEntry} label="工作区与项目审计配置" retry={onRetry}>
        {(cfg) => <AuditConfigPanels canWrite={canWrite} companyAudit={cfg.company.audit} projects={cfg.projects} />}
      </Loadable>
    </div>
  );
}

function AuditConfigPanels(props: {
  readonly canWrite: boolean;
  readonly companyAudit: CompanyApiResponse['company']['audit'];
  readonly projects: readonly ProjectConfigSummary[];
}) {
  const { canWrite, companyAudit, projects } = props;
  const companyAction = useAction();
  const projectAction = useAction();

  const [level, setLevel] = useState<AuditLevel>(companyAudit.level);
  const [rawDays, setRawDays] = useState<number>(companyAudit.rawLogRetentionDays);
  const [eventsDays, setEventsDays] = useState<string>(
    companyAudit.eventsRetentionDays != null ? String(companyAudit.eventsRetentionDays) : '',
  );
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [validationErr, setValidationErr] = useState<string | null>(null);
  const [projSavingId, setProjSavingId] = useState<string | null>(null);

  useEffect(() => {
    setLevel(companyAudit.level);
    setRawDays(companyAudit.rawLogRetentionDays);
    setEventsDays(companyAudit.eventsRetentionDays != null ? String(companyAudit.eventsRetentionDays) : '');
  }, [companyAudit.level, companyAudit.rawLogRetentionDays, companyAudit.eventsRetentionDays]);

  const saveCompanyAudit = () => {
    if (!canWrite) return;
    setSavedMsg(null);
    setValidationErr(null);
    if (!Number.isFinite(rawDays) || rawDays < 1 || rawDays > 365) {
      setValidationErr('原始帧保留天数必须为 1–365 之间的整数。');
      return;
    }
    const parsedRaw = Math.round(rawDays);
    const trimmedEvents = eventsDays.trim();
    let parsedEvents: number | null = null;
    if (trimmedEvents !== '') {
      const n = Number(trimmedEvents);
      if (!Number.isInteger(n) || n < 1 || n > 3650) {
        setValidationErr('事件保留天数必须为 1–3650 之间的整数，或留空表示不自动清理。');
        return;
      }
      parsedEvents = n;
    }
    void companyAction
      .run(
        () =>
          apiPatch('/api/company', {
            audit: {
              level,
              rawLogRetentionDays: parsedRaw,
              eventsRetentionDays: parsedEvents,
            },
          }),
        ['overview', 'company-config', 'audit-status', 'diagnostics'],
      )
      .then((res) => {
        if (res) setSavedMsg('工作区默认审计档位与留存期限已保存。');
      });
  };

  const updateProjectAudit = (projectId: string, nextValue: string) => {
    if (!canWrite) return;
    setProjSavingId(projectId);
    setSavedMsg(null);
    setValidationErr(null);
    const auditLevel = nextValue === '' ? null : (nextValue as AuditLevel);
    void projectAction
      .run(
        () => apiPatch(`/api/projects/${encodeURIComponent(projectId)}`, { auditLevel }),
        ['overview', 'company-config', 'audit-status', 'diagnostics'],
      )
      .then((res) => {
        if (res) setSavedMsg(`已更新项目「${projectId}」审计覆盖配置。`);
      })
      .finally(() => setProjSavingId(null));
  };

  return (
    <>
      <section className="hb-pref-section">
        <h3>工作区默认审计配置</h3>
        <div className="hb-card">
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>默认审计档位</strong>
              <small>off 关闭；metrics 记录缓存/思考 Token 与脱敏工具计数；full 额外落盘强脱敏原始帧。</small>
            </div>
            <select
              aria-label="工作区默认审计档位"
              data-testid="settings-audit-level"
              disabled={!canWrite || companyAction.pending}
              value={level}
              onChange={(e) => setLevel(e.target.value as AuditLevel)}
            >
              <option value="off">关闭（off）</option>
              <option value="metrics">仅指标（metrics）</option>
              <option value="full">指标 + 脱敏原始帧（full）</option>
            </select>
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>原始帧保留天数（1–365）</strong>
              <small>仅在开启原始帧记录时生效，超期自动清理。</small>
            </div>
            <input
              type="number"
              aria-label="原始帧保留天数"
              data-testid="settings-audit-raw-days"
              min={1}
              max={365}
              style={{ width: 96 }}
              disabled={!canWrite || companyAction.pending}
              value={rawDays}
              onChange={(e) => setRawDays(Number(e.target.value))}
            />
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              <strong>事件保留天数（留空表示不自动清理）</strong>
              <small>可填写 1–3650 天，留空则永久保留本地事件索引。</small>
            </div>
            <input
              type="number"
              aria-label="事件保留天数"
              data-testid="settings-audit-events-days"
              min={1}
              max={3650}
              placeholder="不自动清理"
              style={{ width: 120 }}
              disabled={!canWrite || companyAction.pending}
              value={eventsDays}
              onChange={(e) => setEventsDays(e.target.value)}
            />
          </div>
          <div className="hb-rule">
            <div className="hb-fill">
              {validationErr ? <ErrorBox message={validationErr} /> : null}
              {companyAction.error ? <ErrorBox message={companyAction.error} /> : null}
              {projectAction.error ? <ErrorBox message={projectAction.error} /> : null}
              {savedMsg ? (
                <div className="hb-inline-ok" role="status" data-testid="settings-audit-saved">
                  <IconCheck size={14} />
                  <span>{savedMsg}</span>
                </div>
              ) : (
                <small>保存后提交工作区 Git 并热重载生效。</small>
              )}
            </div>
            <button
              type="button"
              className="hb-btn hb-btn-primary"
              data-testid="settings-audit-save"
              disabled={!canWrite || companyAction.pending}
              onClick={saveCompanyAudit}
            >
              {companyAction.pending ? '保存中…' : '保存审计配置'}
            </button>
          </div>
        </div>
      </section>

      <section className="hb-pref-section">
        <h3>单项目审计覆盖</h3>
        {projects.length === 0 ? (
          <div className="hb-info">当前还没有项目。</div>
        ) : (
          <div className="hb-card">
            {projects.map((p) => {
              const curLevel = p.auditLevel ?? '';
              const saving = projSavingId === p.id && projectAction.pending;
              return (
                <div key={p.id} className="hb-rule">
                  <div className="hb-fill">
                    <strong>{p.name}</strong>
                    <small><code>{p.id}</code></small>
                  </div>
                  <select
                    aria-label={`项目 ${p.name} 审计档位`}
                    data-testid={`settings-project-audit-${p.id}`}
                    disabled={!canWrite || saving}
                    value={curLevel}
                    onChange={(e) => updateProjectAudit(p.id, e.target.value)}
                  >
                    <option value="">继承工作区默认</option>
                    <option value="off">强制关闭（off）</option>
                    <option value="metrics">仅指标（metrics）</option>
                    <option value="full">指标 + 脱敏原始帧（full）</option>
                  </select>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}

/* ── 7. 数据与隐私 ── */

function PrivacySection(props: {
  readonly diagEntry: ReturnType<typeof useQuery<DiagnosticsResponse>>;
  readonly onRetry: () => void;
  readonly onOpenAudit: () => void;
}) {
  return (
    <div className="hb-stack">
      <Loadable entry={props.diagEntry} label="备份与存储信息" retry={props.onRetry}>
        {(d) => (
          <>
            <section className="hb-pref-section" style={{ marginTop: 0 }}>
              <h3>迁移前数据库自动备份清单</h3>
              {d.backups.length === 0 ? (
                <div className="hb-info" data-testid="settings-backups-empty">
                  当前尚无迁移前数据库备份文件（数据库会在未来版本结构升级迁移前自动生成快照，仅保存在本机运行目录 <code>{d.dataDirName}/backups</code>）。
                </div>
              ) : (
                <div className="hb-card" data-testid="settings-backups-list">
                  {d.backups.map((b) => (
                    <div key={b.name} className="hb-rule">
                      <div className="hb-fill">
                        <strong><code>{b.name}</code></strong>
                        <small className="hb-tabular">{fmtTime(b.modifiedAt)}</small>
                      </div>
                      <span className="hb-badge tone-dim hb-tabular">{fmtBytes(b.sizeBytes)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="hb-pref-section">
              <h3>本机存储与隐私边界</h3>
              <div className="hb-card">
                <div className="hb-rule">
                  <div className="hb-fill">
                    <strong>工作区 Git 仓库（{d.companyDirName}）</strong>
                    <small>保存工作区配置、花名册、Bot 人设、工作记忆与知识库，每次变更均有 Git 提交记录可回溯。</small>
                  </div>
                  <span className="hb-badge tone-green">仅存本机</span>
                </div>
                <div className="hb-rule">
                  <div className="hb-fill">
                    <strong>运行态数据库（{d.dataDirName}）</strong>
                    <small>本地 SQLite 保存计划、任务、会话与事件流；不包含任何外部 AI 工具账号密码。</small>
                  </div>
                  <span className="hb-badge tone-green">仅存本机</span>
                </div>
                <div className="hb-rule">
                  <div className="hb-fill">
                    <strong>本地审计日志</strong>
                    <small>默认关闭，开启后也仅留存本机并执行凭据/Token 脱敏。</small>
                  </div>
                  <button type="button" className="hb-btn hb-btn-outline" onClick={props.onOpenAudit}>
                    审计与留存
                  </button>
                </div>
              </div>
            </section>
          </>
        )}
      </Loadable>
    </div>
  );
}

/* ── 8. 快捷键 ── */

function ShortcutsSection() {
  const { prefs } = useHarborShell();
  const isEnterSend = prefs.sendKey === 'enter';

  const rows: ReadonlyArray<readonly [string, string, string]> = [
    ['全局搜索与快速跳转', '随时打开命令面板直达页面、Bot、项目、计划或切换主题', '⌘ K / Ctrl K'],
    ['打开或关闭设置', '关闭后自动还原原页面输入框焦点与光标位置', '⌘ , / Ctrl ,'],
    ['关闭弹窗 / 退出全屏', '关闭模态弹窗、命令面板、移动端导航抽屉或退出协作图全屏', 'Esc'],
    ['发送对话消息', 'IME 输入法组合选词期间自动拦截，不会误发送', isEnterSend ? 'Enter' : '⌘ Enter / Ctrl Enter'],
    ['对话输入框换行', '在多行消息中插入换行符', isEnterSend ? 'Shift + Enter' : 'Enter'],
  ];

  return (
    <div className="hb-card">
      {rows.map(([title, desc, keyText]) => (
        <div key={title} className="hb-rule">
          <div className="hb-fill">
            <strong>{title}</strong>
            <small>{desc}</small>
          </div>
          <kbd>{keyText}</kbd>
        </div>
      ))}
    </div>
  );
}

/* ── 9. 连接与诊断（含 T013 DesktopUpdate variant="settings"） ── */

function DiagnosticsSection(props: {
  readonly overview: Overview;
  readonly sse: 'connecting' | 'open' | 'reconnecting';
  readonly diagEntry: ReturnType<typeof useQuery<DiagnosticsResponse>>;
  readonly onRetry: () => void;
}) {
  const { overview: o, sse, diagEntry, onRetry } = props;
  const hostPlatform = getHostPlatform();
  const guardName = sleepGuardName(hostPlatform);

  const sseLabel = sse === 'open' ? '实时连接正常' : sse === 'reconnecting' ? '连接已中断（正在重连）' : '正在建立连接…';
  const sseTone = sse === 'open' ? 'green' : sse === 'reconnecting' ? 'hot' : 'gold';

  const summaryText = useMemo(() => {
    const d = diagEntry.status === 'ok' ? diagEntry.data : null;
    const sg = d?.sleepGuard ?? o.sleepGuard ?? null;
    const payload = {
      version: d?.version ?? 'unknown',
      gitSha: d?.gitSha ?? null,
      port: d?.port ?? null,
      companyDirName: d?.companyDirName ?? null,
      dataDirName: d?.dataDirName ?? null,
      sse,
      access: o.access,
      sleepGuard: sg,
      auditLevel: d?.auditStatus.level ?? null,
      auditEnvLocked: d?.auditStatus.envLocked ?? null,
      backupsCount: d?.backups.length ?? null,
      adapters: (d?.adapters ?? o.adapters).map((a) => ({
        type: a.type,
        online: a.online,
        consecutiveFailures: a.consecutiveFailures,
      })),
    };
    return JSON.stringify(payload, null, 2);
  }, [diagEntry, o, sse]);

  return (
    <div className="hb-stack">
      {/* T013 桌面端轻量更新检查与升级指引（浏览器模式下自动隐藏返回 null） */}
      <div className="hb-card">
        <DesktopUpdate variant="settings" />
        <div className="hb-rule">
          <div className="hb-fill">
            <strong>实时事件流（SSE）</strong>
            <small>用于实时推送任务跃迁、审批、对话回复与状态失效刷新。</small>
          </div>
          <span className={`hb-pill tone-${sseTone}`}>{sseLabel}</span>
        </div>
      </div>

      <Loadable entry={diagEntry} label="运行态诊断" retry={onRetry}>
        {(d) => (
          <>
            <section className="hb-pref-section">
              <h3>服务与运行环境</h3>
              <div className="hb-card">
                <div className="hb-rule">
                  <div className="hb-fill">
                    <strong>XKeel Daemon 版本</strong>
                    <small>Git SHA：{d.gitSha ? <code>{d.gitSha.slice(0, 12)}</code> : '未注入（非 Git 构建）'}</small>
                  </div>
                  <span className="hb-badge tone-green hb-tabular">v{d.version}</span>
                </div>
                <div className="hb-rule">
                  <div className="hb-fill">
                    <strong>本机监听地址</strong>
                    <small>仅绑定本地回环接口，不对外网开放。</small>
                  </div>
                  <code className="hb-tabular">127.0.0.1:{d.port}</code>
                </div>
                <div className="hb-rule">
                  <div className="hb-fill">
                    <strong>{hostPlatform ? `系统防休眠守卫（${guardName}）` : '系统防休眠守卫'}</strong>
                    <small>
                      {d.sleepGuard.reason
                        ? d.sleepGuard.reason
                        : d.sleepGuard.supported
                          ? d.sleepGuard.active
                            ? '当前有活跃任务或过夜运行，正在阻止系统自动休眠。'
                            : '环境支持，当前空闲待机（有任务运行时自动开启）。'
                          : `当前操作系统不支持${guardName}。`}
                    </small>
                  </div>
                  <span
                    className={`hb-pill ${d.sleepGuard.active ? 'tone-green' : d.sleepGuard.supported ? 'tone-dim' : 'tone-gold'}`}
                  >
                    {d.sleepGuard.active ? '运行中' : d.sleepGuard.supported ? '就绪待机' : '不支持'}
                  </span>
                </div>
              </div>
            </section>

            <section className="hb-pref-section">
              <div className="hb-spread" style={{ marginBottom: 8 }}>
                <h3>脱敏诊断摘要（不含凭据、Token 或绝对路径）</h3>
                <CopyButton text={summaryText} label="复制诊断摘要" className="hb-btn hb-btn-outline" />
              </div>
              <pre className="hb-diag-pre" data-testid="settings-diag-summary">
                {summaryText}
              </pre>
            </section>
          </>
        )}
      </Loadable>
    </div>
  );
}

/* ── 通用 Switch 原子控件 ── */

function SwitchControl(props: {
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly label: string;
  readonly testId?: string;
  readonly onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      data-testid={props.testId}
      disabled={props.disabled}
      className={`hb-btn hb-switch ${props.checked ? 'is-on' : ''}`}
      onClick={props.onToggle}
    >
      <span />
    </button>
  );
}
