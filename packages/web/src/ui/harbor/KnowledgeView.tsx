/**
 * Harbor 知识库页（T019 / AC-7）：
 * - 对接真实 GET /api/knowledge，支持全部 / 公司知识 / 项目知识筛选与关键词检索；
 * - 点击条目以原生 <dialog className="xkharbor-modal hb-modal"> 阅读全文，使用安全 RichText 渲染（绝不注入原始 HTML）；
 * - 老板可点击「新增知识」调用真实 POST /api/knowledge 并刷新列表。
 */
import '../../styles/harbor-chat-settings.css';

import { useContext, useEffect, useMemo, useRef, useState } from 'react';

import { apiGet, apiPost } from '../../lib/api.ts';
import type { KnowledgeEntry, KnowledgeListResponse, Overview } from '../../lib/types.ts';
import { CanWrite, ErrorBox, Loadable } from '../common.tsx';
import { useAction, useCache, useQuery } from '../hooks.tsx';
import { IconBookOpen, IconChevronRight, IconFileText, IconPlus, IconSearch, IconX } from '../Icons.tsx';
import { CopyButton, RichText } from '../RichText.tsx';
import { captureFocus, restoreFocus, type CapturedFocus } from './shell-context.tsx';

export interface KnowledgeViewProps {
  readonly overview: Overview;
}

type ScopeFilter = 'all' | 'company' | 'project';

function excerptOf(content: string): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat;
}

export function KnowledgeView(props: KnowledgeViewProps) {
  const { overview: o } = props;
  const canWrite = useContext(CanWrite);
  const cache = useCache();
  const data = useQuery<KnowledgeListResponse>('knowledge', () => apiGet<KnowledgeListResponse>('/api/knowledge'));

  const [scope, setScope] = useState<ScopeFilter>('all');
  const [projectFilter, setProjectFilter] = useState<string>('');
  const [query, setQuery] = useState('');
  const [reading, setReading] = useState<KnowledgeEntry | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const projectNames = useMemo(() => new Map(o.projects.map((p) => [p.id, p.name])), [o.projects]);

  const entries = data.status === 'ok' ? data.data.entries : [];

  const counts = useMemo(() => {
    let company = 0;
    let project = 0;
    for (const e of entries) {
      if (e.scope === 'project') project++;
      else company++;
    }
    return { all: entries.length, company, project };
  }, [entries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((item) => {
      if (scope === 'company' && item.scope !== 'company') return false;
      if (scope === 'project') {
        if (item.scope !== 'project') return false;
        if (projectFilter && item.projectId !== projectFilter) return false;
      }
      if (!q) return true;
      const pName = item.projectId ? (projectNames.get(item.projectId) ?? item.projectId) : '';
      const hay = `${item.title} ${item.path} ${pName} ${item.content}`.toLowerCase();
      return hay.includes(q);
    });
  }, [entries, scope, projectFilter, query, projectNames]);

  return (
    <div className="hb-kb-view" data-testid="harbor-kb-view">
      <div className="hb-title hb-spread">
        <div>
          <h1>知识库</h1>
          <p>工作区章程、团队约定与项目资料；每条均保存在工作区 Git 仓库并按作用范围自动注入对应 Bot 上下文。</p>
        </div>
        <button
          type="button"
          className="hb-btn hb-btn-primary"
          data-testid="kb-new-btn"
          disabled={!canWrite}
          title={canWrite ? '手动记录一条工作区或项目知识' : '只读访问或离线状态已锁定写操作'}
          onClick={() => setCreateOpen(true)}
        >
          <IconPlus size={15} />
          新增知识
        </button>
      </div>

      <div className="hb-toolbar hb-spread">
        <div className="hb-wrap" style={{ gap: 8 }}>
          <div className="hb-tabs" role="tablist" aria-label="知识范围筛选" style={{ margin: 0 }}>
            {(
              [
                ['all', `全部 (${counts.all})`],
                ['company', `工作区知识 (${counts.company})`],
                ['project', `项目知识 (${counts.project})`],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={scope === k}
                className={`hb-btn ${scope === k ? 'is-chosen' : ''}`}
                onClick={() => {
                  setScope(k);
                  if (k !== 'project') setProjectFilter('');
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {scope === 'project' && o.projects.length > 0 ? (
            <select
              aria-label="按项目筛选知识"
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
            >
              <option value="">全部项目</option>
              {o.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : null}
        </div>

        <label className="hb-search-field">
          <IconSearch size={14} className="hb-dim" />
          <input
            type="search"
            aria-label="搜索知识库"
            placeholder="搜索标题、正文或路径…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>

      <Loadable entry={data} label="知识库" retry={() => cache.invalidate('knowledge')}>
        {() =>
          filtered.length === 0 ? (
            <div className="hb-card hb-empty">
              <IconBookOpen size={28} />
              <h3>{entries.length === 0 ? '知识库还是空的' : '没有匹配的知识条目'}</h3>
              <p>
                {entries.length === 0
                  ? '点击「新增知识」，或在对话回复与收件箱答复时选择存入知识库。'
                  : '可以尝试更换关键词或切回「全部」范围查看。'}
              </p>
            </div>
          ) : (
            <div className="hb-card" data-testid="kb-list">
              {filtered.map((item) => {
                const scopeLabel =
                  item.scope === 'project' && item.projectId
                    ? `项目 · ${projectNames.get(item.projectId) ?? item.projectId}`
                    : '整个工作区';
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="hb-btn hb-entry hb-kb-entry"
                    data-testid={`kb-entry-${item.id}`}
                    onClick={() => setReading(item)}
                  >
                    <span className="hb-tile" style={{ ['--tone' as string]: item.scope === 'project' ? 'var(--hb-cold)' : 'var(--hb-green)' }}>
                      <IconFileText size={16} />
                    </span>
                    <span className="hb-fill">
                      <span className="hb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                        <strong>{item.title}</strong>
                        <span className={`hb-badge ${item.scope === 'project' ? 'tone-cold' : 'tone-green'}`}>{scopeLabel}</span>
                        {item.date ? <span className="hb-fine hb-tabular">{item.date}</span> : null}
                      </span>
                      <small className="hb-clamp-2">{excerptOf(item.content)}</small>
                      <small className="hb-kb-path">{item.path}</small>
                    </span>
                    <IconChevronRight size={15} className="hb-dim" />
                  </button>
                );
              })}
            </div>
          )
        }
      </Loadable>

      <KnowledgeReaderModal entry={reading} projectNames={projectNames} onClose={() => setReading(null)} />
      <KnowledgeCreateModal open={createOpen} overview={o} onClose={() => setCreateOpen(false)} />
    </div>
  );
}

function KnowledgeReaderModal(props: {
  readonly entry: KnowledgeEntry | null;
  readonly projectNames: ReadonlyMap<string, string>;
  readonly onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const focusRef = useRef<CapturedFocus | null>(null);

  const handleClose = () => {
    if (ref.current?.open) ref.current.close();
    props.onClose();
    const saved = focusRef.current;
    focusRef.current = null;
    if (saved) requestAnimationFrame(() => restoreFocus(saved));
  };

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (props.entry && !dlg.open) {
      focusRef.current = captureFocus();
      dlg.showModal();
    } else if (!props.entry && dlg.open) {
      dlg.close();
    }
  }, [props.entry]);

  if (!props.entry) return <dialog ref={ref} className="xkharbor-modal hb-modal hb-kb-modal" />;

  const e = props.entry;
  const scopeLabel =
    e.scope === 'project' && e.projectId ? `项目 · ${props.projectNames.get(e.projectId) ?? e.projectId}` : '整个工作区';

  return (
    <dialog
      ref={ref}
      className="xkharbor-modal hb-modal hb-kb-modal"
      data-testid="kb-reader-modal"
      aria-label={e.title}
      onCancel={(ev) => {
        ev.preventDefault();
        handleClose();
      }}
      onClick={(ev) => {
        if (ev.target === ref.current) handleClose();
      }}
    >
      <div className="hb-modal-head">
        <div className="hb-fill">
          <div className="hb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <strong className="hb-kb-modal-title">{e.title}</strong>
            <span className={`hb-badge ${e.scope === 'project' ? 'tone-cold' : 'tone-green'}`}>{scopeLabel}</span>
          </div>
          <div className="hb-fine" style={{ marginTop: 3 }}>
            <code>{e.path}</code>
            {e.date ? ` · ${e.date}` : ''}
          </div>
        </div>
        <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭阅读弹窗" onClick={handleClose}>
          <IconX size={16} />
        </button>
      </div>
      <div className="hb-modal-body hb-kb-reader-body">
        <RichText text={e.content} />
      </div>
      <div className="hb-modal-foot">
        <CopyButton text={e.content} label="复制正文" className="hb-btn hb-btn-outline" />
        <button type="button" className="hb-btn hb-btn-primary" onClick={handleClose}>
          关闭
        </button>
      </div>
    </dialog>
  );
}

function KnowledgeCreateModal(props: { readonly open: boolean; readonly overview: Overview; readonly onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const focusRef = useRef<CapturedFocus | null>(null);
  const canWrite = useContext(CanWrite);
  const { run, pending, error, clearError } = useAction();

  const [question, setQuestion] = useState('');
  const [scope, setScope] = useState<'company' | 'project'>('company');
  const [projectId, setProjectId] = useState(props.overview.projects[0]?.id ?? '');
  const [answer, setAnswer] = useState('');

  const handleClose = () => {
    if (ref.current?.open) ref.current.close();
    props.onClose();
    const saved = focusRef.current;
    focusRef.current = null;
    if (saved) requestAnimationFrame(() => restoreFocus(saved));
  };

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (props.open && !dlg.open) {
      focusRef.current = captureFocus();
      clearError();
      setProjectId((cur) => cur || props.overview.projects[0]?.id || '');
      dlg.showModal();
    } else if (!props.open && dlg.open) {
      dlg.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open]);

  if (!props.open) return <dialog ref={ref} className="xkharbor-modal hb-modal hb-kb-create-modal" />;

  const projects = props.overview.projects;
  const canSubmit = Boolean(canWrite && !pending && question.trim() && answer.trim() && (scope === 'company' || projectId));

  const submit = () => {
    if (!canSubmit) return;
    void run(
      () =>
        apiPost('/api/knowledge', {
          question: question.trim(),
          answer: answer.trim(),
          scope,
          ...(scope === 'project' ? { projectId } : {}),
        }),
      ['knowledge', 'workspace'],
    ).then((res) => {
      if (res) {
        setQuestion('');
        setAnswer('');
        setScope('company');
        handleClose();
      }
    });
  };

  return (
    <dialog
      ref={ref}
      className="xkharbor-modal hb-modal hb-kb-create-modal"
      data-testid="kb-create-modal"
      aria-label="新增知识"
      onCancel={(ev) => {
        ev.preventDefault();
        handleClose();
      }}
      onClick={(ev) => {
        if (ev.target === ref.current) handleClose();
      }}
    >
      <div className="hb-modal-head">
        <strong>新增知识条目</strong>
        <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭新增知识弹窗" onClick={handleClose}>
          <IconX size={16} />
        </button>
      </div>
      <form
        className="hb-stack"
        style={{ gap: 0, flex: 1, minHeight: 0, overflow: 'hidden' }}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="hb-modal-body hb-stack">
          <label className="hb-field">
            <span>标题 / 回答的问题</span>
            <input
              aria-label="知识标题"
              placeholder="例如：代码提交前必须执行哪些验证命令？"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              maxLength={500}
              required
            />
          </label>
          <div className="hb-grid-2">
            <label className="hb-field">
              <span>可见范围</span>
              <select
                aria-label="知识可见范围"
                value={scope}
                onChange={(e) => setScope(e.target.value as 'company' | 'project')}
              >
                <option value="company">工作区知识（所有 Bot 可见）</option>
                {projects.length > 0 ? <option value="project">项目知识（仅关联项目可见）</option> : null}
              </select>
            </label>
            {scope === 'project' ? (
              <label className="hb-field">
                <span>所属项目</span>
                <select aria-label="知识所属项目" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
          <label className="hb-field">
            <span>正文内容（支持 Markdown，安全纯文本渲染）</span>
            <textarea
              aria-label="知识正文"
              rows={7}
              maxLength={20_000}
              placeholder="写下可复用的规范、结论或项目上下文…"
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              required
            />
          </label>
          {error ? <ErrorBox message={error} /> : null}
        </div>
        <div className="hb-modal-foot">
          <button type="button" className="hb-btn hb-btn-outline" onClick={handleClose}>
            取消
          </button>
          <button type="submit" className="hb-btn hb-btn-primary" data-testid="kb-create-submit" disabled={!canSubmit}>
            {pending ? '保存中…' : '保存到知识库'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
