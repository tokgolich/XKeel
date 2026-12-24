/**
 * 成品预览：图片、视频、网页、PDF、文字直接在页面里看。
 * 文件由 Bot 生成：图片用 <img>（SVG 动画能播、脚本不执行），网页放进隔离的 iframe。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { apiGet } from '../lib/api.ts';
import { fileKind, fileName, fileUrl, type FileOwner } from '../lib/files.ts';
import { ErrorBox } from './common.tsx';
import { FileScope } from './file-scope.ts';
import { IconFileText, IconX } from './Icons.tsx';
import { CopyButton, RichText } from './RichText.tsx';

interface Info {
  readonly path: string;
  readonly name: string;
  readonly kind: 'image' | 'video' | 'audio' | 'html' | 'pdf' | 'markdown' | 'text' | 'other';
  readonly truncated: boolean;
}

/** 包住一段内容：里面的文件链接和文件卡片点开后在这里预览 */
export function FileArea(props: { owner: FileOwner; known?: readonly string[]; children: ReactNode }) {
  const [path, setPath] = useState<string | null>(null);
  return (
    <FileScope.Provider value={{ known: props.known ?? [], open: setPath }}>
      {props.children}
      {path ? <PreviewDialog key={path} owner={props.owner} path={path} onClose={() => setPath(null)} /> : null}
    </FileScope.Provider>
  );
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

function PreviewDialog(props: { owner: FileOwner; path: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const raw = fileUrl(props.owner, props.path, 'raw');
  useEffect(() => {
    ref.current?.showModal();
    let live = true;
    apiGet<Info>(fileUrl(props.owner, props.path, 'info')).then(
      (i) => live && setInfo(i),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
    // 每个路径单独挂载一次（key=path）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const failed = () => setError('这个文件没能显示出来，可能已损坏，或浏览器不支持这种格式。');
  return (
    <dialog
      ref={ref}
      className="xkharbor-modal hb-modal file-preview"
      data-testid="file-preview"
      aria-label={`预览 ${fileName(props.path)}`}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation(); // 外层可能也是弹窗，只关这一层
        props.onClose();
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === ref.current) props.onClose();
      }}
    >
      <div className="hb-modal-head">
        <h2 className="hb-clip" title={info?.path ?? props.path}>{info?.name ?? fileName(props.path)}</h2>
        <div className="hb-row" style={{ gap: 6 }}>
          {info && !error && info.kind !== 'other' ? <a className="hb-btn hb-btn-outline" href={raw} target="_blank" rel="noopener noreferrer">在新标签页打开</a> : null}
          <CopyButton text={info?.path ?? props.path} label="复制路径" />
          <button type="button" className="hb-btn hb-btn-sq" aria-label="关闭预览" onClick={props.onClose}><IconX size={16} /></button>
        </div>
      </div>
      <div className="file-preview-body">
        {error ? <ErrorBox message={error} /> : !info ? <span className="muted">加载中…</span> : <Content info={info} raw={raw} onError={failed} />}
      </div>
    </dialog>
  );
}

function Content(props: { info: Info; raw: string; onError: () => void }) {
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
      return <TextContent raw={raw} markdown={info.kind === 'markdown'} truncated={info.truncated} />;
  }
}

function TextContent(props: { raw: string; markdown: boolean; truncated: boolean }) {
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
      {props.markdown ? <RichText text={text} /> : <pre>{text}</pre>}
    </div>
  );
}
