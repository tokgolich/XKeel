/**
 * 公司配置（RFC §5）：YAML + Zod 校验、整体生效 / 整体不生效、热加载失败保留旧配置。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { isFilesystemRoot } from '@xkeel/core';

import {
  ConfigError,
  ConfigStore,
  foldPathCase,
  isSafeWorktreeCopyPath,
  isSecurityPathInside,
  loadCompanyConfig,
  permissionsOf,
} from '../src/config/company-config.ts';
import { createCompany, createManagedWorkspace, writeCompanyFiles } from '../src/config/company-repo.ts';
import { SlotPool } from '../src/runtime/slots.ts';
import { git, makeCompany } from './helpers.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-cfg-'));
  roots.push(root);
  const f = makeCompany(root);
  return { ...f, cfg: path.join(f.companyDir, '.xkeel') };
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

  it('worktree.copy 只允许仓库内相对路径（AC-5：严防反斜杠穿越 ..\\.env、Windows 盘符与 UNC 绝对路径）', () => {
    for (const ok of ['.env.local', 'config/dev.env', 'nested/sub/file.json']) {
      assert.equal(isSafeWorktreeCopyPath(ok), true, `合法相对路径应放行：${ok}`);
    }
    const badEntries = [
      '../../.ssh/id_rsa',
      '..\\.env',
      'a\\..\\.env',
      'subdir\\.env.local',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      'C:/secret/.env',
      'C:.env',
      '\\\\server\\share\\.env',
      '/etc/passwd',
      '.env\u0000.txt',
    ];
    for (const bad of badEntries) {
      assert.equal(isSafeWorktreeCopyPath(bad), false, `危险路径必须拒绝：${bad}`);
      const { companyDir, cfg, repo } = fixture();
      writeFileSync(
        path.join(cfg, 'projects', 'demo.yaml'),
        `id: demo\nname: x\nrepo: ${JSON.stringify(repo)}\nmanager: mgr\nworktree:\n  copy:\n    - ${JSON.stringify(bad)}\n`,
      );
      assert.throws(() => loadCompanyConfig(companyDir), /必须是仓库内相对路径/, `YAML worktree.copy 必须拦截：${bad}`);
    }
  });

  it('AC-5 跨平台大小写折叠（darwin/win32）、安全路径包含与驱动器根判定（isFilesystemRoot）', () => {
    assert.equal(foldPathCase('C:\\Users\\Boss\\.SSH', 'win32'), 'c:\\users\\boss\\.ssh');
    assert.equal(foldPathCase('/Users/Boss/.SSH', 'darwin'), '/users/boss/.ssh');
    assert.equal(foldPathCase('/home/Boss/.SSH', 'linux'), '/home/Boss/.SSH');

    // Windows 大小写不敏感与 verbatim 前缀归一化、盘符隔离与 `..vault` 子目录防绕过
    assert.equal(isSecurityPathInside('C:\\Users\\Boss\\.SSH\\id_rsa', 'c:\\users\\boss\\.ssh', 'win32'), true);
    assert.equal(isSecurityPathInside('\\\\?\\C:\\Users\\Boss\\.xkeel\\daemon.token', 'c:\\users\\boss\\.xkeel', 'win32'), true);
    assert.equal(isSecurityPathInside('C:\\Users\\Boss\\.xkeel\\..vault', 'C:\\Users\\Boss\\.xkeel', 'win32'), true, '受保护目录内 ..vault 子目录绝不能绕过包含判定');
    assert.equal(isSecurityPathInside('/Users/Boss/.xkeel/..vault', '/Users/Boss/.xkeel', 'darwin'), true);
    assert.equal(isSecurityPathInside('/home/boss/.xkeel/..vault', '/home/boss/.xkeel', 'linux'), true);
    assert.equal(isSecurityPathInside('/home/boss/.xkeel2', '/home/boss/.xkeel', 'linux'), false);
    assert.equal(isSecurityPathInside('C:\\Users\\Boss\\.ssh2', 'C:\\Users\\Boss\\.ssh', 'win32'), false);
    assert.equal(isSecurityPathInside('D:\\Users\\Boss\\.ssh', 'C:\\Users\\Boss\\.ssh', 'win32'), false);

    // 驱动器根与 UNC 根判定
    for (const rootPath of ['/', '///', 'C:\\', 'C:/', '\\\\?\\C:\\', '\\\\server\\share', '\\\\server\\share\\']) {
      assert.equal(isFilesystemRoot(rootPath), true, `应识别为文件系统根：${rootPath}`);
    }
    for (const nonRoot of ['/tmp', 'C:\\Users', 'C:/repo', '\\\\server\\share\\dir']) {
      assert.equal(isFilesystemRoot(nonRoot), false, `不应误判为根路径：${nonRoot}`);
    }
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
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-co-'));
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
    assert.equal(git(dir, 'log', '--format=%an %s'), 'XKeel Daemon 创建工作区「一人公司」');
    assert.match(readFileSync(path.join(dir, '.gitignore'), 'utf8'), /workspaces\//);
    await assert.rejects(createCompany({ dir, name: 'x', mission: 'y', chief: { name: 'z', adapter: 'claude' } }), /已经是一个 XKeel 工作区/);
  });

  it('写配置：整体校验通过才落盘并自动提交；不通过则文件与提交都不变', async () => {
    const dir = fresh();
    await createCompany({ dir, name: '公司', mission: '使命', chief: { name: '总控', adapter: 'claude' } });
    const snap = await writeCompanyFiles(dir, { '.xkeel/employees/dev1.yaml': 'id: dev1\nname: 开发一号\nrole: developer\nadapter: claude\n' }, '招聘 dev1');
    assert.equal(snap.employees.get('dev1')?.role, 'developer');
    assert.deepEqual([...permissionsOf(snap, 'dev1')], []);
    assert.equal(git(dir, 'log', '-1', '--format=%s'), '招聘 dev1');

    const head = git(dir, 'rev-parse', 'HEAD');
    await assert.rejects(writeCompanyFiles(dir, { '.xkeel/employees/bad.yaml': 'id: bad\nname: x\nrole: 不存在的岗位\nadapter: claude\n' }, 'x'), /岗位「不存在的岗位」不在 roles/);
    await assert.rejects(writeCompanyFiles(dir, { '.xkeel/employees/chief2.yaml': 'id: chief2\nname: 二号\nrole: chief\nadapter: claude\n' }, 'x'), /boss_chat 权限的 Bot 只能有一个/);
    await assert.rejects(writeCompanyFiles(dir, { '../escape.yaml': 'x' }, 'x'), /非法路径/);
    assert.equal(existsSync(path.join(dir, '.xkeel', 'employees', 'bad.yaml')), false);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  });

  it('项目不填主管时由总控担任；主管岗位必须有 manage_plan；托管工作区是独立 Git 仓库', async () => {
    const dir = fresh();
    await createCompany({ dir, name: '公司', mission: '使命', chief: { name: '总控', adapter: 'claude' } });
    const ws = await createManagedWorkspace(dir, 'research', '竞品调研', '调研同类产品');
    assert.equal(git(ws, 'log', '--format=%s'), '创建工作区「竞品调研」');
    const snap = await writeCompanyFiles(dir, { '.xkeel/projects/research.yaml': `id: research\nname: 竞品调研\nrepo: ${JSON.stringify(ws)}\nkind: managed\n` }, '立项');
    assert.equal(snap.projects.get('research')?.manager, 'chief');
    assert.equal(git(dir, 'status', '--porcelain'), '', 'workspaces/ 被公司仓库忽略');
    await writeCompanyFiles(dir, { '.xkeel/employees/dev.yaml': 'id: dev\nname: 开发\nrole: developer\nadapter: claude\n' }, '招聘');
    await assert.rejects(
      writeCompanyFiles(dir, { '.xkeel/projects/research.yaml': `id: research\nname: x\nrepo: ${JSON.stringify(ws)}\nmanager: dev\n` }, 'x'),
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

describe('M1 项目执行模式与沙箱白名单校验（AC-5）', () => {
  it('默认 executionMode 为 guarded 且 sandbox 默认为空；支持合法 auto_in_sandbox 与合法外部目录', () => {
    const { companyDir, cfg, repo } = fixture();
    const defaultSnap = loadCompanyConfig(companyDir);
    assert.equal(defaultSnap.projects.get('demo')?.executionMode, 'guarded');
    assert.deepEqual(defaultSnap.projects.get('demo')?.sandbox, { extraRead: [], extraWrite: [] });

    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-sbx-ok-'));
    roots.push(root);
    const fakeHome = path.join(root, 'home');
    const fakeDataDir = path.join(root, 'data');
    const docsDir = path.join(fakeHome, 'shared-docs');
    const outDir = path.join(root, 'allowed-out');
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    writeFileSync(
      path.join(cfg, 'projects', 'demo.yaml'),
      [
        'id: demo',
        'name: 演示项目',
        `repo: ${JSON.stringify(repo)}`,
        'manager: mgr',
        'executionMode: auto_in_sandbox',
        'sandbox:',
        '  extraRead:',
        '    - ~/shared-docs',
        '  extraWrite:',
        `    - ${JSON.stringify(outDir)}`,
      ].join('\n') + '\n',
    );
    const snap = loadCompanyConfig(companyDir, { homeDir: fakeHome, dataDir: fakeDataDir });
    assert.equal(snap.projects.get('demo')?.executionMode, 'auto_in_sandbox');
    assert.deepEqual(snap.projects.get('demo')?.sandbox, {
      extraRead: ['~/shared-docs'],
      extraWrite: [outDir],
    });
  });

  it('executionMode 严格拒绝 unsandboxed（绝不进项目 YAML）', () => {
    const { companyDir, cfg, repo } = fixture();
    writeFileSync(
      path.join(cfg, 'projects', 'demo.yaml'),
      `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\nmanager: mgr\nexecutionMode: unsandboxed\n`,
    );
    assert.throws(() => loadCompanyConfig(companyDir), ConfigError);
  });

  it('sandbox.extraRead / extraWrite 拒绝相对路径、控制字符、根目录、主目录与受保护/凭据/运行态目录重叠', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-sbx-deny-'));
    roots.push(root);
    const fakeHome = path.join(root, 'home');
    const fakeDataDir = path.join(root, 'custom-data');
    mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
    mkdirSync(fakeDataDir, { recursive: true });
    // 符号链接企图绕过到 ~/.ssh
    const evilLink = path.join(fakeHome, 'innocent-link');
    symlinkSync(path.join(fakeHome, '.ssh'), evilLink);

    const badCases: Array<{ field: 'extraRead' | 'extraWrite'; value: string; expect: RegExp }> = [
      { field: 'extraRead', value: 'relative/path', expect: /必须是绝对路径或以 ~\/ 开头的路径/ },
      { field: 'extraWrite', value: '../escape', expect: /必须是绝对路径或以 ~\/ 开头的路径/ },
      { field: 'extraRead', value: '/tmp/bad\u0000path', expect: /控制字符/ },
      { field: 'extraRead', value: '/', expect: /根目录 \// },
      { field: 'extraWrite', value: '~', expect: /用户主目录/ },
      { field: 'extraRead', value: fakeHome, expect: /用户主目录/ },
      { field: 'extraRead', value: '~/.ssh', expect: /受保护目录 ~\/\.ssh/ },
      { field: 'extraRead', value: '~/.ssh/id_rsa', expect: /受保护目录 ~\/\.ssh/ },
      { field: 'extraRead', value: '~/.config', expect: /受保护目录 ~\/\.config\/gh/ },
      { field: 'extraWrite', value: '~/.config/gh/hosts.yml', expect: /受保护目录 ~\/\.config\/gh/ },
      { field: 'extraRead', value: '~/.claude', expect: /受保护目录 ~\/\.claude\/\.credentials\.json/ },
      { field: 'extraRead', value: '~/.codex/config.toml', expect: /Agent 凭据路径 ~\/\.codex/ },
      { field: 'extraRead', value: '~/.claude.json', expect: /Agent 凭据路径 ~\/\.claude\.json/ },
      { field: 'extraRead', value: '~/innocent-link', expect: /受保护目录 ~\/\.ssh/ },
      { field: 'extraRead', value: fakeDataDir, expect: /Daemon 运行态目录/ },
      { field: 'extraWrite', value: path.join(fakeDataDir, 'backups'), expect: /Daemon 运行态目录/ },
    ];

    for (const tc of badCases) {
      const { companyDir, cfg, repo } = fixture();
      writeFileSync(
        path.join(cfg, 'projects', 'demo.yaml'),
        `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\nmanager: mgr\nsandbox:\n  ${tc.field}:\n    - ${JSON.stringify(tc.value)}\n`,
      );
      assert.throws(
        () => loadCompanyConfig(companyDir, { homeDir: fakeHome, dataDir: fakeDataDir }),
        (e: unknown) => {
          assert.ok(e instanceof ConfigError, `期望 ConfigError（用例 ${tc.field}=${tc.value}）`);
          assert.match(e.issues.join('\n'), tc.expect, `用例 ${tc.field}=${tc.value} 报错应匹配 ${tc.expect}`);
          return true;
        },
      );
    }
  });

  it('writeCompanyFiles 校验临时副本时传入真实 companyDir 与 dataDir，能抓出指向真实 .xkeel 与 dataDir 的路径且不落盘', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-repo-sbx-'));
    roots.push(root);
    const fakeHome = path.join(root, 'home');
    const fakeDataDir = path.join(root, 'daemon-data');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeDataDir, { recursive: true });
    const dir = path.join(root, 'company');
    await createCompany({ dir, name: '安全公司', mission: '测试', chief: { name: '总控', adapter: 'claude' } });
    const ws = await createManagedWorkspace(dir, 'app', '应用', '测试应用');
    const headBefore = git(dir, 'rev-parse', 'HEAD');

    // 1. 指向真实 <companyDir>/.xkeel（若临时副本未传 realCompanyDir 会漏拦！）
    await assert.rejects(
      writeCompanyFiles(
        dir,
        {
          '.xkeel/projects/app.yaml': `id: app\nname: 应用\nrepo: ${JSON.stringify(ws)}\nsandbox:\n  extraRead:\n    - ${JSON.stringify(path.join(dir, '.xkeel', 'projects'))}\n`,
        },
        '尝试放行真实 .xkeel',
        { homeDir: fakeHome, dataDir: fakeDataDir },
      ),
      /工作区配置目录/,
    );

    // 2. 指向包含真实 <companyDir>/.xkeel 的整个公司目录本身
    await assert.rejects(
      writeCompanyFiles(
        dir,
        {
          '.xkeel/projects/app.yaml': `id: app\nname: 应用\nrepo: ${JSON.stringify(ws)}\nsandbox:\n  extraWrite:\n    - ${JSON.stringify(dir)}\n`,
        },
        '尝试放行整个公司目录',
        { homeDir: fakeHome, dataDir: fakeDataDir },
      ),
      /工作区配置目录/,
    );

    // 3. 指向自定义 dataDir
    await assert.rejects(
      writeCompanyFiles(
        dir,
        {
          '.xkeel/projects/app.yaml': `id: app\nname: 应用\nrepo: ${JSON.stringify(ws)}\nsandbox:\n  extraRead:\n    - ${JSON.stringify(fakeDataDir)}\n`,
        },
        '尝试放行 dataDir',
        { homeDir: fakeHome, dataDir: fakeDataDir },
      ),
      /Daemon 运行态目录/,
    );

    assert.equal(existsSync(path.join(dir, '.xkeel', 'projects', 'app.yaml')), false, '校验失败不落盘');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), headBefore, '校验失败不产生提交');

    // 4. 放行公司目录内非 .xkeel 的 knowledge 目录可通过并提交
    const okSnap = await writeCompanyFiles(
      dir,
      {
        '.xkeel/projects/app.yaml': `id: app\nname: 应用\nrepo: ${JSON.stringify(ws)}\nsandbox:\n  extraRead:\n    - ${JSON.stringify(path.join(dir, 'knowledge'))}\n`,
      },
      '放行知识库只读',
      { homeDir: fakeHome, dataDir: fakeDataDir },
    );
    assert.deepEqual(okSnap.projects.get('app')?.sandbox.extraRead, [path.join(dir, 'knowledge')]);
  });

  it('H3：防符号链接（/tmp/x -> ~/.ssh、dataDir 为 symlink）与 macOS /private/var、/System/Volumes/Data 别名绕过', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-h3-'));
    roots.push(root);
    const fakeHome = path.join(root, 'home');
    const realDataDir = path.join(root, 'real-data');
    const symlinkDataDir = path.join(root, 'data-link');
    const allowedDir = path.join(root, 'safe-shared');
    mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
    mkdirSync(realDataDir, { recursive: true });
    mkdirSync(allowedDir, { recursive: true });
    symlinkSync(realDataDir, symlinkDataDir);

    // 在临时目录下创建指向 ~/.ssh 的符号链接（模拟攻击者经临时目录符号链接绕过）
    const tmpBridgeRoot = mkdtempSync(path.join(tmpdir(), 'xkeel-h3-link-'));
    roots.push(tmpBridgeRoot);
    const tmpToSsh = path.join(tmpBridgeRoot, 'x');
    symlinkSync(path.join(fakeHome, '.ssh'), tmpToSsh);

    const { companyDir, cfg, repo } = fixture();
    const checkRejected = (extraReadPath: string, expectedPattern: RegExp, dataDirToUse = symlinkDataDir): void => {
      writeFileSync(
        path.join(cfg, 'projects', 'demo.yaml'),
        `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\nmanager: mgr\nsandbox:\n  extraRead:\n    - ${JSON.stringify(extraReadPath)}\n`,
      );
      assert.throws(
        () => loadCompanyConfig(companyDir, { homeDir: fakeHome, dataDir: dataDirToUse }),
        (e: unknown) => {
          assert.ok(e instanceof ConfigError, `期望拒绝 ${extraReadPath}`);
          assert.match(e.issues.join('\n'), expectedPattern, `路径 ${extraReadPath} 报错应匹配 ${expectedPattern}`);
          return true;
        },
      );
    };

    // 1. /tmp/x 符号链接指向 ~/.ssh 及其子文件
    checkRejected(tmpToSsh, /受保护目录 ~\/\.ssh/);
    checkRejected(path.join(tmpToSsh, 'id_ed25519'), /受保护目录 ~\/\.ssh/);

    // 2. dataDir 本身是 symlink：无论配置 symlink 路径还是 realDataDir 及其子路径均拒绝
    checkRejected(symlinkDataDir, /Daemon 运行态目录/);
    checkRejected(realDataDir, /Daemon 运行态目录/);
    checkRejected(path.join(realDataDir, 'xkeel.db'), /Daemon 运行态目录/);

    // 3. macOS 专属别名：/private/var vs /var，以及 /System/Volumes/Data firmlink
    if (process.platform === 'darwin') {
      const varVariant = realDataDir.startsWith('/private/var/') ? realDataDir.slice('/private'.length) : realDataDir;
      const privateVarVariant = varVariant.startsWith('/var/') ? `/private${varVariant}` : realDataDir;
      checkRejected(privateVarVariant, /Daemon 运行态目录/, varVariant);
      checkRejected(varVariant, /Daemon 运行态目录/, privateVarVariant);

      // /System/Volumes/Data firmlink 指向 ~/.ssh、dataDir 与真实 .xkeel
      const sshReal = path.join(fakeHome, '.ssh');
      checkRejected(`/System/Volumes/Data${sshReal}`, /受保护目录 ~\/\.ssh/);
      checkRejected(`/system/volumes/data${privateVarVariant}`, /Daemon 运行态目录/, varVariant);
      checkRejected(`/System/Volumes/Data${path.join(companyDir, '.xkeel')}`, /工作区配置目录/);
      checkRejected('/System/Volumes/Data', /根目录 \//);
    }

    // 4. 正向用例：合法独立目录正常通过
    writeFileSync(
      path.join(cfg, 'projects', 'demo.yaml'),
      `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\nmanager: mgr\nsandbox:\n  extraRead:\n    - ${JSON.stringify(allowedDir)}\n`,
    );
    const snap = loadCompanyConfig(companyDir, { homeDir: fakeHome, dataDir: symlinkDataDir });
    assert.deepEqual(snap.projects.get('demo')?.sandbox.extraRead, [allowedDir]);
  });
});
