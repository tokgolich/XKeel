/** 放到后台前的提醒：后台任务从目标分支的已提交版本开始，看不到用户目录里没提交的改动。只提醒，不拦截 */
import { useEffect } from 'react';

import { apiGet } from '../lib/api.ts';
import type { UncommittedResponse } from '../lib/types.ts';
import { useCache, useQuery } from './hooks.tsx';

const SHOWN = 20;

export function UncommittedNotice(props: { projectId: string }) {
  return props.projectId ? <Notice key={props.projectId} projectId={props.projectId} /> : null;
}

function Notice(props: { projectId: string }) {
  const cache = useCache();
  const key = `uncommitted:${props.projectId}`;
  const entry = useQuery<UncommittedResponse>(key, () => apiGet<UncommittedResponse>(`/api/projects/${encodeURIComponent(props.projectId)}/uncommitted`));
  // 打开表单、从编辑器切回来时重新检查
  useEffect(() => {
    const again = () => cache.invalidate(key);
    if (cache.get(key)?.status === 'ok') again();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [cache, key]);

  if (entry.status === 'error') return <div className="uncommitted" role="status">没能检查有没有未提交的改动：{entry.error}</div>;
  if (entry.status !== 'ok') return null;
  const { files, total, branch, targetBranch } = entry.data;
  const elsewhere = branch !== null && branch !== targetBranch;
  if (!total && !elsewhere) return null;
  return (
    <div className="uncommitted" role="status" data-testid="uncommitted-notice">
      {total ? (
        <details>
          <summary>
            有 {total} 个文件的改动还没提交，后台任务看不到它们。<span>查看文件</span>
          </summary>
          <ul>
            {files.slice(0, SHOWN).map((f) => <li key={f}><code>{f}</code></li>)}
            {total > SHOWN ? <li>还有 {total - SHOWN} 个</li> : null}
          </ul>
        </details>
      ) : null}
      {elsewhere ? <div>你现在在 <code>{branch}</code> 分支，后台任务会从 <code>{targetBranch}</code> 开始。</div> : null}
      {total ? <div>需要的话，先提交再放到后台；不需要可以直接继续。</div> : null}
    </div>
  );
}
