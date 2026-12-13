/**
 * URL hash 路由（多 Bot 聊天工作台设计 §4.2，向后兼容旧链接）：
 * #/chat 或空 → 总控主聊天；#/bot/<员工>?thread=<线程> → 员工会话；#/inbox；#/plans；#/plan/<id>；#/project/<id>；#/usage；
 * #/review/<任务> → 审阅改动（Diff 行级批注，docs/20261203-Diff行级批注设计.md）；#/automations → 定时自动化；
 * 任意路由可带 ?task=<id> 在右栏打开任务详情。
 */
export type View = 'chat' | 'bot' | 'inbox' | 'plans' | 'plan' | 'project' | 'usage' | 'review' | 'automations';

export interface Route {
  readonly view: View;
  readonly id: string | null;
  readonly thread: string | null;
  readonly task: string | null;
}

const VIEWS = new Set<View>(['chat', 'bot', 'inbox', 'plans', 'plan', 'project', 'usage', 'review', 'automations']);
const WITH_ID = new Set<View>(['bot', 'plan', 'project', 'review']);

export function parseHash(hash: string): Route {
  const [pathPart = '', query = ''] = hash.replace(/^#/, '').split('?');
  const seg = pathPart.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  const q = new URLSearchParams(query);
  let view: View = VIEWS.has(seg[0] as View) ? (seg[0] as View) : 'chat';
  const id = WITH_ID.has(view) ? (seg[1] ?? null) : null;
  // 缺 id 的 bot 路由回到总控主聊天
  if (view === 'bot' && !id) view = 'chat';
  return { view, id, thread: view === 'bot' || view === 'chat' ? q.get('thread') : null, task: q.get('task') };
}

export function routeHash(r: { view: View; id?: string | null; thread?: string | null; task?: string | null }): string {
  const base = `#/${r.view}${r.id && WITH_ID.has(r.view) ? `/${encodeURIComponent(r.id)}` : ''}`;
  const q = new URLSearchParams();
  if (r.thread && (r.view === 'bot' || r.view === 'chat')) q.set('thread', r.thread);
  if (r.task) q.set('task', r.task);
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}

/** 当前路由对应的员工 Bot（总控主聊天解析为总控 id）；非对话视图为 null */
export function botOf(r: Route, chiefId: string | null): string | null {
  if (r.view === 'bot') return r.id;
  if (r.view === 'chat') return chiefId;
  return null;
}
