/**
 * 添加 Bot 弹窗：只有工具和名字必填，其余（ID、岗位、标签、人设）可留空；也可以套用内置身份：
 * - 左栏：按分类浏览内置岗位身份卡（AI 原生工程置顶），点选即自动填充专业人设 Prompt、岗位与能力标签；
 * - 右栏：选工具、起名字，按需微调 ID 与 Markdown 人设后一键写入工作区 Git。
 * - 「主控 Bot」也从这里添加（走 /api/coordinator）：只要工具、名字和模型，一个工作区只有一个。
 */
import { useContext, useEffect, useRef, useState } from 'react';

import { adapterLabel, isMcpAdapter, CLI_ADAPTER_OPTIONS } from '../lib/adapters.ts';
import { apiGet, apiPost } from '../lib/api.ts';
import type { Overview } from '../lib/types.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { setDraft } from './draft.ts';
import { go, useAction, useCache } from './hooks.tsx';
import { IconPlus, IconSparkles, IconWorkflow } from './Icons.tsx';
import { captureFocus, restoreFocus, useOptionalHarborShell, type CapturedFocus } from './harbor/shell-context.tsx';
import '../styles/harbor-chat-settings.css';

export interface PersonaPresetItem {
  readonly id: string;
  readonly category: string;
  readonly categoryLabel: string;
  readonly title: string;
  readonly tagline: string;
  readonly role: string;
  readonly defaultId: string;
  readonly defaultName: string;
  readonly capabilityTags: readonly string[];
  readonly persona: string;
}

export interface PersonaCatalog {
  readonly categories: ReadonlyArray<{ id: string; label: string }>;
  readonly presets: readonly PersonaPresetItem[];
  readonly roles: ReadonlyArray<{ id: string; name: string; duty: string; deliverable: string }>;
}

const PERSONA_LIMIT = 2000;

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; i < 99; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36).slice(-4)}`;
}

export function HireEmployeeModal(props: { open: boolean; overview: Overview; onClose: () => void; onHired?: (employeeId: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const focusRef = useRef<CapturedFocus | null>(null);
  const harborShell = useOptionalHarborShell();
  const canWrite = useContext(CanWrite);
  const cache = useCache();
  const { run, pending, error } = useAction();

  const [catalog, setCatalog] = useState<PersonaCatalog | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [cat, setCat] = useState<string>('all');
  const [selectedId, setSelectedId] = useState<string>('custom');

  const onlineAdapters = props.overview.adapters.filter((a) => a.online && !isMcpAdapter(a.type)).map((a) => a.type);
  const knownCliIds = new Set(CLI_ADAPTER_OPTIONS.map((o) => o.id));
  const adapterOptions = [...knownCliIds, ...props.overview.adapters.map((a) => a.type).filter((t) => !knownCliIds.has(t) && !isMcpAdapter(t))];
  const defaultCliAdapter = onlineAdapters[0] ?? CLI_ADAPTER_OPTIONS[0]?.id ?? 'claude';
  const takenIds = new Set(props.overview.employees.map((e) => e.id));

  const [cliAdapter, setCliAdapter] = useState(defaultCliAdapter);

  const [employeeId, setEmployeeId] = useState('');
  const [name, setName] = useState('');
  /** 空：通用 Bot（由 Daemon 取默认岗位） */
  const [role, setRole] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [model, setModel] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [persona, setPersona] = useState('');

  const applyPreset = (p: PersonaPresetItem) => {
    setSelectedId(p.id);
    setEmployeeId(uniqueId(p.defaultId, takenIds));
    setName(p.defaultName);
    setRole(p.role);
    setTagsText(p.capabilityTags.join(', '));
    setPersona(p.persona);
    setMoreOpen(true);
  };

  const selectCustom = (id: 'custom' | 'coordinator' = 'custom') => {
    setSelectedId(id);
    setEmployeeId('');
    setName('');
    setRole('');
    setMoreOpen(false);
    setTagsText('');
    setPersona('');
  };

  const closeWithFocus = () => {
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
      dlg.showModal();
      setLoadErr(null);
      setCliAdapter(defaultCliAdapter);
      setModel('');
      selectCustom();
      void apiGet<PersonaCatalog>('/api/persona-presets')
        .then((res) => {
          setCatalog(res);
        })
        .catch((e: unknown) => setLoadErr(e instanceof Error ? e.message : String(e)));
    } else if (!props.open && dlg.open) {
      dlg.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open]);

  const dialogClass = harborShell ? 'palette hire-modal xkharbor-modal hb-hire-modal' : 'palette hire-modal';
  if (!props.open) return <dialog ref={ref} className={dialogClass} />;

  const presets = catalog?.presets ?? [];
  const filtered = cat === 'all' ? presets : presets.filter((p) => p.category === cat);
  const personaChars = [...persona.trim()].length;
  const overLimit = personaChars > PERSONA_LIMIT;
  const chiefId = props.overview.chief?.id ?? null;
  const coordinator = selectedId === 'coordinator' && !chiefId;
  const toolReady = onlineAdapters.includes(cliAdapter);
  const finish = (id: string) => {
    cache.invalidate('overview');
    if (ref.current?.open) ref.current.close();
    focusRef.current = null;
    props.onClose();
    if (props.onHired) props.onHired(id);
    else go({ view: 'bot', id });
  };
  const submit = () => {
    if (coordinator) {
      void run(
        () =>
          apiPost<{ coordinator: { id: string } }>('/api/coordinator', {
            adapter: cliAdapter,
            ...(name.trim() ? { name: name.trim() } : {}),
            ...(model.trim() ? { model: model.trim() } : {}),
          }),
        ['overview', 'company', 'company-config', 'inbox'],
      ).then((res) => {
        if (res) finish(res.coordinator.id);
      });
      return;
    }
    const capability_tags = tagsText
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    void run(
      () =>
        apiPost<{ employeeId: string }>('/api/employees', {
          ...(employeeId.trim() ? { employee_id: employeeId.trim() } : {}),
          name: name.trim(),
          ...(role ? { role } : {}),
          adapter: cliAdapter,
          ...(model.trim() ? { model: model.trim() } : {}),
          capability_tags,
          ...(persona.trim() ? { persona: persona.trim() } : {}),
        }),
      ['overview'],
    ).then((res) => {
      if (res) finish(res.employeeId);
    });
  };

  return (
    <dialog
      ref={ref}
      className={dialogClass}
      data-testid="hire-employee-modal"
      onCancel={(e) => {
        e.preventDefault();
        closeWithFocus();
      }}
      onClick={(e) => {
        if (e.target === ref.current) closeWithFocus();
      }}
    >
      <div className="mcp-modal-head">
        <div className="row" style={{ margin: 0 }}>
          <IconSparkles size={17} />
          <strong>添加 Bot</strong>
          <span className="tag-mini accent">只需选工具、起名字{presets.length ? `；也可以套用 ${presets.length} 套身份` : ''}</span>
        </div>
        <button type="button" className="ghost small" onClick={closeWithFocus}>关闭</button>
      </div>

      <div className="hire-modal-body">
        {loadErr ? <ErrorBox message={loadErr} /> : null}

        <div className="hire-layout">
          {/* 左栏：内置岗位身份卡片 */}
          <div className="hire-catalog">
            <div className="hire-cats" role="tablist" aria-label="身份分类">
              <button type="button" className={`pill ${cat === 'all' ? 'active' : ''}`} onClick={() => setCat('all')}>
                全部 ({presets.length})
              </button>
              {(catalog?.categories ?? []).map((c) => (
                <button key={c.id} type="button" className={`pill ${cat === c.id ? 'active' : ''}`} onClick={() => setCat(c.id)}>
                  {c.label}
                </button>
              ))}
            </div>

            <div className="hire-cards">
              <button
                type="button"
                className={`hire-card custom ${selectedId === 'custom' ? 'active' : ''}`}
                data-testid="preset-custom"
                onClick={() => selectCustom()}
              >
                <div className="hire-card-head">
                  <IconPlus size={14} />
                  <strong>通用 Bot</strong>
                  <span className="tag-mini">默认</span>
                </div>
                <div className="small muted">不预设身份，什么都能聊、能做，之后随时可以补充</div>
              </button>

              <button
                type="button"
                className={`hire-card ${coordinator ? 'active' : ''}`}
                data-testid="preset-coordinator"
                disabled={chiefId !== null}
                onClick={() => selectCustom('coordinator')}
              >
                <div className="hire-card-head">
                  <IconWorkflow size={14} />
                  <strong>主控 Bot</strong>
                  <span className="tag-mini accent">{chiefId ? '已启用' : '只能有一个'}</span>
                </div>
                <div className="small muted">
                  {chiefId ? `已经有了：${props.overview.chief?.name ?? '主控 Bot'}` : '把大任务拆开，分给其他 Bot 并验收；自己不动手改文件'}
                </div>
              </button>

              {filtered.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`hire-card ${selectedId === p.id ? 'active' : ''}`}
                  data-testid={`preset-${p.id}`}
                  onClick={() => applyPreset(p)}
                >
                  <div className="hire-card-head">
                    <strong>{p.title}</strong>
                    <span className={`tag-mini ${p.category === 'ai-native' ? 'accent' : ''}`}>{p.categoryLabel}</span>
                  </div>
                  <div className="small muted hire-card-tagline">{p.tagline}</div>
                  <div className="tags">
                    {p.capabilityTags.slice(0, 4).map((t) => (
                      <span key={t} className="tag-mini">{t}</span>
                    ))}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* 右栏：身份信息 + 工具 + 人设提示词 */}
          <form
            className="hire-form"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <div className="hire-form-scroll">
            <label className="small">
              {coordinator ? '名字（可选）' : '名字'}
              <input aria-label="名字" value={name} onChange={(e) => setName(e.target.value)} placeholder={coordinator ? '主控 Bot' : '例如：小助手'} required={!coordinator} maxLength={100} />
            </label>

            <div className="hire-form-grid" style={{ alignItems: 'start' }}>
              <label className="small">
                使用的工具
                <select aria-label="使用的工具" value={cliAdapter} onChange={(e) => setCliAdapter(e.target.value)}>
                  {adapterOptions.map((id) => (
                    <option key={id} value={id}>
                      {adapterLabel(id)}
                      {onlineAdapters.includes(id) ? '' : '（未就绪）'}
                    </option>
                  ))}
                </select>
              </label>
              <label className="small">
                指定模型（可选）
                <input aria-label="指定模型" value={model} onChange={(e) => setModel(e.target.value)} placeholder="留空使用工具默认模型" maxLength={100} />
              </label>
            </div>

            {coordinator && !toolReady ? <div className="small muted">这个工具还没准备好，换一个，或先到「工具与模型」检查。</div> : null}

            {coordinator ? null : <details className="hire-more" open={moreOpen} onToggle={(e) => setMoreOpen(e.currentTarget.open)}>
              <summary className="small">更多设置（可选）</summary>
              <label className="small">
                ID
                <input aria-label="Bot ID" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} placeholder="自动生成" maxLength={63} />
              </label>
              <div className="hire-form-grid">
                <label className="small">
                  岗位（可选）
                  <select aria-label="岗位" value={role} onChange={(e) => setRole(e.target.value)}>
                    <option value="">通用 Bot（默认）</option>
                    {(catalog?.roles.length ? catalog.roles : [
                      { id: 'developer', name: '开发工程师' },
                      { id: 'researcher', name: '调研员' },
                      { id: 'writer', name: '内容写作' },
                      { id: 'reviewer', name: '审核员' },
                    ]).filter((r) => r.id !== 'assistant').map((r) => (
                      <option key={r.id} value={r.id}>{r.name} ({r.id})</option>
                    ))}
                  </select>
                </label>
                <label className="small">
                  能力标签（可选）
                  <input aria-label="能力标签" value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="agent, mcp, typescript" />
                </label>
              </div>

              <label className="small" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="row" style={{ margin: 0, justifyContent: 'space-between' }}>
                  <span>身份人设提示词（Markdown，自动写入 Git 并每轮注入）</span>
                  <span className={`tabular ${overLimit ? 'danger-text' : 'muted'}`}>{personaChars} / {PERSONA_LIMIT} 字</span>
                </span>
                <textarea
                  aria-label="身份人设提示词"
                  value={persona}
                  onChange={(e) => setPersona(e.target.value)}
                  rows={6}
                  placeholder="选中左侧内置身份自动填充，也可以直接修改或手写专属人设提示词…"
                />
              </label>
            </details>}

            {error ? <ErrorBox message={error} /> : null}
            </div>

            <div className="hire-form-foot">
              {chiefId ? (
                <button
                  type="button"
                  className="link small"
                  onClick={() => {
                    setDraft(chiefId, `我想添加一个 Bot：${name ? `「${name}」` : ''}（${selectedId === 'custom' ? '自定义岗位' : presets.find((x) => x.id === selectedId)?.title ?? role}）`);
                    props.onClose();
                    go({ view: 'bot', id: chiefId });
                  }}
                >
                  改为让主控 Bot 提议添加 Bot →
                </button>
              ) : <span />}
              <div className="row" style={{ margin: 0 }}>
                <button type="button" onClick={closeWithFocus}>取消</button>
                <button type="submit" className="primary" data-testid="hire-submit" disabled={!canWrite || pending || (coordinator ? !toolReady : overLimit || !name.trim())}>
                  {pending ? '添加中…' : coordinator ? '添加主控 Bot' : '添加 Bot'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </dialog>
  );
}
