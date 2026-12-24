/** 成品文件：按扩展名分类与接口地址（能不能看由 Daemon 判断） */
export type FileOwner = { readonly thread: string } | { readonly task: string };

const KINDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['image', /\.(svg|png|jpe?g|gif|webp|avif|bmp|ico)$/i],
  ['video', /\.(mp4|m4v|webm|mov)$/i],
  ['audio', /\.(mp3|wav|m4a|ogg|flac)$/i],
  ['html', /\.html?$/i],
  ['pdf', /\.pdf$/i],
  ['markdown', /\.(md|markdown)$/i],
];
export const fileKind = (p: string): string | null => KINDS.find(([, re]) => re.test(p))?.[0] ?? null;
export const fileName = (p: string): string => p.split(/[\\/]/).at(-1) || p;
export const fileUrl = (owner: FileOwner, path: string, what: 'info' | 'raw'): string => `/api/files/${what}?${new URLSearchParams({ ...owner, path })}`;
/** 任务改动里值得看效果的成品：代码看 Diff 就够；只删不增的视为已删除 */
export const viewable = (files: ReadonlyArray<{ readonly path: string; readonly added: number | null; readonly deleted: number | null }> | null | undefined): string[] =>
  (files ?? []).filter((f) => fileKind(f.path) && !(f.added === 0 && (f.deleted ?? 0) > 0)).map((f) => f.path).slice(0, 20);
