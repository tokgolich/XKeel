/** 富文本所在位置能不能点开本机文件：由 FilePreview.tsx 的 FileArea 提供 */
import { createContext } from 'react';

export interface FileScopeValue {
  readonly known: readonly string[];
  readonly open: (path: string) => void;
}
export const FileScope = createContext<FileScopeValue | null>(null);
