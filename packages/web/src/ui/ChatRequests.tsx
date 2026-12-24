/**
 * 对话中工具发来的授权与提问（ADR-0004）：显示完整的操作内容，由用户当场处理。
 * 状态以接口为准：已处理、已失效的只留一行记录，不能再点。
 */
import { useContext, useState } from 'react';

import { apiPost } from '../lib/api.ts';
import type { ChatRequestRow } from '../lib/types.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { useAction } from './hooks.tsx';

interface PermissionPayload {
  readonly toolName: string;
  readonly input: unknown;
  readonly canAllowSession?: boolean;
}
interface Question {
  readonly id: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly detail?: string }>;
  readonly multiSelect: boolean;
  readonly secret?: boolean;
}

const EDIT = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** 一句话说明要做什么，下面再给完整内容 */
export function permissionTitle(toolName: string): string {
  if (toolName === 'Bash') return '想执行命令';
  if (EDIT.has(toolName)) return '想修改文件';
  if (toolName === 'Read' || toolName === 'Grep' || toolName === 'Glob') return '想查看文件';
  if (toolName === 'WebFetch' || toolName === 'WebSearch') return '想访问网络';
  if (toolName === 'codex:permissions') return '想要更多权限';
  return `想使用 ${toolName.replace(/^mcp__/, '').replace(/__/g, ' · ').replace(/^(mcp|agy|codex):/, '')}`;
}

/** 命令和文件路径放在前面，其余参数原样列出 */
export function permissionDetail(input: unknown): { main: string; rest: string } {
  const { command, file_path, file_paths, ...others } = (input && typeof input === 'object' ? input : { input }) as Record<string, unknown>;
  // Antigravity 会把原始参数再带一份，内容与前面重复
  if (command !== undefined || file_path !== undefined) delete others.raw;
  const main = [command, file_path, ...(Array.isArray(file_paths) ? file_paths : [])].filter((x): x is string => typeof x === 'string' && x !== '').join('\n');
  const rest = Object.entries(others)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}：${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`)
    .join('\n');
  return { main, rest };
}

const permissionResult = (r: ChatRequestRow): string => {
  if (r.status === 'expired') return '已失效，没有执行';
  if (r.status === 'denied') return '已拒绝';
  return (r.answer as { decision?: string } | null)?.decision === 'allow_session' ? '已允许（本会话）' : '已允许';
};

export function ChatRequestCard(props: { request: ChatRequestRow; name: string }) {
  return props.request.kind === 'permission' ? <PermissionCard {...props} /> : <QuestionCard {...props} />;
}

function useAnswer(r: ChatRequestRow) {
  const { run, pending, error } = useAction();
  // 失败多半是已在别处处理或已失效：无论成败都刷新
  const submit = (body: unknown) => void run(() => apiPost(`/api/chat-requests/${r.id}/answer`, body), [`thread:${r.threadId}`, 'overview']);
  return { submit, pending, error };
}

function PermissionCard(props: { request: ChatRequestRow; name: string }) {
  const r = props.request;
  const p = r.payload as PermissionPayload;
  const canWrite = useContext(CanWrite);
  const { submit, pending, error } = useAnswer(r);
  const { main, rest } = permissionDetail(p.input);
  const title = `${props.name}${permissionTitle(p.toolName)}`;
  if (r.status !== 'pending') {
    return (
      <div className="chat-request done" data-testid="chat-request" data-status={r.status}>
        <span>{title}</span>
        {main ? <code className="truncate" title={main}>{main}</code> : null}
        <span className="tag-mini">{permissionResult(r)}</span>
      </div>
    );
  }
  const locked = !canWrite || pending;
  return (
    <section className="chat-request" data-testid="chat-request" data-status="pending" aria-label={title}>
      <strong>{title}</strong>
      {main ? <pre>{main}</pre> : null}
      {rest ? <pre className="muted">{rest}</pre> : null}
      <div className="chat-request-actions">
        <button type="button" className="primary" disabled={locked} onClick={() => submit({ decision: 'allow' })}>允许一次</button>
        {p.canAllowSession ? <button type="button" disabled={locked} onClick={() => submit({ decision: 'allow_session' })}>本会话都允许</button> : null}
        <button type="button" disabled={locked} onClick={() => submit({ decision: 'deny' })}>拒绝</button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </section>
  );
}

function QuestionCard(props: { request: ChatRequestRow; name: string }) {
  const r = props.request;
  const { questions } = r.payload as { questions: readonly Question[] };
  const canWrite = useContext(CanWrite);
  const { submit, pending, error } = useAnswer(r);
  const [picked, setPicked] = useState<Record<string, readonly string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  if (r.status !== 'pending') {
    const answers = (r.answer as { answers?: Record<string, string[]> | null } | null)?.answers ?? {};
    return (
      <div className="chat-request done column" data-testid="chat-request" data-status={r.status}>
        {questions.map((q) => (
          <div key={q.id}>
            {q.question} <span className="tag-mini">{r.status === 'expired' ? '已失效' : r.status === 'denied' ? '没有回答' : (answers[q.id] ?? []).join('、')}</span>
          </div>
        ))}
      </div>
    );
  }
  const answerOf = (q: Question): string[] => [...(picked[q.id] ?? []), ...(typed[q.id]?.trim() ? [(typed[q.id] as string).trim()] : [])];
  const toggle = (q: Question, label: string) => {
    const now = picked[q.id] ?? [];
    setPicked({ ...picked, [q.id]: now.includes(label) ? now.filter((x) => x !== label) : q.multiSelect ? [...now, label] : [label] });
    if (!q.multiSelect) setTyped({ ...typed, [q.id]: '' });
  };
  const locked = !canWrite || pending;
  return (
    <form
      className="chat-request"
      data-testid="chat-request"
      data-status="pending"
      aria-label={`${props.name}的问题`}
      onSubmit={(e) => {
        e.preventDefault();
        submit({ answers: Object.fromEntries(questions.map((q) => [q.id, answerOf(q)])) });
      }}
    >
      {questions.map((q) => (
        <fieldset key={q.id} disabled={locked}>
          <legend>{q.question}{q.multiSelect ? <span className="muted small">（可多选）</span> : null}</legend>
          {q.options.map((o) => {
            const on = (picked[q.id] ?? []).includes(o.label);
            return (
              <button key={o.label} type="button" className={`chat-option ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => toggle(q, o.label)}>
                <span>{o.label}</span>
                {o.detail ? <small className="muted">{o.detail}</small> : null}
              </button>
            );
          })}
          <input
            type={q.secret ? 'password' : 'text'}
            autoComplete="off"
            aria-label={`自己填写：${q.question}`}
            placeholder={q.options.length ? '或者自己填写' : '填写回答'}
            value={typed[q.id] ?? ''}
            onChange={(e) => {
              setTyped({ ...typed, [q.id]: e.target.value });
              if (!q.multiSelect && e.target.value) setPicked({ ...picked, [q.id]: [] });
            }}
          />
        </fieldset>
      ))}
      <div className="chat-request-actions">
        <button type="submit" className="primary" disabled={locked || questions.some((q) => !answerOf(q).length)}>回答</button>
        <button type="button" disabled={locked} onClick={() => submit({ answers: null })}>跳过</button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}
