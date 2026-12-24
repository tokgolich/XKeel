/**
 * 没有协调 Agent 时，对话入口该落到哪个 Bot。IDE / 桌面端 MCP 挂载的 Bot 不能在这里主动对话，排在最后。
 */
import { isMcpAdapter } from './adapters.ts';
import type { Overview, OverviewEmployee } from './types.ts';

type Pick2 = Pick<Overview, 'chief' | 'employees'>;

const chattable = (o: Pick2): readonly OverviewEmployee[] => {
  const local = o.employees.filter((e) => !isMcpAdapter(e.adapter));
  return local.length ? local : o.employees;
};

/** 没选项目时 Bot 用的默认目录：随对话自动建好，不算用户自己的项目 */
export const isPersonalProject = (p: { readonly kind: string; readonly name: string }): boolean => p.kind === 'managed' && p.name === '个人工作区';

/** `#/chat` 打开谁：协调 Agent，没有就第一个 Bot */
export function defaultBotId(o: Pick2): string | null {
  return o.chief?.id ?? chattable(o)[0]?.id ?? null;
}

/** 首页输入框发给谁：协调 Agent，没有就最近聊过的 Bot */
export function quickChatTarget(o: Pick2): OverviewEmployee | null {
  if (o.chief) return o.employees.find((e) => e.id === o.chief?.id) ?? null;
  const list = chattable(o).filter((e) => !isMcpAdapter(e.adapter));
  return [...list].sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))[0] ?? null;
}

/** 目录冲突时建议的新目录：同级的 workspace，已经叫这个名字就加序号 */
export function suggestDir(dir: string): string {
  const m = /^(.*[\\/])([^\\/]+)[\\/]?$/.exec(dir);
  if (!m) return '';
  const [, parent, name] = m as unknown as [string, string, string];
  const n = /^workspace(?:-(\d+))?$/.exec(name);
  return `${parent}${n ? `workspace-${Number(n[1] ?? 1) + 1}` : 'workspace'}`;
}
