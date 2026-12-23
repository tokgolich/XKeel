/**
 * 员工检查器「人设与记忆」Tab（docs/20261203-员工人设与记忆设计.md §5）：
 * 两份 Markdown（人设 / 工作记忆）——编辑与预览、字数与上限、保存（带 baseSha 防覆盖）、最近 10 次修改（查看 / 恢复）、追加一条记忆。
 * 内容是老板写的，预览用安全富文本渲染（RichText 不执行任何 HTML）。
 */
import { useContext, useEffect, useState } from 'react';

import { apiGet, apiPost, apiPut } from '../lib/api.ts';
import { CanWrite, ErrorBox, fmtTime, Loadable } from './common.tsx';
import type { PersonaCatalog } from './HireEmployeeModal.tsx';
import { useAction, useCache, useQuery } from './hooks.tsx';
import { RichText } from './RichText.tsx';
import '../styles/harbor-chat-settings.css';

type Kind = 'persona' | 'memory';
interface ProfileView {
  text: string;
  chars: number;
  limit: number;
  path: string;
  sha: string | null;
  dirty: boolean;
  history: Array<{ sha: string; at: string; message: string }>;
}
interface ProfileData {
  persona: ProfileView;
  memory: ProfileView;
}

const LABEL: Record<Kind, string> = { persona: '人设', memory: '工作记忆' };
const HINT: Record<Kind, string> = {
  persona: '这个 Bot 是谁：风格、专长、口吻、习惯。每一轮工作都会带上；岗位职责和工作区规矩优先。',
  memory: '你认可过的经验和偏好。每一轮工作都会带上；和任务说明冲突时以任务说明为准。',
};
const count = (s: string) => [...s.trim()].length;
export const profileKey = (employeeId: string) => `profile:${employeeId}`;

export function ProfileTab(props: { employeeId: string; name: string }) {
  const cache = useCache();
  const key = profileKey(props.employeeId);
  const data = useQuery<ProfileData>(key, () => apiGet<ProfileData>(`/api/employees/${encodeURIComponent(props.employeeId)}/profile`));
  return (
    <Loadable entry={data} label="人设与记忆" retry={() => cache.invalidate(key)}>
      {(d) => (
        <div className="profile-tab">
          <ProfileEditor employeeId={props.employeeId} kind="persona" view={d.persona} />
          <ProfileEditor employeeId={props.employeeId} kind="memory" view={d.memory} />
          <AddMemory employeeId={props.employeeId} name={props.name} />
        </div>
      )}
    </Loadable>
  );
}

function ProfileEditor(props: { employeeId: string; kind: Kind; view: ProfileView }) {
  const canWrite = useContext(CanWrite);
  const v = props.view;
  const [draft, setDraft] = useState(v.text);
  const [base, setBase] = useState(v.sha);
  // 上次同步到编辑框的服务端内容：用来判断老板是否有未保存的编辑
  const [synced, setSynced] = useState(v.text);
  const [preview, setPreview] = useState(false);
  const [viewing, setViewing] = useState<{ sha: string; text: string } | null>(null);
  const presets = useQuery<PersonaCatalog>('persona-presets', () => apiGet<PersonaCatalog>('/api/persona-presets'));
  const { run, pending, error } = useAction();
  const editing = draft.trim() !== synced.trim();
  // 服务端内容变了（别处保存、恢复、「记住」追加）且本地没有未保存的编辑：跟上最新；有编辑时保留草稿，保存会因 baseSha 过期得到 409
  useEffect(() => {
    if (draft.trim() === synced.trim()) {
      setDraft(v.text);
      setBase(v.sha);
    }
    setSynced(v.text);
  }, [v.sha, v.text]); // eslint-disable-line react-hooks/exhaustive-deps -- 只在服务端版本变化时同步
  const n = count(draft);
  const over = n > v.limit;
  const id = encodeURIComponent(props.employeeId);
  const inval = [profileKey(props.employeeId)];
  return (
    <section className="profile-section" data-testid={`profile-${props.kind}`}>
      <div className="row">
        <h4>{LABEL[props.kind]}</h4>
        <span className={`small tabular ${over ? 'danger-text' : 'muted'}`}>
          {n} / {v.limit} 字
        </span>
        <button type="button" className="link small" onClick={() => setPreview(!preview)}>{preview ? '编辑' : '预览'}</button>
      </div>
      <div className="muted small">{HINT[props.kind]}</div>
      {props.kind === 'persona' && canWrite && presets.status === 'ok' ? (
        <select
          aria-label="套用内置身份模板"
          className="compact-select"
          style={{ maxWidth: '100%' }}
          value=""
          onChange={(e) => {
            const p = presets.data.presets.find((x) => x.id === e.target.value);
            if (p) {
              setDraft(p.persona);
              setPreview(false);
            }
          }}
        >
          <option value="">✨ 一键套用内置 AI 时代身份模板…</option>
          {presets.data.categories.map((cat) => (
            <optgroup key={cat.id} label={cat.label}>
              {presets.data.presets
                .filter((p) => p.category === cat.id)
                .map((p) => (
                  <option key={p.id} value={p.id}>{p.title}</option>
                ))}
            </optgroup>
          ))}
        </select>
      ) : null}
      {v.dirty ? <div className="warn-box small">文件 <code>{v.path}</code> 有未提交的修改（可能是在编辑器里改的），先提交或撤销后才能在这里保存。</div> : null}
      {preview ? (
        <div className="profile-preview">{draft.trim() ? <RichText text={draft} /> : <span className="muted">（空）</span>}</div>
      ) : (
        <textarea aria-label={LABEL[props.kind]} rows={props.kind === 'persona' ? 4 : 6} value={draft} disabled={!canWrite} onChange={(e) => setDraft(e.target.value)} placeholder={props.kind === 'persona' ? '例如：写东西短而准，先结论后细节。' : '例如：- 日报不超过 3 行'} />
      )}
      {canWrite ? (
        <div className="row small">
          <button
            type="button"
            className="primary small"
            disabled={pending || !editing || over || v.dirty}
            onClick={() =>
              void run(() => apiPut<Partial<ProfileData>>(`/api/employees/${id}/${props.kind}`, { text: draft, baseSha: base }), inval).then((r) => {
                const saved = r?.[props.kind];
                if (saved) {
                  setDraft(saved.text);
                  setSynced(saved.text);
                  setBase(saved.sha);
                }
              })
            }
          >
            {pending ? '保存中…' : '保存'}
          </button>
          {editing ? <button type="button" className="small" onClick={() => { setDraft(v.text); setBase(v.sha); }}>放弃修改</button> : null}
          {over ? <span className="danger-text">超出上限，请精简</span> : null}
        </div>
      ) : null}
      {error ? <ErrorBox message={error} /> : null}
      {v.history.length ? (
        <details className="small">
          <summary>最近 {v.history.length} 次修改</summary>
          <ol className="profile-history">
            {v.history.map((h, i) => (
              <li key={h.sha}>
                <span className="muted tabular">{fmtTime(h.at)}</span> {h.message}
                <button type="button" className="link" onClick={() => void apiGet<{ text: string }>(`/api/employees/${id}/${props.kind}/versions/${h.sha}`).then((r) => setViewing({ sha: h.sha, text: r.text }))}>
                  查看
                </button>
                {canWrite && i > 0 ? (
                  <button type="button" className="link" disabled={pending || v.dirty} onClick={() => void run(() => apiPost(`/api/employees/${id}/${props.kind}/restore`, { sha: h.sha }), inval)}>
                    恢复到这一版
                  </button>
                ) : null}
              </li>
            ))}
          </ol>
          {viewing ? (
            <div className="profile-version" data-testid="profile-version">
              <div className="muted">版本 <code>{viewing.sha.slice(0, 7)}</code> 的内容：</div>
              <pre className="json">{viewing.text || '（空）'}</pre>
              <button type="button" className="link" onClick={() => setViewing(null)}>收起</button>
            </div>
          ) : null}
        </details>
      ) : null}
    </section>
  );
}

function AddMemory(props: { employeeId: string; name: string }) {
  const canWrite = useContext(CanWrite);
  const [text, setText] = useState('');
  const { run, pending, error } = useAction();
  if (!canWrite) return null;
  return (
    <form
      className="row small"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => apiPost(`/api/employees/${encodeURIComponent(props.employeeId)}/memory/items`, { text, source: { kind: 'manual' } }), [profileKey(props.employeeId)]).then((r) => {
          if (r) setText('');
        });
      }}
    >
      <input aria-label="追加一条记忆" value={text} maxLength={500} placeholder={`给${props.name}记一条经验…`} onChange={(e) => setText(e.target.value)} />
      <button type="submit" className="small" disabled={pending || !text.trim()}>记住</button>
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}

/** 聊天回复 / 审阅里的「记进记忆」：可编辑的一行，确认后追加 */
export function RememberForm(props: {
  employeeId: string;
  name: string;
  initial: string;
  source: { kind: 'chat'; messageId: number } | { kind: 'review'; taskId: string };
  onDone: () => void;
  onSaved?: () => void;
}) {
  const [text, setText] = useState(props.initial.replace(/\s+/g, ' ').trim().slice(0, 500));
  const { run, pending, error } = useAction();
  return (
    <form
      className="card compact kb-form"
      data-testid="remember-form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => apiPost(`/api/employees/${encodeURIComponent(props.employeeId)}/memory/items`, { text, source: props.source }), [profileKey(props.employeeId)]).then((r) => {
          if (r) {
            props.onSaved?.();
            props.onDone();
          }
        });
      }}
    >
      <label className="small">
        记进{props.name}的工作记忆（以后每一轮都会带上）
        <input aria-label="记忆内容" value={text} maxLength={500} onChange={(e) => setText(e.target.value)} />
      </label>
      <div className="row small">
        <button type="submit" className="primary" disabled={pending || !text.trim()}>{pending ? '保存中…' : '确认记住'}</button>
        <button type="button" className="ghost" onClick={props.onDone}>取消</button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}
