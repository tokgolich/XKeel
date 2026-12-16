/**
 * 公司目录的写操作（公司模型修订 §3、§6）：建公司、写配置、托管工作区、自动提交。
 *
 * 公司目录本身是一个 Git 仓库：每次由 Daemon 写配置（招聘、立项、知识沉淀）都提交一次，留下审计记录。
 * 写入前先用 Zod 校验整套配置（写入临时副本后整体加载），校验失败不落盘。
 * 所有 Git 操作经 @xkeel/core 的 runGit（禁用仓库钩子、清洗环境变量）。
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runGit } from '@xkeel/core';
import { dump } from 'js-yaml';

import { DAEMON_IDENTITY } from '../runtime/git-ops.ts';
import { loadCompanyConfig, type CompanySnapshot, type LoadCompanyConfigOptions } from './company-config.ts';
import { charterTemplate, ROLE_TEMPLATES } from './templates.ts';

export const toYaml = (o: unknown): string => dump(o, { lineWidth: 120, noRefs: true });

async function commitAll(dir: string, message: string): Promise<boolean> {
  await runGit(['add', '-A'], { cwd: dir });
  const status = await runGit(['status', '--porcelain'], { cwd: dir });
  if (!status.stdout.trim()) return false;
  await runGit(['commit', '-q', '-m', message], { cwd: dir, extraEnv: DAEMON_IDENTITY });
  return true;
}

export interface CreateCompanyInput {
  readonly dir: string;
  readonly name: string;
  readonly mission: string;
  readonly chief: { readonly name: string; readonly adapter: string; readonly model?: string };
}

/** 首次启动向导：建公司目录、预置岗位与章程、任命总控、git init + 首次提交 */
export async function createCompany(input: CreateCompanyInput): Promise<CompanySnapshot> {
  const dir = path.resolve(input.dir);
  const cfg = path.join(dir, '.xkeel');
  if (existsSync(path.join(cfg, 'company.yaml'))) throw new Error(`${dir} 已经是一家公司（存在 .xkeel/company.yaml）`);
  if (existsSync(dir) && readdirSync(dir).filter((f) => f !== '.DS_Store').length) throw new Error(`${dir} 不是空目录`);

  mkdirSync(path.join(cfg, 'roles'), { recursive: true });
  mkdirSync(path.join(cfg, 'employees'), { recursive: true });
  mkdirSync(path.join(cfg, 'projects'), { recursive: true });
  mkdirSync(path.join(dir, 'knowledge'), { recursive: true });
  mkdirSync(path.join(dir, 'workspaces'), { recursive: true });

  writeFileSync(path.join(cfg, 'company.yaml'), toYaml({ name: input.name, mission: input.mission, chief: 'chief', autonomy: { approvePlans: false } }));
  writeFileSync(path.join(cfg, 'charter.md'), charterTemplate(input.name, input.mission));
  for (const r of ROLE_TEMPLATES) writeFileSync(path.join(cfg, 'roles', `${r.id}.yaml`), toYaml(r));
  writeFileSync(
    path.join(cfg, 'employees', 'chief.yaml'),
    toYaml({ id: 'chief', name: input.chief.name, role: 'chief', adapter: input.chief.adapter, ...(input.chief.model ? { model: input.chief.model } : {}) }),
  );
  writeFileSync(path.join(cfg, 'projects', '.gitkeep'), '');
  writeFileSync(path.join(dir, 'knowledge', 'README.md'), '# 公司知识库\n\n老板回答过的问题会自动沉淀到这里，员工和总控遇到同类问题时先查这里。只有老板可以修改。\n');
  writeFileSync(path.join(dir, '.gitignore'), '# 托管工作区各自是独立的 Git 仓库\nworkspaces/\n.DS_Store\n');

  const snap = loadCompanyConfig(dir);
  await runGit(['init', '-q', '-b', 'main'], { cwd: dir });
  await commitAll(dir, `创建公司「${input.name}」`);
  return snap;
}

/**
 * 写入（或删除）配置文件并提交：先在临时副本上整体校验，通过后才落盘。
 * files 的键为相对公司目录的路径，值为 null 表示删除。
 */
export async function writeCompanyFiles(
  companyDir: string,
  files: Readonly<Record<string, string | null>>,
  message: string,
  opts?: Pick<LoadCompanyConfigOptions, 'dataDir' | 'homeDir'>,
): Promise<CompanySnapshot> {
  const dir = path.resolve(companyDir);
  for (const rel of Object.keys(files)) {
    if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error(`非法路径：${rel}`);
  }
  const loadOpts: LoadCompanyConfigOptions = {
    realCompanyDir: dir,
    ...(opts?.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    ...(opts?.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  };
  // 临时副本校验（只复制 .xkeel，传入真实 companyDir 与 dataDir 防止漏拦指向真实 .xkeel 的路径）
  const scratch = mkdtempSync(path.join(tmpdir(), 'xkeel-cfgcheck-'));
  try {
    cpSync(path.join(dir, '.xkeel'), path.join(scratch, '.xkeel'), { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      if (!rel.startsWith('.xkeel/')) continue;
      const target = path.join(scratch, rel);
      if (content === null) rmSync(target, { force: true });
      else {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
    }
    loadCompanyConfig(scratch, loadOpts);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    if (content === null) rmSync(target, { force: true });
    else {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }
  if (existsSync(path.join(dir, '.git'))) await commitAll(dir, message);
  return loadCompanyConfig(dir, loadOpts);
}

/** 托管工作区：<公司目录>/workspaces/<id>，git init + README 首次提交 */
export async function createManagedWorkspace(companyDir: string, id: string, title: string, description: string): Promise<string> {
  const ws = path.join(path.resolve(companyDir), 'workspaces', id);
  if (existsSync(ws)) throw new Error(`工作区 ${id} 已存在`);
  mkdirSync(ws, { recursive: true });
  writeFileSync(path.join(ws, 'README.md'), `# ${title}\n\n${description}\n`);
  await runGit(['init', '-q', '-b', 'main'], { cwd: ws });
  await commitAll(ws, `创建工作区「${title}」`);
  return ws;
}
