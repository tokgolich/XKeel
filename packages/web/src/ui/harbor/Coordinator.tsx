/**
 * 协调 Agent（可选）：替用户拆解大任务并分派给其他 Bot。团队页的启停卡片，以及新建计划时的「需要先启用」提示。
 */
import { useContext, useState } from 'react';

import { adapterLabel, isMcpAdapter } from '../../lib/adapters.ts';
import { apiDelete, apiPost } from '../../lib/api.ts';
import type { Overview } from '../../lib/types.ts';
import { CanWrite, ErrorBox } from '../common.tsx';
import { go, useAction } from '../hooks.tsx';
import { IconWorkflow } from '../Icons.tsx';

const REFRESH = ['overview', 'company', 'company-config', 'inbox'] as const;

/** 所选项目没有主管：此时不能新建需要拆解的计划 */
export const needsCoordinator = (o: Overview, projectId: string): boolean => o.projects.find((p) => p.id === projectId)?.manager === null;

export const managerText = (o: Overview, manager: string | null | undefined): string =>
  manager ? `协调 Agent ${o.employees.find((e) => e.id === manager)?.name ?? manager}` : '没有协调 Agent，直接派活';

export function CoordinatorNotice(props: { onNavigate?: () => void }) {
  return (
    <div className="hb-info hb-spread" data-testid="coordinator-required">
      <span>拆解计划需要先启用协调 Agent。你也可以直接把任务派给某个 Bot。</span>
      <button
        type="button"
        className="hb-btn hb-btn-outline"
        onClick={() => {
          props.onNavigate?.();
          go({ view: 'team' });
        }}
      >
        去启用
      </button>
    </div>
  );
}

export function CoordinatorCard(props: { overview: Overview }) {
  const { overview: o } = props;
  const canWrite = useContext(CanWrite);
  const { run, pending, error, clearError } = useAction();
  const online = o.adapters.filter((a) => a.online && !isMcpAdapter(a.type)).map((a) => a.type);
  const [open, setOpen] = useState(false);
  const [adapter, setAdapter] = useState('');
  const [name, setName] = useState('');
  const chosen = online.includes(adapter) ? adapter : (online[0] ?? '');

  const toggle = (next: boolean) => {
    clearError();
    setOpen(next);
  };
  const enable = async () => {
    const r = await run(() => apiPost('/api/coordinator', { adapter: chosen, ...(name.trim() ? { name: name.trim() } : {}) }), REFRESH);
    if (r !== undefined) toggle(false);
  };
  const disable = async () => {
    const r = await run(() => apiDelete('/api/coordinator'), REFRESH);
    if (r !== undefined) toggle(false);
  };

  return (
    <section className="hb-card hb-pad hb-stack" data-testid="coordinator-card" style={{ marginBottom: 14 }}>
      <div className="hb-spread">
        <div className="hb-row" style={{ gap: 10 }}>
          <IconWorkflow size={18} />
          <div>
            <strong>协调 Agent{o.chief ? ` · ${o.chief.name}` : '（可选）'}</strong>
            <div className="hb-fine">
              {o.chief ? '负责把大任务拆开，分给其他 Bot 并验收。' : '把大任务拆开，分给多个 Bot。不启用也能直接和 Bot 对话、派活。'}
            </div>
          </div>
        </div>
        {!open ? (
          <button type="button" className="hb-btn hb-btn-outline" data-testid="coordinator-toggle" disabled={!canWrite} onClick={() => toggle(true)}>
            {o.chief ? '停用' : '启用'}
          </button>
        ) : null}
      </div>
      {open && o.chief ? (
        <div className="hb-spread">
          <span className="hb-fine">停用后不能再新建需要拆解的计划。对话记录会保留，重新启用时恢复。</span>
          <div className="hb-row" style={{ gap: 8 }}>
            <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={() => toggle(false)}>
              取消
            </button>
            <button type="button" className="hb-btn hb-btn-primary" data-testid="coordinator-disable" disabled={!canWrite || pending} onClick={() => void disable()}>
              {pending ? '正在停用…' : '确认停用'}
            </button>
          </div>
        </div>
      ) : null}
      {open && !o.chief ? (
        <form
          className="hb-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void enable();
          }}
        >
          {online.length === 0 ? <div className="hb-info">本机没有可用的工具，请先在「工具与模型」页安装并重新检测。</div> : null}
          <div className="hb-form-grid">
            <label className="hb-field">
              <span>使用的工具</span>
              <select aria-label="协调 Agent 使用的工具" value={chosen} onChange={(e) => setAdapter(e.target.value)} disabled={pending || online.length === 0}>
                {online.map((k) => (
                  <option key={k} value={k}>
                    {adapterLabel(k)}
                  </option>
                ))}
              </select>
            </label>
            <label className="hb-field">
              <span>名字（可选）</span>
              <input aria-label="协调 Agent 的名字" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="协调 Agent" disabled={pending} />
            </label>
          </div>
          <div className="hb-row" style={{ gap: 8, justifyContent: 'flex-end' }}>
            <button type="button" className="hb-btn hb-btn-outline" disabled={pending} onClick={() => toggle(false)}>
              取消
            </button>
            <button type="submit" className="hb-btn hb-btn-primary" data-testid="coordinator-enable" disabled={!canWrite || pending || !chosen}>
              {pending ? '正在启用…' : '启用'}
            </button>
          </div>
        </form>
      ) : null}
      {error ? <ErrorBox message={error} /> : null}
    </section>
  );
}
