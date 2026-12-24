/**
 * 成品预览（右侧栏）：图片、视频、网页、PDF、文字直接在页面里看。
 * 文件由 Bot 生成：图片用 <img>（SVG 动画能播、脚本不执行），网页放进隔离的 iframe。
 */
import { useEffect, useState, type ReactNode } from 'react';

import { apiGet } from '../lib/api.ts';
import { fileKind, fileName, fileUrl, type FileOwner } from '../lib/files.ts';
import { ErrorBox } from './common.tsx';
import { FileScope } from './file-scope.ts';
import { useHarborShell, useOptionalHarborShell, type FilePreviewTarget } from './harbor/shell-context.tsx';
import { IconFileText, IconRefresh, IconX } from './Icons.tsx';
import { CopyButton, RichText } from './RichText.tsx';

interface Info {
  readonly path: string;
  readonly name: string;
  readonly kind: 'image' | 'video' | 'audio' | 'html' | 'pdf' | 'markdown' | 'text' | 'other';
  readonly truncated: boolean;
}

/** 包住一段内容：里面的文件链接和文件卡片点开后在右侧预览 */
export function FileArea(props: { owner: FileOwner; known?: readonly string[]; children: ReactNode }) {
  const shell = useOptionalHarborShell();
  return <FileScope.Provider value={shell ? { known: props.known ?? [], open: (p) => shell.openPreview(props.owner, p) } : null}>{props.children}</FileScope.Provider>;
}

/** 文件卡片：图片直接显示缩略图 */
export function FileStrip(props: { owner: FileOwner; files: readonly string[]; label: string }) {
  return props.files.length ? (
    <FileArea owner={props.owner}>
      <FileScope.Consumer>
        {(scope) => (
          <div className="file-strip" data-testid="file-strip">
            <span className="small muted">{props.label}</span>
            <div className="file-strip-list">
              {props.files.map((f) => (
                <button key={f} type="button" className="file-chip" title={f} onClick={() => scope?.open(f)}>
                  {fileKind(f) === 'image' ? <Thumb src={fileUrl(props.owner, f, 'raw')} /> : <IconFileText size={14} />}
                  <span>{fileName(f)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </FileScope.Consumer>
    </FileArea>
  ) : null;
}

function Thumb(props: { src: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? <IconFileText size={14} /> : <img src={props.src} alt="" loading="lazy" onError={() => setFailed(true)} />;
}

/** 右侧预览栏：挂在外壳里，左边的内容照常能看、能操作 */
export function FilePreviewPanel() {
  const shell = useHarborShell();
  const target = shell.preview;
  return target ? <Panel key={fileUrl(target.owner, target.path, 'raw')} target={target} onClose={shell.closePreview} onBack={shell.openTask} /> : null;
}

function Panel(props: { target: FilePreviewTarget; onClose: () => void; onBack: (taskId: string) => void }) {
  const { owner, path, backTask } = props.target;
  const [version, setVersion] = useState(0);
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const raw = fileUrl(owner, path, 'raw');
  useEffect(() => {
    let live = true;
    setError(null);
    apiGet<Info>(fileUrl(owner, path, 'info')).then(
      (i) => live && setInfo(i),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
    // 换文件时整个面板重新挂载（key），这里只跟刷新走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);
  const failed = () => setError('这个文件没能显示出来，可能已损坏，或浏览器不支持这种格式。');
  return (
    <aside
      className="file-preview"
      data-testid="file-preview"
      aria-label={`预览 ${fileName(path)}`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') props.onClose();
      }}
    >
      <div className="file-preview-head">
        <h2 title={info?.path ?? path}>{info?.name ?? fileName(path)}</h2>
        <button type="button" className="hb-btn hb-btn-sq" aria-label="刷新预览" title="刷新" onClick={() => setVersion((v) => v + 1)}><IconRefresh size={15} /></button>
        <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭预览" title="关闭" autoFocus onClick={props.onClose}><IconX size={16} /></button>
      </div>
      <div className="file-preview-actions">
        {backTask ? <button type="button" className="ghost small" onClick={() => { props.onClose(); props.onBack(backTask); }}>← 返回任务</button> : null}
        {info && !error && info.kind !== 'other' ? <a href={raw} target="_blank" rel="noopener noreferrer">在新标签页打开</a> : null}
        <CopyButton text={info?.path ?? path} label="复制路径" />
      </div>
      <div className="file-preview-body">
        {error ? <ErrorBox message={error} /> : !info ? <span className="muted">加载中…</span> : <Content key={version} owner={owner} info={info} raw={version ? `${raw}&v=${version}` : raw} onError={failed} />}
      </div>
    </aside>
  );
}

function Content(props: { owner: FileOwner; info: Info; raw: string; onError: () => void }) {
  const { info, raw, onError } = props;
  switch (info.kind) {
    case 'image':
      return <img src={raw} alt={info.name} onError={onError} />;
    case 'video':
      return <video src={raw} controls onError={onError} />;
    case 'audio':
      return <audio src={raw} controls onError={onError} />;
    case 'html':
      return <iframe src={raw} title={info.name} sandbox="allow-scripts" />;
    case 'pdf':
      return <iframe src={raw} title={info.name} />;
    case 'other':
      return <span className="muted">这种文件不能在这里预览，可以复制路径后用其他软件打开。</span>;
    default:
      return <TextContent owner={props.owner} raw={raw} markdown={info.kind === 'markdown'} truncated={info.truncated} />;
  }
}

function TextContent(props: { owner: FileOwner; raw: string; markdown: boolean; truncated: boolean }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    fetch(props.raw).then(async (r) => (r.ok ? setText(await r.text()) : setError(true)), () => setError(true));
  }, [props.raw]);
  if (error) return <ErrorBox message="文件内容没能读出来，请关闭后重试。" />;
  if (text === null) return <span className="muted">加载中…</span>;
  return (
    <div className="file-preview-text">
      {props.truncated ? <div className="small muted">文件较大，只显示开头部分。</div> : null}
      {props.markdown ? <FileArea owner={props.owner}><RichText text={text} /></FileArea> : <pre>{text}</pre>}
    </div>
  );
}
