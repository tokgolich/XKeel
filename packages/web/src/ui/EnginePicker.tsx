/**
 * 输入框里的「工具 › 模型 › 推理强度」级联菜单：一个按钮、逐级展开，选中后一次写入 Bot 配置。
 * - 第一级只列可用的工具；不可用的与 IDE / 桌面端各收成一项；点工具只展开下一级，选了模型才真正切换；
 * - 输入框太窄或上方空间不够时，改为从屏幕底部弹出、逐级进入可返回；方向键可在同级上下移动、左右换级，Esc 关闭。
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';

import { adapterLabel, CLI_ADAPTER_OPTIONS, IDE_MCP_OPTIONS, isMcpAdapter } from '../lib/adapters.ts';
import { apiGet } from '../lib/api.ts';
import type { AdapterModelEffortOption, AdapterModelOption, Overview } from '../lib/types.ts';
import { go } from './hooks.tsx';
import { IconCheck, IconChevronDown, IconChevronRight, IconCpu, IconPlug, IconRefresh } from './Icons.tsx';

export interface EngineChoice {
  readonly adapter: string;
  readonly model: string;
  readonly effort: string;
}

interface ModelsState {
  readonly loading: boolean;
  readonly models: readonly AdapterModelOption[];
}

const IDE = ':ide';
const UNAVAILABLE = ':unavailable';
const EMPTY: ModelsState = { loading: false, models: [] };
/** 斜着移向下一级时会扫过其他项，稍等再切换 */
const HOVER_DELAY_MS = 140;
/** 三级并排所需的最小空间，不够就从底部弹出、逐级进入 */
const SIDE_BY_SIDE = { width: 640, height: 260 };
const MAX_HEIGHT = 380;

/** 某条模型是否为当前选中（agy 把各强度映射到不同 modelId，要一并比对） */
function matchModel(m: AdapterModelOption, model: string, effort: string): { readonly matched: boolean; readonly effortOpt?: AdapterModelEffortOption | undefined } {
  if (!model) return { matched: false };
  const variant = m.efforts?.find((e) => e.modelId && e.modelId === model);
  if (variant) return { matched: true, effortOpt: variant };
  return m.id === model ? { matched: true, effortOpt: m.efforts?.find((e) => e.id === effort) } : { matched: false };
}

export function EnginePicker(props: {
  overview: Overview;
  current: EngineChoice;
  /** 协调 Agent 不能挂 IDE */
  allowIde: boolean;
  disabled: boolean;
  onSelect: (next: EngineChoice) => void;
}) {
  const { current } = props;
  const root = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [stacked, setStacked] = useState(false);
  const [height, setHeight] = useState(MAX_HEIGHT);
  const [pane, setPane] = useState(current.adapter);
  const [modelId, setModelId] = useState<string | null>(null);
  /** 逐级进入时当前停在第几级 */
  const [level, setLevel] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Readonly<Record<string, ModelsState>>>({});

  const load = (adapter: string, refresh = false) => {
    if (adapter.startsWith(':') || isMcpAdapter(adapter)) return;
    setCatalog((c) => ({ ...c, [adapter]: { loading: true, models: c[adapter]?.models ?? [] } }));
    void apiGet<{ models: readonly AdapterModelOption[] }>(`/api/adapters/${encodeURIComponent(adapter)}/models${refresh ? '?refresh=1' : ''}`)
      .then((r) => setCatalog((c) => ({ ...c, [adapter]: { loading: false, models: r.models } })))
      .catch(() => setCatalog((c) => ({ ...c, [adapter]: EMPTY })));
  };

  useEffect(() => load(current.adapter), [current.adapter]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const close = (refocus = false) => {
    window.clearTimeout(timer.current);
    setOpen(false);
    if (refocus) root.current?.querySelector<HTMLElement>('[data-testid="composer-engine-select"]')?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const bar = root.current?.parentElement?.getBoundingClientRect();
      const paneTop = root.current?.closest('.chat-pane')?.getBoundingClientRect().top ?? 0;
      if (!bar) return;
      const above = bar.top - paneTop - 16;
      setStacked(bar.width < SIDE_BY_SIDE.width || above < SIDE_BY_SIDE.height);
      setHeight(Math.min(MAX_HEIGHT, above));
    };
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Node && root.current?.contains(e.target))) close();
    };
    measure();
    window.addEventListener('mousedown', onDown);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', measure);
    };
  }, [open]);

  const online = new Set(props.overview.adapters.filter((a) => a.online).map((a) => a.type));
  const known = new Set(CLI_ADAPTER_OPTIONS.map((a) => a.id));
  const cli = [...CLI_ADAPTER_OPTIONS.map((a) => a.id), ...[...online].filter((k) => !known.has(k) && !isMcpAdapter(k))];
  const isIde = isMcpAdapter(current.adapter);
  const tools = cli.filter((k) => online.has(k) || k === current.adapter);
  const unavailable = CLI_ADAPTER_OPTIONS.filter((a) => !online.has(a.id) && a.id !== current.adapter);

  const currentModels = catalog[current.adapter]?.models ?? [];
  const currentGroup = current.model
    ? currentModels.find((m) => matchModel(m, current.model, current.effort).matched)
    : currentModels.find((m) => m.isDefault);
  const effortLabel =
    (currentGroup && matchModel(currentGroup, current.model, current.effort).effortOpt?.label) ??
    currentGroup?.efforts?.find((e) => e.id === (current.effort || currentGroup.defaultEffort))?.label ??
    current.effort;

  const showPane = (key: string) => {
    window.clearTimeout(timer.current);
    if (key !== pane) {
      setPane(key);
      setModelId(null);
      setDraft(null);
    }
    if (!catalog[key]) load(key);
  };
  const later = (fn: () => void) => {
    if (stacked) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, HOVER_DELAY_MS);
  };
  const toggle = () => {
    if (open) return close();
    setPane(isIde ? IDE : current.adapter);
    setModelId(currentGroup?.efforts?.length ? currentGroup.id : null);
    setDraft(null);
    setLevel(0);
    setOpen(true);
  };
  const choose = (next: EngineChoice) => {
    close(true);
    if (next.adapter !== current.adapter || next.model !== current.model || next.effort !== current.effort) props.onSelect(next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (draft !== null) setDraft(null);
      else close(true);
      return;
    }
    if (e.target instanceof HTMLInputElement) return;
    const cols = [...(root.current?.querySelectorAll<HTMLElement>('.engine-col') ?? [])];
    const at = cols.findIndex((c) => c.contains(document.activeElement));
    const items = (i: number) => [...(cols[i]?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const focusCol = (i: number) => (cols[i]?.querySelector<HTMLElement>('[role="menuitem"].active') ?? items(i)[0])?.focus();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (at < 0) return focusCol(0);
      const list = items(at);
      const i = list.indexOf(document.activeElement as HTMLElement);
      list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
    } else if (!stacked && e.key === 'ArrowRight' && at >= 0) {
      e.preventDefault();
      focusCol(at + 1);
    } else if (!stacked && e.key === 'ArrowLeft' && at > 0) {
      e.preventDefault();
      focusCol(at - 1);
    }
  };

  const state = catalog[pane] ?? EMPTY;
  const isCurrentPane = pane === current.adapter;
  const effortModel = state.models.find((m) => m.id === modelId && m.efforts?.length) ?? null;
  const isActiveModel = (m: AdapterModelOption) => isCurrentPane && (current.model ? matchModel(m, current.model, current.effort).matched : m.isDefault === true);
  const followsDefault = isCurrentPane && !current.model && !current.effort;

  const toolItem = (key: string, label: string, dot: 'idle' | '' | null) => (
    <button
      key={key}
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={pane === key}
      className={`popover-item ${key === current.adapter || (key === IDE && isIde) ? 'active' : ''} ${pane === key ? 'hovered' : ''}`}
      onMouseEnter={() => later(() => showPane(key))}
      onMouseLeave={() => window.clearTimeout(timer.current)}
      onFocus={() => {
        if (!stacked) showPane(key);
      }}
      onClick={() => {
        showPane(key);
        setLevel(1);
      }}
    >
      {dot === null ? <IconPlug size={12} /> : <span className={`dot ${dot}`} aria-hidden="true" />}
      <span className="engine-label">{label}</span>
      <IconChevronRight size={12} className="muted" />
    </button>
  );
  const back = (to: number, label: string) =>
    stacked ? (
      <button type="button" className="engine-back" onClick={() => setLevel(to)}>
        <IconChevronRight size={12} />
        {label}
      </button>
    ) : null;

  const shown = (i: number) => !stacked || level === i;
  const title = isIde
    ? adapterLabel(current.adapter)
    : `${adapterLabel(current.adapter)} · ${current.model || currentGroup?.label || '默认模型'}${effortLabel ? ` · ${effortLabel}` : ''}`;

  return (
    <div className="engine-picker" ref={root} onKeyDown={onKeyDown}>
      <button
        type="button"
        className={`composer-pick-btn engine-pick ${open ? 'open' : ''}`}
        data-testid="composer-engine-select"
        aria-label={`选择工具和模型，当前 ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        disabled={props.disabled}
        onClick={toggle}
      >
        <span className={`dot ${isIde || online.has(current.adapter) ? 'idle' : ''}`} aria-hidden="true" />
        <span className="engine-pick-tool">{adapterLabel(current.adapter)}</span>
        {!isIde ? <span className="pick-effort truncate">{currentGroup?.label ?? (current.model || '默认模型')}</span> : null}
        {!isIde && effortLabel ? <span className="pick-effort">{effortLabel}</span> : null}
        <IconChevronDown size={11} />
      </button>

      {open ? (
        <div className={`composer-popover engine-menu ${stacked ? 'stacked' : ''}`} data-testid="engine-menu" style={stacked ? undefined : { height }}>
          {shown(0) ? (
            <div className="engine-col engine-tools" role="menu" aria-label="工具">
              <div className="popover-group-title">工具</div>
              {tools.map((k) => toolItem(k, adapterLabel(k), online.has(k) ? 'idle' : ''))}
              {props.allowIde || unavailable.length ? <div className="popover-sep" /> : null}
              {props.allowIde ? toolItem(IDE, 'IDE / 桌面端', null) : null}
              {unavailable.length ? toolItem(UNAVAILABLE, `未就绪（${unavailable.length}）`, '') : null}
            </div>
          ) : null}

          {shown(1) ? (
            <div className="engine-col engine-models" role="menu" aria-label={pane === IDE ? 'IDE / 桌面端' : pane === UNAVAILABLE ? '未就绪的工具' : '模型'}>
              {back(0, '工具')}
              {pane === IDE ? (
                <>
                  <div className="popover-group-title">IDE / 桌面端（通过 MCP 接入）</div>
                  {IDE_MCP_OPTIONS.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      role="menuitem"
                      className={`popover-item ${a.id === current.adapter ? 'active' : ''}`}
                      onClick={() => choose({ adapter: a.id, model: '', effort: '' })}
                    >
                      <span className="popover-item-main">
                        <span>{a.shortLabel}</span>
                        <span className="popover-sub">{a.hint}</span>
                      </span>
                      {a.id === current.adapter ? <IconCheck size={13} /> : null}
                    </button>
                  ))}
                </>
              ) : pane === UNAVAILABLE ? (
                <>
                  <div className="popover-group-title">未安装、未登录或暂时离线</div>
                  {unavailable.map((a) => (
                    <div key={a.id} className="engine-off">{a.label}</div>
                  ))}
                  <div className="popover-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="popover-item"
                    onClick={() => {
                      close();
                      go({ view: 'tools' });
                    }}
                  >
                    <span className="engine-label">装好后去重新检测</span>
                    <IconChevronRight size={12} className="muted" />
                  </button>
                </>
              ) : (
                <>
                  <div className="popover-head">
                    <span className="popover-group-title">{adapterLabel(pane)} 的模型</span>
                    <button type="button" className="ghost small popover-refresh" disabled={state.loading} title="重新读取本机模型列表" onClick={() => load(pane, true)}>
                      <IconRefresh size={11} />
                      {state.loading ? '读取中…' : '刷新'}
                    </button>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className={`popover-item ${followsDefault ? 'active' : ''}`}
                    onMouseEnter={() => later(() => setModelId(null))}
                    onClick={() => choose({ adapter: pane, model: '', effort: '' })}
                  >
                    <span className="popover-item-main">
                      <span>跟随工具默认</span>
                      {state.models.some((m) => m.isDefault) ? <span className="popover-sub">{state.models.find((m) => m.isDefault)?.label}</span> : null}
                    </span>
                    {followsDefault ? <IconCheck size={13} /> : null}
                  </button>
                  {state.models.length === 0 ? (
                    <div className="popover-empty">{state.loading ? '正在读取本机模型列表…' : '没有读到模型列表，可以用默认模型或手动填写模型 ID。'}</div>
                  ) : (
                    state.models.map((m) => {
                      const active = isActiveModel(m) && !followsDefault;
                      const efforts = m.efforts ?? [];
                      const def = efforts.find((e) => e.id === m.defaultEffort) ?? efforts[0];
                      return (
                        <button
                          key={m.id}
                          type="button"
                          role="menuitem"
                          aria-haspopup={efforts.length ? 'menu' : undefined}
                          className={`popover-item ${active ? 'active' : ''} ${modelId === m.id ? 'hovered' : ''}`}
                          onMouseEnter={() => later(() => setModelId(efforts.length ? m.id : null))}
                          onFocus={() => {
                            if (!stacked) setModelId(efforts.length ? m.id : null);
                          }}
                          onClick={() => {
                            if (stacked && efforts.length) {
                              setModelId(m.id);
                              setLevel(2);
                            } else choose({ adapter: pane, model: def?.modelId ?? m.id, effort: def?.id ?? '' });
                          }}
                        >
                          <span className="engine-label">{m.label}</span>
                          {active ? <IconCheck size={13} /> : null}
                          {efforts.length ? <IconChevronRight size={12} className="muted" /> : null}
                        </button>
                      );
                    })
                  )}
                  <div className="popover-sep" />
                  {draft !== null ? (
                    <div className="popover-custom-form">
                      <input
                        aria-label="自定义模型名"
                        placeholder="输入模型 ID"
                        value={draft}
                        autoFocus
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                          e.preventDefault();
                          if (draft.trim()) choose({ adapter: pane, model: draft.trim(), effort: '' });
                        }}
                      />
                      <button type="button" className="primary small" disabled={!draft.trim()} onClick={() => choose({ adapter: pane, model: draft.trim(), effort: '' })}>
                        应用
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      className="popover-item"
                      onMouseEnter={() => later(() => setModelId(null))}
                      onClick={() => {
                        setModelId(null);
                        setDraft(isCurrentPane ? current.model : '');
                      }}
                    >
                      <IconCpu size={12} />
                      <span className="engine-label">手动填写模型 ID…</span>
                    </button>
                  )}
                </>
              )}
            </div>
          ) : null}

          {effortModel && shown(2) ? (
            <div className="engine-col engine-efforts" role="menu" aria-label={effortModel.effortTitle ?? '推理强度'} onMouseEnter={() => window.clearTimeout(timer.current)}>
              {back(1, effortModel.label)}
              <div className="popover-group-title">{effortModel.effortTitle ?? '推理强度'}</div>
              {effortModel.efforts?.map((e) => {
                const checked = isActiveModel(effortModel) && (e.modelId && current.model ? current.model === e.modelId : (current.effort || effortModel.defaultEffort) === e.id);
                return (
                  <button
                    key={e.id}
                    type="button"
                    role="menuitem"
                    className={`popover-item ${checked ? 'active' : ''}`}
                    onClick={() => choose({ adapter: pane, model: e.modelId ?? effortModel.id, effort: e.id })}
                  >
                    <span className="engine-label">{e.label}</span>
                    {checked ? <IconCheck size={13} /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
