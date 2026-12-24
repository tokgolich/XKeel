/**
 * Harbor 交付审阅工作区（`#/review/<taskId>`，T018）：
 * - 严格 2 栏 Harbor 审阅布局（桌面 `1.45fr 1fr`，窄屏自动单栏堆叠）；
 * - 左栏无损复用 `ReviewView.tsx` 全套能力：多文件列表（含二进制与超大文件保护）、old/new 双侧行号批注、
 *   Shift 多行连选、`taskId:head` 草稿持久化、「记进记忆」、可选 M1.5 `reasonCode`、409 HEAD 过期保护与历次批注 `outdated` 标记；
 * - 右栏严格呈现真实 Daemon 客观证据：`verify` 实测命令/状态/耗时/纯文本输出、`ownedPaths` 与改动文件核对、
 *   `suspicions` 客观疑点与 `sandboxDenials`、客观「路径提示（非语义审计）」以及物理分隔的「员工自述（未经核实）」；
 * - 零伪造 M2 跨模型复核数据；存在疑点 / 沙箱拦截 / 基线未验证或失败时，点击「核对并验收」弹出原生
 *   `<dialog className="xkharbor-modal hb-modal">` 知悉风险确认框，勾选后解锁最终验收提交。
 */
import '../../styles/harbor-review.css';

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { STATE_LABEL } from '../../lib/actions.ts';
import { ApiError, apiGet, apiPost } from '../../lib/api.ts';
import { viewable } from '../../lib/files.ts';
import { parseHarborHash, routeHash } from '../../lib/route.ts';
import type { AcceptAndMergeResponse, ApprovalRow, BossOverride, DiffFileStat, Overview, StoredEvent, TaskRow } from '../../lib/types.ts';
import { CanWrite, ErrorBox, Loadable, StateBadge } from '../common.tsx';
import {
  collectSensitivePathHints,
  DiffFileList,
  diffTotals,
  isPathInOwnedPaths,
} from '../DiffFiles.tsx';
import { go, useCache, useQuery } from '../hooks.tsx';
import { FileStrip } from '../FilePreview.tsx';
import { WorktreeActions } from '../HostActions.tsx';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconCircleAlert,
  IconCircleCheck,
  IconFileCode,
  IconFileText,
  IconFolder,
  IconPackageCheck,
  IconRefresh,
  IconShieldAlert,
  IconShieldCheck,
  IconTerminal,
  IconWorkflow,
} from '../Icons.tsx';
import {
  ReviewActionBar,
  ReviewDiffExplorer,
  ReviewHistoryPanel,
  useReviewDraft,
  type DiffList,
} from '../ReviewView.tsx';
import { captureFocus, restoreFocus, useOptionalHarborShell, type CapturedFocus } from './shell-context.tsx';

export interface ReviewWorkspaceProps {
  readonly taskId: string;
  readonly overview: Overview;
}

interface TaskDetailPayload {
  readonly task: TaskRow;
  readonly pendingApproval: ApprovalRow | null;
  readonly bossOverrides: readonly BossOverride[];
  readonly suspicions: readonly string[];
  readonly events: readonly StoredEvent[];
  readonly acceptAndMerge: { readonly single: boolean; readonly targetBranch: string };
}

interface EmployeeSelfReport {
  readonly status?: string;
  readonly summary?: string;
  readonly changed_files?: readonly string[];
  readonly verification_notes?: string;
  readonly evidence?: ReadonlyArray<{ readonly claim: string; readonly source: string }>;
}

interface ParsedVerify {
  readonly status: 'passed' | 'failed' | 'skipped' | 'none';
  readonly ok: boolean | null;
  readonly command: string | null;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number | null;
  readonly output: string | null;
  readonly error: string | null;
  readonly note: string | null;
}

function parseVerify(raw: unknown): ParsedVerify {
  if (!raw || typeof raw !== 'object') {
    return {
      status: 'none',
      ok: null,
      command: null,
      exitCode: null,
      timedOut: false,
      durationMs: null,
      output: null,
      error: null,
      note: null,
    };
  }
  const v = raw as Record<string, unknown>;
  const skipped = v.skipped === true;
  const passed = typeof v.passed === 'boolean' ? v.passed : null;
  const command = typeof v.command === 'string' && v.command.trim() ? v.command : null;
  const exitCode = typeof v.exitCode === 'number' ? v.exitCode : null;
  const timedOut = v.timedOut === true;
  const durationMs = typeof v.durationMs === 'number' && Number.isFinite(v.durationMs) ? v.durationMs : null;
  const output = typeof v.output === 'string' && v.output.length > 0 ? v.output : null;
  const error = typeof v.error === 'string' && v.error.length > 0 ? v.error : null;
  const note = typeof v.note === 'string' && v.note.trim() ? v.note : null;

  if (skipped) {
    return { status: 'skipped', ok: null, command, exitCode, timedOut, durationMs, output, error, note };
  }
  if (passed === true) {
    return { status: 'passed', ok: true, command, exitCode, timedOut, durationMs, output, error, note };
  }
  if (passed === false) {
    return { status: 'failed', ok: false, command, exitCode, timedOut, durationMs, output, error, note };
  }
  return { status: 'none', ok: null, command, exitCode, timedOut, durationMs, output, error, note };
}

function formatDurationMs(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins} 分 ${secs} 秒`;
}

function parseSelfReport(raw: unknown): EmployeeSelfReport | null {
  if (!raw || typeof raw !== 'object') return null;
  return raw as EmployeeSelfReport;
}

interface ConsentModalProps {
  readonly open: boolean;
  readonly taskTitle: string;
  readonly projectName: string | null;
  readonly head: string | null;
  readonly reasons: ReadonlyArray<{ readonly tone: 'hot' | 'gold'; readonly text: string }>;
  readonly unsentCommentsCount: number;
  readonly pending: boolean;
  readonly error: string | null;
  readonly canWrite: boolean;
  /** 一步合并时的目标分支；多任务计划为 null */
  readonly mergeTarget: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

/** 原生 <dialog className="xkharbor-modal hb-modal"> 知悉风险二次确认弹窗 */
function RiskConsentApproveModal(props: ConsentModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const focusRef = useRef<CapturedFocus | null>(null);
  const [checked, setChecked] = useState(false);

  const handleClose = useCallback(() => {
    if (props.pending) return;
    setChecked(false);
    props.onClose();
    const saved = focusRef.current;
    focusRef.current = null;
    if (saved) {
      requestAnimationFrame(() => {
        restoreFocus(saved);
      });
    }
  }, [props]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (props.open && !dlg.open) {
      focusRef.current = captureFocus();
      setChecked(false);
      dlg.showModal();
    } else if (!props.open && dlg.open) {
      dlg.close();
    }
  }, [props.open]);

  return (
    <dialog
      ref={ref}
      className="xkharbor-modal hb-modal"
      data-testid="review-consent-modal"
      aria-label="知悉风险并确认验收"
      onCancel={(e) => {
        e.preventDefault();
        handleClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) handleClose();
      }}
    >
      {props.open ? (
        <>
          <div className="hb-modal-head">
            <div className="hb-row" style={{ gap: 8 }}>
              <IconAlertTriangle size={16} style={{ color: 'var(--hb-hot)' }} />
              <strong>验收前请确认这几项</strong>
            </div>
            <button type="button" className="hb-btn hb-btn-quiet" disabled={props.pending} onClick={handleClose}>
              关闭
            </button>
          </div>

          <div className="hb-modal-body hb-stack">
            <div className="hb-info">
              <div>
                <strong>{props.taskTitle}</strong>
              </div>
              <div className="hb-fine" style={{ marginTop: 4 }}>
                {props.projectName ? `项目 ${props.projectName}` : '任务交付'}
                {props.head ? ` · 提交 ${props.head.slice(0, 7)}` : ''} · {props.mergeTarget ? `确认后直接合并到 ${props.mergeTarget}。` : '只通过这一项，全部任务完成后再一次合并。'}
              </div>
            </div>

            {props.unsentCommentsCount > 0 ? (
              <div className="hb-consent-reason tone-gold">
                还有 {props.unsentCommentsCount} 条草稿批注未发送。若直接验收通过，这些草稿不会发给 Bot 返工。
              </div>
            ) : null}

            <div className="hb-stack" style={{ gap: 6 }}>
              <span className="hb-fine">XKeel 检查到：</span>
              <ul className="hb-consent-list" data-testid="review-consent-reasons">
                {props.reasons.map((r, i) => (
                  <li
                    key={i}
                    className={`hb-consent-reason ${r.tone === 'gold' ? 'tone-gold' : ''}`.trim()}
                  >
                    {r.text}
                  </li>
                ))}
              </ul>
            </div>

            <label className="hb-consent-check" data-testid="review-consent-checkbox">
              <input
                type="checkbox"
                checked={checked}
                disabled={props.pending}
                onChange={(e) => setChecked(e.target.checked)}
              />
              <span>我已了解，仍然通过</span>
            </label>

            {props.error ? <ErrorBox message={props.error} /> : null}
          </div>

          <div className="hb-modal-foot">
            <button type="button" className="hb-btn hb-btn-outline" disabled={props.pending} onClick={handleClose}>
              返回审阅
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-primary"
              data-testid="review-consent-confirm"
              disabled={!props.canWrite || !checked || props.pending}
              onClick={props.onConfirm}
            >
              {props.pending ? '处理中…' : props.mergeTarget ? `验收并合并到 ${props.mergeTarget}` : '通过这一项'}
            </button>
          </div>
        </>
      ) : null}
    </dialog>
  );
}

/** 操作按钮在长改动的下面，结果显示在页面上方：出现时滚到眼前 */
const intoView = (el: HTMLElement | null): void => el?.scrollIntoView({ block: 'center' });

const PASSED_ONE = '这一项已通过。全部任务完成后，再到计划里一次合并。';

export function ReviewWorkspace({ taskId, overview }: ReviewWorkspaceProps) {
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const shell = useOptionalHarborShell();

  const taskQuery = useQuery<TaskDetailPayload>(`task:${taskId}`, () =>
    apiGet<TaskDetailPayload>(`/api/tasks/${taskId}`),
  );
  const diffQuery = useQuery<DiffList>(`task:${taskId}:diff`, () =>
    apiGet<DiffList>(`/api/tasks/${taskId}/diff`),
  );

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [verifyExpanded, setVerifyExpanded] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const [consentPending, setConsentPending] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [flashMessage, setFlashMessage] = useState<string | null>(null);
  const [mergeIssue, setMergeIssue] = useState<{ message: string; files: readonly string[] } | null>(null);
  const [merging, setMerging] = useState(false);

  const head = diffQuery.status === 'ok' ? diffQuery.data.head : null;
  const [draft, saveDraft, clearDraft] = useReviewDraft(taskId, head);

  useEffect(() => {
    setSelectedPath(null);
    setVerifyExpanded(false);
    setConsentOpen(false);
    setConsentError(null);
    setFlashMessage(null);
    setMergeIssue(null);
  }, [taskId]);

  const openTaskDetail = (id: string) => {
    if (shell) {
      shell.openTask(id);
      return;
    }
    const cur = parseHarborHash(window.location.hash);
    window.location.hash = routeHash({ ...cur, task: id });
  };

  const refreshAll = useCallback(() => {
    cache.invalidate(`task:${taskId}`);
    cache.invalidate(`task:${taskId}:diff`);
    cache.invalidate(`task:${taskId}:review`);
    cache.invalidate('deliverables');
    cache.invalidate('overview');
  }, [cache, taskId]);

  const planMap = useMemo(() => new Map(overview.plans.map((p) => [p.id, p])), [overview.plans]);
  const projectMap = useMemo(() => new Map(overview.projects.map((p) => [p.id, p])), [overview.projects]);
  const employeeMap = useMemo(() => new Map(overview.employees.map((e) => [e.id, e])), [overview.employees]);

  return (
    <div className="hb-review-page" data-testid="review-page">
      <Loadable entry={taskQuery} label="任务审阅信息" retry={() => cache.invalidate(`task:${taskId}`)}>
        {(detail) => {
          const task = detail.task;
          const suspicions = detail.suspicions;
          const sandboxDenials = task.sandboxDenials ?? [];
          const parsedVerify = parseVerify(task.verify);
          const selfReport = parseSelfReport(task.result);

          const plan = planMap.get(task.planId) ?? null;
          const project = plan ? (projectMap.get(plan.projectId) ?? null) : null;
          const employee = task.employeeId ? (employeeMap.get(task.employeeId) ?? null) : null;

          const canReview = canWrite && task.state === 'REVIEWING' && task.ctx.reviewer === 'boss';
          const readonlyReason = !canWrite
            ? '当前处于只读或断线状态，仅可查看代码改动与实测证据。'
            : task.ctx.reviewer !== 'boss'
              ? '该任务由协调 Agent 验收，此处仅提供改动与实测证据只读查看。'
              : task.state !== 'REVIEWING'
                ? `当前任务状态为「${STATE_LABEL[task.state] ?? task.state}」，下方保留历史改动与审阅批注（只读）。`
                : null;

          // 改动文件：优先 Daemon 实测 diffFiles，其次 /diff 文件列表
          const evidenceFiles: readonly DiffFileStat[] =
            task.diffFiles && task.diffFiles.length > 0
              ? task.diffFiles
              : diffQuery.status === 'ok'
                ? diffQuery.data.files
                : [];
          const fileTotals = diffTotals(evidenceFiles);

          // 越界文件核对（与后端 evidenceSuspicions 同口径）
          const outsideFiles =
            task.ownedPaths.length > 0
              ? evidenceFiles.filter((f) => !isPathInOwnedPaths(f.path, task.ownedPaths))
              : [];
          const boundarySuspicions = suspicions.filter((s) => /owned_paths|写入边界/.test(s));

          // 客观路径提示（非语义审计）
          const pathHints = collectSensitivePathHints(evidenceFiles);

          // 风险确认：有疑点、测试失败或没有结果、有沙箱拦截。没配置测试只如实说明，不要求勾选（规格 AC-11）
          const riskReasons: Array<{ tone: 'hot' | 'gold'; text: string }> = [];
          if (parsedVerify.status === 'failed') {
            const detailParts: string[] = [];
            if (parsedVerify.command) detailParts.push(parsedVerify.command);
            if (parsedVerify.timedOut) detailParts.push('执行超时');
            else if (parsedVerify.exitCode !== null) detailParts.push(`退出码 ${parsedVerify.exitCode}`);
            riskReasons.push({
              tone: 'hot',
              text: `测试没有通过${detailParts.length ? `（${detailParts.join('，')}）` : ''}`,
            });
          } else if (parsedVerify.status === 'none') {
            riskReasons.push({
              tone: 'gold',
              text: '还没有测试结果',
            });
          }
          for (const s of suspicions) {
            riskReasons.push({ tone: 'hot', text: `客观疑点：${s}` });
          }
          if (sandboxDenials.length > 0) {
            riskReasons.push({
              tone: 'gold',
              text: `执行期间发生 ${sandboxDenials.length} 次沙箱拦截：${sandboxDenials.slice(0, 3).join('；')}${
                sandboxDenials.length > 3 ? ` 等共 ${sandboxDenials.length} 条` : ''
              }`,
            });
          }

          const needsRiskConsent =
            suspicions.length > 0 || parsedVerify.status === 'failed' || parsedVerify.status === 'none' || sandboxDenials.length > 0;

          const invalidateKeys = [
            'inbox',
            'overview',
            'deliverables',
            'events-recent',
            `task:${task.id}`,
            `task:${task.id}:diff`,
            `task:${task.id}:review`,
            `plan:${task.planId}`,
            `merge-preview:${task.planId}`,
            `timeline:${task.planId}`,
          ];

          const { single, targetBranch } = detail.acceptAndMerge;
          /** 一步验收并合并；能说明原因的阻碍显示在页面上并返回 false，其余错误照常抛出 */
          const acceptAndMerge = async (acknowledgeRisks: boolean): Promise<boolean> => {
            setMergeIssue(null);
            setFlashMessage(null);
            try {
              const r = await apiPost<AcceptAndMergeResponse>(`/api/tasks/${task.id}/accept-and-merge`, { head, acknowledgeRisks });
              if (r.status === 'merged') {
                setFlashMessage(`已合并到 ${r.targetBranch}${r.before && r.after ? `（${r.before.slice(0, 7)} → ${r.after.slice(0, 7)}）` : ''}。`);
              } else if (r.status === 'conflict') {
                setMergeIssue({ message: `这次交付和 ${targetBranch} 的新提交改到了同样的地方，没有合并。在「任务详情」里可以让 Bot 继续解决。`, files: [] });
              } else setMergeIssue({ message: r.message, files: r.files });
              return true;
            } catch (e: unknown) {
              if (!(e instanceof ApiError) || !e.block) throw e;
              if (e.block.code === 'delivery_changed') throw e;
              if (e.block.code === 'risks_unacknowledged') refreshAll();
              setMergeIssue({ message: e.message, files: e.block.files });
              return false;
            } finally {
              for (const k of invalidateKeys) cache.invalidate(k);
            }
          };
          const waitingMerge = single && task.state === 'COMPLETED' && plan?.state === 'READY_FOR_BOSS';
          const retryMerge = async () => {
            setMerging(true);
            try {
              await acceptAndMerge(false);
            } catch (e: unknown) {
              setMergeIssue({ message: e instanceof Error ? e.message : String(e), files: [] });
            } finally {
              setMerging(false);
            }
          };

          const submitRiskConsentApprove = async () => {
            if (!canWrite || consentPending) return;
            setConsentPending(true);
            setConsentError(null);
            try {
              if (single && head) {
                const done = await acceptAndMerge(true);
                if (done) clearDraft();
              } else {
                await apiPost(`/api/tasks/${task.id}/review`, { decision: 'approve', feedback: draft.feedback });
                clearDraft();
                setFlashMessage(single ? '已验收通过。' : PASSED_ONE);
              }
              for (const k of invalidateKeys) cache.invalidate(k);
              setConsentOpen(false);
            } catch (e: unknown) {
              setConsentError(e instanceof Error ? e.message : String(e));
            } finally {
              setConsentPending(false);
            }
          };

          const proofTone =
            parsedVerify.status === 'failed' || suspicions.length > 0
              ? 'tone-hot'
              : parsedVerify.status === 'passed' && sandboxDenials.length === 0
                ? 'tone-green'
                : parsedVerify.status === 'skipped' && sandboxDenials.length === 0
                  ? 'tone-dim'
                  : 'tone-gold';
          const proofText =
            parsedVerify.status === 'passed'
              ? '测试通过'
              : parsedVerify.status === 'failed'
                ? '测试没有通过'
                : parsedVerify.status === 'skipped'
                  ? '未运行测试'
                  : '还没有测试结果';
          const durationLabel = formatDurationMs(parsedVerify.durationMs);

          const hasVerifyOutput = Boolean(parsedVerify.output || parsedVerify.error);

          return (
            <>
              {/* 顶部汇总条 */}
              <header className="hb-review-header">
                <div className="hb-review-title-block">
                  <div className="hb-review-title-row">
                    <h1>{task.title}</h1>
                    <StateBadge state={task.state} />
                    {head ? (
                      <code className="hb-review-sha hb-tabular" title={head}>
                        {head.slice(0, 7)}
                      </code>
                    ) : null}
                  </div>
                  <div className="hb-review-meta">
                    <span>项目 {project?.name ?? plan?.projectId ?? '未知项目'}</span>
                    {plan ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>计划 {plan.title}</span>
                      </>
                    ) : null}
                    <span aria-hidden="true">·</span>
                    <span>
                      Bot {employee?.name ?? task.employeeId ?? '未指派'}
                      {employee?.adapter ? `（${employee.adapter}）` : ''}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{task.ctx.reviewer === 'boss' ? '由你验收' : '协调 Agent 验收'}</span>
                    {task.ctx.reworkCount > 0 ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="hb-tabular">已返工 {task.ctx.reworkCount} 次</span>
                      </>
                    ) : null}
                  </div>
                </div>

                <div className="hb-review-nav-actions">
                  <button
                    type="button"
                    className="hb-btn hb-btn-outline"
                    onClick={() => go({ view: 'plan', id: task.planId })}
                  >
                    <IconWorkflow size={14} />
                    所属计划
                  </button>
                  <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'files' })}>
                    <IconPackageCheck size={14} />
                    全部交付
                  </button>
                  <button
                    type="button"
                    className="hb-btn hb-btn-outline"
                    onClick={() => openTaskDetail(task.id)}
                  >
                    <IconFileText size={14} />
                    任务详情
                  </button>
                  <button
                    type="button"
                    className="hb-btn hb-btn-sq"
                    aria-label="刷新审阅数据"
                    title="刷新审阅数据"
                    onClick={refreshAll}
                  >
                    <IconRefresh size={14} />
                  </button>
                </div>
              </header>

              {/* 真实客观验证摘要条（100% Daemon 实测，严禁写死假指标） */}
              <div className={`hb-proofstrip ${proofTone}`} data-testid="review-proofstrip">
                {parsedVerify.status === 'passed' ? (
                  <IconCircleCheck size={16} />
                ) : parsedVerify.status === 'failed' ? (
                  <IconCircleAlert size={16} />
                ) : parsedVerify.status === 'skipped' ? (
                  <IconTerminal size={16} />
                ) : (
                  <IconAlertTriangle size={16} />
                )}
                <strong>{proofText}</strong>
                {parsedVerify.command ? (
                  <code className="hb-proofstrip-cmd">
                    {parsedVerify.command}
                    {durationLabel ? ` · ${durationLabel}` : ''}
                    {parsedVerify.timedOut ? ' · 超时' : parsedVerify.exitCode !== null && parsedVerify.exitCode !== 0 ? ` · 退出码 ${parsedVerify.exitCode}` : ''}
                  </code>
                ) : parsedVerify.status === 'skipped' ? (
                  <span className="hb-fine" style={{ color: 'inherit', opacity: 0.9 }}>
                    项目没有配置测试命令
                  </span>
                ) : null}

                <div className="hb-proofstrip-right">
                  {evidenceFiles.length > 0 ? (
                    <span className="hb-badge tone-dim hb-tabular">
                      {evidenceFiles.length} 个文件 +{fileTotals.added} −{fileTotals.deleted}
                    </span>
                  ) : null}
                  {suspicions.length > 0 ? (
                    <span className="hb-badge tone-hot hb-tabular" data-testid="review-proof-suspicions">
                      <IconAlertTriangle size={12} />
                      {suspicions.length} 项客观疑点
                    </span>
                  ) : null}
                  {sandboxDenials.length > 0 ? (
                    <span className="hb-badge tone-gold hb-tabular" data-testid="review-proof-sandbox">
                      <IconShieldAlert size={12} />
                      {sandboxDenials.length} 次沙箱拦截
                    </span>
                  ) : null}
                </div>
              </div>

              {flashMessage ? (
                <div ref={intoView} className="hb-review-flash" role="status" data-testid="review-flash">
                  <span className="hb-row" style={{ gap: 7 }}>
                    <IconCheck size={15} />
                    <span>{flashMessage}</span>
                  </span>
                  <div className="hb-wrap" style={{ gap: 6 }}>
                    <button type="button" className="hb-btn hb-btn-outline" onClick={() => go({ view: 'files' })}>
                      返回交付中心
                    </button>
                    <button
                      type="button"
                      className="hb-btn hb-btn-outline"
                      onClick={() => go({ view: 'plan', id: task.planId })}
                    >
                      查看所属计划
                    </button>
                  </div>
                </div>
              ) : null}

              <FileStrip owner={{ task: task.id }} files={viewable(evidenceFiles)} label="成品预览：点开看效果" />

              {mergeIssue ? (
                <div ref={intoView} className="merge-issue" role="alert" data-testid="merge-issue">
                  <strong>还没有合并</strong>
                  <span>{mergeIssue.message}</span>
                  {mergeIssue.files.length ? <ul className="merge-block-files">{mergeIssue.files.map((f) => <li key={f}><code>{f}</code></li>)}</ul> : null}
                </div>
              ) : null}

              {waitingMerge ? (
                <div className="hb-review-flash" role="status" data-testid="accepted-not-merged">
                  <span>已验收，尚未合并到 {targetBranch}。</span>
                  <button type="button" className="hb-btn hb-btn-primary" disabled={!canWrite || merging} onClick={() => void retryMerge()}>
                    {merging ? '合并中…' : `合并到 ${targetBranch}`}
                  </button>
                </div>
              ) : null}

              {readonlyReason && !waitingMerge ? (
                <div className="hb-review-readonly-note" data-testid="review-readonly">
                  <IconAlertTriangle size={14} />
                  <span>{readonlyReason}</span>
                </div>
              ) : null}

              {/* 严格 2 栏 Harbor 审阅布局（桌面 1.45fr 1fr，窄屏单栏堆叠） */}
              <div className="hb-review-grid">
                {/* 左栏：多文件 Diff、行级批注、提交返工/验收、历次审阅批注 */}
                <div className="hb-review-main">
                  <section className="hb-diff-card" aria-label="代码改动与行级批注">
                    <div className="hb-diff-card-head">
                      <div className="hb-row" style={{ gap: 7 }}>
                        <IconFileCode size={15} />
                        <strong>改动文件与行级批注</strong>
                        {evidenceFiles.length > 0 ? (
                          <span className="hb-badge tone-dim hb-tabular">{evidenceFiles.length} 个文件</span>
                        ) : null}
                      </div>
                      <span className="hb-fine">
                        {canReview && head
                          ? '点击行号写批注，Shift + 点击另一行可连选多行；草稿按版本保存在本浏览器'
                          : '所有代码内容按纯文本渲染'}
                      </span>
                    </div>

                    <Loadable
                      entry={diffQuery}
                      label="代码改动"
                      retry={() => cache.invalidate(`task:${taskId}:diff`)}
                      empty={(d) => d.files.length === 0}
                      emptyText="还没有提交任何代码改动"
                    >
                      {(d) => (
                        <ReviewDiffExplorer
                          taskId={taskId}
                          diff={d}
                          canComment={canReview}
                          draft={draft}
                          onDraftChange={saveDraft}
                          selectedPath={selectedPath}
                          onSelectPath={setSelectedPath}
                          ownedPaths={task.ownedPaths}
                          variant="harbor"
                        />
                      )}
                    </Loadable>

                    {task.worktreePath ? (
                      <div className="hb-worktree-strip">
                        <IconFolder size={13} />
                        <span>工作区：</span>
                        <code className="hb-file-code">{task.worktreePath}</code>
                        <WorktreeActions taskId={task.id} path={task.worktreePath} />
                      </div>
                    ) : null}
                  </section>

                  {canReview ? (
                    <ReviewActionBar
                      task={task}
                      head={head}
                      draft={draft}
                      onFeedback={(feedback) => saveDraft({ ...draft, feedback })}
                      onSent={clearDraft}
                      onSubmitted={(decision) => {
                        setFlashMessage(
                          decision === 'approve'
                            ? (single ? '已验收通过。' : PASSED_ONE)
                            : '修改要求已发出，任务已退回 Bot 继续处理。',
                        );
                      }}
                      onRefreshDiff={refreshAll}
                      {...(needsRiskConsent
                        ? {
                            onApproveClick: () => {
                              setConsentError(null);
                              setConsentOpen(true);
                              return true;
                            },
                          }
                        : {})}
                      approveBlocked={diffQuery.status !== 'ok'}
                      approveLabel={single && diffQuery.status === 'ok' && !head ? '验收通过' : single ? `验收并合并到 ${targetBranch}` : '通过这一项'}
                      {...(single && head ? { submitApprove: () => acceptAndMerge(false), pendingLabel: '处理中，有新提交时会重跑测试…' } : {})}
                      showReasonCode
                      sendFeedbackOnApprove
                      invalidateKeys={invalidateKeys}
                      variant="harbor"
                    />
                  ) : null}

                  <ReviewHistoryPanel taskId={taskId} variant="harbor" />
                </div>

                {/* 右栏：真实 Daemon 客观证据栏（零伪造 M2 数据） */}
                <aside className="hb-review-aside" aria-label="Daemon 客观证据栏" data-testid="review-evidence-aside">
                  {/* 1. 基线命令（verify） */}
                  <section className="hb-evidence-card" data-testid="evidence-verify">
                    <div className="hb-evidence-head">
                      <h2>
                        <IconTerminal size={14} />
                        测试
                      </h2>
                      <span
                        className={`hb-badge ${
                          parsedVerify.status === 'passed'
                            ? 'tone-green'
                            : parsedVerify.status === 'failed'
                              ? 'tone-hot'
                              : parsedVerify.status === 'skipped'
                                ? 'tone-dim'
                                : 'tone-gold'
                        }`}
                      >
                        {parsedVerify.status === 'passed'
                          ? '通过'
                          : parsedVerify.status === 'failed'
                            ? '没通过'
                            : '未运行'}
                      </span>
                    </div>
                    <div className="hb-evidence-body">
                      {parsedVerify.status === 'passed' || parsedVerify.status === 'failed' ? (
                        <>
                          <dl className="hb-kv">
                            <dt>实测命令</dt>
                            <dd>
                              <code className="hb-file-code">{parsedVerify.command ?? '（未记录命令）'}</code>
                            </dd>
                            <dt>执行状态</dt>
                            <dd className="hb-tabular">
                              {parsedVerify.timedOut
                                ? '执行超时'
                                : parsedVerify.exitCode !== null
                                  ? `退出码 ${parsedVerify.exitCode}`
                                  : parsedVerify.status === 'passed'
                                    ? '通过'
                                    : '失败'}
                              {durationLabel ? ` · 耗时 ${durationLabel}` : ''}
                            </dd>
                          </dl>
                          {hasVerifyOutput ? (
                            <div>
                              <button
                                type="button"
                                className="hb-btn hb-btn-outline"
                                data-testid="toggle-verify-output"
                                onClick={() => setVerifyExpanded((v) => !v)}
                              >
                                {verifyExpanded ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
                                {verifyExpanded ? '收起验证输出' : '展开验证输出'}
                              </button>
                              {verifyExpanded ? (
                                <pre className="hb-evidence-pre" style={{ marginTop: 8 }} data-testid="verify-output-pre">
                                  {parsedVerify.output ?? parsedVerify.error}
                                </pre>
                              ) : null}
                            </div>
                          ) : (
                            <div className="hb-fine">本次验证命令未产生标准输出。</div>
                          )}
                        </>
                      ) : (
                        <div className="hb-fine">{parsedVerify.status === 'skipped' ? '项目没有配置测试命令，这次没有运行测试。' : '还没有测试结果。'}</div>
                      )}
                    </div>
                  </section>

                  {/* 2. 改动文件与写入范围（ownedPaths / diffFiles） */}
                  <section className="hb-evidence-card" data-testid="evidence-scope">
                    <div className="hb-evidence-head">
                      <h2>
                        <IconFolder size={14} />
                        改动文件与写入范围
                      </h2>
                      {task.ownedPaths.length === 0 ? (
                        <span className="hb-badge tone-dim">未限定写入范围</span>
                      ) : outsideFiles.length > 0 || boundarySuspicions.length > 0 ? (
                        <span className="hb-badge tone-hot hb-tabular">
                          越界 {outsideFiles.length || boundarySuspicions.length} 项
                        </span>
                      ) : (
                        <span className="hb-badge tone-green">均在边界内</span>
                      )}
                    </div>
                    <div className="hb-evidence-body">
                      <div>
                        <div className="hb-fine" style={{ marginBottom: 5 }}>
                          声明的写入范围（ownedPaths）：
                        </div>
                        {task.ownedPaths.length > 0 ? (
                          <div className="hb-owned-chips">
                            {task.ownedPaths.map((p, i) => (
                              <code key={`${i}-${p}`} className="hb-owned-chip">
                                {p}
                              </code>
                            ))}
                          </div>
                        ) : (
                          <div className="hb-fine">未限定写入范围（本次任务未声明 ownedPaths）。</div>
                        )}
                      </div>

                      {boundarySuspicions.length > 0 ? (
                        <ul className="hb-evidence-alert-list">
                          {boundarySuspicions.map((s, i) => (
                            <li key={`${i}-${s}`} className="hb-evidence-alert-item">
                              {s}
                            </li>
                          ))}
                        </ul>
                      ) : null}

                      <div>
                        <div className="hb-fine" style={{ marginBottom: 5 }}>
                          Daemon 实测改动文件（点击可跳转左侧 Diff）：
                        </div>
                        {evidenceFiles.length > 0 ? (
                          <DiffFileList
                            files={evidenceFiles}
                            ownedPaths={task.ownedPaths}
                            showPathHints
                            variant="harbor"
                            activePath={selectedPath}
                            onSelectFile={(p) => setSelectedPath(p)}
                          />
                        ) : task.diffStat ? (
                          <pre className="hb-evidence-pre">{task.diffStat}</pre>
                        ) : (
                          <div className="hb-fine">暂无实际改动文件。</div>
                        )}
                      </div>
                    </div>
                  </section>

                  {/* 3. 客观疑点与沙箱拦截 + 路径提示（非语义审计） */}
                  <section className="hb-evidence-card" data-testid="evidence-suspicions">
                    <div className="hb-evidence-head">
                      <h2>
                        {suspicions.length > 0 || sandboxDenials.length > 0 ? (
                          <IconShieldAlert size={14} />
                        ) : (
                          <IconShieldCheck size={14} />
                        )}
                        客观疑点与沙箱拦截
                      </h2>
                      <span
                        className={`hb-badge hb-tabular ${
                          suspicions.length > 0 ? 'tone-hot' : sandboxDenials.length > 0 ? 'tone-gold' : 'tone-green'
                        }`}
                      >
                        {suspicions.length + sandboxDenials.length === 0
                          ? '无异常'
                          : `疑点 ${suspicions.length} · 拦截 ${sandboxDenials.length}`}
                      </span>
                    </div>
                    <div className="hb-evidence-body">
                      {suspicions.length === 0 && sandboxDenials.length === 0 ? (
                        <div className="hb-evidence-ok" data-testid="evidence-clean">
                          <IconCircleCheck size={15} />
                          <span>未发现客观疑点与沙箱拦截</span>
                        </div>
                      ) : (
                        <>
                          {suspicions.length > 0 ? (
                            <div data-testid="suspicions">
                              <div className="hb-fine" style={{ marginBottom: 5 }}>
                                Daemon 核对疑点（{suspicions.length}）：
                              </div>
                              <ul className="hb-evidence-alert-list">
                                {suspicions.map((s, i) => (
                                  <li key={`${i}-${s}`} className="hb-evidence-alert-item">
                                    {s}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}

                          {sandboxDenials.length > 0 ? (
                            <div data-testid="sandbox-denials">
                              <div className="hb-fine" style={{ marginBottom: 5 }}>
                                沙箱拦截记录（{sandboxDenials.length}）：
                              </div>
                              <ul className="hb-evidence-alert-list">
                                {sandboxDenials.map((d, i) => (
                                  <li key={`${i}-${d}`} className="hb-evidence-alert-item tone-gold">
                                    {d}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                        </>
                      )}

                      {/* 客观路径提示（非语义审计） */}
                      <div className="hb-path-hints-box" data-testid="evidence-path-hints">
                        <div className="hb-spread">
                          <strong style={{ fontSize: 12.5 }}>路径提示（非语义审计）</strong>
                          <span className="hb-badge tone-dim hb-tabular">
                            {pathHints.length > 0 ? `命中 ${pathHints.length} 项` : '未命中'}
                          </span>
                        </div>
                        <p className="hb-fine">
                          仅按文件路径模式标注常见配置、工作流或测试目录，不代表语义审查或断言分析。
                        </p>
                        {pathHints.length > 0 ? (
                          <ul className="hb-evidence-alert-list">
                            {pathHints.map((h) => (
                              <li key={h.path} className="hb-evidence-alert-item tone-gold">
                                <code className="hb-file-code">{h.path}</code> · {h.category}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <div className="hb-fine">本次改动未涉及常见配置、CI 或测试路径。</div>
                        )}
                      </div>
                    </div>
                  </section>

                  {/* 4. 员工自述（与 Daemon 客观证据物理分隔，未经核实，纯文本渲染） */}
                  <section className="hb-untrusted-card" data-testid="evidence-self-report">
                    <div className="hb-untrusted-head">
                      <span>Bot 自述（未经核实）</span>
                      <span className="hb-badge tone-gold">不可信文本</span>
                    </div>
                    <div className="hb-untrusted-body">
                      {selfReport ? (
                        <>
                          {selfReport.summary ? (
                            <div>
                              <div className="hb-fine" style={{ marginBottom: 3 }}>
                                总结
                              </div>
                              <div className="hb-pre-text">{selfReport.summary}</div>
                            </div>
                          ) : null}
                          {selfReport.verification_notes ? (
                            <div>
                              <div className="hb-fine" style={{ marginBottom: 3 }}>
                                自述验证说明
                              </div>
                              <div className="hb-pre-text" style={{ fontSize: 12.5 }}>
                                {selfReport.verification_notes}
                              </div>
                            </div>
                          ) : null}
                          {selfReport.changed_files && selfReport.changed_files.length > 0 ? (
                            <div>
                              <div className="hb-fine" style={{ marginBottom: 3 }}>
                                自述改动文件
                              </div>
                              <ul className="hb-untrusted-list">
                                {selfReport.changed_files.map((f, i) => (
                                  <li key={`${i}-${f}`}>
                                    <code className="hb-file-code">{f}</code>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {selfReport.evidence && selfReport.evidence.length > 0 ? (
                            <div>
                              <div className="hb-fine" style={{ marginBottom: 3 }}>
                                自述依据
                              </div>
                              <ul className="hb-untrusted-list">
                                {selfReport.evidence.map((ev, i) => (
                                  <li key={i}>
                                    <span className="hb-pre-text">{ev.claim}</span> —{' '}
                                    <code className="hb-file-code">{ev.source}</code>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {!selfReport.summary &&
                          !selfReport.verification_notes &&
                          (!selfReport.changed_files || selfReport.changed_files.length === 0) &&
                          (!selfReport.evidence || selfReport.evidence.length === 0) ? (
                            <div className="hb-fine">Bot 已返回结果，但未填写文字自述。</div>
                          ) : null}
                        </>
                      ) : (
                        <div className="hb-fine">Bot 尚未提交结构化自述。</div>
                      )}
                    </div>
                  </section>

                  {/* 5. 诚实留白说明（严禁伪造 M2 跨模型复核署名或记录） */}
                  <p className="hb-m2-note">独立异构复核将在后续 M2 启用；当前以上证据均来自本机 Daemon 实测。</p>
                </aside>
              </div>

              {/* 知悉风险二次确认原生 <dialog> 弹窗 */}
              <RiskConsentApproveModal
                open={consentOpen}
                taskTitle={task.title}
                projectName={project?.name ?? plan?.projectId ?? null}
                head={head}
                reasons={riskReasons}
                unsentCommentsCount={draft.comments.length}
                pending={consentPending}
                error={consentError}
                canWrite={canWrite}
                mergeTarget={single && head ? targetBranch : null}
                onClose={() => setConsentOpen(false)}
                onConfirm={() => void submitRiskConsentApprove()}
              />
            </>
          );
        }}
      </Loadable>
    </div>
  );
}
