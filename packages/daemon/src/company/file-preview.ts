/**
 * 成品预览：找出一轮对话生成的文件，并判断用户点开的路径能不能看。
 * 范围：工作区里各项目的仓库、任务的独立目录；Bot 在对话里提到的目录外图片、视频、网页等成品也可以看。
 * 只给浏览器里的用户本人用，内容不会交给 Agent。
 */
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { uncommittedFiles } from '../runtime/final-merge.ts';
import { CommandInvalidError, CommandRejectedError } from '../runtime/orchestrator.ts';

export type PreviewKind = 'image' | 'video' | 'audio' | 'html' | 'pdf' | 'markdown' | 'text' | 'other';

const TYPES: Readonly<Record<string, readonly [PreviewKind, string]>> = {
  svg: ['image', 'image/svg+xml'],
  png: ['image', 'image/png'],
  jpg: ['image', 'image/jpeg'],
  jpeg: ['image', 'image/jpeg'],
  gif: ['image', 'image/gif'],
  webp: ['image', 'image/webp'],
  avif: ['image', 'image/avif'],
  bmp: ['image', 'image/bmp'],
  ico: ['image', 'image/x-icon'],
  mp4: ['video', 'video/mp4'],
  m4v: ['video', 'video/mp4'],
  webm: ['video', 'video/webm'],
  mov: ['video', 'video/quicktime'],
  mp3: ['audio', 'audio/mpeg'],
  wav: ['audio', 'audio/wav'],
  m4a: ['audio', 'audio/mp4'],
  ogg: ['audio', 'audio/ogg'],
  flac: ['audio', 'audio/flac'],
  html: ['html', 'text/html; charset=utf-8'],
  htm: ['html', 'text/html; charset=utf-8'],
  pdf: ['pdf', 'application/pdf'],
  md: ['markdown', 'text/plain; charset=utf-8'],
  markdown: ['markdown', 'text/plain; charset=utf-8'],
};
const typeOf = (file: string): readonly [PreviewKind, string] | undefined => TYPES[path.extname(file).slice(1).toLowerCase()];
/** 图片、视频、网页这类要看效果的成品；代码和文字不算 */
const isMedia = (file: string): boolean => !['markdown', undefined].includes(typeOf(file)?.[0]);

/** 凭据与 Git 内部文件不在预览里显示 */
const isPrivate = (file: string): boolean =>
  file.split(path.sep).includes('.git') || (/^\.env(\.|$)/i.test(path.basename(file)) && !/\.(example|sample|template)$/i.test(file)) || /(^|[\\/])(id_(rsa|dsa|ecdsa|ed25519)|[^\\/]*\.(pem|key|p12|pfx))$/i.test(file);

const inside = (dir: string, file: string): boolean => {
  const rel = path.relative(dir, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

export interface PreviewFile {
  readonly path: string;
  readonly name: string;
  readonly kind: PreviewKind;
  readonly type: string;
  readonly size: number;
}

function isBinary(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(8192);
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).includes(0);
  } finally {
    closeSync(fd);
  }
}

/** base：相对路径从哪里算起；roots：允许查看的目录；mentioned：对话里是否提到过这个目录外的路径 */
export function resolvePreview(o: { requested: string; base: string | null; roots: readonly string[]; mentioned?: (abs: string) => boolean }): PreviewFile {
  if (o.requested.includes('\0')) throw new CommandInvalidError('文件路径不正确');
  if (!path.isAbsolute(o.requested) && !o.base) throw new CommandRejectedError('这个对话没有关联目录，找不到这个文件');
  const abs = path.resolve(o.base ?? '/', o.requested);
  const roots = o.roots.filter((r) => existsSync(r)).map((r) => realpathSync.native(r));
  const real = existsSync(abs) ? realpathSync.native(abs) : null;
  // 先判断能不能看，再说在不在：不透露其他目录里有没有某个文件
  const allowed = real ? roots.some((r) => inside(r, real)) || (isMedia(abs) && isMedia(real) && o.mentioned?.(abs) === true) : o.roots.some((r) => inside(r, abs)) || o.mentioned?.(abs) === true;
  if (!allowed) throw new CommandInvalidError('这个文件不在项目目录里，不能在这里预览');
  if (!real) throw new CommandRejectedError('文件不在了，可能已经被移动或删除');
  if (isPrivate(abs) || isPrivate(real)) throw new CommandInvalidError('这个文件可能含有密码或密钥，不在这里显示');
  const st = statSync(real);
  if (!st.isFile()) throw new CommandInvalidError('这是一个文件夹，不能预览');
  const [kind, type] = typeOf(real) ?? (isBinary(real) ? (['other', 'application/octet-stream'] as const) : (['text', 'text/plain; charset=utf-8'] as const));
  return { path: real, name: path.basename(abs), kind, type, size: st.size };
}

const MAX_OUTPUTS = 20;

/** 回复里提到的本机文件：链接、行内代码、绝对路径 */
export function mentionedPaths(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/\]\((?:<([^>\n]+)>|([^)\s]+))\)/g)) found.push((m[1] ?? m[2]) as string);
  for (const m of text.matchAll(/`([^`\n]+)`/g)) found.push(m[1] as string);
  for (const m of text.matchAll(/(?:^|[\s`("'：，（])((?:[A-Za-z]:[\\/]|\/)[^\s`"'<>()，。；：（）]+\.[A-Za-z0-9]{1,10})/g)) found.push(m[1] as string);
  return found.flatMap((raw) => {
    if (/^[a-z][a-z0-9+.-]+:/i.test(raw) && !raw.startsWith('file://')) return [];
    let p = raw.replace(/^file:\/\/(localhost)?/, '').replace(/^\/([A-Za-z]:)/, '$1').replace(/#.*$/, '').replace(/(:\d+){1,2}$/, '');
    if (raw.includes('%')) {
      try {
        p = decodeURIComponent(p);
      } catch {
        /* 文件名里本来就有百分号 */
      }
    }
    return p && !p.includes('\0') ? [p] : [];
  });
}

/** 这一轮生成或改动的文件（绝对路径）：编辑工具改的、仓库里有变化的、回复里提到的，都以修改时间为准 */
export async function turnOutputs(o: { cwd: string; since: number; text: string; edits: readonly string[] }): Promise<string[]> {
  const changed = await uncommittedFiles(o.cwd, 2000, true).then((r) => r.files, () => []);
  const out = new Set<string>();
  for (const p of [...mentionedPaths(o.text), ...o.edits, ...changed]) {
    const abs = path.resolve(o.cwd, p);
    try {
      const st = statSync(abs);
      // 部分文件系统的时间只精确到秒
      if (st.isFile() && st.mtimeMs >= o.since - 1000 && !isPrivate(abs) && (inside(o.cwd, abs) || isMedia(abs))) out.add(abs);
    } catch {
      /* 已删除，或只是长得像路径的文字 */
    }
  }
  const list = [...out];
  return [...list.filter(isMedia), ...list.filter((f) => !isMedia(f))].slice(0, MAX_OUTPUTS);
}
