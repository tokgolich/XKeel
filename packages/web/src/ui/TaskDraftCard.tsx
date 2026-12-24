/**
 * 任务卡：Bot 起草，用户看过、改过并点「开始」才执行。
 * 说明全文展开，执行位置、仓库和模式都写明；提交时带上用户看到的仓库与模式，Daemon 核对不符就拒绝并刷新卡片。
 */
import { useContext, useEffect, useState } from 'react';

import { isMcpAdapter } from '../lib/adapters.ts';
import { ApiError, apiGet, apiPost } from '../lib/api.ts';
import { EXECUTION_MODE_DESC, EXECUTION_MODE_LABEL } from '../lib/trust.ts';
import type { ExecutionMode, Overview, TaskDraftView } from '../lib/types.ts';
import { currentBotRoute } from './BotChatPane.tsx';
import { CanWrite, ErrorBox } from './common.tsx';
import { go, useCache, useQuery } from './hooks.tsx';
import { IconRocket } from './Icons.tsx';
import { ProjectOptions, useRepoPicker } from './RepoPicker.tsx';
import { UncommittedNotice } from './UncommittedNotice.tsx';

export function TaskDraftCard(props: { draft: TaskDraftView; overview: Overview }) {
  const { draft: d } = props;
  if (d.status === 'ready') return <ReadyCard {...props} />;
  const task = d.task;
  return (
    <section className="draft-card done" data-testid="task-draft" data-status={d.status} aria-label={`任务卡：${d.title}`}>
      <div className="draft-head">
        <strong>{d.title}</strong>
        <span className="tag-mini">{d.status === 'started' ? '已开始' : '已忽略'}</span>
        {task ? <button type="button" className="card-link" onClick={() => go({ ...currentBotRoute(), task: task.id })}>查看任务 →</button> : null}
      </div>
      {d.status === 'started' ? (
        <div className="small muted">
          {[d.employee?.name, d.projectName, task?.requestedMode ? EXECUTION_MODE_LABEL[task.requestedMode] : null].filter(Boolean).join(' · ')}
        </div>
      ) : null}
    </section>
  );
}

function ReadyCard(props: { draft: TaskDraftView; overview: Overview }) {
  const { draft: d, overview: o } = props;
  const canWrite = useContext(CanWrite);
  const cache = useCache();
  const [title, setTitle] = useState(d.title);
  const [brief, setBrief] = useState(d.brief);
  const [employeeId, setEmployeeId] = useState(d.employee?.id ?? '');
  /** 空表示个人工作区 */
  const [projectId, setProjectId] = useState(d.projectId && d.projectId !== d.personalProjectId ? d.projectId : '');
  const [picked, setMode] = useState<ExecutionMode | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setTitle(d.title);
    setBrief(d.brief);
  }, [d.revision]);

  // 换项目或 Bot 后，仓库和可选模式以 Daemon 重新计算的为准
  const key = `task-draft:${d.id}:${projectId}:${employeeId}`;
  const preview = useQuery<{ draft: TaskDraftView }>(key, () =>
    apiGet(`/api/task-drafts/${d.id}?projectId=${encodeURIComponent(projectId)}&employeeId=${encodeURIComponent(employeeId)}`),
  );
  const view = preview.status === 'ok' ? preview.data.draft : null;
  const mode = view ? (picked && view.modes.includes(picked) ? picked : view.defaultMode) : null;
  const place = (id: string) => {
    setProjectId(id);
    // 换了地方就回到那里的默认模式，不把无沙箱带过去
    setMode(null);
    setError(null);
  };
  const repo = useRepoPicker((p) => place(p.id));
  const bots = o.employees.filter((e) => !isMcpAdapter(e.adapter));
  const locked = !canWrite || pending;

  const submit = async (fn: () => Promise<unknown>) => {
    setPending(true);
    setError(null);
    try {
      await fn();
      cache.invalidate('overview');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      if (e instanceof ApiError && e.code === 'draft_stale') cache.invalidate(`task-draft:${d.id}`);
    } finally {
      cache.invalidate(`thread:${d.threadId}`);
      setPending(false);
    }
  };
  const start = () => {
    if (!view || !mode) return;
    void submit(() =>
      apiPost(`/api/task-drafts/${d.id}/start`, {
        revision: d.revision,
        title,
        brief,
        employeeId,
        projectId: view.projectId,
        requestedMode: mode,
        expected: { repo: view.repo, projectMode: view.projectMode },
      }),
    );
  };

  return (
    <section className="draft-card" data-testid="task-draft" data-status="ready" aria-label={`任务卡：${d.title}`}>
      <div className="draft-head">
        <span className="tag-mini accent">任务卡</span>
        <span className="small muted">确认后点「开始」才会执行</span>
      </div>
      <label className="draft-field">
        <span>标题</span>
        <input aria-label="任务卡标题" value={title} maxLength={200} disabled={locked} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="draft-field">
        <span>任务说明</span>
        {/* 占位层撑开高度，说明多长都全部可见 */}
        <span className="draft-grow" data-value={`${brief}\n`}>
          <textarea aria-label="任务卡说明" value={brief} rows={1} maxLength={8000} disabled={locked} onChange={(e) => setBrief(e.target.value)} />
        </span>
      </label>
      <div className="draft-grid">
        <label className="draft-field">
          <span>执行 Bot</span>
          <select aria-label="执行 Bot" value={employeeId} disabled={locked} onChange={(e) => { setEmployeeId(e.target.value); setMode(null); }}>
            {bots.some((e) => e.id === employeeId) ? null : <option value={employeeId}>请选择…</option>}
            {bots.map((e) => (
              <option key={e.id} value={e.id}>{e.name}</option>
            ))}
          </select>
        </label>
        <label className="draft-field">
          <span>项目</span>
          <select aria-label="任务卡项目" value={projectId} disabled={locked} onChange={(e) => repo.intercept(e.target.value) || place(e.target.value)}>
            <option value="">个人工作区</option>
            <ProjectOptions projects={o.projects.filter((p) => p.id !== (view ?? d).personalProjectId)} picked={repo.picked} />
          </select>
        </label>
        <label className="draft-field">
          <span>执行模式</span>
          <select aria-label="任务卡执行模式" value={mode ?? ''} disabled={locked || !view} onChange={(e) => setMode(e.target.value as ExecutionMode)}>
            {view ? null : <option value="">…</option>}
            {view?.modes.map((m) => (
              <option key={m} value={m}>{EXECUTION_MODE_LABEL[m]}</option>
            ))}
          </select>
        </label>
      </div>
      {repo.row}
      {view ? (
        <div className="small muted draft-where" data-testid="draft-where">
          {view.projectId ? <>仓库 <code>{view.repo}</code></> : '没有选择项目：在 XKeel 自己的个人工作区里执行，不会改动你的其他目录。'}
        </div>
      ) : null}
      {view?.projectId ? <UncommittedNotice projectId={view.projectId} /> : null}
      {mode ? <div className={mode === 'unsandboxed' ? 'warn-box small' : 'small muted'}>{EXECUTION_MODE_DESC[mode]}</div> : null}
      {preview.status === 'error' ? <ErrorBox message={preview.error} /> : null}
      {error ? <ErrorBox message={error} /> : null}
      <div className="draft-actions">
        <button type="button" className="ghost" disabled={locked} onClick={() => void submit(() => apiPost(`/api/task-drafts/${d.id}/dismiss`, {}))}>忽略</button>
        <button type="button" className="primary" disabled={locked || !view?.employee || !title.trim() || !brief.trim()} onClick={start}>
          <IconRocket size={13} />
          {pending ? '处理中…' : '开始'}
        </button>
      </div>
    </section>
  );
}
