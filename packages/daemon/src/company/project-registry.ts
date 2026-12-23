/**
 * 本机 Git 仓库登记为项目：路径校验、复用已登记的仓库、分配 id 与目标分支，以及默认的个人工作区。
 * 写配置的函数都不自己排队，由调用方放进 `ConfigStore.exclusive`。
 */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { AGENT_CREDENTIAL_PATHS, isFilesystemRoot, PROTECTED_HOME_DIRS, stripWindowsVerbatimPrefix } from '@xkeel/core';

import { canonicalizeSecurityPath, foldPathCase, isSecurityPathInside, type CompanySnapshot, type ConfigStore, type ProjectConfig } from '../config/company-config.ts';
import { createManagedWorkspace, toYaml, writeCompanyFiles } from '../config/company-repo.ts';
import type { Store } from '../db/store.ts';
import { runSafeGit } from '../runtime/git-ops.ts';
import { CommandInvalidError } from '../runtime/orchestrator.ts';

const PERSONAL_PROJECT_KV = 'personal_project_id';
export const PERSONAL_PROJECT_NAME = '个人工作区';

export interface RegistryDirs {
  readonly companyDir: string;
  readonly dataDir?: string | undefined;
}

const overlap = (a: string, b: string): boolean => isSecurityPathInside(a, b) || isSecurityPathInside(b, a);

function assertSafeRepoPath(candidate: string, dirs: RegistryDirs): void {
  const home = canonicalizeSecurityPath(homedir());
  const norm = canonicalizeSecurityPath(candidate);
  if (isFilesystemRoot(candidate) || isFilesystemRoot(norm) || foldPathCase(norm) === foldPathCase(home)) {
    throw new CommandInvalidError(`项目仓库不能指向根目录或用户主目录：${candidate}`);
  }
  if (overlap(norm, canonicalizeSecurityPath(dirs.companyDir))) {
    throw new CommandInvalidError(`项目仓库 ${candidate} 与工作区目录 ${dirs.companyDir} 不能互相包含`);
  }
  const dataDir = dirs.dataDir ?? process.env.XKEEL_DATA_DIR?.trim() ?? path.join(homedir(), '.xkeel');
  if (overlap(norm, canonicalizeSecurityPath(dataDir))) {
    throw new CommandInvalidError(`项目仓库 ${candidate} 与 Daemon 运行态目录不能互相包含`);
  }
  for (const dir of PROTECTED_HOME_DIRS) {
    if (overlap(norm, canonicalizeSecurityPath(path.join(home, dir)))) throw new CommandInvalidError(`项目仓库不得与受保护目录 ~/${dir} 重叠`);
  }
  for (const cred of AGENT_CREDENTIAL_PATHS) {
    if (overlap(norm, canonicalizeSecurityPath(path.join(home, cred)))) throw new CommandInvalidError(`项目仓库不得与 Agent 凭据路径 ~/${cred} 重叠`);
  }
}

/** 校验用户给的路径并返回仓库根目录的真实路径；给的是仓库里的子目录时取仓库根 */
export async function resolveProjectRepo(repo: string, dirs: RegistryDirs): Promise<string> {
  if (/[\x00-\x1f\x7f]/.test(repo)) throw new CommandInvalidError('repo 路径不能包含控制字符');
  if (!path.isAbsolute(repo)) throw new CommandInvalidError('repo 必须是绝对路径');
  if (repo.split(/[\\/]/).includes('..')) throw new CommandInvalidError('repo 路径不允许包含 .. 穿越段');
  if (!existsSync(repo)) throw new CommandInvalidError(`项目仓库路径不存在：${repo}`);
  assertSafeRepoPath(repo, dirs);
  let root: string;
  try {
    const top = await runSafeGit(['rev-parse', '--show-toplevel'], { cwd: repo });
    root = stripWindowsVerbatimPrefix(realpathSync.native(path.resolve(top.stdout.trim())));
  } catch {
    throw new CommandInvalidError(`路径不是有效的 Git 仓库：${repo}`);
  }
  assertSafeRepoPath(root, dirs);
  return root;
}

export function findProjectByRepo(snap: CompanySnapshot, repoRoot: string): ProjectConfig | undefined {
  const target = foldPathCase(canonicalizeSecurityPath(repoRoot));
  return [...snap.projects.values()].find((p) => {
    try {
      return foldPathCase(canonicalizeSecurityPath(p.repo)) === target;
    } catch {
      return path.resolve(p.repo) === repoRoot;
    }
  });
}

export function isSafeBranchName(branch: string): boolean {
  if (!branch || branch.length > 200) return false;
  if (/[\x00-\x20\x7f~^:?*[\]\\]/.test(branch)) return false;
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.') || branch.endsWith('.lock')) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;
  return true;
}

export async function detectDefaultBranch(repoRoot: string): Promise<string> {
  try {
    const r = await runSafeGit(['symbolic-ref', '--short', 'HEAD'], { cwd: repoRoot });
    const branch = r.stdout.trim();
    if (branch && isSafeBranchName(branch)) return branch;
  } catch {
    // detached HEAD
  }
  for (const candidate of ['main', 'master']) {
    try {
      await runSafeGit(['rev-parse', '--verify', `refs/heads/${candidate}`], { cwd: repoRoot });
      return candidate;
    } catch {
      // 尝试下一个默认分支
    }
  }
  return 'main';
}

export function slugifyId(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned) return fallback;
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `${fallback}-${cleaned}`.slice(0, 48);
}

export function allocateProjectId(repoRoot: string, existing: ReadonlyMap<string, unknown>): string {
  const base = slugifyId(path.basename(repoRoot), 'repo');
  if (!existing.has(base)) return base;
  const suffix = createHash('sha256').update(repoRoot).digest('hex').slice(0, 6);
  const hashed = `${base}-${suffix}`.slice(0, 62);
  if (!existing.has(hashed)) return hashed;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${suffix}-${i}`.slice(0, 62);
    if (!existing.has(candidate)) return candidate;
  }
  return `repo-${suffix}`;
}

async function writeProject(config: ConfigStore, yaml: { readonly id: string } & Record<string, unknown>, message: string, dataDir: string | undefined): Promise<ProjectConfig> {
  try {
    await writeCompanyFiles(config.companyDir, { [`.xkeel/projects/${yaml.id}.yaml`]: toYaml(yaml) }, message, dataDir ? { dataDir } : undefined);
  } catch (e) {
    throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
  }
  const project = config.reload() ? config.snapshot.projects.get(yaml.id) : undefined;
  if (!project) throw new CommandInvalidError(`项目写入后配置重载失败，请检查 .xkeel/projects/${yaml.id}.yaml`);
  return project;
}

/** 选中一个本机仓库：登记过就复用，否则自动补齐名称、id 与目标分支 */
export async function registerRepo(config: ConfigStore, repo: string, dataDir?: string): Promise<{ project: ProjectConfig; created: boolean }> {
  const root = await resolveProjectRepo(repo, { companyDir: config.companyDir, dataDir });
  const found = findProjectByRepo(config.snapshot, root);
  if (found) return { project: found, created: false };
  try {
    await runSafeGit(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root });
  } catch {
    throw new CommandInvalidError(`仓库还没有任何提交，请先提交一次再选择：${root}`);
  }
  const id = allocateProjectId(root, config.snapshot.projects);
  const name = path.basename(root) || id;
  const project = await writeProject(config, { id, name, repo: root, targetBranch: await detectDefaultBranch(root), kind: 'external' }, `登记仓库「${name}」`, dataDir);
  return { project, created: true };
}

/** 已经建好的个人工作区；没用过时为 null */
export function personalProject(config: ConfigStore, store: Store): ProjectConfig | null {
  const id = store.getKv(PERSONAL_PROJECT_KV);
  const project = id ? config.snapshot.projects.get(id) : undefined;
  return project?.kind === 'managed' ? project : null;
}

export async function ensurePersonalProject(config: ConfigStore, store: Store, dataDir?: string): Promise<ProjectConfig> {
  const existing = personalProject(config, store);
  if (existing) return existing;
  const taken = (id: string): boolean => config.snapshot.projects.has(id) || existsSync(path.join(config.companyDir, 'workspaces', id));
  let id = 'personal';
  for (let i = 2; taken(id); i++) id = `personal-${i}`;
  const repo = await createManagedWorkspace(config.companyDir, id, PERSONAL_PROJECT_NAME, '没有选择仓库时，Bot 在这里完成任务。');
  try {
    const project = await writeProject(config, { id, name: PERSONAL_PROJECT_NAME, repo, targetBranch: 'main', kind: 'managed' }, `创建${PERSONAL_PROJECT_NAME}`, dataDir);
    store.setKv(PERSONAL_PROJECT_KV, id);
    return project;
  } catch (e) {
    rmSync(repo, { recursive: true, force: true });
    throw e;
  }
}
