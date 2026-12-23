/**
 * 提议（公司模型修订 §4、§8）：总控只能“提议”立项 / 招聘，老板在收件箱批准后由 Daemon 执行。
 *
 * - 提议时做一次校验（尽早发现错误，告诉总控），批准时**再校验一次**（期间配置可能已变）；
 * - 批准的执行：写 `.xkeel/*.yaml`（整体校验 + 自动提交）→ 立即重载配置 → 立项时按需建托管工作区并创建计划；
 * - 同一提议只能决定一次（数据库乐观锁 + 进程内串行）。
 */
import { existsSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { runGit } from '@xkeel/core';
import { z } from 'zod';

import { permissionsOf, type ConfigStore } from '../config/company-config.ts';
import { createManagedWorkspace, toYaml, writeCompanyFiles } from '../config/company-repo.ts';
import type { ProposalRow, Store } from '../db/store.ts';
import { NotFoundError } from '../domain/workflow.ts';
import { CommandInvalidError, CommandRejectedError, CoordinatorRequiredError, type Orchestrator } from '../runtime/orchestrator.ts';

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, '只允许小写字母、数字与连字符');

export const ProjectProposalSchema = z
  .object({
    project_id: Id.describe('项目 id；已有项目则只在其中立新计划'),
    name: z.string().trim().min(1).max(100).optional().describe('新项目名称（新建项目时必填）'),
    workspace: z.enum(['managed', 'external']).default('managed').describe('managed：XKeel 新建托管工作区（默认）；external：关联老板已有的 Git 仓库'),
    repo: z.string().refine((p) => path.isAbsolute(p), '必须是绝对路径').optional().describe('external 时必填：已有仓库的绝对路径'),
    verify_cmd: z.string().trim().min(1).max(2000).optional(),
    plan: z
      .object({ title: z.string().trim().min(1).max(200), goal: z.string().trim().min(1).max(20_000) })
      .strict()
      .optional()
      .describe('批准后立即开工的第一个计划'),
  })
  .strict();
export type ProjectProposal = z.infer<typeof ProjectProposalSchema>;

export const HireProposalSchema = z
  .object({
    employee_id: Id,
    name: z.string().trim().min(1).max(100),
    role: Id.describe('role_list 中的岗位 id'),
    adapter: z.string().min(1).max(50).describe('使用的本机工具：claude / agy / codex'),
    model: z.string().trim().min(1).max(100).optional(),
    capability_tags: z.array(z.string().min(1).max(50)).max(20).default([]),
  })
  .strict();
export type HireProposal = z.infer<typeof HireProposalSchema>;

export const DecisionBody = z
  .object({
    decision: z.enum(['approve', 'reject']),
    note: z.string().trim().max(5000).optional(),
    /** 招聘批准时老板可改工具和模型 */
    overrides: z.object({ adapter: z.string().min(1).max(50).optional(), model: z.string().trim().min(1).max(100).optional() }).strict().optional(),
  })
  .strict();
export type Decision = z.infer<typeof DecisionBody>;

const contains = (parent: string, child: string): boolean => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

async function isGitRepo(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  try {
    const r = await runGit(['rev-parse', '--show-toplevel'], { cwd: dir });
    return path.resolve(r.stdout.trim()) === path.resolve(dir);
  } catch {
    return false;
  }
}

export class ProposalDesk {
  private readonly store: Store;
  private readonly config: ConfigStore;
  private readonly orchestrator: Orchestrator;
  private readonly dataDir: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(deps: { store: Store; config: ConfigStore; orchestrator: Orchestrator; dataDir: string }) {
    this.dataDir = deps.dataDir;
    this.store = deps.store;
    this.config = deps.config;
    this.orchestrator = deps.orchestrator;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private checkProject(p: ProjectProposal): void {
    const snap = this.config.snapshot;
    const existing = snap.projects.get(p.project_id);
    if (existing) {
      if (!p.plan) throw new CommandInvalidError(`项目「${p.project_id}」已存在：要在其中立新计划请填写 plan`);
      if (!existing.manager) throw new CoordinatorRequiredError();
      return;
    }
    if (!p.name) throw new CommandInvalidError('新建项目必须填写 name');
    if (p.workspace === 'external' && !p.repo) throw new CommandInvalidError('external 工作区必须填写 repo（已有仓库的绝对路径）');
    if (p.workspace === 'managed' && p.repo) throw new CommandInvalidError('managed 工作区由 XKeel 创建，不要填写 repo');
    if (p.repo && (contains(p.repo, this.dataDir) || contains(p.repo, this.config.companyDir) || contains(this.config.companyDir, p.repo))) {
      throw new CommandInvalidError(`${p.repo} 包含 XKeel 运行态目录或工作区目录，不能作为项目仓库`);
    }
    if (p.workspace === 'managed' && existsSync(path.join(this.config.companyDir, 'workspaces', p.project_id))) {
      throw new CommandInvalidError(`托管工作区 workspaces/${p.project_id} 已存在`);
    }
    if (!snap.company.chief) throw new CoordinatorRequiredError();
  }

  private checkHire(h: HireProposal): void {
    const snap = this.config.snapshot;
    if (snap.employees.has(h.employee_id)) throw new CommandInvalidError(`Bot id「${h.employee_id}」已被占用`);
    if (snap.roles.size && !snap.roles.has(h.role)) throw new CommandInvalidError(`岗位「${h.role}」不存在，可用岗位：${[...snap.roles.keys()].join('、')}`);
    if (snap.roles.get(h.role)?.permissions.includes('boss_chat')) throw new CommandInvalidError('一个工作区只能有一个协调 Agent，不能再添加');
  }

  /** 总控（经公司 MCP）提交提议：校验权限与内容，登记到收件箱 */
  propose(by: string, kind: 'project' | 'hire', payload: unknown, reason: string): Promise<ProposalRow> {
    return this.serial(async () => {
      const perms = permissionsOf(this.config.snapshot, by);
      if (!perms.has(kind === 'project' ? 'propose_project' : 'propose_hire')) throw new CommandRejectedError(`Bot「${by}」没有${kind === 'project' ? '立项' : '添加 Bot'}提议权限`);
      let clean: unknown;
      if (kind === 'project') {
        const p = ProjectProposalSchema.parse(payload);
        this.checkProject(p);
        if (p.workspace === 'external' && p.repo && !(await isGitRepo(p.repo))) throw new CommandInvalidError(`${p.repo} 不是 Git 仓库的根目录`);
        clean = p;
      } else {
        const h = HireProposalSchema.parse(payload);
        this.checkHire(h);
        clean = h;
      }
      const row = this.store.insertProposal({ id: randomUUID(), kind, payload: clean, reason, proposedBy: by });
      this.store.appendEvent({ entityType: 'system', entityId: row.id, type: 'proposal.created', payload: { kind } });
      return row;
    });
  }

  /** 老板决定：批准即执行（失败则提议保持待处理并返回原因），拒绝只记录 */
  decide(id: string, d: Decision): Promise<ProposalRow> {
    return this.serial(async () => {
      const row = this.store.getProposal(id);
      if (!row) throw new NotFoundError('Proposal', id);
      if (row.status !== 'pending') throw new CommandRejectedError(`提议已${row.status === 'approved' ? '批准' : '拒绝'}`);
      if (d.decision === 'reject') {
        const r = this.store.decideProposal(id, 'rejected', d.note ?? null, undefined);
        this.store.appendEvent({ entityType: 'system', entityId: id, type: 'proposal.decided', payload: { status: 'rejected' } });
        return r;
      }
      const result = await this.config.exclusive(() => (row.kind === 'hire' ? this.applyHire(row, d) : this.applyProject(row)));
      const r = this.store.decideProposal(id, 'approved', d.note ?? null, result);
      this.store.appendEvent({ entityType: 'system', entityId: id, type: 'proposal.decided', payload: { status: 'approved', result } });
      return r;
    });
  }

  private async applyHire(row: ProposalRow, d: Decision): Promise<unknown> {
    const h = HireProposalSchema.parse(row.payload);
    this.checkHire(h);
    const adapter = d.overrides?.adapter ?? h.adapter;
    const model = d.overrides?.model ?? h.model;
    const yaml = toYaml({ id: h.employee_id, name: h.name, role: h.role, adapter, ...(model ? { model } : {}), capability_tags: h.capability_tags });
    await this.write({ [`.xkeel/employees/${h.employee_id}.yaml`]: yaml }, `添加 Bot「${h.name}」（${h.role}，批准提议 ${row.id.slice(0, 8)}）`);
    return { employeeId: h.employee_id, adapter, ...(model ? { model } : {}), adapterAvailable: this.orchestrator.usableAdapter(adapter) !== null };
  }

  private async applyProject(row: ProposalRow): Promise<unknown> {
    const p = ProjectProposalSchema.parse(row.payload);
    this.checkProject(p);
    let created: string | null = null;
    if (!this.config.snapshot.projects.has(p.project_id)) {
      let repo: string;
      if (p.workspace === 'managed') {
        repo = await createManagedWorkspace(this.config.companyDir, p.project_id, p.name as string, p.plan?.goal ?? '');
        created = repo;
      } else {
        repo = p.repo as string;
        if (!(await isGitRepo(repo))) throw new CommandInvalidError(`${repo} 不是 Git 仓库的根目录`);
      }
      const yaml = toYaml({ id: p.project_id, name: p.name, repo, kind: p.workspace, ...(p.verify_cmd ? { verify_cmd: p.verify_cmd } : {}) });
      try {
        await this.write({ [`.xkeel/projects/${p.project_id}.yaml`]: yaml }, `立项「${p.name}」（批准提议 ${row.id.slice(0, 8)}）`);
      } catch (e) {
        if (created) rmSync(created, { recursive: true, force: true });
        throw e;
      }
    }
    if (!p.plan) return { projectId: p.project_id, workspace: created };
    // 老板已在控制台通过 HttpOnly Cookie 批准提议，归属本地受信输入（AC-4.3）
    const plan = await this.orchestrator.createPlan({ projectId: p.project_id, title: p.plan.title, goal: p.plan.goal, inputTrust: 'trusted_local' });
    await this.orchestrator.bossPlanEvent(plan.id, 'BOSS_REQUEST');
    return { projectId: p.project_id, workspace: created, planId: plan.id };
  }

  private async write(files: Record<string, string>, message: string): Promise<void> {
    try {
      await writeCompanyFiles(this.config.companyDir, files, message);
    } catch (e) {
      throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
    }
    // 立即生效（不等文件监听的去抖）
    if (!this.config.reload()) throw new CommandInvalidError('配置写入后重载失败，请检查 .xkeel/');
  }
}
