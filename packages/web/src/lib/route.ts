/**
 * URL hash 路由（Harbor 控制台设计 §3.2，100% 向后兼容旧链接）：
 * - 既有 parseHash(hash)：空路由与未知路由仍返回 'chat'，精确保留 { view, id, thread, task } 形状以防破坏旧测试；
 * - 新增 parseHarborHash(hash)：空路由与未知路由返回 'home'（工作台），支持全部 Harbor 视图与 ?tab= 参数；
 * - 兼容所有历史 Hash：#/chat、#/bot/:id、#/inbox、#/plans、#/plan/:id、#/project/:id、#/usage、#/review/:id、#/automations、?task=。
 */
export type View =
  | 'home'
  | 'inbox'
  | 'projects'
  | 'project'
  | 'board'
  | 'plans'
  | 'plan'
  | 'flow'
  | 'schedule'
  | 'night'
  | 'files'
  | 'review'
  | 'chat'
  | 'bot'
  | 'team'
  | 'profile'
  | 'kb'
  | 'auto'
  | 'automations'
  | 'usage'
  | 'tools'
  | 'trust'
  | 'activity';

export interface Route {
  readonly view: View;
  readonly id: string | null;
  readonly thread: string | null;
  readonly task: string | null;
}

export interface HarborRoute extends Route {
  readonly tab: string | null;
}

export const ALL_VIEWS: readonly View[] = [
  'home',
  'inbox',
  'projects',
  'project',
  'board',
  'plans',
  'plan',
  'flow',
  'schedule',
  'night',
  'files',
  'review',
  'chat',
  'bot',
  'team',
  'profile',
  'kb',
  'auto',
  'automations',
  'usage',
  'tools',
  'trust',
  'activity',
];

const VIEWS = new Set<View>(ALL_VIEWS);
const WITH_ID = new Set<View>(['bot', 'plan', 'project', 'review', 'profile', 'trust', 'flow']);

export const VIEW_TITLE: Readonly<Record<View, string>> = {
  home: '工作台',
  inbox: '收件箱',
  projects: '项目与任务',
  project: '项目详情',
  board: '任务看板',
  plans: '计划与任务',
  plan: '计划详情',
  flow: '协作编排',
  schedule: '运行调度',
  night: '过夜派发',
  files: '交付中心',
  review: '交付审阅',
  chat: '对话',
  bot: 'Bot 对话',
  team: '团队',
  profile: 'Bot 档案',
  kb: '知识库',
  auto: '自动化',
  automations: '自动化',
  usage: '用量',
  tools: '工具与模型',
  trust: '执行权限',
  activity: '活动记录',
};

/** 导航高亮归属：把子页映射回侧栏对应主导航项 */
export function navGroupForView(view: View): View {
  switch (view) {
    case 'project':
    case 'plan':
    case 'plans':
    case 'board':
      return 'projects';
    case 'review':
      return 'files';
    case 'profile':
      return 'team';
    case 'night':
      return 'schedule';
    case 'automations':
      return 'auto';
    default:
      return view;
  }
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseCore(hash: string, fallbackView: 'chat' | 'home'): { route: Route; tab: string | null } {
  const cleaned = hash.replace(/^#/, '');
  const qIdx = cleaned.indexOf('?');
  const pathPart = qIdx >= 0 ? cleaned.slice(0, qIdx) : cleaned;
  const query = qIdx >= 0 ? cleaned.slice(qIdx + 1) : '';
  const seg = pathPart.split('/').filter(Boolean).map(safeDecode);
  const q = new URLSearchParams(query);
  let view: View = seg[0] && VIEWS.has(seg[0] as View) ? (seg[0] as View) : fallbackView;
  const id = WITH_ID.has(view) ? (seg[1] ?? null) : null;
  // 缺 id 的 bot 路由回到总控主聊天
  if (view === 'bot' && !id) view = 'chat';
  return {
    route: {
      view,
      id,
      thread: view === 'bot' || view === 'chat' ? q.get('thread') : null,
      task: q.get('task'),
    },
    tab: q.get('tab'),
  };
}

/** 既有路由解析（空路由与未知路由返回 'chat'，保持旧测试向后兼容） */
export function parseHash(hash: string): Route {
  return parseCore(hash, 'chat').route;
}

/** Harbor 路由解析（空路由与未知路由返回 'home'，并透出 ?tab=） */
export function parseHarborHash(hash: string): HarborRoute {
  const { route, tab } = parseCore(hash, 'home');
  return { ...route, tab };
}

export function routeHash(r: { view: View; id?: string | null; thread?: string | null; task?: string | null; tab?: string | null }): string {
  const base = `#/${r.view}${r.id && WITH_ID.has(r.view) ? `/${encodeURIComponent(r.id)}` : ''}`;
  const q = new URLSearchParams();
  if (r.thread && (r.view === 'bot' || r.view === 'chat')) q.set('thread', r.thread);
  if (r.task) q.set('task', r.task);
  if (r.tab) q.set('tab', r.tab);
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}

/** 当前路由对应的 Bot（`#/chat` 解析为协调 Agent，没有时由调用方传入默认 Bot）；非对话视图为 null */
export function botOf(r: Route, chiefId: string | null): string | null {
  if (r.view === 'bot') return r.id;
  if (r.view === 'chat') return chiefId;
  return null;
}
