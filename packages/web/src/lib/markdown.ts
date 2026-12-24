/**
 * 聊天用的轻量 Markdown 解析（多 Bot 聊天工作台设计 §6.2）：纯函数，输出 Block / Inline 语法树，
 * 由 ui/RichText.tsx 渲染为纯 React 节点——任何 HTML 都按文本展示，不使用 dangerouslySetInnerHTML。
 *
 * 块级：# 标题（四级及以下按三级显示）、可嵌套的无序 / 有序 / 待办列表、表格、> 引用、``` 围栏代码块、--- 分割线、段落（保留单行换行）。
 * 行内：**粗体**、*斜体*、~~删除线~~、`行内代码`（形如 path/file.ts:12 标为文件）、[文本](链接)（http / https，或本机文件；其余按原文展示）。
 */
export type Inline =
  | { readonly t: 'text'; readonly v: string }
  | { readonly t: 'strong' | 'em' | 'del'; readonly c: readonly Inline[] }
  | { readonly t: 'code'; readonly v: string; readonly file: boolean }
  | { readonly t: 'link'; readonly href: string; readonly c: readonly Inline[] }
  /** 本机文件链接；raw 是原文，不能预览的地方照原文显示 */
  | { readonly t: 'file'; readonly path: string; readonly raw: string; readonly c: readonly Inline[] }
  | { readonly t: 'br' };

export type Align = 'left' | 'center' | 'right' | null;

export type Block =
  | { readonly t: 'h'; readonly level: 1 | 2 | 3; readonly c: readonly Inline[] }
  | { readonly t: 'p'; readonly c: readonly Inline[] }
  /** subs：第几项下面还有缩进的内容；start：有序列表不从 1 开始时的起始编号 */
  | { readonly t: 'ul' | 'ol'; readonly items: ReadonlyArray<readonly Inline[]>; readonly subs?: Readonly<Record<number, readonly Block[]>>; readonly start?: number }
  | { readonly t: 'table'; readonly align: ReadonlyArray<Align>; readonly head: ReadonlyArray<readonly Inline[]>; readonly rows: ReadonlyArray<ReadonlyArray<readonly Inline[]>> }
  | { readonly t: 'quote'; readonly c: readonly Block[] }
  | { readonly t: 'code'; readonly lang: string; readonly v: string }
  | { readonly t: 'hr' };

const FENCE = /^\s*```\s*([\w+#.-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const UL = /^\s*[-*+]\s+(.*)$/;
const OL = /^\s*\d{1,9}[.)]\s+(.*)$/;
const HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
/** 形如 src/a.ts、a.ts:12、./x/y.md:3:5 的文件引用 */
const FILE_REF = /^[\w./@-]*[\w-]\.(?=\d*[A-Za-z])[A-Za-z0-9]{1,10}(:\d+){0,2}$/;

const EM = /\*(?![\s*])([^*\n]*[^\s*])\*(?![\w*])|_(?![\s_])([^_\n]*[^\s_])_(?!\w)/y;
const DEL = /~~(?!\s)([^~\n]*[^\s~])~~/y;

const MAX_DEPTH = 4;

const indentOf = (l: string): number => (/^\s*/.exec(l) as RegExpExecArray)[0].replace(/\t/g, '    ').length;

/** 按没转义的 | 拆单元格；首尾的 | 可有可无 */
function cells(line: string): string[] {
  const parts = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/);
  return parts.map((c) => c.trim().replace(/\\\|/g, '|'));
}

/** 表头行 + 列数一致的分隔行才算表格 */
function isTable(lines: readonly string[], i: number): boolean {
  const [head, rule] = [lines[i], lines[i + 1]];
  return head !== undefined && rule !== undefined && head.includes('|') && rule.includes('|') && DELIMITER.test(rule) && cells(head).length === cells(rule).length;
}

const item = (s: string): Inline[] => parseInline(s.replace(/^\[([ xX])\]\s+/, (_m, x: string) => (x === ' ' ? '☐ ' : '☑ ')));

/** 从 i 开始读一个列表：缩进更深的行归到上一项下面；项与项之间可以有空行 */
function readList(lines: readonly string[], from: number, re: RegExp, depth: number): { block: Block; next: number } {
  const base = indentOf(lines[from] as string);
  const items: Inline[][] = [];
  const subs: Record<number, Block[]> = {};
  let body: string[] = [];
  const endItem = (): void => {
    while (body.length && !(body.at(-1) as string).trim()) body.pop();
    if (body.length) {
      const cut = Math.min(...body.filter((l) => l.trim()).map((l) => (/^\s*/.exec(l) as RegExpExecArray)[0].length));
      const text = body.map((l) => l.slice(cut));
      subs[items.length - 1] = depth < MAX_DEPTH ? parseMarkdown(text.join('\n'), depth + 1) : [{ t: 'p', c: parseInline(text.join(' ')) }];
    }
    body = [];
  };
  let i = from;
  for (; i < lines.length; i++) {
    const line = lines[i] as string;
    if (!line.trim()) {
      let k = i + 1;
      while (k < lines.length && !(lines[k] as string).trim()) k++;
      const after = lines[k];
      if (after === undefined || !(indentOf(after) > base + 1 || (re.test(after) && !HR.test(after)))) break;
      // 空行直接跳到下一段内容，避免反复往后找
      if (items.length) body.push('');
      i = k - 1;
      continue;
    }
    if (items.length && indentOf(line) > base + 1) {
      body.push(line);
      continue;
    }
    const m = HR.test(line) ? null : re.exec(line);
    if (!m) break;
    endItem();
    items.push(item(m[1] as string));
  }
  endItem();
  const start = re === OL ? Number.parseInt((lines[from] as string).trim(), 10) : 1;
  return { block: { t: re === UL ? 'ul' : 'ol', items, ...(Object.keys(subs).length ? { subs } : {}), ...(start !== 1 ? { start } : {}) }, next: i };
}

export function parseMarkdown(src: string, depth = 0): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;
  const isBlockStart = (l: string): boolean => FENCE.test(l) || HEADING.test(l) || UL.test(l) || OL.test(l) || HR.test(l) || QUOTE.test(l);
  while (i < lines.length) {
    const line = lines[i] as string;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i] as string)) body.push(lines[i++] as string);
      i++; // 结束围栏（缺失时吃到文末）
      out.push({ t: 'code', lang: fence[1] ?? '', v: body.join('\n') });
      continue;
    }
    if (HR.test(line)) {
      out.push({ t: 'hr' });
      i++;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: 'h', level: Math.min((h[1] as string).length, 3) as 1 | 2 | 3, c: parseInline(h[2] as string) });
      i++;
      continue;
    }
    if (QUOTE.test(line) && depth < MAX_DEPTH) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] as string)) body.push((QUOTE.exec(lines[i++] as string) as RegExpExecArray)[1] as string);
      out.push({ t: 'quote', c: parseMarkdown(body.join('\n'), depth + 1) });
      continue;
    }
    const listRe = UL.test(line) ? UL : OL.test(line) ? OL : null;
    if (listRe) {
      const list = readList(lines, i, listRe, depth);
      out.push(list.block);
      i = list.next;
      continue;
    }
    if (isTable(lines, i)) {
      const head = cells(line);
      const align = cells(lines[i + 1] as string).map((c): Align => (/^:-*:$/.test(c) ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && (lines[i] as string).includes('|') && !isBlockStart(lines[i] as string); i++) {
        const row = cells(lines[i] as string);
        rows.push(head.map((_, k) => parseInline(row[k] ?? '')));
      }
      out.push({ t: 'table', align, head: head.map((c) => parseInline(c)), rows });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && (lines[i] as string).trim() && (para.length === 0 || !(isBlockStart(lines[i] as string) || isTable(lines, i)))) para.push(lines[i++] as string);
    const c: Inline[] = [];
    para.forEach((p, k) => {
      if (k) c.push({ t: 'br' });
      c.push(...parseInline(p));
    });
    out.push({ t: 'p', c });
  }
  return out;
}

export function safeHref(url: string): string | null {
  return /^https?:\/\/[^\s]+$/i.test(url) ? url : null;
}

/** 链接指向的本机文件（file://、绝对或相对路径，去掉行号）；其他协议和 //host 一律不认 */
export function localFile(href: string): string | null {
  let p = href.replace(/^file:\/\/(localhost)?(?=\/)/i, '');
  if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
  if (p.startsWith('//') || (/^[a-z][a-z0-9+.-]*:/i.test(p) && !/^[A-Za-z]:\//.test(p)) || p.startsWith('#') || p.includes('?')) return null;
  p = p.replace(/#.*$/, '').replace(/(:\d+){1,2}$/, '');
  if (!/\.[A-Za-z0-9]{1,10}$/.test(p)) return null;
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

export function parseInline(s: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let buf = '';
  const flush = (): void => {
    if (buf) out.push({ t: 'text', v: buf });
    buf = '';
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        const v = s.slice(i + 1, end);
        out.push({ t: 'code', v, file: FILE_REF.test(v) });
        i = end + 1;
        continue;
      }
    }
    if (ch === '*' && s[i + 1] === '*' && depth < MAX_DEPTH) {
      const end = s.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        out.push({ t: 'strong', c: parseInline(s.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }
    const mark = ch === '~' ? DEL : ch === '*' || ch === '_' ? EM : null;
    // 单词中间的 * 和 _ 不算（2*3*4、snake_case）
    if (mark && depth < MAX_DEPTH && !(mark === EM && /[\w*]/.test(s[i - 1] ?? ''))) {
      mark.lastIndex = i;
      const m = mark.exec(s);
      if (m) {
        flush();
        out.push({ t: mark === DEL ? 'del' : 'em', c: parseInline((m[1] ?? m[2]) as string, depth + 1) });
        i += m[0].length;
        continue;
      }
    }
    if ((ch === '[' || (ch === '!' && s[i + 1] === '[')) && depth < MAX_DEPTH) {
      const m = /^!?\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^)\s]+))\)/.exec(s.slice(i));
      if (m) {
        const href = safeHref((m[2] ?? m[3]) as string);
        const file = localFile((m[2] ?? m[3]) as string);
        if (href) {
          flush();
          out.push({ t: 'link', href, c: parseInline(m[1] as string, depth + 1) });
        } else if (file) {
          flush();
          out.push({ t: 'file', path: file, raw: m[0], c: parseInline(m[1] as string, depth + 1) });
        } else {
          buf += m[0];
        }
        i += m[0].length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}
