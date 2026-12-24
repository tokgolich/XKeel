/**
 * 安全富文本（多 Bot 聊天工作台设计 §6.2）：lib/markdown.ts 的语法树 → 纯 React 节点。
 * 不使用 dangerouslySetInnerHTML；链接只有 http(s) 才是 <a>，并带 noopener / noreferrer。
 */
import { useContext, useState, type ReactNode } from 'react';

import { host, hostError } from '../lib/host.ts';
import { FileScope } from './file-scope.ts';
import { parseMarkdown, type Block, type Inline } from '../lib/markdown.ts';

export function RichText(props: { text: string }) {
  return <div className="rich">{parseMarkdown(props.text).map((b, i) => renderBlock(b, i))}</div>;
}

function renderBlock(b: Block, key: number): ReactNode {
  switch (b.t) {
    case 'h': {
      const H = (`h${b.level + 2}` as 'h3' | 'h4' | 'h5');
      return <H key={key}>{inlines(b.c)}</H>;
    }
    case 'p':
      return <p key={key}>{inlines(b.c)}</p>;
    case 'ul':
      return <ul key={key}>{listItems(b)}</ul>;
    case 'ol':
      return <ol key={key} start={b.start}>{listItems(b)}</ol>;
    case 'table':
      return (
        <div key={key} className="rich-table" tabIndex={0} role="region" aria-label="表格">
          <table>
            <thead><tr>{b.head.map((c, i) => <th key={i} style={{ textAlign: b.align[i] ?? undefined }}>{inlines(c)}</th>)}</tr></thead>
            <tbody>{b.rows.map((r, k) => <tr key={k}>{r.map((c, i) => <td key={i} style={{ textAlign: b.align[i] ?? undefined }}>{inlines(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    case 'quote':
      return <blockquote key={key}>{b.c.map((x, i) => renderBlock(x, i))}</blockquote>;
    case 'code':
      return <CodeBlock key={key} lang={b.lang} code={b.v} />;
    case 'hr':
      return <hr key={key} />;
  }
}

function listItems(b: Extract<Block, { t: 'ul' | 'ol' }>): ReactNode {
  return b.items.map((it, i) => <li key={i}>{inlines(it)}{b.subs?.[i]?.map((x, k) => renderBlock(x, k))}</li>);
}

function inlines(list: readonly Inline[]): ReactNode[] {
  return list.map((n, i) => {
    switch (n.t) {
      case 'text':
        return n.v;
      case 'br':
        return <br key={i} />;
      case 'strong':
        return <strong key={i}>{inlines(n.c)}</strong>;
      case 'em':
        return <em key={i}>{inlines(n.c)}</em>;
      case 'del':
        return <del key={i}>{inlines(n.c)}</del>;
      case 'code':
        return n.file ? <FileCode key={i} text={n.v} /> : <code key={i}>{n.v}</code>;
      case 'file':
        return <FileLink key={i} path={n.path} raw={n.raw}>{inlines(n.c)}</FileLink>;
      case 'link':
        return <ExternalLink key={i} href={n.href}>{inlines(n.c)}</ExternalLink>;
    }
  });
}

/** 本机文件链接：在对话里点开预览；别处没有对应的目录，照原文显示 */
function FileLink(props: { path: string; raw: string; children: ReactNode }) {
  const scope = useContext(FileScope);
  if (!scope) return props.raw;
  return <button type="button" className="file-link" title={`预览 ${props.path}`} onClick={() => scope.open(props.path)}>{props.children}</button>;
}

/** 行内代码里的文件名：是这一轮的文件才能点 */
function FileCode(props: { text: string }) {
  const scope = useContext(FileScope);
  const name = props.text.replace(/(:\d+){1,2}$/, '').replace(/^\.\//, '');
  const hit = scope?.known.find((k) => k === name || k.endsWith(`/${name}`));
  const code = <code className="file-ref">{props.text}</code>;
  return scope && hit ? <button type="button" className="file-link" title={`预览 ${hit}`} onClick={() => scope.open(hit)}>{code}</button> : code;
}

function CodeBlock(props: { lang: string; code: string }) {
  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span>{props.lang || '代码'}</span>
        <CopyButton text={props.code} label="复制代码" />
      </div>
      <pre><code>{props.code}</code></pre>
    </div>
  );
}

/** 外链：浏览器模式新标签页打开；桌面壳下交给系统浏览器（Webview 里 target=_blank 打不开新窗口） */
function ExternalLink(props: { href: string; children: ReactNode }) {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        const h = host();
        if (!h) return;
        e.preventDefault();
        void h.openExternal(props.href).catch((err: unknown) => console.error('[xkeel] 桌面壳没能打开链接：', hostError(err)));
      }}
    >
      {props.children}
    </a>
  );
}

/** 复制到剪贴板；失败（无权限等）如实提示 */
export function CopyButton(props: { text: string; label?: string; className?: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  return (
    <button
      type="button"
      className={props.className ?? 'ghost small'}
      onClick={() => {
        void navigator.clipboard.writeText(props.text).then(
          () => setState('ok'),
          () => setState('fail'),
        );
        setTimeout(() => setState('idle'), 1500);
      }}
    >
      {state === 'ok' ? '已复制' : state === 'fail' ? '复制失败' : (props.label ?? '复制')}
    </button>
  );
}
