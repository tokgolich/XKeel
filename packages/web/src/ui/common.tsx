import { createContext, useContext, useState, type ReactNode } from 'react';

import { STATE_LABEL, stateTone, type Action } from '../lib/actions.ts';
import type { Entry } from '../lib/cache.ts';
import { useAction } from './hooks.tsx';

/** 当前会话是否可写（只读密钥打开时写按钮置灰） */
export const CanWrite = createContext(true);

export function StateBadge(props: { state: string }) {
  return <span className={`badge tone-${stateTone(props.state)}`} data-state={props.state}>{STATE_LABEL[props.state] ?? props.state}</span>;
}

export function ErrorBox(props: { message: string; onRetry?: () => void }) {
  return (
    <div className="error" role="alert">
      <span>{props.message}</span>
      {props.onRetry ? <button type="button" className="link" onClick={props.onRetry}>重试</button> : null}
    </div>
  );
}

/** 统一的加载中 / 出错 / 空 三态 */
export function Loadable<T>(props: { entry: Entry<T>; label: string; retry?: () => void; empty?: (d: T) => boolean; emptyText?: string; children: (d: T) => ReactNode }) {
  const e = props.entry;
  if (e.status === 'loading') return <div className="muted loading" aria-busy="true">正在加载{props.label}…</div>;
  if (e.status === 'error' && e.data === undefined) return <ErrorBox message={`${props.label}加载失败：${e.error}`} {...(props.retry ? { onRetry: props.retry } : {})} />;
  const data = e.data as T;
  return (
    <>
      {e.status === 'error' ? <ErrorBox message={`刷新失败（显示的是旧数据）：${e.error}`} {...(props.retry ? { onRetry: props.retry } : {})} /> : null}
      {props.empty?.(data) ? <div className="muted empty">{props.emptyText ?? '暂无内容'}</div> : props.children(data)}
    </>
  );
}

export interface ActionPayload {
  readonly event: string;
  readonly note?: string;
  readonly saveToKb?: boolean;
  readonly kbScope?: 'project' | 'company';
}

/**
 * 一组状态操作按钮。需要说明的操作先展开输入框；答复类带“存入知识库”（默认勾选，范围默认本项目）。
 * 结果以接口返回为准：失败如实显示服务端原因。
 */
export function ActionBar(props: { actions: readonly Action[]; lead?: ReactNode; submit: (p: ActionPayload) => Promise<unknown>; invalidate: readonly string[]; onDone?: (r: unknown) => void }) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  const [open, setOpen] = useState<Action | null>(null);
  const [note, setNote] = useState('');
  const [saveToKb, setSaveToKb] = useState(true);
  const [kbScope, setKbScope] = useState<'project' | 'company'>('project');
  const [kbWarning, setKbWarning] = useState<string | null>(null);
  if (!props.actions.length) return null;

  const fire = async (a: Action, text: string) => {
    const payload: ActionPayload = { event: a.event, ...(text.trim() ? { note: text.trim() } : {}), ...(a.kb ? { saveToKb, kbScope } : {}) };
    const r = await run(() => props.submit(payload), props.invalidate);
    if (r !== undefined) {
      const k = (r as { knowledge?: { error?: string } | null }).knowledge;
      setKbWarning(k?.error ? `答复已提交，但存入知识库失败：${k.error}` : null);
      setOpen(null);
      setNote('');
      props.onDone?.(r);
    }
  };

  return (
    <div className="actions">
      <div className="row">
        {props.lead}
        {props.actions.map((a) => (
          <button
            key={a.event}
            type="button"
            className={a.primary ? 'primary' : a.danger ? 'danger' : ''}
            disabled={!canWrite || pending}
            onClick={() => (a.note ? setOpen(open?.event === a.event ? null : a) : void fire(a, ''))}
          >
            {a.label}
          </button>
        ))}
      </div>
      {open ? (
        <form
          className="note-form"
          onSubmit={(e) => {
            e.preventDefault();
            void fire(open, note);
          }}
        >
          <textarea aria-label={`${open.label}说明`} placeholder={open.note === 'required' ? '必填说明' : '说明（可选）'} value={note} onChange={(e) => setNote(e.target.value)} rows={3} />
          {open.kb ? (
            <div className="row small">
              <label>
                <input type="checkbox" checked={saveToKb} onChange={(e) => setSaveToKb(e.target.checked)} /> 存入知识库
              </label>
              {saveToKb ? (
                <select aria-label="知识范围" value={kbScope} onChange={(e) => setKbScope(e.target.value as 'project' | 'company')}>
                  <option value="project">仅本项目</option>
                  <option value="company">整个工作区</option>
                </select>
              ) : null}
            </div>
          ) : null}
          <div className="row">
            <button type="submit" className="primary" disabled={!canWrite || pending || (open.note === 'required' && !note.trim())}>
              {pending ? '提交中…' : `确认${open.label}`}
            </button>
            <button type="button" onClick={() => setOpen(null)}>取消</button>
          </div>
        </form>
      ) : null}
      {error ? <ErrorBox message={error} /> : null}
      {kbWarning ? <div className="warn">{kbWarning}</div> : null}
    </div>
  );
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { hour12: false });
}

/** 以纯文本展示 JSON / 任意值（不渲染 HTML） */
export function Json(props: { value: unknown }) {
  return <pre className="json">{typeof props.value === 'string' ? props.value : JSON.stringify(props.value, null, 2)}</pre>;
}
