/**
 * 公司配置（RFC §5）：YAML + Zod 校验、整体生效 / 整体不生效、热加载失败保留旧配置。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { ConfigError, ConfigStore, loadCompanyConfig, permissionsOf } from '../src/config/company-config.ts';
import { createCompany, createManagedWorkspace, writeCompanyFiles } from '../src/config/company-repo.ts';
import { SlotPool } from '../src/runtime/slots.ts';
import { git, makeCompany } from './helpers.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'minkgo-cfg-'));
  roots.push(root);
  const f = makeCompany(root);
  return { ...f, cfg: path.join(f.companyDir, '.minkgo') };
}

describe('公司配置加载', () => {
  it('合法配置：默认值生效', () => {
    const { companyDir } = fixture();
    const snap = loadCompanyConfig(companyDir);
    assert.equal(snap.projects.get('demo')?.targetBranch, 'main');
    assert.deepEqual(snap.projects.get('demo')?.worktree.copy, []);
    assert.equal(snap.company.concurrency.global, 4);
  });

  it('缺 company.yaml、多余字段、相对路径仓库、id 与文件名不符、主管不存在，全部报出且整体不生效', () => {
    const { companyDir, cfg } = fixture();
    writeFileSync(path.join(cfg, 'projects', 'demo.yaml'), 'id: demo\nname: x\nrepo: relative/path\nmanager: nobody\nhack: 1\n');
    writeFileSync(path.join(cfg, 'employees', 'dev.yaml'), 'id: other\nname: x\nrole: r\nadapter: a\n');
    rmSync(path.join(cfg, 'company.yaml'));
    assert.throws(
      () => loadCompanyConfig(companyDir),
      (e: unknown) => {
        assert.ok(e instanceof ConfigError);
        const all = e.issues.join('\n');
        assert.match(all, /缺少 company\.yaml/);
        assert.match(all, /projects\/demo\.yaml/);
        assert.match(all, /employees\/dev\.yaml：id「other」必须与文件名「dev」一致/);
        return true;
      },
    );
  });

  it('YAML 不执行任何自定义类型标签', () => {
    const { companyDir, cfg } = fixture();
    writeFileSync(path.join(cfg, 'company.yaml'), 'name: !!js/function "function(){ return 1 }"\n');
    assert.throws(() => loadCompanyConfig(companyDir), ConfigError);
  });

  it('worktree.copy 只允许仓库内相对路径', () => {
    const { companyDir, cfg, repo } = fixture();
    writeFileSync(
      path.join(cfg, 'projects', 'demo.yaml'),
      `id: demo\nname: x\nrepo: ${JSON.stringify(repo)}\nmanager: mgr\nworktree:\n  copy:\n    - ../../.ssh/id_rsa\n`,
    );
    assert.throws(() => loadCompanyConfig(companyDir), /必须是仓库内相对路径/);
  });

  it('热加载：改坏了保留旧配置并上报，改好了立即生效', () => {
    const { companyDir, cfg } = fixture();
    const store = new ConfigStore(companyDir);
    const seen: boolean[] = [];
    store.onChange((e) => seen.push(e.ok));
    writeFileSync(path.join(cfg, 'company.yaml'), 'name: [broken\n');
    assert.equal(store.reload(), false);
    assert.equal(store.snapshot.company.name, '测试公司', '校验失败保留旧配置');
    writeFileSync(path.join(cfg, 'company.yaml'), 'name: 新名字\nconcurrency:\n  global: 2\n');
    assert.equal(store.reload(), true);
    assert.equal(store.snapshot.company.name, '新名字');
    assert.equal(store.snapshot.company.concurrency.global, 2);
    assert.deepEqual(seen, [false, true]);
  });
});

describe('并发槽（RFC §4.4）', () => {
  it('全局上限与单适配器上限同时生效，重复释放报错', () => {
    const pool = new SlotPool(() => ({ global: 3, perAdapter: (a) => (a === 'claude' ? 2 : 1) }));
    assert.equal(pool.tryAcquire('claude'), true);
    assert.equal(pool.tryAcquire('claude'), true);
    assert.equal(pool.tryAcquire('claude'), false, '单适配器上限 2');
    assert.equal(pool.tryAcquire('agy'), true);
    assert.equal(pool.tryAcquire('codex'), false, '全局上限 3');
    pool.release('agy');
    assert.equal(pool.tryAcquire('codex'), true);
    pool.release('codex');
    pool.release('claude');
    assert.throws(() => {
      pool.release('agy');
    }, /重复释放/);
  });
});

describe('公司模型（公司模型修订 §2、§3、§5）', () => {
  const fresh = () => {
    const root = mkdtempSync(path.join(tmpdir(), 'minkgo-co-'));
    roots.push(root);
    return path.join(root, 'company');
  };

  it('建公司：预置岗位 / 章程 / 总控，公司目录是 Git 仓库且有首次提交；总控拥有全部总控权限', async () => {
    const dir = fresh();
    const snap = await createCompany({ dir, name: '一人公司', mission: '做好用的工具', chief: { name: '小总', adapter: 'claude' } });
    assert.equal(snap.company.chief, 'chief');
    assert.deepEqual([...snap.roles.keys()].sort(), ['chief', 'developer', 'researcher', 'reviewer', 'writer']);
    assert.match(snap.charter, /不许编造/);
    assert.deepEqual([...permissionsOf(snap, 'chief')].sort(), ['ask_boss', 'boss_chat', 'manage_plan', 'propose_hire', 'propose_project']);
    assert.equal(git(dir, 'log', '--format=%an %s'), 'MinkGo Daemon 创建公司「一人公司」');
    assert.match(readFileSync(path.join(dir, '.gitignore'), 'utf8'), /workspaces\//);
    await assert.rejects(createCompany({ dir, name: 'x', mission: 'y', chief: { name: 'z', adapter: 'claude' } }), /已经是一家公司/);
  });

  it('写配置：整体校验通过才落盘并自动提交；不通过则文件与提交都不变', async () => {
    const dir = fresh();
    await createCompany({ dir, name: '公司', mission: '使命', chief: { name: '总控', adapter: 'claude' } });
    const snap = await writeCompanyFiles(dir, { '.minkgo/employees/dev1.yaml': 'id: dev1\nname: 开发一号\nrole: developer\nadapter: claude\n' }, '招聘 dev1');
    assert.equal(snap.employees.get('dev1')?.role, 'developer');
    assert.deepEqual([...permissionsOf(snap, 'dev1')], []);
    assert.equal(git(dir, 'log', '-1', '--format=%s'), '招聘 dev1');

    const head = git(dir, 'rev-parse', 'HEAD');
    await assert.rejects(writeCompanyFiles(dir, { '.minkgo/employees/bad.yaml': 'id: bad\nname: x\nrole: 不存在的岗位\nadapter: claude\n' }, 'x'), /岗位「不存在的岗位」不在 roles/);
    await assert.rejects(writeCompanyFiles(dir, { '.minkgo/employees/chief2.yaml': 'id: chief2\nname: 二号\nrole: chief\nadapter: claude\n' }, 'x'), /boss_chat 权限的员工只能有一位/);
    await assert.rejects(writeCompanyFiles(dir, { '../escape.yaml': 'x' }, 'x'), /非法路径/);
    assert.equal(existsSync(path.join(dir, '.minkgo', 'employees', 'bad.yaml')), false);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  });

  it('项目不填主管时由总控担任；主管岗位必须有 manage_plan；托管工作区是独立 Git 仓库', async () => {
    const dir = fresh();
    await createCompany({ dir, name: '公司', mission: '使命', chief: { name: '总控', adapter: 'claude' } });
    const ws = await createManagedWorkspace(dir, 'research', '竞品调研', '调研同类产品');
    assert.equal(git(ws, 'log', '--format=%s'), '创建工作区「竞品调研」');
    const snap = await writeCompanyFiles(dir, { '.minkgo/projects/research.yaml': `id: research\nname: 竞品调研\nrepo: ${JSON.stringify(ws)}\nkind: managed\n` }, '立项');
    assert.equal(snap.projects.get('research')?.manager, 'chief');
    assert.equal(git(dir, 'status', '--porcelain'), '', 'workspaces/ 被公司仓库忽略');
    await writeCompanyFiles(dir, { '.minkgo/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: claude\n' }, '招聘');
    await assert.rejects(
      writeCompanyFiles(dir, { '.minkgo/projects/research.yaml': `id: research\nname: x\nrepo: ${JSON.stringify(ws)}\nmanager: dev\n` }, 'x'),
      /没有 manage_plan 权限/,
    );
  });

  it('旧配置（无 roles/）照常加载：项目主管隐含 manage_plan + ask_boss，其他员工无权限', () => {
    const { companyDir } = fixture();
    const snap = loadCompanyConfig(companyDir);
    assert.equal(snap.roles.size, 0);
    assert.deepEqual([...permissionsOf(snap, 'mgr')].sort(), ['ask_boss', 'manage_plan']);
    assert.deepEqual([...permissionsOf(snap, 'dev')], []);
  });
});
