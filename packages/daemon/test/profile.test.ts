/**
 * 员工人设与工作记忆（docs/20261203-员工人设与记忆设计.md）：注入块、截断、只提交单个文件、冲突检测、追加、历史与恢复。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  appendMemory,
  clipForPrompt,
  PROFILE_LIMITS,
  ProfileError,
  profileAt,
  profileBlock,
  profileRel,
  profileView,
  restoreProfile,
  saveProfile,
} from '../src/company/profile.ts';
import { buildEmployeePrompt, buildManagerPrompt } from '../src/runtime/prompts.ts';
import { git } from './helpers.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function company(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'minkgo-profile-'));
  roots.push(dir);
  mkdirSync(path.join(dir, '.minkgo', 'employees'), { recursive: true });
  writeFileSync(path.join(dir, '.minkgo', 'company.yaml'), 'name: x\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}
const rejects = (p: Promise<unknown>, kind: ProfileError['kind'], re: RegExp) => assert.rejects(p, (e: unknown) => e instanceof ProfileError && e.kind === kind && re.test(e.message));

describe('profileBlock / clipForPrompt', () => {
  it('没有文件时为空串；有文件时按「人设 → 记忆」顺序、带优先级说明；超限截断并注明', () => {
    const dir = company();
    assert.equal(profileBlock(dir, 'dev'), '');
    writeFileSync(path.join(dir, '.minkgo', 'employees', 'dev.md'), '  先写测试再改代码。\n\n');
    assert.equal(profileBlock(dir, 'dev'), '\n## 你的个人风格（老板写的；岗位职责、交付标准和公司规矩优先于这里）\n先写测试再改代码。\n');
    mkdirSync(path.join(dir, 'memory'));
    writeFileSync(path.join(dir, 'memory', 'dev.md'), '- 日报不超过 3 行\n');
    const b = profileBlock(dir, 'dev');
    assert.ok(b.indexOf('## 你的个人风格') < b.indexOf('## 你的工作记忆（老板确认过的经验；和本次任务说明冲突时以任务说明和老板指示为准）\n- 日报不超过 3 行\n'));
    // 只有记忆
    assert.match(profileBlock(dir, 'other'), /^$/);
    const long = '字'.repeat(PROFILE_LIMITS.persona + 5);
    const clipped = clipForPrompt(long, PROFILE_LIMITS.persona);
    assert.equal([...clipped.split('\n')[0]!].length, PROFILE_LIMITS.persona);
    assert.match(clipped, /超出 2000 字上限，后面的内容未注入/);
    assert.equal(clipForPrompt('😀'.repeat(3), 2).split('\n')[0], '😀😀', '不切断代理对');
  });

  it('非法员工 id 拒绝（不存在路径穿越）', () => {
    assert.throws(() => profileRel('memory', '../x'), ProfileError);
    assert.throws(() => profileRel('persona', 'A'), ProfileError);
    assert.equal(profileRel('persona', 'dev-1'), '.minkgo/employees/dev-1.md');
    assert.equal(profileRel('memory', 'dev-1'), 'memory/dev-1.md');
  });
});

describe('Prompt 注入位置', () => {
  const task = { id: 't', planId: 'p', title: '任务甲', brief: '做点事', pendingNote: null } as never;
  const employee = { id: 'dev', name: '开发', role: 'developer', adapter: 'x', capability_tags: [], archived: false };
  const role = { id: 'developer', name: '开发工程师', duty: '写代码', deliverable: '能跑', permissions: [] };
  const P = '\n## 你的个人风格（老板写的；岗位职责、交付标准和公司规矩优先于这里）\n简短\n';

  it('员工任务：空块与不传逐字节相同；有块时在岗位说明之后、任务之前；续接轮次不注入', () => {
    const base = buildEmployeePrompt({ task, employee, role, overrides: [], resumed: false });
    assert.equal(buildEmployeePrompt({ task, employee, role, overrides: [], resumed: false, profile: '' }), base);
    const withP = buildEmployeePrompt({ task, employee, role, overrides: [], resumed: false, profile: P });
    assert.equal(withP.replace(P, ''), base);
    assert.ok(withP.indexOf('交付标准：能跑') < withP.indexOf('## 你的个人风格') && withP.indexOf('## 你的个人风格') < withP.indexOf('## 任务：任务甲'));
    assert.ok(withP.indexOf('## 你的个人风格') < withP.indexOf('## 公司规矩'));
    assert.doesNotMatch(buildEmployeePrompt({ task, employee, role, overrides: [], resumed: true, profile: P }), /个人风格/);
  });

  it('主管：空块逐字节不变；有块时在开场白之后、计划之前', () => {
    const plan = { id: 'p', title: '计划乙', state: 'PLANNING', goal: 'g' } as never;
    const project = { id: 'demo', name: '演示' } as never;
    const base = buildManagerPrompt({ plan, project, tasks: [], overrides: [], reasons: [], summary: false });
    assert.equal(buildManagerPrompt({ plan, project, tasks: [], overrides: [], reasons: [], summary: false, profile: '' }), base);
    const withP = buildManagerPrompt({ plan, project, tasks: [], overrides: [], reasons: [], summary: false, profile: P });
    assert.equal(withP.replace(P, ''), base);
    assert.ok(withP.indexOf('## 你的个人风格') < withP.indexOf('## 计划：计划乙'));
  });
});

describe('写入与历史（真实 Git）', () => {
  it('覆盖写入只提交这一个文件；baseSha 过期、文件有未提交修改 → 冲突；超限 → 拒绝', async () => {
    const dir = company();
    writeFileSync(path.join(dir, 'unrelated.txt'), '老板手头没提交的东西');
    let v = await profileView(dir, 'persona', 'dev');
    assert.deepEqual([v.text, v.sha, v.dirty, v.history.length, v.limit], ['', null, false, 0, 2000]);
    await saveProfile(dir, 'persona', 'dev', { text: '  先结论后细节  ', baseSha: null }, '开发');
    v = await profileView(dir, 'persona', 'dev');
    assert.equal(v.text, '先结论后细节\n');
    assert.equal(v.history[0]?.message, '人设：修改 开发');
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['.minkgo/employees/dev.md']);
    assert.match(git(dir, 'status', '--porcelain'), /\?\? unrelated\.txt/, '老板的其他改动不被顺带提交');
    assert.equal(git(dir, 'log', '-1', '--format=%an'), 'MinkGo Daemon');
    await rejects(saveProfile(dir, 'persona', 'dev', { text: 'x', baseSha: null }, '开发'), 'conflict', /在别处被修改过/);
    writeFileSync(path.join(dir, '.minkgo', 'employees', 'dev.md'), '编辑器里改的\n');
    await rejects(saveProfile(dir, 'persona', 'dev', { text: 'x', baseSha: v.sha }, '开发'), 'conflict', /未提交的修改/);
    assert.equal((await profileView(dir, 'persona', 'dev')).dirty, true);
    git(dir, 'checkout', '--', '.minkgo/employees/dev.md');
    await rejects(saveProfile(dir, 'persona', 'dev', { text: '长'.repeat(2001), baseSha: v.sha }, '开发'), 'invalid', /超过 2000 字上限/);
    // 内容不变：不产生新提交
    await saveProfile(dir, 'persona', 'dev', { text: '先结论后细节', baseSha: v.sha }, '开发');
    assert.equal((await profileView(dir, 'persona', 'dev')).history.length, 1);
  });

  it('追加记忆：固定格式、单独提交；空 / 过长 / 累计超限拒绝', async () => {
    const dir = company();
    const e1 = await appendMemory(dir, 'dev', '日报\n不超过 3 行', '老板审阅任务「日报」时记下', new Date(2026, 11, 4, 11, 0));
    assert.equal(e1, '- 日报 不超过 3 行（2026-12-04，老板审阅任务「日报」时记下）');
    await appendMemory(dir, 'dev', '代码块标语言', '老板手动记下', new Date(2026, 11, 5, 11, 0));
    const v = await profileView(dir, 'memory', 'dev');
    assert.equal(v.text, `${e1}\n- 代码块标语言（2026-12-05，老板手动记下）\n`);
    assert.deepEqual(v.history.map((h) => h.message), ['记忆：dev +1 条（老板手动记下）', '记忆：dev +1 条（老板审阅任务「日报」时记下）']);
    // 日期按本机时区：本地 2026-12-04 00:30 记的就是 12-04（不是 UTC 的前一天）
    assert.match(await appendMemory(dir, 'dev', '凌晨记的', 's', new Date(2026, 11, 4, 0, 30)), /（2026-12-04，s）$/);
    await rejects(appendMemory(dir, 'dev', '   ', 's'), 'invalid', /不能为空/);
    await rejects(appendMemory(dir, 'dev', '长'.repeat(501), 's'), 'invalid', /最多 500 字/);
    for (let i = 0; i < 9; i++) await appendMemory(dir, 'big', '长'.repeat(400), 's');
    await rejects(appendMemory(dir, 'big', '长'.repeat(400), 's'), 'invalid', /超过 4000 字上限/);
  });

  it('查看某一版、恢复（新提交写回，不改历史）；非法 / 不在历史里的版本号拒绝', async () => {
    const dir = company();
    await saveProfile(dir, 'persona', 'dev', { text: '第一版', baseSha: null }, '开发');
    const v1 = (await profileView(dir, 'persona', 'dev')).sha as string;
    await saveProfile(dir, 'persona', 'dev', { text: '第二版', baseSha: v1 }, '开发');
    assert.equal(await profileAt(dir, 'persona', 'dev', v1), '第一版\n');
    await restoreProfile(dir, 'persona', 'dev', v1);
    const v = await profileView(dir, 'persona', 'dev');
    assert.equal(v.text, '第一版\n');
    assert.equal(v.history.length, 3);
    assert.equal(v.history[0]?.message, `人设：dev 恢复到 ${v1.slice(0, 7)}`);
    await rejects(profileAt(dir, 'persona', 'dev', 'abc'), 'invalid', /40 位/);
    const other = git(dir, 'rev-list', '--max-parents=0', 'HEAD');
    await rejects(profileAt(dir, 'persona', 'dev', other), 'not_found', /不在该文件的历史里/);
    // 清空后恢复到空版本也可以
    await saveProfile(dir, 'persona', 'dev', { text: '', baseSha: v.sha }, '开发');
    assert.equal((await profileView(dir, 'persona', 'dev')).text, '');
  });
});
