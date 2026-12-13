/**
 * 安全富文本（多 Bot 聊天工作台设计 §6.2）：lib/markdown.ts 的语法树 → 纯 React 节点。
 * 不使用 dangerouslySetInnerHTML；链接只有 http(s) 才是 <a>，并带 noopener / noreferrer。
 */
import { useState, type ReactNode } from 'react';

import { host, hostError } from '../lib/host.ts';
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
      return <ul key={key}>{b.items.map((it, i) => <li key={i}>{inlines(it)}</li>)}</ul>;
    case 'ol':
      return <ol key={key}>{b.items.map((it, i) => <li key={i}>{inlines(it)}</li>)}</ol>;
    case 'quote':
      return <blockquote key={key}>{b.c.map((x, i) => renderBlock(x, i))}</blockquote>;
    case 'code':
      return <CodeBlock key={key} lang={b.lang} code={b.v} />;
    case 'hr':
      return <hr key={key} />;
  }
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
      case 'code':
        return <code key={i} className={n.file ? 'file-ref' : undefined}>{n.v}</code>;
      case 'link':
        return <ExternalLink key={i} href={n.href}>{inlines(n.c)}</ExternalLink>;
    }
  });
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
        void h.openExternal(props.href).catch((err: unknown) => console.error('[minkgo] 桌面壳没能打开链接：', hostError(err)));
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
