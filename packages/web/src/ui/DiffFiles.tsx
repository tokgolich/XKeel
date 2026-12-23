import type { DiffFileStat, TaskRow } from '../lib/types.ts';

type Files = NonNullable<TaskRow['diffFiles']>;

/** 含二进制与超大文件标记的单文件 Diff 元信息（对齐 GET /api/tasks/:id/diff） */
export interface DiffFileDetail extends DiffFileStat {
  readonly oldPath?: string;
  readonly binary: boolean;
  readonly tooLarge: boolean;
}

/** 规范化相对路径（与 Daemon path-conflict.ts 保持一致），空或含 .. 越界返回 null */
export function normalizeRelativePath(raw: string): string | null {
  let p = raw.trim().replaceAll('\\', '/');
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '').replace(/\/+/g, '/').replace(/\/+$/, '');
  if (!p || p.split('/').includes('..')) return null;
  return p;
}

function baseAnchor(norm: string): { base: string; isGlob: boolean } {
  const starIdx = norm.indexOf('*');
  if (starIdx === -1) return { base: norm, isGlob: false };
  const prefix = norm.slice(0, starIdx).replace(/\/+$/, '');
  return { base: prefix, isGlob: true };
}

function isSameOrParent(parent: string, child: string): boolean {
  if (!parent) return true;
  return child === parent || child.startsWith(`${parent}/`);
}

/** 与 Daemon evidenceSuspicions 同口径判断两条路径/边界声明是否存在重叠 */
export function ownedPathsOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeRelativePath(rawA);
  const b = normalizeRelativePath(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  const anchorA = baseAnchor(a);
  const anchorB = baseAnchor(b);
  if (anchorA.isGlob && isSameOrParent(anchorA.base, anchorB.base)) return true;
  if (anchorB.isGlob && isSameOrParent(anchorB.base, anchorA.base)) return true;
  return isSameOrParent(anchorA.base, anchorB.base) || isSameOrParent(anchorB.base, anchorA.base);
}

/** 判断改动文件是否落在任务声明的 ownedPaths 写入边界内（未声明边界时默认返回 true） */
export function isPathInOwnedPaths(filePath: string, ownedPaths: readonly string[] | undefined): boolean {
  if (!ownedPaths || ownedPaths.length === 0) return true;
  return ownedPaths.some((pattern) => ownedPathsOverlap(filePath, pattern));
}

export interface SensitivePathHint {
  readonly path: string;
  readonly category: string;
}

const SENSITIVE_PATH_RULES: ReadonlyArray<{ readonly category: string; readonly test: (norm: string, base: string) => boolean }> = [
  {
    category: 'CI / 工作流配置',
    test: (norm, base) =>
      norm.startsWith('.github/workflows/') ||
      norm === '.gitlab-ci.yml' ||
      norm.startsWith('.circleci/') ||
      base === 'Jenkinsfile',
  },
  {
    category: '依赖与构建清单',
    test: (_norm, base) =>
      base === 'package.json' ||
      base === 'package-lock.json' ||
      base === 'pnpm-lock.yaml' ||
      base === 'yarn.lock' ||
      base === 'Cargo.toml' ||
      base === 'Cargo.lock' ||
      base === 'go.mod' ||
      base === 'go.sum' ||
      base === 'pyproject.toml' ||
      /^requirements.*\.txt$/i.test(base),
  },
  {
    category: '测试相关路径',
    test: (norm, base) =>
      /(^|\/)(test|tests|__tests__|e2e)(\/|$)/i.test(norm) ||
      /(test|spec|e2e)/i.test(base),
  },
  {
    category: '环境或工作区配置',
    test: (norm, base) =>
      norm.startsWith('.xkeel/') ||
      base.startsWith('.env') ||
      /(secret|credential|auth|permission)/i.test(base) ||
      base === 'Dockerfile' ||
      base === 'Makefile' ||
      /^tsconfig(\..+)?\.json$/i.test(base) ||
      /^vite\.config\./i.test(base),
  },
];

/**
 * 客观路径特征提示（非语义审计）：
 * 仅依据改动文件路径名提醒人工多看一眼，不分析代码 AST 或断言语义。
 */
export function sensitivePathCategories(filePath: string): string[] {
  const norm = normalizeRelativePath(filePath);
  if (!norm) return [];
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  const matched: string[] = [];
  for (const rule of SENSITIVE_PATH_RULES) {
    if (rule.test(norm, base)) matched.push(rule.category);
  }
  return matched;
}

/** 扫描一组改动文件，返回命中客观路径提示的文件列表 */
export function collectSensitivePathHints(files: readonly Pick<DiffFileStat, 'path'>[]): SensitivePathHint[] {
  const out: SensitivePathHint[] = [];
  for (const f of files) {
    const cats = sensitivePathCategories(f.path);
    if (cats.length > 0) {
      out.push({ path: f.path, category: cats.join(' / ') });
    }
  }
  return out;
}

/** 合计增删行数（二进制文件不计行数） */
export function diffTotals(files: readonly DiffFileStat[]): { added: number; deleted: number; binary: number } {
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
export function DiffSummary(props: { files: readonly DiffFileStat[] }) {
  const t = diffTotals(props.files);
  if (!props.files.length) return <span className="muted small">没有文件改动</span>;
  return (
    <span className="diff-summary small tabular" data-testid="diff-summary">
      {props.files.length} 个文件 <span className="diff-add">+{t.added}</span> <span className="diff-del">−{t.deleted}</span>
      {t.binary ? <span className="muted">（{t.binary} 个二进制）</span> : null}
    </span>
  );
}

export interface DiffFileListProps {
  readonly files: Files | readonly DiffFileStat[];
  /** 可选：用于标记越出任务写入边界的文件 */
  readonly ownedPaths?: readonly string[];
  /** 可选：展示客观路径特征标签（非语义审计） */
  readonly showPathHints?: boolean;
  /** 可选：样式风格，默认 legacy 100% 兼容既有 TaskDetail */
  readonly variant?: 'legacy' | 'harbor';
  /** 可选：点击文件行回调（如联动左栏 Diff 视图） */
  readonly onSelectFile?: (path: string) => void;
  /** 可选：当前左栏选中的文件路径 */
  readonly activePath?: string | null;
}

/** 逐文件改动行数列表（默认 100% 兼容 TaskDetail；harbor 模式支持写入边界越界标红与路径提示） */
export function DiffFileList(props: DiffFileListProps) {
  if (props.variant === 'harbor') {
    const t = diffTotals(props.files);
    const hasBoundary = Boolean(props.ownedPaths && props.ownedPaths.length > 0);
    return (
      <div className="hb-diff-file-list" data-testid="diff-files">
        <div className="hb-spread hb-diff-file-list-head">
          <span className="hb-fine hb-tabular" data-testid="diff-summary">
            {props.files.length ? (
              <>
                {props.files.length} 个文件 <span className="hb-diff-add">+{t.added}</span>{' '}
                <span className="hb-diff-del">−{t.deleted}</span>
                {t.binary ? <span className="hb-dim">（{t.binary} 个二进制）</span> : null}
              </>
            ) : (
              '没有文件改动'
            )}
          </span>
        </div>
        {props.files.length > 0 ? (
          <ul className="hb-evidence-files">
            {props.files.map((f) => {
              const outside = hasBoundary && !isPathInOwnedPaths(f.path, props.ownedPaths);
              const hints = props.showPathHints ? sensitivePathCategories(f.path) : [];
              const isActive = props.activePath === f.path;
              const inner = (
                <>
                  <div className="hb-evidence-file-main">
                    <code className="hb-file-code" title={f.path}>
                      {f.path}
                    </code>
                    <div className="hb-wrap" style={{ gap: 4 }}>
                      {outside ? (
                        <span className="hb-badge tone-hot" data-testid="out-of-scope-badge">
                          越出写入范围
                        </span>
                      ) : null}
                      {hints.length > 0 ? (
                        <span
                          className="hb-badge tone-gold"
                          title="路径提示（非语义审计）：按文件路径特征提醒关注"
                        >
                          路径提示：{hints[0]}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <span className="hb-fine hb-tabular hb-evidence-file-stat">
                    {f.added === null || f.deleted === null ? (
                      <span className="hb-dim">二进制</span>
                    ) : (
                      <>
                        <span className="hb-diff-add">+{f.added}</span>{' '}
                        <span className="hb-diff-del">−{f.deleted}</span>
                      </>
                    )}
                  </span>
                </>
              );
              return (
                <li
                  key={f.path}
                  className={`hb-evidence-file-row ${outside ? 'is-outside' : ''} ${isActive ? 'is-active' : ''}`.trim()}
                >
                  {props.onSelectFile ? (
                    <button
                      type="button"
                      className="hb-evidence-file-btn"
                      onClick={() => props.onSelectFile?.(f.path)}
                    >
                      {inner}
                    </button>
                  ) : (
                    <div className="hb-evidence-file-static">{inner}</div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    );
  }

  return (
    <div className="diff-files" data-testid="diff-files">
      <DiffSummary files={props.files} />
      <ul>
        {props.files.map((f) => (
          <li key={f.path}>
            <code className="file-ref">{f.path}</code>{' '}
            {f.added === null ? (
              <span className="muted small">二进制</span>
            ) : (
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

export interface DiffFilesNavProps {
  readonly files: readonly DiffFileDetail[];
  readonly currentPath: string | null;
  readonly onSelect: (path: string) => void;
  /** 每个文件的草稿批注数 */
  readonly commentCountByPath?: ReadonlyMap<string, number>;
  /** 可选：用于高亮越出任务写入边界的文件 */
  readonly ownedPaths?: readonly string[];
  /** 视觉变体：legacy 兼容既有 ReviewView，harbor 对齐 Harbor 工作区 */
  readonly variant?: 'legacy' | 'harbor';
}

/** 多文件 Diff 导航列表（含二进制与超大文件保护标记、草稿计数与写入边界标红） */
export function DiffFilesNav(props: DiffFilesNavProps) {
  const isHarbor = props.variant === 'harbor';
  const hasBoundary = Boolean(props.ownedPaths && props.ownedPaths.length > 0);
  return (
    <nav className={isHarbor ? 'hb-diff-files' : 'review-files'} aria-label="改动文件">
      {props.files.map((f) => {
        const count = props.commentCountByPath?.get(f.path) ?? 0;
        const outside = hasBoundary && !isPathInOwnedPaths(f.path, props.ownedPaths);
        const active = f.path === props.currentPath;
        const titleText = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
        return (
          <button
            key={f.path}
            type="button"
            className={
              isHarbor
                ? `hb-diff-file ${active ? 'is-active' : ''} ${outside ? 'is-outside' : ''}`.trim()
                : `review-file ${active ? 'active' : ''}`.trim()
            }
            data-testid="review-file"
            aria-current={active ? 'true' : undefined}
            onClick={() => props.onSelect(f.path)}
          >
            <span className={isHarbor ? 'hb-diff-file-path hb-clip' : 'truncate'} title={titleText}>
              {f.path}
            </span>
            <span className={isHarbor ? 'hb-diff-file-meta hb-tabular' : 'small tabular'}>
              {f.binary ? (
                <span className={isHarbor ? 'hb-badge tone-dim' : 'muted'}>二进制</span>
              ) : f.tooLarge ? (
                <span className={isHarbor ? 'hb-badge tone-gold' : 'muted'} title="文件改动过大，建议在 IDE 中查看">
                  超大
                </span>
              ) : (
                <>
                  <span className={isHarbor ? 'hb-diff-add' : 'diff-add'}>+{f.added ?? 0}</span>{' '}
                  <span className={isHarbor ? 'hb-diff-del' : 'diff-del'}>−{f.deleted ?? 0}</span>
                </>
              )}
            </span>
            {outside && isHarbor ? (
              <span className="hb-diff-out-dot" title="越出声明的文件写入边界（owned_paths）" aria-label="越出写入范围" />
            ) : null}
            {count > 0 ? (
              <span className={isHarbor ? 'hb-diff-count' : 'count'} title="草稿批注">
                {count}
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}
