/**
 * 员工人设与工作记忆（docs/20261203-员工人设与记忆设计.md）。
 *
 * - 人设：`<公司目录>/.minkgo/employees/<id>.md`；工作记忆：`<公司目录>/memory/<id>.md`；都进公司 Git
 * - 只有老板能写（控制台编辑、「记住」按钮，或亲手改文件）；员工 / 主管 / 总控没有任何写入途径
 * - 每轮现读、不缓存；超过上限的部分不注入并注明；文件不存在时 Prompt 与原来逐字节相同
 * - 写入只提交这一个文件（不顺带提交老板在公司目录里的其他改动）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { runGit } from '@minkgo/core';

import { DAEMON_IDENTITY } from '../runtime/git-ops.ts';

export type ProfileKind = 'persona' | 'memory';

export const PROFILE_LIMITS: Readonly<Record<ProfileKind, number>> = { persona: 2000, memory: 4000 };
export const PROFILE_LABEL: Readonly<Record<ProfileKind, string>> = { persona: '人设', memory: '记忆' };
/** 一条「记住」的最大长度 */
export const MEMORY_ITEM_MAX = 500;
const HISTORY_LIMIT = 10;
const EMPLOYEE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SHA = /^[0-9a-f]{40}$/;

export class ProfileError extends Error {
  readonly kind: 'invalid' | 'conflict' | 'not_found';
  constructor(kind: ProfileError['kind'], message: string) {
    super(message);
    this.name = 'ProfileError';
    this.kind = kind;
  }
}

/** 相对公司目录的路径（id 已受正则约束，不存在路径穿越） */
export function profileRel(kind: ProfileKind, employeeId: string): string {
  if (!EMPLOYEE_ID.test(employeeId)) throw new ProfileError('invalid', `员工 id「${employeeId}」无效`);
  return kind === 'persona' ? `.minkgo/employees/${employeeId}.md` : `memory/${employeeId}.md`;
}

export function readProfile(companyDir: string, kind: ProfileKind, employeeId: string): string {
  const file = path.join(companyDir, profileRel(kind, employeeId));
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/** 注入用：去掉首尾空白；超限截断并注明（按字符计，不切断代理对） */
export function clipForPrompt(text: string, limit: number): string {
  const t = text.trim();
  const chars = [...t];
  if (chars.length <= limit) return t;
  return `${chars.slice(0, limit).join('')}\n……（超出 ${limit} 字上限，后面的内容未注入；请老板精简）`;
}

/**
 * 四处 Prompt 共用的两个可选块（设计 §4）；两份都为空时返回空字符串（Prompt 逐字节不变）。
 * 返回值以换行开头、以换行结尾，方便直接拼在「岗位职责」之后。
 */
export function profileBlock(companyDir: string, employeeId: string): string {
  const persona = clipForPrompt(readProfile(companyDir, 'persona', employeeId), PROFILE_LIMITS.persona);
  const memory = clipForPrompt(readProfile(companyDir, 'memory', employeeId), PROFILE_LIMITS.memory);
  let out = '';
  if (persona) out += `\n## 你的个人风格（老板写的；岗位职责、交付标准和公司规矩优先于这里）\n${persona}\n`;
  if (memory) out += `\n## 你的工作记忆（老板确认过的经验；和本次任务说明冲突时以任务说明和老板指示为准）\n${memory}\n`;
  return out;
}

const isRepo = (dir: string) => existsSync(path.join(dir, '.git'));

/** 该文件最近一次提交的 sha（没有提交过为 null） */
async function lastSha(companyDir: string, rel: string): Promise<string | null> {
  if (!isRepo(companyDir)) return null;
  const out = (await runGit(['log', '-1', '--format=%H', '--', rel], { cwd: companyDir })).stdout.trim();
  return out || null;
}

export interface ProfileHistoryItem {
  readonly sha: string;
  readonly at: string;
  readonly message: string;
}

export interface ProfileView {
  readonly text: string;
  readonly chars: number;
  readonly limit: number;
  readonly path: string;
  /** 最近一次提交（保存时作为 baseSha 回传，防止覆盖别处的修改） */
  readonly sha: string | null;
  /** 工作区里有未提交的修改（老板在 IDE 里改了还没提交） */
  readonly dirty: boolean;
  readonly history: readonly ProfileHistoryItem[];
}

export async function profileView(companyDir: string, kind: ProfileKind, employeeId: string): Promise<ProfileView> {
  const rel = profileRel(kind, employeeId);
  const text = readProfile(companyDir, kind, employeeId);
  let history: ProfileHistoryItem[] = [];
  let dirty = false;
  if (isRepo(companyDir)) {
    const log = (await runGit(['log', `-n${HISTORY_LIMIT}`, '--format=%H%x1f%aI%x1f%s', '--', rel], { cwd: companyDir })).stdout.trim();
    history = log
      ? log.split('\n').map((l) => {
          const [sha = '', at = '', message = ''] = l.split('\x1f');
          return { sha, at, message };
        })
      : [];
    dirty = Boolean((await runGit(['status', '--porcelain', '--', rel], { cwd: companyDir })).stdout.trim());
  }
  return { text, chars: [...text].length, limit: PROFILE_LIMITS[kind], path: rel, sha: history[0]?.sha ?? null, dirty, history };
}

/** 某一版的内容；sha 必须出现在这个文件的历史里 */
export async function profileAt(companyDir: string, kind: ProfileKind, employeeId: string, sha: string): Promise<string> {
  const rel = profileRel(kind, employeeId);
  if (!SHA.test(sha)) throw new ProfileError('invalid', '版本号必须是 40 位十六进制');
  if (!isRepo(companyDir)) throw new ProfileError('not_found', '公司目录不是 Git 仓库，没有历史');
  const shas = (await runGit(['log', '--format=%H', '--', rel], { cwd: companyDir })).stdout.split('\n');
  if (!shas.includes(sha)) throw new ProfileError('not_found', `版本 ${sha.slice(0, 7)} 不在该文件的历史里`);
  // 这一版里文件被删除了：内容视为空
  if (!(await runGit(['ls-tree', '--name-only', sha, '--', rel], { cwd: companyDir })).stdout.trim()) return '';
  return (await runGit(['show', `${sha}:${rel}`], { cwd: companyDir })).stdout;
}

async function writeAndCommit(companyDir: string, rel: string, text: string, message: string): Promise<void> {
  const file = path.join(companyDir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (!isRepo(companyDir)) return;
  await runGit(['add', '--', rel], { cwd: companyDir });
  // 只提交这个文件；内容没变就不提交
  if (!(await runGit(['diff', '--cached', '--name-only', '--', rel], { cwd: companyDir })).stdout.trim()) return;
  await runGit(['commit', '-q', '-m', message, '--', rel], { cwd: companyDir, extraEnv: DAEMON_IDENTITY });
}

function checkLimit(kind: ProfileKind, text: string): void {
  const n = [...text.trim()].length;
  if (n > PROFILE_LIMITS[kind]) throw new ProfileError('invalid', `${PROFILE_LABEL[kind]}共 ${n} 字，超过 ${PROFILE_LIMITS[kind]} 字上限，请精简`);
}

/**
 * 整份覆盖（控制台编辑）。baseSha 是老板打开编辑器时看到的版本：
 * 文件之后又有新提交，或工作区里有未提交的修改，一律 409，避免覆盖老板在别处刚做的修改。
 */
export async function saveProfile(companyDir: string, kind: ProfileKind, employeeId: string, input: { text: string; baseSha: string | null }, who: string): Promise<void> {
  const rel = profileRel(kind, employeeId);
  checkLimit(kind, input.text);
  if (isRepo(companyDir)) {
    const cur = await lastSha(companyDir, rel);
    if (cur !== input.baseSha) throw new ProfileError('conflict', `${PROFILE_LABEL[kind]}文件在别处被修改过（最新版本 ${cur?.slice(0, 7) ?? '无'}），请刷新后再改`);
    if ((await runGit(['status', '--porcelain', '--', rel], { cwd: companyDir })).stdout.trim()) {
      throw new ProfileError('conflict', `${rel} 有未提交的修改（可能是在编辑器里改的），请先提交或撤销再在控制台保存`);
    }
  }
  const text = input.text.trim() ? `${input.text.trim()}\n` : '';
  await writeAndCommit(companyDir, rel, text, `${PROFILE_LABEL[kind]}：修改 ${who}`);
}

/** 追加一条记忆（「记住」按钮）：`- <文字>（YYYY-MM-DD，<来源>）` */
export async function appendMemory(companyDir: string, employeeId: string, item: string, source: string, at = new Date()): Promise<string> {
  const rel = profileRel('memory', employeeId);
  const line = item.replace(/\s+/g, ' ').trim();
  if (!line) throw new ProfileError('invalid', '记忆内容不能为空');
  if ([...line].length > MEMORY_ITEM_MAX) throw new ProfileError('invalid', `一条记忆最多 ${MEMORY_ITEM_MAX} 字`);
  const cur = readProfile(companyDir, 'memory', employeeId).trimEnd();
  // 用本机日期（Daemon 跑在老板自己的电脑上）；UTC 日期在东八区凌晨会差一天
  const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
  const entry = `- ${line}（${day}，${source}）`;
  const next = cur ? `${cur}\n${entry}\n` : `${entry}\n`;
  checkLimit('memory', next);
  await writeAndCommit(companyDir, rel, next, `记忆：${employeeId} +1 条（${source}）`);
  return entry;
}

/** 恢复到某一版：作为一次新提交写回，不改历史 */
export async function restoreProfile(companyDir: string, kind: ProfileKind, employeeId: string, sha: string): Promise<void> {
  const rel = profileRel(kind, employeeId);
  const text = await profileAt(companyDir, kind, employeeId, sha);
  if ((await runGit(['status', '--porcelain', '--', rel], { cwd: companyDir })).stdout.trim()) {
    throw new ProfileError('conflict', `${rel} 有未提交的修改，请先提交或撤销再恢复`);
  }
  await writeAndCommit(companyDir, rel, text, `${PROFILE_LABEL[kind]}：${employeeId} 恢复到 ${sha.slice(0, 7)}`);
}
