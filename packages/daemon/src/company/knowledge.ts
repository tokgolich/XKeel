/**
 * 公司知识库（公司模型修订 §7.3）：`<公司目录>/knowledge/YYYYMMDD-<slug>.md` + 章程 `.minkgo/charter.md`。
 *
 * - 只有老板能写（老板的回答 + 老板手动编辑），因此可作为可信依据；员工与总控只能检索。
 * - v0.1 检索：关键词匹配，不引入向量库。中日韩文本按字的二元组切分（无空格也能匹配）。
 * - 引用 id：知识条目为 `kb:<文件名去掉 .md>`，章程条款为 `charter:<二级标题>`。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { dump as dumpYaml, load as loadYaml } from 'js-yaml';

export interface KnowledgeEntry {
  /** 引用 id：kb:<name> 或 charter:<标题> */
  readonly id: string;
  readonly title: string;
  /** 适用范围：company 或 project:<id> */
  readonly scope: string;
  readonly date: string | null;
  readonly body: string;
}

export interface KnowledgeHit {
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly date: string | null;
  readonly excerpt: string;
  readonly score: number;
}

const CJK = /[぀-ヿ㐀-鿿豈-﫿]/;

/** 关键词切分：拉丁词按空白 / 标点切开并小写；连续中日韩字符切成二元组（单字保留原样） */
export function tokenize(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[\s\p{P}\p{S}]+/u)) {
    if (!raw) continue;
    let latin = '';
    let cjk = '';
    const flush = (): void => {
      if (latin.length >= 2) out.add(latin);
      latin = '';
      if (cjk.length === 1) out.add(cjk);
      for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2));
      cjk = '';
    };
    for (const ch of raw) {
      if (CJK.test(ch)) {
        if (latin) {
          const c = cjk;
          cjk = '';
          flush();
          cjk = c;
        }
        cjk += ch;
      } else {
        if (cjk) {
          const l = latin;
          latin = '';
          flush();
          latin = l;
        }
        latin += ch;
      }
    }
    flush();
  }
  return [...out];
}

function parseEntry(file: string, name: string): KnowledgeEntry {
  const text = readFileSync(file, 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  let meta: Record<string, unknown> = {};
  if (m) {
    try {
      const v = loadYaml(m[1] as string);
      if (v && typeof v === 'object') meta = v as Record<string, unknown>;
    } catch {
      // frontmatter 写坏了：当作普通正文
    }
  }
  const body = m ? text.slice(m[0].length) : text;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : v instanceof Date ? v.toISOString().slice(0, 10) : null);
  return {
    id: `kb:${name}`,
    title: str(meta.question) ?? str(meta.title) ?? /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? name,
    scope: str(meta.scope) ?? 'company',
    date: str(meta.date),
    body: body.trim(),
  };
}

/** 章程按二级标题切成条款 */
function charterClauses(charter: string): KnowledgeEntry[] {
  const out: KnowledgeEntry[] = [];
  const parts = charter.split(/^##\s+/m).slice(1);
  for (const p of parts) {
    const nl = p.indexOf('\n');
    const title = (nl < 0 ? p : p.slice(0, nl)).trim();
    const body = nl < 0 ? '' : p.slice(nl + 1).trim();
    if (title && body) out.push({ id: `charter:${title}`, title: `章程：${title}`, scope: 'company', date: null, body });
  }
  return out;
}

export function loadKnowledge(companyDir: string, charter: string): KnowledgeEntry[] {
  const dir = path.join(companyDir, 'knowledge');
  const entries: KnowledgeEntry[] = [];
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).sort()) {
      if (!f.endsWith('.md') || f === 'README.md') continue;
      entries.push(parseEntry(path.join(dir, f), f.slice(0, -3)));
    }
  }
  return [...charterClauses(charter), ...entries];
}

/**
 * 关键词检索：命中词数（标题命中加倍）排序。projectId 给定时只返回全公司或该项目范围的条目。
 */
export function searchKnowledge(entries: readonly KnowledgeEntry[], query: string, opts: { projectId?: string; limit?: number } = {}): KnowledgeHit[] {
  const terms = tokenize(query);
  if (!terms.length) return [];
  const hits: KnowledgeHit[] = [];
  for (const e of entries) {
    if (e.scope !== 'company' && opts.projectId && e.scope !== `project:${opts.projectId}`) continue;
    const title = e.title.toLowerCase();
    const body = e.body.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (title.includes(t)) score += 2;
      if (body.includes(t)) score += 1;
    }
    if (score > 0) hits.push({ id: e.id, title: e.title, scope: e.scope, date: e.date, excerpt: e.body.slice(0, 600), score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit ?? 5);
}

/**
 * 老板的回答沉淀为知识条目（默认开启，老板可取消）：`knowledge/YYYYMMDD-<来源>-<短 id>.md`，经 writeCompanyFiles 自动提交。
 * 问题原文来自员工 / 主管，老板答复时已看过；正文只放老板的回答，因此条目整体可作为可信依据。
 */
export function bossAnswerEntry(input: { question: string; answer: string; scope: string; source: string; at?: Date }): { rel: string; content: string } {
  const at = input.at ?? new Date();
  const day = at.toISOString().slice(0, 10).replaceAll('-', '');
  const rel = `knowledge/${day}-${input.source.replace(/[^a-z0-9-]/gi, '-').slice(0, 40)}-${randomBytes(3).toString('hex')}.md`;
  const fm = {
    question: input.question.trim().slice(0, 1000),
    scope: input.scope,
    source: 'boss',
    date: at.toISOString().slice(0, 10),
  };
  return { rel, content: `---\n${dumpYaml(fm, { lineWidth: 120 }).trimEnd()}\n---\n\n${input.answer.trim()}\n` };
}
