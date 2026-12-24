/**
 * Bot 与主控 Bot 的配置写入：自动创建首个 Bot、分配 id、启用 / 停用主控 Bot。
 * 主控 Bot 就是 `company.chief` 指向的 Bot，可有可无；没有它时只是不能新建需要拆解的计划。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { load } from 'js-yaml';

import { pickFirstBot } from '../adapters/tool-catalog.ts';
import { companyToYamlObject, type CompanySnapshot, type ConfigStore } from '../config/company-config.ts';
import { botYaml, toYaml, writeCompanyFiles } from '../config/company-repo.ts';
import { ASSISTANT_ROLE, ROLE_TEMPLATES } from '../config/templates.ts';
import { CommandInvalidError, CommandRejectedError } from '../runtime/orchestrator.ts';

const COORDINATOR_ROLE = ROLE_TEMPLATES.find((r) => r.id === 'chief') as (typeof ROLE_TEMPLATES)[number];
const ID_MAX = 63;

/** 按工具名分配 Bot id（claude、claude-2 …），已归档的 id 也算占用 */
export function allocateBotId(adapter: string, existing: ReadonlyMap<string, unknown>): string {
  const slug = adapter.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = (slug || 'bot').slice(0, ID_MAX - 6).replace(/-+$/, '');
  if (!existing.has(base)) return base;
  for (let i = 2; ; i++) if (!existing.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** 工作区缺少某个内置岗位时需要一并写入的文件；老式配置（没有 roles/）不校验岗位，不能擅自补 */
function missingRole(snap: CompanySnapshot, role: { readonly id: string }): Record<string, string> {
  return snap.roles.size && !snap.roles.has(role.id) ? { [`.xkeel/roles/${role.id}.yaml`]: toYaml(role) } : {};
}

export const assistantRoleFiles = (snap: CompanySnapshot): Record<string, string> => missingRole(snap, ASSISTANT_ROLE);

function apply(config: ConfigStore): void {
  if (!config.reload()) throw new CommandInvalidError('配置写入后重载失败，请检查 .xkeel/');
}

async function write(config: ConfigStore, files: Record<string, string>, message: string, dataDir: string | undefined): Promise<void> {
  try {
    await writeCompanyFiles(config.companyDir, files, message, dataDir ? { dataDir } : undefined);
  } catch (e) {
    throw new CommandInvalidError(e instanceof Error ? e.message : String(e));
  }
  apply(config);
}

/** 从未有过任何 Bot（含已归档）时自动建一个；用户归档全部 Bot 后不会再冒出来。返回新 Bot 的 id */
export function ensureFirstBot(config: ConfigStore, availableKeys: readonly string[], dataDir?: string): Promise<string | null> {
  return config.exclusive(async () => {
    const dir = path.join(config.companyDir, '.xkeel', 'employees');
    if (existsSync(dir) && readdirSync(dir).some((f) => !f.startsWith('.'))) return null;
    const bot = pickFirstBot(availableKeys);
    if (!bot) return null;
    const snap = config.snapshot;
    const id = allocateBotId(bot.adapter, snap.employees);
    const files = { ...assistantRoleFiles(snap), [`.xkeel/employees/${id}.yaml`]: botYaml({ id, name: bot.name, role: ASSISTANT_ROLE.id, adapter: bot.adapter }) };
    await write(config, files, `自动创建 Bot「${bot.name}」`, dataDir);
    return id;
  });
}

/** 启用主控 Bot（须在 config.exclusive 内调用）：曾经停用过的会恢复原 Bot，对话记录随之保留 */
export async function enableCoordinator(config: ConfigStore, input: { adapter: string; name?: string | undefined; model?: string | undefined }, dataDir?: string): Promise<string> {
  const snap = config.snapshot;
  if (snap.company.chief) throw new CommandRejectedError('主控 Bot 已经启用');
  const role = [...snap.roles.values()].find((r) => r.permissions.includes('boss_chat')) ?? COORDINATOR_ROLE;
  const clash = snap.roles.get(role.id);
  if (clash && !clash.permissions.includes('boss_chat')) {
    throw new CommandInvalidError(`岗位「${role.id}」已被改作他用（缺少 boss_chat 权限），请先在 .xkeel/roles/${role.id}.yaml 中恢复`);
  }
  const previous = [...snap.employees.values()].filter((e) => e.archived && e.role === role.id);
  const old = previous.find((e) => e.id === 'chief') ?? previous[0];
  const sameTool = old?.adapter === input.adapter;
  const model = input.model ?? (sameTool ? old?.model : undefined);
  const effort = sameTool ? old?.effort : undefined;
  const id = old?.id ?? (snap.employees.has('chief') ? allocateBotId('coordinator', snap.employees) : 'chief');
  // 没改过名的旧默认名跟着换成现在的叫法
  const oldName = old?.name === '协调 Agent' ? undefined : old?.name;
  const name = input.name ?? oldName ?? '主控 Bot';
  await write(
    config,
    {
      ...missingRole(snap, role),
      [`.xkeel/employees/${id}.yaml`]: toYaml({
        id,
        name,
        role: role.id,
        adapter: input.adapter,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        capability_tags: old?.capability_tags ?? [],
      }),
      '.xkeel/company.yaml': toYaml({ ...companyToYamlObject(snap.company), chief: id }),
    },
    `启用主控 Bot「${name}」`,
    dataDir,
  );
  return id;
}

/** 停用主控 Bot（须在 config.exclusive 内、确认没有未结束的工作后调用）：归档 Bot 并清掉所有指向它的引用 */
export async function disableCoordinator(config: ConfigStore, dataDir?: string): Promise<string> {
  const snap = config.snapshot;
  const chief = snap.company.chief ? snap.employees.get(snap.company.chief) : undefined;
  if (!chief) throw new CommandRejectedError('主控 Bot 没有启用');
  const { chief: _chief, ...company } = companyToYamlObject(snap.company);
  const files: Record<string, string> = {
    '.xkeel/company.yaml': toYaml(company),
    [`.xkeel/employees/${chief.id}.yaml`]: toYaml({ ...chief, archived: true }),
  };
  const dir = path.join(config.companyDir, '.xkeel', 'projects');
  for (const f of existsSync(dir) ? readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)) : []) {
    const doc = load(readFileSync(path.join(dir, f), 'utf8')) as Record<string, unknown> | null;
    if (doc?.manager !== chief.id) continue;
    const { manager: _removed, ...rest } = doc;
    files[`.xkeel/projects/${f}`] = toYaml(rest);
  }
  await write(config, files, `停用主控 Bot「${chief.name}」`, dataDir);
  return chief.id;
}
