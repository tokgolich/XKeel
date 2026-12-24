/**
 * Harbor 早晨工作台（T016 / AC-4 / AC-8）：
 * - 顶部日夜自适应海岸灯塔 Banner（遵循 prefs.land 开关，纯前端 Canvas 矢量绘制，零网络图片）；
 * - 「待你处理」Top3 卡片（真实 GET /api/inbox 排序，与下方协作图节点双向悬停/聚焦高亮联动）；
 * - 还没有项目和任务时只显示「和 Bot 对话」「选择仓库」；
 * - 「协作现场」嵌入 OrchestraCanvas（自动选用最活跃进行中计划，没有计划时不显示）；
 * - 下方真实「项目进度」「团队现场」「今日费用（不估价）」与「快速发消息」（发给协调 Agent，没有时发给最近聊过的 Bot）。
 */
import '../../styles/harbor-flow.css';

import { useContext, useEffect, useMemo, useRef, useState } from 'react';

import { STATE_LABEL } from '../../lib/actions.ts';
import { apiGet, apiPatch, apiPost } from '../../lib/api.ts';
import { quickChatTarget, isPersonalProject } from '../../lib/bots.ts';
import { DEFAULT_HARBOR_PREFS } from '../../lib/harbor-prefs.ts';
import { buildInbox, KIND_LABEL, type InboxItem, type TrippedAutomation } from '../../lib/inbox.ts';
import { frozenPlansCountOf } from '../../lib/trust.ts';
import type { FrozenPlanInboxItem, Overview, PlanRow, ProposalRow, TaskRow } from '../../lib/types.ts';
import { CanWrite, ErrorBox } from '../common.tsx';
import { go, useAction, useQuery } from '../hooks.tsx';
import {
  avatarTone,
  IconArrowUp,
  IconArrowUpRight,
  IconChevronRight,
  IconCircleAlert,
  IconFolder,
  IconGauge,
  IconGitPullRequest,
  IconHelpCircle,
  IconInbox,
  IconMessage,
  IconMoon,
  IconPackageCheck,
  IconPlus,
  IconShieldAlert,
  IconShieldCheck,
  IconWorkflow,
  IconZap,
} from '../Icons.tsx';
import { useCachedProjectTrusts } from '../ProjectTrust.tsx';
import { useRepoPicker } from '../RepoPicker.tsx';
import { fmtCost, fmtTokens } from '../Usage.tsx';
import { OrchestraCanvas } from './OrchestraCanvas.tsx';
import { useOptionalHarborShell } from './shell-context.tsx';

interface InboxApiData {
  readonly plans: readonly PlanRow[];
  readonly tasks: readonly TaskRow[];
  readonly proposals: readonly ProposalRow[];
  readonly frozenPlans?: readonly FrozenPlanInboxItem[];
  readonly automationsTripped?: readonly TrippedAutomation[];
}

const ACTIVE_PLAN_STATES = new Set(['EXECUTING', 'PLANNING', 'PLAN_PENDING', 'AWAITING_BOSS', 'READY_FOR_BOSS']);

function timeGreeting(): string {
  const h = new Date().getHours();
  if (h >= 5 && h < 11) return '早安';
  if (h >= 11 && h < 14) return '午安';
  if (h >= 14 && h < 18) return '下午好';
  return '晚上好';
}

function todayLabel(): string {
  try {
    return new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
  } catch {
    return '';
  }
}

/** 纯前端绘制的日夜自适应海岸灯塔插画（受 prefs.land 控制，响应 <html data-theme> 实时重绘） */
function HarborCoastCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;

    const paint = () => {
      const ctx = el.getContext('2d');
      if (!ctx) return;
      const theme = typeof document !== 'undefined' ? document.documentElement.dataset.theme : 'light';
      const isNight = theme === 'dark';
      const isClay = theme === 'clay';
      const W = (el.width = 1600);
      const H = (el.height = 320);

      let seed = 3902;
      const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647;
      };
      const rect = (x: number, y: number, w: number, h: number, color: string | CanvasGradient) => {
        ctx.fillStyle = color;
        ctx.fillRect(x, y, w, h);
      };
      const poly = (pts: ReadonlyArray<readonly [number, number]>, color: string) => {
        ctx.beginPath();
        pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.fill();
      };
      const circle = (x: number, y: number, r: number, color: string) => {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
      };
      const grad = (cols: readonly string[], horizEnd = 0) => {
        const g = ctx.createLinearGradient(0, 0, horizEnd, horizEnd ? 0 : H);
        cols.forEach((c, i) => g.addColorStop(i / Math.max(1, cols.length - 1), c));
        return g;
      };

      const sky = isNight
        ? ['#16263b', '#2c425f', '#7d6f79']
        : isClay
          ? ['#dce6dc', '#f9ead0', '#f6d5a6']
          : ['#b9dede', '#ffe8cc', '#ffce92'];
      rect(0, 0, W, H, grad(sky));

      // 日/月与星云
      for (let j = 10; j > 0; j--) circle(1160, 108, 46 + j * 7, 'rgba(255, 213, 138, 0.045)');
      circle(1160, 108, 42, isNight ? '#fff5d2' : '#fff7d4');
      if (isNight) {
        circle(1144, 94, 37, '#273d57');
        for (let k = 0; k < 90; k++) circle(rand() * W, rand() * 124, rand() * 1.5, 'rgba(255, 252, 229, 0.62)');
      } else {
        for (let k = 0; k < 12; k++) {
          const x = 620 + rand() * 960;
          const y = 20 + rand() * 96;
          for (let j = 0; j < 10; j++) rect(x + rand() * 92, y + rand() * 7, rand() * 96, rand() * 4, 'rgba(255, 252, 245, 0.14)');
        }
      }

      const drawRidge = (points: ReadonlyArray<readonly [number, number]>, color: string, noise = 3.6) => {
        const out: Array<readonly [number, number]> = [];
        for (let i = 1; i < points.length; i++) {
          const [x1, y1] = points[i - 1]!;
          const [x2, y2] = points[i]!;
          for (let x = x1; x < x2; x += 4) {
            out.push([x, y1 + ((y2 - y1) * (x - x1)) / (x2 - x1) + (Math.sin(x / 11) + rand() * 1.3) * noise]);
          }
        }
        poly([...out, [W, 320], [0, 320]], color);
      };

      drawRidge(
        [
          [0, 165],
          [690, 118],
          [775, 158],
          [930, 88],
          [1170, 172],
          [1350, 103],
          [1600, 62],
        ],
        isNight ? '#445370' : isClay ? '#bcc6bc' : '#b0c9c3',
      );
      drawRidge(
        [
          [0, 112],
          [640, 134],
          [780, 104],
          [940, 158],
          [1140, 195],
          [1280, 154],
          [1600, 114],
        ],
        isNight ? '#314560' : isClay ? '#8ea89c' : '#80aca9',
      );
      drawRidge(
        [
          [0, 136],
          [620, 162],
          [760, 141],
          [1090, 207],
          [1320, 171],
          [1540, 107],
          [1600, 122],
        ],
        isNight ? '#223b4f' : isClay ? '#65867d' : '#568f92',
        2,
      );

      // 海面与反光
      rect(0, 198, W, 122, grad(isNight ? ['#2d4e5b', '#526f86', '#23404f'] : ['#e7f6ed', '#d4e9de', '#6bafb0']));
      for (let k = 0; k < 620; k++) {
        const x = rand() * W;
        const y = rand() * 118;
        rect(x, 198 + y, rand() * 54, rand() * 2.8, Math.abs(x - 1140) < rand() * (64 + y) ? 'rgba(255, 244, 188, 0.56)' : 'rgba(255, 254, 245, 0.16)');
      }

      // 岬角岩石与灯塔
      const rock = isNight ? '#162a38' : isClay ? '#334d47' : '#27585d';
      poly(
        [
          [1130, 325],
          [1210, 288],
          [1245, 258],
          [1326, 216],
          [1395, 197],
          [1464, 200],
          [1550, 152],
          [1600, 161],
          [1600, 330],
        ],
        rock,
      );
      poly(
        [
          [1225, 268],
          [1270, 239],
          [1320, 224],
          [1358, 198],
          [1430, 189],
          [1544, 173],
          [1343, 222],
        ],
        isNight ? '#355f5e' : '#7ea483',
      );

      const lamp = isNight ? '#ffd98a' : '#fff6dc';
      const roof = isNight ? '#b3644b' : '#cf6442';
      poly(
        [
          [1344, 204],
          [1355, 98],
          [1377, 98],
          [1388, 202],
        ],
        '#fff1d6',
      );
      poly(
        [
          [1370, 102],
          [1377, 102],
          [1388, 201],
          [1373, 202],
        ],
        '#c7b89e',
      );
      poly(
        [
          [1351, 131],
          [1380, 131],
          [1383, 151],
          [1348, 151],
        ],
        roof,
      );
      rect(1349, 96, 34, 7, rock);
      rect(1354, 77, 24, 19, rock);
      rect(1358, 80, 7, 13, lamp);
      rect(1368, 80, 6, 13, lamp);
      poly(
        [
          [1349, 77],
          [1366, 62],
          [1383, 77],
        ],
        roof,
      );
      rect(1365, 55, 2, 10, rock);
      rect(1384, 173, 46, 24, '#f4e4bf');
      poly(
        [
          [1378, 175],
          [1392, 155],
          [1422, 155],
          [1436, 175],
        ],
        roof,
      );

      // 小帆船剪影
      poly(
        [
          [1044, 256],
          [1088, 256],
          [1081, 263],
          [1052, 263],
        ],
        rock,
      );
      poly(
        [
          [1068, 222],
          [1068, 253],
          [1050, 253],
        ],
        '#fff9e1',
      );
      poly(
        [
          [1071, 232],
          [1071, 253],
          [1083, 253],
        ],
        '#fff5cd',
      );

      // 左侧柔和文字遮罩（确保任意主题文字高对比）
      const veil = isNight ? '#173338' : isClay ? '#ebe8dc' : '#e6f3ef';
      rect(0, 0, W, H, grad([veil, veil, `${veil}f5`, `${veil}88`, `${veil}00`, `${veil}00`], 1380));
    };

    paint();
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const obs = new MutationObserver(() => paint());
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  return <canvas ref={canvasRef} className="hb-vista" aria-hidden="true" />;
}

function decisionTone(kind: InboxItem['kind']): 'hot' | 'gold' | 'green' | 'cold' {
  if (kind === 'approval' || kind === 'plan_frozen') return 'hot';
  if (kind === 'question' || kind === 'automation') return 'gold';
  if (kind === 'acceptance' || kind === 'plan_gate') return 'green';
  return 'cold';
}

function decisionIcon(kind: InboxItem['kind']) {
  switch (kind) {
    case 'approval':
    case 'plan_frozen':
      return <IconShieldAlert size={15} />;
    case 'question':
      return <IconHelpCircle size={15} />;
    case 'automation':
      return <IconZap size={15} />;
    case 'acceptance':
      return <IconGitPullRequest size={15} />;
    case 'plan_gate':
      return <IconWorkflow size={15} />;
    default:
      return <IconCircleAlert size={15} />;
  }
}

export function HomeView({ overview: o }: { overview: Overview }) {
  const shell = useOptionalHarborShell();
  const canWrite = useContext(CanWrite);
  const prefs = shell?.prefs ?? DEFAULT_HARBOR_PREFS;
  const offline = shell?.offline ?? false;

  const inboxQuery = useQuery<InboxApiData>('inbox', () => apiGet<InboxApiData>('/api/inbox'));
  const trustSummary = useCachedProjectTrusts(o);
  const [linkedTaskId, setLinkedTaskId] = useState<string | null>(null);
  const [quickText, setQuickText] = useState('');
  const { run: runChat, pending: sendingChat, error: chatError, clearError } = useAction();

  const inboxItems = useMemo(() => (inboxQuery.status === 'ok' ? buildInbox(inboxQuery.data) : []), [inboxQuery]);
  const top3 = useMemo(() => inboxItems.slice(0, 3), [inboxItems]);

  const runningTasksCount = useMemo(
    () => o.projectTasks.filter((t) => t.state === 'RUNNING' || t.state === 'VERIFYING').length,
    [o.projectTasks],
  );
  const issueCount = useMemo(() => {
    const taskIssues = o.projectTasks.filter((t) =>
      ['FAILED', 'BLOCKED', 'MERGE_CONFLICT', 'TIMED_OUT', 'RATE_LIMITED'].includes(t.state),
    ).length;
    return taskIssues + frozenPlansCountOf(o);
  }, [o]);

  // 选取协作现场默认展示的计划：优先含 Top3 待办任务的活跃计划，其次最近活跃计划，再次最近计划
  const activePlan = useMemo<PlanRow | null>(() => {
    if (o.plans.length === 0) return null;
    const planById = new Map(o.plans.map((p) => [p.id, p]));
    for (const item of top3) {
      const pid = item.task?.planId ?? item.plan?.id ?? item.frozen?.planId ?? null;
      if (pid && planById.has(pid)) return planById.get(pid)!;
    }
    const sorted = [...o.plans].sort((a, b) => {
      const aAct = ACTIVE_PLAN_STATES.has(a.state) ? 1 : 0;
      const bAct = ACTIVE_PLAN_STATES.has(b.state) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return sorted[0] ?? null;
  }, [o.plans, top3]);

  const projectById = useMemo(() => new Map(o.projects.map((p) => [p.id, p])), [o.projects]);
  const empById = useMemo(() => new Map(o.employees.map((e) => [e.id, e])), [o.employees]);

  const openInboxItem = (item: InboxItem) => {
    if (item.kind === 'acceptance' && item.task) {
      go({ view: 'review', id: item.task.id });
      return;
    }
    if (item.kind === 'acceptance' && item.plan) {
      go({ view: 'plan', id: item.plan.id });
      return;
    }
    if (item.kind === 'plan_frozen' && item.frozen) {
      go({ view: 'plan', id: item.frozen.planId });
      return;
    }
    if (item.kind === 'plan_gate' && item.plan) {
      go({ view: 'plan', id: item.plan.id });
      return;
    }
    if (item.kind === 'automation') {
      go({ view: 'automations' });
      return;
    }
    if (item.task) {
      go({ view: 'inbox', task: item.task.id });
      return;
    }
    go({ view: 'inbox' });
  };

  const describeInboxSub = (item: InboxItem): string => {
    if (item.task) {
      const emp = item.task.employeeId ? empById.get(item.task.employeeId)?.name : null;
      const plan = o.plans.find((p) => p.id === item.task!.planId);
      const proj = plan ? projectById.get(plan.projectId)?.name : null;
      return [emp, proj].filter(Boolean).join(' · ') || STATE_LABEL[item.task.state] || item.task.state;
    }
    if (item.frozen) {
      const proj = projectById.get(item.frozen.projectId)?.name ?? item.frozen.projectId;
      return `${proj} · ${item.frozen.frozenReason}`;
    }
    if (item.plan) {
      const proj = projectById.get(item.plan.projectId)?.name ?? item.plan.projectId;
      return `${proj} · ${STATE_LABEL[item.plan.state] ?? item.plan.state}`;
    }
    if (item.automation) {
      return `连续失败 ${item.automation.consecutiveFailures} 次`;
    }
    return item.proposal ? (item.proposal.kind === 'hire' ? '待批：添加 Bot' : '待批：新项目') : '等待决定';
  };

  // 项目进度聚合（真实统计每个项目的计划与进行中任务）
  const projectCards = useMemo(() => {
    return o.projects.slice(0, 4).map((p) => {
      const pPlans = o.plans.filter((pl) => pl.projectId === p.id);
      const mergedPlans = pPlans.filter((pl) => pl.state === 'MERGED').length;
      const pTasks = o.projectTasks.filter((t) => t.projectId === p.id);
      const running = pTasks.filter((t) => t.state === 'RUNNING' || t.state === 'VERIFYING').length;
      const pct = pPlans.length > 0 ? Math.round((mergedPlans / pPlans.length) * 100) : 0;
      return { project: p, totalPlans: pPlans.length, mergedPlans, activeTasks: pTasks.length, running, pct };
    });
  }, [o.projects, o.plans, o.projectTasks]);

  // 团队现场（总控与核心执行员工）
  const teamLive = useMemo(() => {
    const chiefId = o.chief?.id ?? null;
    const sorted = [...o.employees].sort((a, b) => {
      if (a.id === chiefId) return -1;
      if (b.id === chiefId) return 1;
      return b.attentionCount - a.attentionCount || b.activeTasks - a.activeTasks;
    });
    return sorted.slice(0, 6).map((emp) => {
      const empTask = o.projectTasks.find((t) => t.employeeId === emp.id && !['COMPLETED', 'CANCELLED'].includes(t.state));
      const summary = empTask
        ? empTask.title
        : emp.chatBusy
          ? '正在处理对话回复'
          : emp.status === 'offline'
            ? '引擎当前离线或已熔断'
            : '空闲，可随时安排任务';
      const badgeText = empTask
        ? (STATE_LABEL[empTask.state] ?? empTask.state)
        : emp.chatBusy
          ? '对话中'
          : emp.status === 'offline'
            ? '离线'
            : '空闲';
      const badgeTone =
        emp.status === 'offline'
          ? 'hot'
          : emp.attentionCount > 0
            ? 'gold'
            : empTask || emp.chatBusy
              ? 'cold'
              : 'dim';
      return { emp, summary, badgeText, badgeTone, isChief: emp.id === chiefId };
    });
  }, [o.employees, o.chief, o.projectTasks]);

  const chatBot = quickChatTarget(o);
  const sendQuickChat = async () => {
    const text = quickText.trim();
    if (!text || !canWrite || offline || !chatBot || sendingChat) return;
    const res = await runChat(
      () => apiPost<{ message: unknown }>(`/api/threads/${encodeURIComponent(chatBot.primaryThreadId)}/messages`, { text }),
      ['overview', 'threads', 'thread'],
    );
    if (res !== undefined) {
      setQuickText('');
      go(o.chief ? { view: 'chat' } : { view: 'bot', id: chatBot.id });
    }
  };

  // 选好仓库后关联到 Bot 的主聊天，接着就能让它看代码、改代码
  const repo = useRepoPicker((p) => {
    if (!chatBot) return go({ view: 'project', id: p.id });
    // 协调 Agent 的对话面向整个工作区，不关联单个项目
    if (o.chief) return go({ view: 'chat' });
    void runChat(() => apiPatch(`/api/threads/${encodeURIComponent(chatBot.primaryThreadId)}`, { projectId: p.id }), ['overview', 'threads', 'thread']).then((r) => {
      if (r !== undefined) go({ view: 'bot', id: chatBot.id });
    });
  });

  const pendingTotal = inboxQuery.status === 'ok' ? inboxItems.length : o.inboxCount.total;

  // 还没有项目和任务：只给两个开始的办法，不摆空的协作图和统计
  if (o.projects.every(isPersonalProject) && o.plans.length === 0 && pendingTotal === 0) {
    return (
      <div className="hb-home" data-testid="harbor-home-view">
        <section className="hb-scene" data-testid="home-banner">
          {prefs.land ? <HarborCoastCanvas /> : null}
          <div className="hb-hello">
            <div className="hb-hello-row">
              <h1>{timeGreeting()}</h1>
            </div>
            <p>从一次对话开始，或先选一个仓库让 Bot 看代码。</p>
          </div>
        </section>
        <div className="hb-start" data-testid="home-start">
          <button type="button" className="hb-btn hb-start-card" onClick={() => go({ view: 'chat' })}>
            <IconMessage size={20} />
            <strong>和 Bot 对话</strong>
            <small>{chatBot ? `直接告诉「${chatBot.name}」你想做什么` : '先安装并登录一个工具，就能开始'}</small>
          </button>
          <button type="button" className="hb-btn hb-start-card" disabled={!canWrite || offline} onClick={repo.open}>
            <IconFolder size={20} />
            <strong>选择仓库</strong>
            <small>选一个本机 Git 仓库，之后的对话和任务都围绕它</small>
          </button>
        </div>
        {repo.row}
        {chatError ? <ErrorBox message={chatError} /> : null}
      </div>
    );
  }

  return (
    <div className="hb-home" data-testid="harbor-home-view">
      {/* 顶部日夜自适应海岸问候 Banner */}
      <section className="hb-scene" data-testid="home-banner">
        {prefs.land ? <HarborCoastCanvas /> : null}
        <div className="hb-hello">
          <span className="hb-scene-date">
            {o.company.name}
            {todayLabel() ? ` · ${todayLabel()}` : ''}
          </span>
          <div className="hb-hello-row">
            <h1>{timeGreeting()}</h1>
            <button type="button" className="hb-btn hb-scene-pill" onClick={() => go({ view: 'files' })}>
              <IconPackageCheck size={13} />
              交付中心
              <IconArrowUpRight size={13} />
            </button>
          </div>
          <p data-testid="home-summary-line">
            待处理 {pendingTotal} 项 · 进行中 {runningTasksCount} 项
            {issueCount > 0 ? ` · 需关注异常 ${issueCount} 项` : ''}
          </p>
        </div>

        <div className="hb-scene-actions">
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="home-night-dispatch-btn"
            onClick={() => go({ view: 'night' })}
          >
            <IconMoon size={15} />
            过夜派发
          </button>
        </div>
      </section>

      {/* 待你处理 Top3 卡片（与下方协作图双向联动） */}
      <div className="hb-deskhead">
        <h2>待你处理</h2>
        {pendingTotal > 0 ? <span className="hb-deskhead-count">{pendingTotal}</span> : null}
        <span className="hb-fill" />
        <button type="button" className="hb-btn hb-btn-quiet" onClick={() => go({ view: 'inbox' })}>
          {pendingTotal > 3 ? `查看全部 ${pendingTotal} 项` : '前往收件箱'}
          <IconChevronRight size={14} />
        </button>
      </div>

      {inboxQuery.status === 'loading' ? (
        <div className="hb-info" aria-busy="true" data-testid="home-inbox-loading">
          正在加载待处理事项…
        </div>
      ) : inboxQuery.status === 'error' && inboxQuery.data === undefined ? (
        <ErrorBox message={`收件箱加载失败：${inboxQuery.error}`} />
      ) : top3.length === 0 ? (
        <div className="hb-info hb-spread" data-testid="home-inbox-empty">
          <span className="hb-row" style={{ gap: 8 }}>
            <IconShieldCheck size={16} style={{ color: 'var(--hb-green)' }} />
            <span>当前没有待你拍板的事项，一切井然有序。</span>
          </span>
          <div className="hb-wrap" style={{ gap: 6 }}>
            <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'files' })}>
              查看交付中心
            </button>
            <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'projects' })}>
              浏览项目与任务
            </button>
          </div>
        </div>
      ) : (
        <div className="hb-decisions" data-testid="home-decisions">
          {top3.map((item) => {
            const tone = decisionTone(item.kind);
            const taskId = item.task?.id ?? null;
            const isLinked = Boolean(taskId && linkedTaskId === taskId);
            return (
              <button
                key={item.key}
                type="button"
                className={`hb-btn hb-decision tone-${tone} ${isLinked ? 'is-linked' : ''}`.trim()}
                data-testid={`home-decision-${item.key}`}
                data-task-id={taskId ?? undefined}
                onClick={() => openInboxItem(item)}
                onMouseEnter={() => {
                  if (taskId) setLinkedTaskId(taskId);
                }}
                onMouseLeave={() => {
                  if (taskId) setLinkedTaskId(null);
                }}
                onFocus={() => {
                  if (taskId) setLinkedTaskId(taskId);
                }}
                onBlur={() => {
                  if (taskId) setLinkedTaskId(null);
                }}
              >
                <span className="hb-decision-top">
                  <span className={`hb-tile tone-${tone}`} style={{ ['--tone' as string]: `var(--hb-${tone})` }}>
                    {decisionIcon(item.kind)}
                  </span>
                  <span className="hb-decision-kind">{KIND_LABEL[item.kind]}</span>
                  <span className="hb-fill" />
                  <IconArrowUpRight size={13} />
                </span>
                <span className="hb-decision-title hb-clip">{item.title}</span>
                <small className="hb-decision-meta hb-clip">{describeInboxSub(item)}</small>
              </button>
            );
          })}
        </div>
      )}

      {/* 协作现场（有计划才有图可看） */}
      {activePlan ? (<>
      <div className="hb-deskhead">
        <h2>协作现场</h2>
        <span className="hb-fill" />
        <button
          type="button"
          className="hb-btn hb-btn-quiet"
          onClick={() => go({ view: 'flow', id: activePlan.id })}
        >
          查看完整编排
          <IconArrowUpRight size={14} />
        </button>
      </div>

      <OrchestraCanvas
        overview={o}
        planId={activePlan.id}
        compact
        highlightedTaskId={linkedTaskId}
        onHoverTask={setLinkedTaskId}
      />
      </>) : null}

      {/* 下方真实业务区：左项目进度 / 右团队现场 + 今日费用 */}
      <div className="hb-homegrid">
        <div>
          <div className="hb-blocktitle">
            <h2>项目进度</h2>
            <button type="button" className="hb-btn hb-btn-quiet" onClick={() => go({ view: 'board' })}>
              任务看板
              <IconChevronRight size={14} />
            </button>
          </div>
          {projectCards.length === 0 ? (
            <div className="hb-card hb-empty">
              <IconFolder size={22} />
              <h3>还没有关联项目</h3>
              <p>添加本地 Git 仓库或新建托管工作区后，就可以按项目组织计划与任务。</p>
              {canWrite && !offline ? (
                <button
                  type="button"
                  className="hb-btn hb-btn-outline"
                  style={{ marginTop: 10 }}
                  onClick={() => (shell ? shell.openCreate('project') : go({ view: 'projects' }))}
                >
                  <IconPlus size={14} />
                  新建项目
                </button>
              ) : null}
            </div>
          ) : (
            <div className="hb-project-cards" data-testid="home-projects">
              {projectCards.map(({ project: p, totalPlans, mergedPlans, activeTasks, running, pct }) => {
                const trustView = trustSummary.views.get(p.id);
                const trustErr = trustSummary.errors.get(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    className="hb-btn hb-project-card"
                    onClick={() => go({ view: 'project', id: p.id })}
                  >
                    <div className="hb-row" style={{ gap: 8 }}>
                      <span className="hb-tile" aria-hidden="true">
                        <IconFolder size={15} />
                      </span>
                      <strong className="hb-clip hb-fill">{p.name}</strong>
                      {trustView?.isUnsandboxed ? (
                        <span
                          className="hb-badge tone-hot"
                          data-testid={`home-project-unsandboxed-${p.id}`}
                          title={`无沙箱模式生效中${trustView.remainingLabel ? ` · 剩 ${trustView.remainingLabel}` : ''}`}
                        >
                          无沙箱
                        </span>
                      ) : trustErr ? (
                        <span className="hb-badge tone-gold" title={`权限状态未知：${trustErr}`}>
                          权限未知
                        </span>
                      ) : null}
                    </div>
                    <div className="hb-meter">
                      <div style={{ width: `${pct}%` }} />
                    </div>
                    <div className="hb-spread">
                      <small className="hb-fine">
                        已合并 {mergedPlans} / {totalPlans} 计划
                      </small>
                      <small className="hb-fine">{running > 0 ? `${running} 项执行中` : `${activeTasks} 项活动`}</small>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div>
          <div className="hb-blocktitle">
            <h2>团队现场</h2>
            <button type="button" className="hb-btn hb-btn-quiet" onClick={() => go({ view: 'team' })}>
              全部成员
              <IconChevronRight size={14} />
            </button>
          </div>
          {teamLive.length === 0 ? (
            <div className="hb-card hb-empty">暂无可用的 Bot</div>
          ) : (
            <div className="hb-people-live" data-testid="home-team-live">
              {teamLive.map(({ emp, summary, badgeText, badgeTone, isChief }) => (
                <button
                  key={emp.id}
                  type="button"
                  className="hb-btn hb-live-item"
                  onClick={() => go(isChief ? { view: 'chat' } : { view: 'bot', id: emp.id })}
                >
                  <span className={`hb-av ${avatarTone(emp.id, isChief)}`} aria-hidden="true">
                    {emp.name.slice(0, 1)}
                    <span
                      className={`hb-presence ${emp.chatBusy || emp.status === 'busy' ? 'is-busy' : emp.status === 'offline' ? 'is-offline' : ''}`}
                    />
                  </span>
                  <span className="hb-fill">
                    <strong className="hb-clip">
                      {emp.name}
                      <span className="hb-fine" style={{ marginLeft: 6, fontWeight: 400 }}>
                        {isChief ? '协调 Agent' : emp.roleName}
                      </span>
                    </strong>
                    <small className="hb-clip">{summary}</small>
                  </span>
                  <span className={`hb-badge tone-${badgeTone}`}>{badgeText}</span>
                </button>
              ))}
            </div>
          )}

          {/* 今日实测费用条（不估价） */}
          <div className="hb-utility" data-testid="home-usage-today">
            <IconGauge size={15} style={{ color: 'var(--hb-green)' }} />
            <div className="hb-fill">
              <div>今日已知费用（工具自报 · 不估价）</div>
              <small className="hb-fine">
                {o.usageToday.turns} 轮 · {fmtTokens(o.usageToday.inputTokens + o.usageToday.outputTokens)} tokens
              </small>
            </div>
            <strong>{fmtCost(o.usageToday)}</strong>
            <button
              type="button"
              className="hb-btn hb-btn-sq"
              aria-label="查看用量台账"
              onClick={() => go({ view: 'usage' })}
            >
              <IconChevronRight size={15} />
            </button>
          </div>
        </div>
      </div>

      {/* 底部快速向总控发消息 */}
      <form
        className="hb-quick-composer"
        data-testid="home-quick-chat"
        onSubmit={(e) => {
          e.preventDefault();
          void sendQuickChat();
        }}
      >
        <textarea
          aria-label={o.chief ? '快速向协调 Agent 发消息' : '快速向 Bot 发消息'}
          placeholder={
            !chatBot
              ? '还没有可用的 Bot，请先安装并登录一个工具…'
              : !canWrite || offline
                ? '当前为只读或离线状态，暂时无法发送消息…'
                : o.chief
                  ? `告诉协调 Agent「${o.chief.name}」，你想让团队做什么…`
                  : `和「${chatBot.name}」说点什么…`
          }
          value={quickText}
          disabled={!canWrite || offline || !chatBot || sendingChat}
          rows={2}
          onChange={(e) => {
            setQuickText(e.target.value);
            if (chatError) clearError();
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.key !== 'Enter' || e.shiftKey) return;
            const shouldSend = prefs.sendKey === 'enter' ? true : e.metaKey || e.ctrlKey;
            if (shouldSend) {
              e.preventDefault();
              void sendQuickChat();
            }
          }}
        />
        <div className="hb-spread">
          <div className="hb-row" style={{ gap: 8 }}>
            <IconInbox size={14} style={{ color: 'var(--hb-green)' }} />
            <small className="hb-fine">
              {o.chief ? `发给协调 Agent · ${o.chief.name}` : chatBot ? `发给 ${chatBot.name}` : '还没有 Bot'}
              {prefs.sendKey === 'enter' ? ' · Enter 发送' : ' · ⌘/Ctrl+Enter 发送'}
            </small>
          </div>
          <button
            type="submit"
            className="hb-btn hb-btn-primary"
            data-testid="home-quick-chat-send"
            disabled={!canWrite || offline || !chatBot || sendingChat || !quickText.trim()}
          >
            <IconArrowUp size={14} />
            {sendingChat ? '发送中…' : '发送并进入对话'}
          </button>
        </div>
        {chatError ? <ErrorBox message={chatError} /> : null}
      </form>
    </div>
  );
}
