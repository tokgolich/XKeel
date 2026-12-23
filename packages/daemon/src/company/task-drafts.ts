/**
 * 任务卡：Bot 在只读对话里起草，用户看过、改过并点「开始」后才建任务。
 * 起草只写草稿表；开始时在建计划和任务的同一个事务里标记草稿，所以重复点击或中途崩溃都不会多出任务。
 */
import { randomUUID } from 'node:crypto';

import { stricterMode, type ExecutionMode } from '@xkeel/core';
import { z } from 'zod';

import type { ConfigStore, ProjectConfig } from '../config/company-config.ts';
import type { PlanRow, Store, TaskDraftRow, TaskRow } from '../db/store.ts';
import { NotFoundError } from '../domain/workflow.ts';
import { CommandInvalidError, CommandRejectedError, DOMESTIC_ACP_KEYS, type Orchestrator } from '../runtime/orchestrator.ts';
import { evaluateUnsandboxedGrant } from '../runtime/trust-grants.ts';
import type { BotChatDesk, EmployeeChatGrant } from './bot-chat.ts';
import { ensurePersonalProject, PERSONAL_PROJECT_NAME, personalProject } from './project-registry.ts';

/** 看不见、或会让显示顺序与实际内容不一致的字符（控制、零宽、双向控制、标签与变体选择符、行段分隔、空白填充符） */
const HIDDEN_CHARS = /[\p{Cf}\p{Cs}\u2028\u2029\u115F\u1160\u3164\uFFA0\u{E0100}-\u{E01EF}]|(?![\n\t])\p{Cc}/u;
const HIDDEN_MESSAGE = '含有看不见的控制字符，请去掉后重试';

const visible = (s: string): boolean => !HIDDEN_CHARS.test(s);
export const DraftTitle = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((s) => visible(s) && !/[\n\t]/.test(s), `标题${HIDDEN_MESSAGE}`);
export const DraftBrief = z
  .string()
  .transform((s) => s.replaceAll('\r\n', '\n').trim())
  .pipe(z.string().min(1).max(8000).refine(visible, `说明${HIDDEN_MESSAGE}`));

const Mode = z.enum(['guarded', 'auto_in_sandbox', 'unsandboxed']);
export const StartDraftBody = z
  .object({
    revision: z.number().int().min(1),
    title: DraftTitle,
    brief: DraftBrief,
    employeeId: z.string().min(1).max(100),
    /** null 表示在个人工作区执行 */
    projectId: z.string().min(1).max(100).nullable(),
    requestedMode: Mode,
    /** 用户点击时看到的仓库与项目模式；与当前不符就不执行 */
    expected: z.object({ repo: z.string().nullable(), projectMode: Mode }).strict(),
  })
  .strict();
export type StartDraftInput = z.infer<typeof StartDraftBody>;

/** 点击「开始」时，任务卡上的内容已经不是最新 */
export class DraftStaleError extends Error {}

export interface DraftDeps {
  readonly store: Store;
  readonly config: ConfigStore;
  readonly orchestrator: Orchestrator;
  readonly chief: BotChatDesk;
  readonly dataDir?: string | undefined;
}

export interface TaskDraftView {
  readonly id: string;
  readonly threadId: string;
  readonly messageId: number | null;
  readonly status: 'ready' | 'started' | 'dismissed';
  readonly revision: number;
  readonly title: string;
  readonly brief: string;
  /** 执行的 Bot */
  readonly employee: { readonly id: string; readonly name: string } | null;
  /** null 表示个人工作区（可能还没有创建） */
  readonly projectId: string | null;
  readonly projectName: string;
  /** 已经创建的个人工作区；与 projectId 为 null 是同一个地方 */
  readonly personalProjectId: string | null;
  readonly repo: string | null;
  readonly projectMode: ExecutionMode;
  readonly defaultMode: ExecutionMode;
  /** 这个项目和 Bot 允许选择的模式，从严到宽 */
  readonly modes: readonly ExecutionMode[];
  readonly task: { readonly id: string; readonly planId: string; readonly state: string; readonly requestedMode: ExecutionMode | null } | null;
}

/** 起草：只写草稿表。返回给 Bot 的话说明任务会在哪里执行 */
export function proposeTaskDraft(store: Store, config: ConfigStore, grant: EmployeeChatGrant, input: { title: string; brief: string }): string {
  const { title, brief } = z.object({ title: DraftTitle, brief: DraftBrief }).parse(input);
  store.putPendingTaskDraft({ id: randomUUID(), threadId: grant.threadId, employeeId: grant.employeeId, turnId: grant.turnId, projectId: grant.projectId, title, brief });
  const where = (grant.projectId ? config.snapshot.projects.get(grant.projectId)?.name : undefined) ?? PERSONAL_PROJECT_NAME;
  return `任务卡已起草，将显示在你这条回复下方，执行位置是「${where}」。任务还没有开始，用户点「开始」后才会执行。`;
}

/** 项目当前实际允许的模式：无沙箱授权有效时为无沙箱，否则为项目设置 */
async function currentProjectMode(store: Store, project: ProjectConfig): Promise<ExecutionMode> {
  const grant = store.getProjectTrustGrant(project.id);
  return grant && (await evaluateUnsandboxedGrant(grant, project.repo)).valid ? 'unsandboxed' : project.executionMode;
}

/** 用户在卡上改选的执行位置；不传则用草稿自己的 */
export interface DraftChoice {
  readonly projectId: string | null;
  readonly employeeId: string;
}

const MODES: readonly ExecutionMode[] = ['guarded', 'auto_in_sandbox', 'unsandboxed'];
const allowedModes = (projectMode: ExecutionMode, adapter: string | undefined): ExecutionMode[] =>
  MODES.filter((m) => m === 'guarded' || (stricterMode(projectMode, m) === m && !DOMESTIC_ACP_KEYS.has(adapter ?? '')));

export async function taskDraftView(deps: Pick<DraftDeps, 'store' | 'config'>, d: TaskDraftRow, choice?: DraftChoice): Promise<TaskDraftView> {
  const snap = deps.config.snapshot;
  const task = d.taskId ? deps.store.getTask(d.taskId) : null;
  const emp = snap.employees.get(task?.employeeId ?? choice?.employeeId ?? d.employeeId);
  const projectId = task || !choice ? d.projectId : choice.projectId;
  const chosen = projectId ? snap.projects.get(projectId) : undefined;
  const personal = personalProject(deps.config, deps.store);
  const project = chosen ?? personal;
  const projectMode = project ? await currentProjectMode(deps.store, project) : 'guarded';
  const modes = allowedModes(projectMode, emp?.adapter);
  return {
    id: d.id,
    threadId: d.threadId,
    messageId: d.messageId,
    status: d.status === 'pending' ? 'ready' : d.status,
    revision: d.revision,
    title: d.title,
    brief: d.brief,
    employee: emp && !emp.archived ? { id: emp.id, name: emp.name } : null,
    projectId: chosen?.id ?? null,
    projectName: chosen?.name ?? PERSONAL_PROJECT_NAME,
    personalProjectId: personal?.id ?? null,
    repo: chosen?.repo ?? null,
    projectMode,
    defaultMode: projectMode !== 'unsandboxed' && modes.includes(projectMode) ? projectMode : 'guarded',
    modes,
    task: task ? { id: task.id, planId: task.planId, state: task.state, requestedMode: task.requestedMode } : null,
  };
}

export const threadTaskDrafts = (deps: Pick<DraftDeps, 'store' | 'config'>, threadId: string): Promise<TaskDraftView[]> =>
  Promise.all(deps.store.listThreadTaskDrafts(threadId).map((d) => taskDraftView(deps, d)));

export function visibleDraft(store: Store, id: string): TaskDraftRow {
  const d = store.getTaskDraft(id);
  if (!d || d.status === 'pending') throw new NotFoundError('TaskDraft', id);
  return d;
}

export async function startTaskDraft(deps: DraftDeps, id: string, input: StartDraftInput): Promise<{ plan: PlanRow; task: TaskRow; created: boolean }> {
  const { store, config, orchestrator, chief } = deps;
  visibleDraft(store, id);
  // 与改配置的操作排队：核对之后、建任务之前，项目和 Bot 不会被别的请求改掉
  return config.exclusive(async () => {
    const draft = visibleDraft(store, id);
    const plan = draft.planId ? store.getPlan(draft.planId) : null;
    const task = draft.taskId ? store.getTask(draft.taskId) : null;
    if (plan && task) return { plan, task, created: false };
    if (draft.status !== 'ready') throw new CommandRejectedError('这张任务卡已经忽略，不能再开始');
    if (draft.revision !== input.revision) throw new DraftStaleError('任务卡内容有更新，请确认后再开始');

    const emp = chief.employee(input.employeeId);
    if (!emp) throw new DraftStaleError('选中的 Bot 已不可用，请重新选择');
    const chosen = input.projectId ? config.snapshot.projects.get(input.projectId) : personalProject(config, store);
    if (input.projectId && !chosen) throw new DraftStaleError('选中的项目已不存在，请重新选择');
    const projectMode = chosen ? await currentProjectMode(store, chosen) : 'guarded';
    if ((input.projectId ? chosen?.repo : null) !== input.expected.repo || projectMode !== input.expected.projectMode) {
      throw new DraftStaleError('项目的仓库或执行模式有变化，请确认后再开始');
    }
    if (!allowedModes(projectMode, emp.adapter).includes(input.requestedMode)) throw new CommandInvalidError('选择的执行模式超出了这个项目或 Bot 允许的范围');
    if (!orchestrator.usableAdapter(emp.adapter)) throw new CommandRejectedError(`「${emp.name}」使用的工具当前不可用，请检查安装和登录状态`);

    const target = chosen ?? (await ensurePersonalProject(config, store, deps.dataDir));
    const result = await orchestrator.directDispatch({
      projectId: target.id,
      title: input.title,
      brief: input.brief,
      employeeId: emp.id,
      requestedMode: input.requestedMode,
      inputTrust: 'trusted_local',
      onCreated: ({ planId, taskId }) => {
        if (config.snapshot.projects.get(target.id)?.repo !== target.repo) throw new DraftStaleError('项目的仓库有变化，请确认后再开始');
        if (!store.startTaskDraft(id, input.revision, { title: input.title, brief: input.brief, projectId: target.id, planId, taskId })) {
          throw new DraftStaleError('任务卡内容有更新，请确认后再开始');
        }
      },
    });
    // 对话原本没有项目时关联过去，后续追问能看到产出
    const thread = store.getThread(draft.threadId);
    if (thread && !thread.projectId) chief.patchThread(thread.id, { projectId: target.id });
    return { ...result, created: true };
  });
}
