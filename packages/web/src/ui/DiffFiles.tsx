import type { TaskRow } from '../lib/types.ts';

type Files = NonNullable<TaskRow['diffFiles']>;

/** 合计增删行数（二进制文件不计行数） */
export function diffTotals(files: Files): { added: number; deleted: number; binary: number } {
  let added = 0;
  let deleted = 0;
  let binary = 0;
  for (const f of files) {
    if (f.added === null || f.deleted === null) binary++;
    else {
      added += f.added;
      deleted += f.deleted;
    }
  }
  return { added, deleted, binary };
}

/** 「3 个文件 +12 −4」：Daemon 用 git 实测的改动规模 */
export function DiffSummary(props: { files: Files }) {
  const t = diffTotals(props.files);
  if (!props.files.length) return <span className="muted small">没有文件改动</span>;
  return (
    <span className="diff-summary small tabular" data-testid="diff-summary">
      {props.files.length} 个文件 <span className="diff-add">+{t.added}</span> <span className="diff-del">−{t.deleted}</span>
      {t.binary ? <span className="muted">（{t.binary} 个二进制）</span> : null}
    </span>
  );
}

/** 逐文件改动行数列表（任务详情「Daemon 实测」） */
export function DiffFileList(props: { files: Files }) {
  return (
    <div className="diff-files" data-testid="diff-files">
      <DiffSummary files={props.files} />
      <ul>
        {props.files.map((f) => (
          <li key={f.path}>
            <code className="file-ref">{f.path}</code>{' '}
            {f.added === null ? <span className="muted small">二进制</span> : (
              <span className="small tabular">
                <span className="diff-add">+{f.added}</span> <span className="diff-del">−{f.deleted}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
