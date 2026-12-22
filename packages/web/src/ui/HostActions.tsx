/**
 * 工作区路径一行：浏览器模式只有「复制路径」；桌面壳下按平台加「在 Finder / 文件管理器 / 资源管理器显示」，设了 IDE 再加「在 xx 打开」。
 * 只把 taskId 交给壳，路径由壳自己向 Daemon 查（设计 §7）。
 */
import { useState } from 'react';

import { getHostPlatform, host, hostError, revealInFileManagerLabel } from '../lib/host.ts';
import { CopyButton } from './RichText.tsx';

export function WorktreeActions(props: { taskId: string; path: string }) {
  const h = host();
  const revealLabel = revealInFileManagerLabel(getHostPlatform());
  const [error, setError] = useState<string | null>(null);
  const call = (f: () => Promise<void>) => {
    setError(null);
    f().catch((e: unknown) => setError(hostError(e)));
  };
  return (
    <>
      <CopyButton text={props.path} label="复制路径" />
      {h ? (
        <button type="button" className="ghost small" onClick={() => call(() => h.revealTask(props.taskId))}>
          {revealLabel}
        </button>
      ) : null}
      {h?.ide ? (
        <button type="button" className="ghost small" onClick={() => call(() => h.openTaskInIde(props.taskId))}>
          在 {h.ide} 打开
        </button>
      ) : null}
      {error ? <span className="small danger-text" role="alert">{error}</span> : null}
    </>
  );
}
