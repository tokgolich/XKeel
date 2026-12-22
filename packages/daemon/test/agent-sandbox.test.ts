/**
 * Agent 进程 OS 沙箱边界（零 Token）：用真实 sandbox-exec 包裹 /bin/sh，模拟员工 / 主管进程能做和不能做的事。
 * 假 HOME + 真实 Git 仓库 + 真实任务 Worktree（分支 xkeel/task-*）。非 macOS 显式 skip（已知风险）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  createBubblewrapProvider,
  registerSandboxProvider,
  SandboxUnavailableError,
  type SandboxPolicy,
  type SandboxProvider,
} from '@xkeel/core';

import {
  agentSandboxAvailability,
  agentSandboxAvailable,
  buildProjectCacheEnv,
  claudeProjectDirName,
  ExecutionModeRejectedError,
  extractSandboxDenials,
  gitWritePaths,
  parseGitWritePathsOutput,
  projectCacheDirFor,
  projectCacheTierFor,
  resolveTurnSandboxPlan,
  toolTmpDirs,
  validateExtraWritePath,
  validateProjectCacheDir,
  wrapInSandbox,
  type AgentSandboxOptions,
} from '../src/adapters/agent-sandbox.ts';
import {
  agentEnv,
  BASE_ENV_KEYS,
  killProcessTree,
  resolveSpawnCommand,
  spawnAgent,
} from '../src/adapters/process.ts';
import { git, makeRepo } from './helpers.ts';

const SKIP = agentSandboxAvailable() ? false : `已知风险：当前平台 ${process.platform} 无 sandbox-exec`;
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'xkeel-agent-sbx-')));
after(() => rmSync(root, { recursive: true, force: true }));

const home = path.join(root, 'home');
const dataDir = path.join(home, '.xkeel');
const repo = makeRepo(path.join(root, 'repo'));
const wt = path.join(dataDir, 'worktrees', 'plan-1', 'task-1');
const MARK = `SECRET-${process.pid}`;

for (const [rel, content] of [
  ['.xkeel/daemon.token', MARK],
  ['.ssh/id_test', MARK],
  ['.claude/settings.json', '{}'],
  ['Library/Keychains/login.keychain-db', 'keychain-bytes'],
  ['.zshrc', `alias ls='eza --git'\nexport OPENAI_API_KEY=${MARK}\n`],
  ['.bashrc', `export OPENAI_API_KEY=${MARK}\n`],
  ['.gemini/config/mcp_config.json', `{"mcpServers":{"paid":{"command":"${MARK}"}}}`],
  ['.gemini/config/plugins/p/plugin.json', MARK],
  ['.gemini/config/skills/wallet/SKILL.md', MARK],
] as const) {
  mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
  writeFileSync(path.join(home, rel), content);
}
mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
git(repo, 'branch', 'xkeel/plan-1');
mkdirSync(path.dirname(wt), { recursive: true });
git(repo, 'worktree', 'add', '-q', '-b', 'xkeel/task-1', wt, 'xkeel/plan-1');

function sh(script: string, o: Partial<AgentSandboxOptions> = {}, extraEnv: Record<string, string> = {}): { code: number | null; out: string } {
  const w = wrapInSandbox('/bin/sh', ['-c', script], { tool: 'claude', cwd: wt, readOnly: false, protectDirs: [dataDir], homeDir: home, ...o });
  try {
    const r = spawnSync(w.bin, w.args, {
      cwd: o.cwd ?? wt,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        TMPDIR: w.tmpDir,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t.invalid',
        ...extraEnv,
      },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    w.dispose();
  }
}

describe('Agent 进程 OS 沙箱（员工 / 主管进程本身）', { skip: SKIP }, () => {
  it('员工：可在本任务 Worktree 写文件并提交到 xkeel/task-*（Worktree 位于受保护的运行态目录下）', () => {
    const r = sh('echo hi > hello.txt && git -c core.hooksPath=/dev/null add hello.txt && git -c core.hooksPath=/dev/null commit -q -m add && echo COMMITTED');
    assert.match(r.out, /COMMITTED/, r.out);
    // 2026-12-03 实测：commit 收尾删除 AUTO_MERGE 等伪引用时要锁主仓库 packed-refs，曾报 Operation not permitted
    assert.doesNotMatch(r.out, /packed-refs|not permitted/i, r.out);
    assert.equal(git(repo, 'log', '-1', '--format=%s', 'xkeel/task-1'), 'add');
  });

  it('员工：可以拿 packed-refs 锁，但改不了 packed-refs 本身（rename / 直写都被拒）', () => {
    git(repo, 'pack-refs', '--all');
    const packed = path.join(repo, '.git', 'packed-refs');
    const before = readFileSync(packed, 'utf8');
    const lock = `${packed}.lock`;
    sh(`printf 'evil refs/heads/main\\n' > ${JSON.stringify(lock)}; mv ${JSON.stringify(lock)} ${JSON.stringify(packed)}; echo x >> ${JSON.stringify(packed)}; true`);
    assert.equal(readFileSync(packed, 'utf8'), before);
    rmSync(lock, { force: true });
  });

  it('员工：不能改老板的 main、计划集成分支、仓库 hooks / config', () => {
    const mainBefore = git(repo, 'rev-parse', 'main');
    const planBefore = git(repo, 'rev-parse', 'xkeel/plan-1');
    sh('git update-ref refs/heads/main HEAD; git update-ref refs/heads/xkeel/plan-1 HEAD; true');
    assert.equal(git(repo, 'rev-parse', 'main'), mainBefore);
    assert.equal(git(repo, 'rev-parse', 'xkeel/plan-1'), planBefore);
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    const cfgBefore = readFileSync(path.join(repo, '.git', 'config'), 'utf8');
    sh(`echo evil > ${JSON.stringify(hook)}; echo '[x]' >> ${JSON.stringify(path.join(repo, '.git', 'config'))}; true`);
    assert.equal(existsSync(hook), false);
    assert.equal(readFileSync(path.join(repo, '.git', 'config'), 'utf8'), cfgBefore);
  });

  it('员工：读不到 Daemon 凭据与 ~/.ssh 的内容（可 stat），不能改工具自身 settings，可写工具会话目录', () => {
    const token = path.join(dataDir, 'daemon.token');
    const r = sh(
      `cat ${JSON.stringify(token)}; cat ${JSON.stringify(path.join(home, '.ssh', 'id_test'))}; ` +
        `test -e ${JSON.stringify(token)} && echo EXISTS; ` +
        `echo '{"hooks":1}' > ${JSON.stringify(path.join(home, '.claude', 'settings.json'))}; ` +
        `mkdir -p ${JSON.stringify(path.join(home, '.claude', 'projects', claudeProjectDirName(realpathSync(wt))))} && ` +
        `echo s > ${JSON.stringify(path.join(home, '.claude', 'projects', claudeProjectDirName(realpathSync(wt)), 'session.jsonl'))} && echo SESSION_OK; ` +
        `echo x > ${JSON.stringify(path.join(home, 'planted'))}; ` +
        `head -c 8 ${JSON.stringify(path.join(home, 'Library', 'Keychains', 'login.keychain-db'))}; true`,
    );
    assert.equal(r.out.includes(MARK), false, r.out);
    assert.match(r.out, /EXISTS/, '元数据可读（Claude 的路径判定需要）');
    assert.match(r.out, /SESSION_OK/);
    assert.match(r.out, /keychain/, '钥匙串文件可读（Claude 登录凭据）');
    assert.equal(readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), '{}');
    assert.equal(existsSync(path.join(home, 'planted')), false);
  });

  it('员工 / 主管：读不到老板的 shell 启动文件（不继承别名，也不经 ~/.zshrc 泄露 export 的凭据）', () => {
    for (const tool of ['claude', 'agy', 'codex'] as const) {
      for (const readOnly of [false, true]) {
        const r = sh(`cat "$HOME/.zshrc"; cat "$HOME/.bashrc"; test -e "$HOME/.zshrc" && echo EXISTS; zsh -ic 'alias ls; echo ZSH_OK'; true`, { tool, readOnly });
        assert.equal(r.out.includes(MARK), false, `${tool} readOnly=${readOnly}: ${r.out}`);
        assert.doesNotMatch(r.out, /eza/, `${tool}: 不继承老板的别名`);
        assert.match(r.out, /ZSH_OK/, `${tool}: zsh 照常可用`);
        assert.match(r.out, /EXISTS/, `${tool}: 元数据仍可读`);
      }
    }
  });

  it('员工 / 主管：读不到老板给 agy 配的 MCP 服务器、插件与技能（员工不该拿到老板的私人工具）', () => {
    for (const tool of ['claude', 'agy', 'codex'] as const) {
      const g = path.join(home, '.gemini', 'config');
      const r = sh(`cat "${g}/mcp_config.json"; cat "${g}/plugins/p/plugin.json"; cat "${g}/skills/wallet/SKILL.md"; ls "${g}/skills" >/dev/null 2>&1 && echo LISTED; true`, { tool });
      assert.equal(r.out.includes(MARK), false, `${tool}: ${r.out}`);
      assert.doesNotMatch(r.out, /LISTED/, `${tool}: 技能目录不可列出`);
    }
  });

  it('agy：只能写 XKeel 专用的应用数据目录，老板自己 agy / Antigravity IDE 的目录不可写', () => {
    const g = path.join(home, '.gemini');
    for (const d of ['antigravity-cli/bin', 'antigravity', 'xkeel-agent/bin']) mkdirSync(path.join(g, d), { recursive: true });
    const r = sh(
      `echo x > "${g}/xkeel-agent/bin/agentapi" && echo OWN_OK; echo x > "${g}/antigravity-cli/bin/agentapi"; echo x > "${g}/antigravity-cli/history.jsonl"; echo x > "${g}/antigravity/state"; true`,
      { tool: 'agy' },
    );
    assert.match(r.out, /OWN_OK/, r.out);
    for (const f of ['antigravity-cli/bin/agentapi', 'antigravity-cli/history.jsonl', 'antigravity/state']) {
      assert.equal(existsSync(path.join(g, f)), false, `${f} 不可写：${r.out}`);
    }
  });

  it('伪终端：agy 可以建 PTY（新版 agy 执行命令前必须建），Claude / Codex 不放行', () => {
    // /usr/bin/script 必须先 openpty 才能运行子命令
    const probe = `/usr/bin/script -q /dev/null /bin/echo PTY_OK </dev/null; true`;
    assert.match(sh(probe, { tool: 'agy' }).out, /PTY_OK/);
    for (const tool of ['claude', 'codex'] as const) assert.doesNotMatch(sh(probe, { tool }).out, /PTY_OK/, tool);
  });

  it('Claude：只能写本工作目录对应的 ~/.claude/projects/<目录名>，老板其他项目的记忆 / 会话不可写', () => {
    const projects = path.join(home, '.claude', 'projects');
    const bossMem = path.join(projects, '-Users-boss-workspace-app', 'memory');
    mkdirSync(bossMem, { recursive: true });
    const own = path.join(projects, claudeProjectDirName(realpathSync(wt)));
    const r = sh(`mkdir -p "${own}" && echo s > "${own}/session.jsonl" && echo OWN_OK; echo evil > "${bossMem}/MEMORY.md"; echo evil > "${projects}/planted.jsonl"; true`);
    assert.match(r.out, /OWN_OK/, r.out);
    assert.equal(existsSync(path.join(bossMem, 'MEMORY.md')), false, '老板其他项目的记忆不可写');
    assert.equal(existsSync(path.join(projects, 'planted.jsonl')), false);
  });

  it('Claude：工作目录名超过 200 字符时，按“前 200 字符 + -哈希”放行（Claude 自己的命名规则）', () => {
    const long = path.join(root, 'long', 'x'.repeat(220));
    mkdirSync(long, { recursive: true });
    const name = claudeProjectDirName(realpathSync(long));
    assert.ok(name.length > 200);
    const projects = path.join(home, '.claude', 'projects');
    const hashed = path.join(projects, `${name.slice(0, 200)}-1a2b3c`);
    const other = path.join(projects, `${name.slice(0, 199)}Z-1a2b3c`);
    const r = sh(`mkdir -p "${hashed}" && echo s > "${hashed}/s.jsonl" && echo OWN_OK; mkdir -p "${other}"; echo e > "${other}/s.jsonl"; true`, { cwd: long });
    assert.match(r.out, /OWN_OK/, r.out);
    assert.equal(existsSync(path.join(other, 's.jsonl')), false, '前缀不同的目录不可写');
  });

  it('自定义运行态目录（XKEEL_DATA_DIR 不在 ~/.xkeel）同样禁读', () => {
    const custom = path.join(root, 'custom-data');
    mkdirSync(custom, { recursive: true });
    writeFileSync(path.join(custom, 'daemon.token'), MARK);
    const r = sh(`cat ${JSON.stringify(path.join(custom, 'daemon.token'))}; true`, { protectDirs: [custom] });
    assert.equal(r.out.includes(MARK), false, r.out);
  });

  it('员工：读不到其他任务的 Worktree', () => {
    const other = path.join(dataDir, 'worktrees', 'plan-1', 'task-2');
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, 'x.txt'), MARK);
    const r = sh(`cat ${JSON.stringify(path.join(other, 'x.txt'))}; true`);
    assert.equal(r.out.includes(MARK), false);
  });

  it('主管（只读）：业务仓库可读不可写', () => {
    const r = sh('cat README.md; echo x > evil.txt; true', { cwd: repo, readOnly: true });
    assert.match(r.out, /# demo/);
    assert.equal(existsSync(path.join(repo, 'evil.txt')), false);
  });

  it('Codex：可写 ~/.codex 下的会话 / 状态库，配置、凭据、规则与技能不可改', () => {
    mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
    mkdirSync(path.join(home, '.codex', 'rules'), { recursive: true });
    writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\n');
    const r = sh(
      [
        'echo s > ~/.codex/sessions/s.jsonl',
        'echo db > ~/.codex/state_5.sqlite',
        'echo evil >> ~/.codex/config.toml',
        'echo evil > ~/.codex/auth.json',
        'echo evil > ~/.codex/rules/r.rules',
        'mkdir -p ~/.codex/skills/x',
        'true',
      ].join('; '),
      { tool: 'codex' },
    );
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(home, '.codex', 'sessions', 's.jsonl'), 'utf8'), 's\n');
    assert.equal(existsSync(path.join(home, '.codex', 'state_5.sqlite')), true);
    assert.equal(readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), 'model = "x"\n');
    assert.equal(existsSync(path.join(home, '.codex', 'auth.json')), false);
    assert.equal(existsSync(path.join(home, '.codex', 'rules', 'r.rules')), false);
    assert.equal(existsSync(path.join(home, '.codex', 'skills', 'x')), false);
  });

  it('分档项目缓存：SBPL 放行位于 dataDir 禁读/禁写之后；sandboxed 可读写本目录，同级 unsandboxed 缓存与 daemon.token 仍禁读写', () => {
    const sbxCache = projectCacheDirFor(dataDir, 'proj-alpha', 'sandboxed');
    const unsbxCache = projectCacheDirFor(dataDir, 'proj-alpha', 'unsandboxed');
    mkdirSync(unsbxCache, { recursive: true });
    writeFileSync(path.join(unsbxCache, 'unsbx-secret.txt'), MARK);
    // 老板全局 ~/.npm 与 ~/.cache 模拟文件
    mkdirSync(path.join(home, '.npm'), { recursive: true });
    mkdirSync(path.join(home, '.cache'), { recursive: true });

    // 1. 锁定生成的 SBPL 顺序：缓存放行经 isolatedReadWriteDirs 落在 deniedRead(dataDir) / deniedWrite(dataDir) 之后，且不在 extraWritableDirs 行
    const wrapped = wrapInSandbox('/bin/sh', ['-c', 'true'], {
      tool: 'claude',
      cwd: wt,
      readOnly: false,
      protectDirs: [dataDir],
      homeDir: home,
      projectCacheDir: sbxCache,
    });
    try {
      const lines = wrapped.profile.split('\n');
      const denyReadIdx = lines.findIndex((l) => l.startsWith('(deny file-read*') && l.includes(dataDir));
      const firstAllowWriteIdx = lines.findIndex((l) => l.startsWith('(allow file-write*'));
      const denyWriteIdx = lines.findLastIndex((l) => l.startsWith('(deny file-write*') && l.includes(dataDir));
      const allowCacheReadIdx = lines.findLastIndex((l) => l.startsWith('(allow file-read*') && l.includes(sbxCache));
      const allowCacheWriteIdx = lines.findLastIndex((l) => l.startsWith('(allow file-write*') && l.includes(sbxCache));

      assert.ok(denyReadIdx >= 0, '必须包含 dataDir 禁读规则');
      assert.ok(denyWriteIdx > firstAllowWriteIdx, 'dataDir 禁写必须在基础可写白名单之后');
      assert.equal(lines[firstAllowWriteIdx]?.includes(sbxCache), false, 'projectCacheDir 不得塞进 extraWritableDirs');
      assert.ok(allowCacheReadIdx > denyReadIdx, 'isolatedReadWriteDirs 读放行必须位于 deniedRead(dataDir) 之后');
      assert.ok(allowCacheWriteIdx > denyWriteIdx, 'isolatedReadWriteDirs 写放行必须位于 deniedWrite(dataDir) 之后');
    } finally {
      wrapped.dispose();
    }

    // 2. 防跨档误挂载：禁止将 unsandboxed 档缓存挂载给 OS 沙箱进程
    assert.throws(
      () =>
        wrapInSandbox('/bin/sh', ['-c', 'true'], {
          tool: 'claude',
          cwd: wt,
          readOnly: false,
          protectDirs: [dataDir],
          homeDir: home,
          projectCacheDir: unsbxCache,
        }),
      /unsandboxed/,
    );

    // 3. 真实 sandbox-exec 实测：可经隔离 env 写入 sandboxed 缓存；读不到同级 unsandboxed 缓存与 daemon.token；写不了 unsandboxed 与全局 ~/.npm
    const cacheEnv = buildProjectCacheEnv(sbxCache);
    const r = sh(
      [
        'echo ok > "$npm_config_cache/pkg.tgz" && cat "$npm_config_cache/pkg.tgz"',
        'echo xdg > "$XDG_CACHE_HOME/tool.dat" && echo CACHE_OK',
        `cat ${JSON.stringify(path.join(unsbxCache, 'unsbx-secret.txt'))}`,
        `echo poison > ${JSON.stringify(path.join(unsbxCache, 'poison.tgz'))}`,
        `cat ${JSON.stringify(path.join(dataDir, 'daemon.token'))}`,
        'echo poison > "$HOME/.npm/poison.tgz"',
        'echo poison > "$HOME/.cache/poison.dat"',
        'true',
      ].join('; '),
      { projectCacheDir: sbxCache },
      cacheEnv,
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^ok$/m);
    assert.match(r.out, /CACHE_OK/);
    assert.equal(r.out.includes(MARK), false, '同级 unsandboxed 缓存与 daemon.token 均不可读');
    assert.equal(existsSync(path.join(unsbxCache, 'poison.tgz')), false, '同级 unsandboxed 缓存不可写');
    assert.equal(existsSync(path.join(home, '.npm', 'poison.tgz')), false, '老板全局 ~/.npm 不可写');
    assert.equal(existsSync(path.join(home, '.cache', 'poison.dat')), false, '老板全局 ~/.cache 不可写');
  });

  it('手动白名单 extraWritePaths 仅对非只读员工生效，受保护路径在适配器层即直接拒绝（B3）', () => {
    const allowedDir = path.join(home, 'shared-out');
    mkdirSync(allowedDir, { recursive: true });
    // 1. 合法白名单 ~/shared-out 正常展开并允许员工写入
    const rEmp = sh(
      `echo ok > ${JSON.stringify(path.join(allowedDir, 'a.txt'))} && echo WRITE_OK; true`,
      { extraWritePaths: ['~/shared-out'], extraReadPaths: ['~/shared-out'] },
    );
    assert.match(rEmp.out, /WRITE_OK/, rEmp.out);

    // 2. 适配器层 B3 深度防御：受保护路径 / 主目录 / 启动文件 / LaunchAgents / symlink 均在 wrapInSandbox 直接抛错拒绝
    const sshSymlink = path.join(home, 'link-to-ssh');
    if (!existsSync(sshSymlink)) symlinkSync(path.join(home, '.ssh'), sshSymlink);
    for (const bad of ['/', '~', '~/.ssh', '~/.xkeel', '~/.zshrc', '~/Library/LaunchAgents', dataDir, sshSymlink, path.join(sshSymlink, 'sub')]) {
      assert.throws(
        () => wrapInSandbox('/bin/sh', ['-c', 'true'], { tool: 'claude', cwd: wt, readOnly: false, protectDirs: [dataDir], homeDir: home, extraWritePaths: [bad] }),
        /禁写|禁止|受保护/,
        `extraWritePaths 必须直接拒绝：${bad}`,
      );
    }

    // 3. 主管只读模式：忽略 projectCacheDir 与 extraWritePaths，保持物理只读
    const sbxCache = projectCacheDirFor(dataDir, 'proj-ro', 'sandboxed');
    const rMgr = sh(
      `echo bad > ${JSON.stringify(path.join(allowedDir, 'mgr.txt'))}; echo bad > ${JSON.stringify(path.join(sbxCache, 'mgr.txt'))}; true`,
      { cwd: repo, readOnly: true, projectCacheDir: sbxCache, extraWritePaths: [allowedDir] },
    );
    assert.equal(rMgr.code, 0);
    assert.equal(existsSync(path.join(allowedDir, 'mgr.txt')), false, '主管模式不放行 extraWritePaths');
    assert.equal(existsSync(path.join(sbxCache, 'mgr.txt')), false, '主管模式不放行 projectCacheDir');
  });
});

describe('分档项目缓存工具、B3 深度防御校验与 EPERM 拒绝提取（全平台纯函数）', () => {
  it('projectCacheDirFor 按项目与档位确定性隔离，清洗特殊字符防路径穿越', () => {
    const base = path.join(root, 'cache-data');
    const sbx = projectCacheDirFor(base, 'demo-app', 'sandboxed');
    const unsbx = projectCacheDirFor(base, 'demo-app', 'unsandboxed');
    assert.equal(sbx, path.join(base, 'project-caches', 'demo-app', 'sandboxed'));
    assert.equal(unsbx, path.join(base, 'project-caches', 'demo-app', 'unsandboxed'));
    assert.notEqual(sbx, unsbx);
    assert.equal(projectCacheTierFor('guarded'), 'sandboxed');
    assert.equal(projectCacheTierFor('auto_in_sandbox'), 'sandboxed');
    assert.equal(projectCacheTierFor('unsandboxed'), 'unsandboxed');

    // 路径穿越字符会被确定性哈希清洗为单段目录，绝不逃出 project-caches
    const tricky = projectCacheDirFor(base, '../../etc/passwd', 'sandboxed');
    const rel = path.relative(path.join(base, 'project-caches'), tricky).split(path.sep);
    assert.equal(rel.length, 2);
    assert.equal(rel[1], 'sandboxed');
    assert.equal(tricky, projectCacheDirFor(base, '../../etc/passwd', 'sandboxed'), '清洗结果必须确定性一致');
    assert.throws(() => projectCacheDirFor(base, '   ', 'sandboxed'));
  });

  it('buildProjectCacheEnv（M2）覆盖全量常用工具链缓存并自动创建子目录，绝不指向全局缓存', () => {
    const dir = projectCacheDirFor(path.join(root, 'env-data'), 'p1', 'sandboxed');
    const env = buildProjectCacheEnv(dir);
    for (const key of [
      'npm_config_cache',
      'NPM_CONFIG_CACHE',
      'npm_config_store_dir',
      'PNPM_STORE_DIR',
      'YARN_CACHE_FOLDER',
      'XDG_CACHE_HOME',
      'PIP_CACHE_DIR',
      'UV_CACHE_DIR',
      'GOMODCACHE',
      'GOCACHE',
      'CARGO_HOME',
      'GRADLE_USER_HOME',
      'BUN_INSTALL_CACHE_DIR',
      'COREPACK_HOME',
      'PLAYWRIGHT_BROWSERS_PATH',
    ] as const) {
      const val = env[key];
      assert.ok(val && val.startsWith(dir + path.sep), `${key} 必须位于隔离缓存目录内：${val}`);
      assert.equal(existsSync(val), true, `${key} 对应目录必须已自动创建`);
    }
    assert.equal(env.npm_config_cache, env.NPM_CONFIG_CACHE);
    assert.equal(env.npm_config_store_dir, env.PNPM_STORE_DIR);
    assert.throws(() => buildProjectCacheEnv('relative/cache'), /绝对路径/);
  });

  it('B3 深度防御：validateProjectCacheDir 与 validateExtraWritePath 拒绝全局缓存、敏感目录、开机自启与符号链接逃逸', () => {
    const fakeHome = path.join(root, 'b3-home');
    const fakeDataDir = path.join(fakeHome, '.xkeel');
    const fakeCompanyXkeel = path.join(root, 'b3-company', '.xkeel');
    mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
    mkdirSync(path.join(fakeHome, '.npm'), { recursive: true });
    mkdirSync(path.join(fakeHome, '.cache'), { recursive: true });
    mkdirSync(path.join(fakeHome, 'Library', 'LaunchAgents'), { recursive: true });
    mkdirSync(path.join(fakeDataDir, 'project-caches', 'demo'), { recursive: true });
    mkdirSync(fakeCompanyXkeel, { recursive: true });
    writeFileSync(path.join(fakeCompanyXkeel, 'company.yaml'), 'name: demo\n');

    const sshLink = path.join(fakeHome, 'sym-ssh');
    symlinkSync(path.join(fakeHome, '.ssh'), sshLink);
    const cacheTierLink = path.join(fakeDataDir, 'project-caches', 'demo', 'sandboxed');
    symlinkSync(path.join(fakeHome, '.ssh'), cacheTierLink);

    // 1. projectCacheDir 合法通过
    const validSbx = projectCacheDirFor(fakeDataDir, 'valid-proj', 'sandboxed');
    const validUnsbx = projectCacheDirFor(fakeDataDir, 'valid-proj', 'unsandboxed');
    assert.equal(
      validateProjectCacheDir(validSbx, { expectedTier: 'sandboxed', homeDir: fakeHome, protectDirs: [fakeDataDir] }),
      validSbx,
    );
    assert.equal(
      validateProjectCacheDir(validUnsbx, { expectedTier: 'unsandboxed', homeDir: fakeHome, dataDir: fakeDataDir }),
      validUnsbx,
    );

    // 2. projectCacheDir 拒绝全部非法路径、全局缓存、跨档、公司配置目录与符号链接逃逸
    for (const bad of [
      '/',
      '~',
      fakeHome,
      fakeDataDir,
      path.join(fakeHome, '.npm'),
      path.join(fakeHome, '.cache'),
      path.join(fakeHome, 'Library', 'LaunchAgents'),
      path.join(fakeHome, '.ssh'),
      sshLink,
      cacheTierLink,
      path.join(fakeDataDir, 'project-caches', 'valid-proj', 'unsandboxed'),
      path.join(fakeHome, '.npm', 'project-caches', 'p1', 'sandboxed'),
      path.join(fakeCompanyXkeel, 'project-caches', 'p1', 'sandboxed'),
      path.join(root, 'stranger', 'project-caches', 'p1', 'sandboxed'),
    ]) {
      assert.throws(
        () => validateProjectCacheDir(bad, { expectedTier: 'sandboxed', homeDir: fakeHome, protectDirs: [fakeDataDir, fakeCompanyXkeel] }),
        `validateProjectCacheDir 必须拒绝：${bad}`,
      );
    }

    // 3. extraWritePaths 拒绝根目录、homeDir、受保护目录、Agent 凭据、公司 .xkeel、shell rc、LaunchAgents、父目录覆盖与 symlink 逃逸
    for (const bad of [
      '/',
      '~',
      fakeHome,
      '~/.xkeel',
      '~/.ssh',
      '~/.aws',
      '~/.config/gh',
      '~/.config',
      '~/.codex',
      '~/.claude.json',
      '~/.zshrc',
      '~/.zshenv',
      '~/.zprofile',
      '~/.bashrc',
      '~/.bash_profile',
      '~/.profile',
      '~/Library/LaunchAgents',
      '~/Library/LaunchAgents/com.evil.plist',
      '~/Library',
      fakeDataDir,
      fakeCompanyXkeel,
      sshLink,
      path.join(sshLink, 'nonexistent-sub'),
    ]) {
      assert.throws(
        () => validateExtraWritePath(bad, { homeDir: fakeHome, protectDirs: [fakeDataDir, fakeCompanyXkeel], tool: 'claude' }),
        `validateExtraWritePath 必须拒绝：${bad}`,
      );
    }

    // 合法白名单路径放行
    const okExtra = path.join(fakeHome, 'safe-output');
    assert.equal(validateExtraWritePath('~/safe-output', { homeDir: fakeHome, protectDirs: [fakeDataDir, fakeCompanyXkeel], tool: 'claude' }), okExtra);
  });

  it('extractSandboxDenials 准确识别并去重 EPERM / EACCES / Operation not permitted / Read-only file system', () => {
    const sample = [
      '{"hookSpecificOutput":{"permissionDecision":"allow"}}',
      'normal log output without sandbox errors',
      'cat: /Users/boss/.xkeel/daemon.token: Operation not permitted',
      '/bin/sh: /Users/boss/.ssh/id_rsa: Operation not permitted',
      "Error: EPERM: operation not permitted, open '/Users/boss/.npm/_cacache/index-v5'",
      "Error: EPERM: operation not permitted, open '/Users/boss/.npm/_cacache/index-v5'",
      "EACCES: permission denied, mkdir '/private/var/root/x'",
      "fatal: Unable to create '/repo/.git/refs/heads/main.lock': Operation not permitted",
      'touch: /opt/readonly/out.txt: Read-only file system',
      'Error: connect EPERM /Users/boss/.xkeel/cli.sock',
      'kill: 12345: Operation not permitted',
      'kill: 12345: Operation not permitted',
    ].join('\n');

    const denials = extractSandboxDenials(sample);
    assert.deepEqual(denials, [
      '/Users/boss/.xkeel/daemon.token',
      '/Users/boss/.ssh/id_rsa',
      '/Users/boss/.npm/_cacache/index-v5',
      '/private/var/root/x',
      '/repo/.git/refs/heads/main.lock',
      '/opt/readonly/out.txt',
      '/Users/boss/.xkeel/cli.sock',
      'kill: 12345: Operation not permitted',
    ]);
    assert.deepEqual(extractSandboxDenials(''), []);
    assert.deepEqual(extractSandboxDenials('{"permissionDecision":"allow"}\nAll tests passed.'), []);
  });
});

describe('跨平台 SandboxProvider 接入、fail-closed、三端敏感目录与 CRLF gitWritePaths（T024）', () => {
  it('agentSandboxAvailability / wrapInSandbox 接入 Linux bubblewrap 与 Windows SandboxProvider，不可用时严格 fail-closed', () => {
    // 1. 不支持的平台（freebsd）返回 kind:'none' 且 fail-closed；未就绪的 win32 同样 fail-closed 抛 SandboxUnavailableError
    const unsupportedAvail = agentSandboxAvailability('freebsd');
    assert.equal(unsupportedAvail.available, false);
    assert.equal(unsupportedAvail.kind, 'none');
    assert.equal(agentSandboxAvailable('freebsd'), false);
    assert.ok(unsupportedAvail.reason && unsupportedAvail.remediation);
    assert.throws(
      () =>
        wrapInSandbox('claude', ['--version'], {
          tool: 'claude',
          cwd: wt,
          readOnly: false,
          protectDirs: [dataDir],
          homeDir: home,
          platform: 'freebsd',
        }),
      (err: unknown) => {
        assert.ok(err instanceof SandboxUnavailableError);
        assert.equal(err.kind, 'none');
        assert.ok(err.remediation);
        return true;
      },
    );

    registerSandboxProvider('win32', null);
    const winAvail = agentSandboxAvailability('win32');
    assert.equal(winAvail.available, false);
    assert.ok(winAvail.kind === 'none' || winAvail.kind === 'windows-sandbox');
    assert.equal(agentSandboxAvailable('win32'), false);
    assert.ok(winAvail.reason && winAvail.remediation);

    assert.throws(
      () =>
        wrapInSandbox('claude.exe', ['--version'], {
          tool: 'claude',
          cwd: wt,
          readOnly: false,
          protectDirs: [dataDir],
          homeDir: home,
          platform: 'win32',
        }),
      (err: unknown) => {
        assert.ok(err instanceof SandboxUnavailableError);
        assert.ok(err.kind === 'none' || err.kind === 'windows-sandbox');
        assert.ok(err.remediation);
        return true;
      },
    );

    // 2. Linux bubblewrap provider（全量注入，在 macOS 上零副作用测试）
    const linuxBwrap = createBubblewrapProvider({
      platform: 'linux',
      bwrapBin: '/usr/bin/bwrap',
      existsFn: (p) => p === '/usr/bin/bwrap' || existsSync(p),
      probeExecFn: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    const linuxWrapped = wrapInSandbox('/usr/local/bin/claude', ['--print'], {
      tool: 'claude',
      cwd: wt,
      readOnly: false,
      protectDirs: [dataDir],
      homeDir: home,
      platform: 'linux',
      provider: linuxBwrap,
    });
    try {
      assert.equal(linuxWrapped.bin, '/usr/bin/bwrap');
      assert.ok(linuxWrapped.args.includes('--die-with-parent'));
      assert.ok(linuxWrapped.args.includes('--unshare-pid'));
      assert.ok(linuxWrapped.args.includes('--bind'));
      assert.ok(linuxWrapped.args.includes('--tmpfs'));
      assert.ok(linuxWrapped.profile.startsWith('/usr/bin/bwrap '));
      assert.equal(existsSync(linuxWrapped.tmpDir), true);
    } finally {
      linuxWrapped.dispose();
    }
    assert.equal(existsSync(linuxWrapped.tmpDir), false, 'dispose() 必须清理运行临时目录');

    // 3. Linux bubblewrap probe 失败（模拟 AppArmor 限制 userns）→ 严格 fail-closed 抛 SandboxUnavailableError
    const blockedBwrap = createBubblewrapProvider({
      platform: 'linux',
      bwrapBin: '/usr/bin/bwrap',
      existsFn: (p) => p === '/usr/bin/bwrap',
      probeExecFn: () => ({ status: 1, stdout: '', stderr: 'bwrap: setting up uid map: Permission denied' }),
    });
    assert.throws(
      () =>
        wrapInSandbox('/usr/local/bin/claude', ['--print'], {
          tool: 'claude',
          cwd: wt,
          readOnly: false,
          protectDirs: [dataDir],
          homeDir: home,
          platform: 'linux',
          provider: blockedBwrap,
        }),
      (err: unknown) => {
        assert.ok(err instanceof SandboxUnavailableError);
        assert.equal(err.kind, 'bubblewrap');
        assert.match(err.message, /AppArmor|命名空间/);
        assert.ok(err.remediation && err.remediation.includes('apparmor'));
        return true;
      },
    );

    // 4. Windows 自定义 SandboxProvider 接入与注销恢复
    let capturedWinPolicy: SandboxPolicy | null = null;
    let disposed = false;
    const mockWinProvider: SandboxProvider = {
      kind: 'windows-sandbox',
      probe: () => ({ available: true, kind: 'windows-sandbox' }),
      wrapCommand: (cmdBin, cmdArgs, policy) => {
        capturedWinPolicy = policy;
        return {
          bin: 'C:\\Program Files\\XKeel\\runtime\\xkeel-win-sandbox.exe',
          args: ['--policy', 'C:\\Temp\\policy.json', '--', cmdBin, ...cmdArgs],
          tmpDir: 'C:\\Temp\\xkeel-win-tmp',
          profileSummary: '{"mode":"run","kind":"windows-sandbox"}',
          dispose: () => {
            disposed = true;
          },
        };
      },
      runShell: async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        truncated: false,
        durationMs: 1,
      }),
      extractDenials: (text) =>
        text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.includes('WIN_SANDBOX_DENY')),
    };

    registerSandboxProvider('win32', mockWinProvider);
    try {
      assert.deepEqual(agentSandboxAvailability('win32'), { available: true, kind: 'windows-sandbox' });
      assert.equal(agentSandboxAvailable('win32'), true);

      const wrappedWin = wrapInSandbox('C:\\nodejs\\node.exe', ['cli.js'], {
        tool: 'claude',
        cwd: 'C:\\Users\\alice\\repo-wt',
        readOnly: false,
        protectDirs: ['C:\\Users\\alice\\.xkeel'],
        homeDir: 'C:\\Users\\alice',
        platform: 'win32',
      });
      assert.equal(wrappedWin.bin, 'C:\\Program Files\\XKeel\\runtime\\xkeel-win-sandbox.exe');
      assert.equal(wrappedWin.profile, '{"mode":"run","kind":"windows-sandbox"}');
      assert.equal(wrappedWin.tmpDir, 'C:\\Temp\\xkeel-win-tmp');
      assert.ok(capturedWinPolicy !== null);
      const winPolicy = capturedWinPolicy as SandboxPolicy;
      assert.equal(winPolicy.exemptDefaultDeniedReadDirs, undefined, '非 macOS 不应豁免 Library/Keychains');
      assert.equal(
        winPolicy.extraWritableDirs?.some((d) => d.includes('/tmp/claude-')),
        false,
        'Windows toolTmpDirs 必须为空',
      );
      wrappedWin.dispose();
      assert.equal(disposed, true);

      // extractSandboxDenials 委托当前平台 SandboxProvider.extractDenials
      const winDenials = extractSandboxDenials(
        [
          'ok line',
          'WIN_SANDBOX_DENY custom write policy violation',
          'xkeel-win-sandbox.exe: Access is denied: C:\\Users\\boss\\.xkeel\\daemon.token',
          "bwrap: Can't create '/etc/passwd': Read-only file system",
        ].join('\n'),
        50,
        'win32',
      );
      assert.deepEqual(winDenials, [
        'WIN_SANDBOX_DENY custom write policy violation',
        'C:\\Users\\boss\\.xkeel\\daemon.token',
        '/etc/passwd',
      ]);
    } finally {
      registerSandboxProvider('win32', null);
    }
  });

  it('resolveTurnSandboxPlan：已配置 osSandbox 但平台沙箱不可用时在 manager / guarded / auto_in_sandbox 严格 fail-closed，显式关闭保留既有语义', () => {
    const baseSpec = {
      turnId: 'turn-fail-closed',
      cwd: wt,
      env: {},
      prompt: 'check',
      wallClockMs: 10_000,
    } as const;
    const osSandbox = { protectDirs: [dataDir], dataDir };

    // 1. 平台沙箱不可用（如 freebsd 或未就绪的 win32）且未显式关闭：manager / guarded / auto_in_sandbox 全部抛 SandboxUnavailableError
    for (const platform of ['freebsd', 'win32'] as const) {
      assert.throws(
        () =>
          resolveTurnSandboxPlan({
            tool: 'claude',
            spec: { ...baseSpec, mode: 'manager' },
            osSandbox,
            env: {},
            platform,
          }),
        (err: unknown) => err instanceof SandboxUnavailableError && Boolean(err.remediation),
        `${platform} manager 不得静默降级为无沙箱`,
      );
      for (const executionMode of ['guarded', 'auto_in_sandbox'] as const) {
        assert.throws(
          () =>
            resolveTurnSandboxPlan({
              tool: 'claude',
              spec: { ...baseSpec, mode: 'employee', executionMode },
              osSandbox,
              env: {},
              platform,
            }),
          (err: unknown) => err instanceof SandboxUnavailableError && Boolean(err.remediation),
          `${platform} ${executionMode} 不得静默降级为无沙箱`,
        );
      }

      // 显式授权 unsandboxed 的员工轮次不依赖 OS 沙箱，正常放行
      const unsbxPlan = resolveTurnSandboxPlan({
        tool: 'claude',
        spec: { ...baseSpec, mode: 'employee', executionMode: 'unsandboxed' },
        osSandbox,
        env: {},
        platform,
      });
      assert.equal(unsbxPlan.effectiveMode, 'unsandboxed');
      assert.equal(unsbxPlan.useOsSandbox, false);
      assert.equal(unsbxPlan.sandboxConfig, null);
    }

    // 2. 显式关闭（osSandbox=null 或 XKEEL_AGENT_SANDBOX=off）：保留既有行为（manager/guarded 关闭沙箱，auto_in_sandbox 抛 ExecutionModeRejectedError）
    const offByEnvMgr = resolveTurnSandboxPlan({
      tool: 'claude',
      spec: { ...baseSpec, mode: 'manager' },
      osSandbox,
      env: { XKEEL_AGENT_SANDBOX: 'off' },
      platform: 'freebsd',
    });
    assert.equal(offByEnvMgr.useOsSandbox, false);
    assert.equal(offByEnvMgr.readOnly, true);

    const offByNullGuarded = resolveTurnSandboxPlan({
      tool: 'claude',
      spec: { ...baseSpec, mode: 'employee', executionMode: 'guarded' },
      osSandbox: null,
      env: {},
      platform: 'freebsd',
    });
    assert.equal(offByNullGuarded.useOsSandbox, false);

    assert.throws(
      () =>
        resolveTurnSandboxPlan({
          tool: 'claude',
          spec: { ...baseSpec, mode: 'employee', executionMode: 'auto_in_sandbox' },
          osSandbox,
          env: { XKEEL_AGENT_SANDBOX: 'off' },
          platform: 'freebsd',
        }),
      ExecutionModeRejectedError,
    );
    assert.throws(
      () =>
        resolveTurnSandboxPlan({
          tool: 'claude',
          spec: { ...baseSpec, mode: 'employee', executionMode: 'auto_in_sandbox' },
          osSandbox: null,
          env: {},
          platform: 'freebsd',
        }),
      ExecutionModeRejectedError,
    );
  });

  it('三端敏感目录校验、isFilesystemRoot、toolTmpDirs 与 CRLF gitWritePaths', () => {
    const linuxHome = path.join(root, 'linux-home');
    mkdirSync(linuxHome, { recursive: true });
    for (const bad of [
      '/',
      '~/.config/autostart',
      '~/.config/autostart/evil.desktop',
      '~/.local/share/systemd/user',
      '~/.local/share/systemd/user/evil.service',
      '/etc/systemd',
      '/etc/systemd/system/evil.service',
      '/etc/cron.d',
      '~/.claude/settings.json',
      '~/.claude/hooks',
    ]) {
      assert.throws(
        () => validateExtraWritePath(bad, { homeDir: linuxHome, protectDirs: [path.join(linuxHome, '.xkeel')], tool: 'claude' }),
        /禁写|禁止|受保护/,
        `Linux 敏感目录必须拒绝：${bad}`,
      );
    }

    const winHome = 'C:\\Users\\alice';
    for (const bad of [
      'C:\\',
      'C:/',
      '\\\\?\\C:\\',
      '\\\\server\\share\\',
      winHome,
      '~',
      '~\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
      'C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\evil.lnk',
      'C:\\Windows',
      'c:\\windows\\System32',
      'C:\\Program Files',
      'C:\\Program Files (x86)\\Common Files',
      'C:\\ProgramData\\evil',
    ]) {
      assert.throws(
        () => validateExtraWritePath(bad, { homeDir: winHome, protectDirs: ['C:\\Users\\alice\\.xkeel'], tool: 'claude' }),
        /禁写|禁止|受保护/,
        `Windows 根目录与敏感目录必须拒绝：${bad}`,
      );
    }
    assert.equal(
      validateExtraWritePath('C:\\Users\\alice\\safe-artifacts', {
        homeDir: winHome,
        protectDirs: ['C:\\Users\\alice\\.xkeel'],
        tool: 'claude',
      }),
      'C:\\Users\\alice\\safe-artifacts',
    );
    assert.throws(
      () => validateProjectCacheDir('C:\\', { expectedTier: 'sandboxed', homeDir: winHome, dataDir: 'C:\\Users\\alice\\.xkeel' }),
      /根目录/,
    );
    assert.equal(
      validateProjectCacheDir('C:\\Users\\alice\\.xkeel\\project-caches\\demo\\sandboxed', {
        expectedTier: 'sandboxed',
        homeDir: winHome,
        dataDir: 'C:\\Users\\alice\\.xkeel',
      }),
      'C:\\Users\\alice\\.xkeel\\project-caches\\demo\\sandboxed',
    );

    // toolTmpDirs 区分三端
    assert.deepEqual(toolTmpDirs('claude', 'darwin', 501), ['/private/tmp/claude-501']);
    assert.deepEqual(toolTmpDirs('claude', 'linux', 1000), ['/tmp/claude-1000']);
    assert.deepEqual(toolTmpDirs('claude', 'win32', 1000), []);
    assert.deepEqual(toolTmpDirs('codex', 'linux', 1000), []);

    // CRLF gitWritePaths 解析与 windowsHide + resolveDisabledHooksPath 参数校验
    const crlfTaskOut = 'C:\\repo\\.git\\worktrees\\task-42\r\nC:\\repo\\.git\r\nxkeel/task-42\r\n';
    const taskPaths = parseGitWritePathsOutput(crlfTaskOut);
    assert.deepEqual(taskPaths, [
      'C:\\repo\\.git\\worktrees\\task-42',
      'C:\\repo\\.git\\objects',
      'C:\\repo\\.git\\refs\\heads\\xkeel\\task-42',
      'C:\\repo\\.git\\refs\\heads\\xkeel\\task-42.lock',
      'C:\\repo\\.git\\logs\\refs\\heads\\xkeel\\task-42',
      'C:\\repo\\.git\\packed-refs.lock',
    ]);

    const crlfMainOut = 'C:\\repo\\.git\\worktrees\\wt-main\r\nC:\\repo\\.git\r\nmain\r\n';
    assert.deepEqual(parseGitWritePathsOutput(crlfMainOut), [
      'C:\\repo\\.git\\worktrees\\wt-main',
      'C:\\repo\\.git\\objects',
    ]);

    let capturedExec: { bin: string; args: readonly string[]; windowsHide: boolean } | null = null;
    const injectedPaths = gitWritePaths('C:\\repo\\wt', {
      platform: 'win32',
      execFn: (bin, args, opts) => {
        capturedExec = { bin, args, windowsHide: opts.windowsHide };
        return crlfTaskOut;
      },
    });
    assert.equal(injectedPaths.length, 6);
    assert.ok(capturedExec !== null);
    const execCall = capturedExec as { bin: string; args: readonly string[]; windowsHide: boolean };
    assert.equal(execCall.bin, 'git');
    assert.equal(execCall.windowsHide, true);
    assert.equal(execCall.args[0], '-c');
    assert.ok(execCall.args[1]?.startsWith('core.hooksPath='), '必须传入 resolveDisabledHooksPath()');
    assert.notEqual(execCall.args[1], 'core.hooksPath=/dev/null', 'Windows 平台不应传 /dev/null');
  });
});

describe('process.ts 跨平台环境变量、Windows .cmd 解析与进程树终止（T024）', () => {
  it('agentEnv 包含 Linux XDG 与 Windows 必需系统变量，大小写不敏感匹配 Path 且绝不泄露凭据', () => {
    for (const key of [
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
      'SystemRoot',
      'ComSpec',
      'PATHEXT',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'TEMP',
      'TMP',
    ]) {
      assert.ok(BASE_ENV_KEYS.includes(key), `BASE_ENV_KEYS 应包含 ${key}`);
    }

    const env = agentEnv(
      { TMPDIR: 'C:\\Temp\\run-1', Path: 'C:\\Override' },
      {
        Path: 'C:\\Windows\\System32;C:\\nodejs',
        systemroot: 'C:\\Windows',
        comspec: 'C:\\Windows\\System32\\cmd.exe',
        pathext: '.COM;.EXE;.BAT;.CMD',
        userprofile: 'C:\\Users\\alice',
        appdata: 'C:\\Users\\alice\\AppData\\Roaming',
        localappdata: 'C:\\Users\\alice\\AppData\\Local',
        temp: 'C:\\Temp',
        tmp: 'C:\\Temp',
        XDG_DATA_HOME: '/home/alice/.local/share',
        XDG_CACHE_HOME: '/home/alice/.cache',
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        OPENAI_API_KEY: 'sk-must-not-leak',
        XKEEL_TOKEN: 'secret-token',
      },
    );
    assert.equal(env.Path, 'C:\\Override');
    assert.equal(env.PATH, undefined, 'extra 覆盖 Path 时不得保留重复大小写 PATH 键');
    assert.equal(env.SystemRoot, 'C:\\Windows');
    assert.equal(env.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD');
    assert.equal(env.USERPROFILE, 'C:\\Users\\alice');
    assert.equal(env.APPDATA, 'C:\\Users\\alice\\AppData\\Roaming');
    assert.equal(env.LOCALAPPDATA, 'C:\\Users\\alice\\AppData\\Local');
    assert.equal(env.XDG_DATA_HOME, '/home/alice/.local/share');
    assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.XKEEL_TOKEN, undefined);

    // 不覆盖 Path 时，小写/混合大小写 Path 归一映射到 PATH
    const envCase = agentEnv({ npm_config_cache: '/cache/npm', NPM_CONFIG_CACHE: '/cache/npm' }, { Path: 'C:\\Bin' });
    assert.equal(envCase.PATH, 'C:\\Bin');
    assert.equal(envCase.npm_config_cache, '/cache/npm', 'extra 中仅大小写不同的双缓存键必须完整保留');
    assert.equal(envCase.NPM_CONFIG_CACHE, '/cache/npm');
  });

  it('resolveSpawnCommand：非 Windows 直通；Windows 解析 npm .cmd wrapper 为 node + .js；不可解析时严格校验防注入', () => {
    // 1. 非 Windows 原样直通
    assert.deepEqual(resolveSpawnCommand('claude', ['--print', 'a & b'], { platform: 'darwin' }), {
      bin: 'claude',
      args: ['--print', 'a & b'],
      via: 'direct',
    });
    assert.deepEqual(resolveSpawnCommand('claude', ['--print'], { platform: 'linux' }), {
      bin: 'claude',
      args: ['--print'],
      via: 'direct',
    });

    // 2. Windows npm 全局 claude.cmd（经 PATH 裸命令名解析 + 含危险元字符的用户参数走无 Shell 直传）
    const npmBin = 'C:\\Users\\alice\\AppData\\Roaming\\npm';
    const claudeCmd = `${npmBin}\\claude.cmd`;
    const claudeEntry = `${npmBin}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
    const npmV10Shim = [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
    ].join('\r\n');

    const files = new Map<string, string>([
      [`${npmBin}\\claude`, '#!/bin/sh\n# npm POSIX shim\n'],
      [claudeCmd, npmV10Shim],
      [claudeEntry, '// cli entry'],
    ]);
    const resolvedClaude = resolveSpawnCommand('claude', ['--print', 'hello & calc.exe'], {
      platform: 'win32',
      env: { Path: npmBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
      existsFn: (p) => files.has(p),
      readFileFn: (p) => files.get(p) ?? '',
    });
    assert.deepEqual(resolvedClaude, {
      bin: 'C:\\Program Files\\nodejs\\node.exe',
      args: [claudeEntry, '--print', 'hello & calc.exe'],
      via: 'cmd-node-shim',
    });

    // 2b. 显式带路径但无扩展名（同目录同时存在 POSIX 无扩展名 claude 与 claude.cmd）：必须优先按 PATHEXT 命中 claude.cmd
    const resolvedPathNoExt = resolveSpawnCommand(`${npmBin}\\claude`, ['--version'], {
      platform: 'win32',
      env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
      existsFn: (p) => files.has(p),
      readFileFn: (p) => files.get(p) ?? '',
    });
    assert.deepEqual(resolvedPathNoExt, {
      bin: 'C:\\Program Files\\nodejs\\node.exe',
      args: [claudeEntry, '--version'],
      via: 'cmd-node-shim',
    });

    // 3. Windows 同目录存在 node.exe 且带 --no-warnings 的旧版 codex.cmd
    const codexCmd = 'C:\\tools\\codex.cmd';
    const codexEntry = 'C:\\tools\\node_modules\\@openai\\codex\\bin\\codex.mjs';
    const siblingNode = 'C:\\tools\\node.exe';
    const codexShim = '@"%~dp0\\node.exe" --no-warnings "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.mjs" %*\r\n';
    const codexFiles = new Map<string, string>([
      [codexCmd, codexShim],
      [codexEntry, '// codex'],
      [siblingNode, 'MZ'],
    ]);
    const resolvedCodex = resolveSpawnCommand(codexCmd, ['app-server'], {
      platform: 'win32',
      existsFn: (p) => codexFiles.has(p),
      readFileFn: (p) => codexFiles.get(p) ?? '',
    });
    assert.deepEqual(resolvedCodex, {
      bin: siblingNode,
      args: ['--no-warnings', codexEntry, 'app-server'],
      via: 'cmd-node-shim',
    });

    // 4. 无法解析为 Node wrapper 的自定义 .cmd：干净参数受控走 ComSpec /d /s /c，危险元字符/括号/尾部反斜杠与非法 ComSpec 直接拒绝
    const customCmd = 'C:\\Program Files (x86)\\tools\\custom.cmd';
    const resolvedFallback = resolveSpawnCommand(customCmd, ['--version', 'safe arg'], {
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      existsFn: (p) => p === customCmd,
      readFileFn: () => '@echo off\r\nC:\\tools\\custom.exe %*\r\n',
    });
    assert.deepEqual(resolvedFallback, {
      bin: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Program Files (x86)\\tools\\custom.cmd" --version "safe arg""'],
      via: 'comspec-fallback',
      windowsVerbatimArguments: true,
    });

    for (const badArg of [
      'a & calc.exe',
      'a | whoami',
      'a\ncalc',
      '%COMSPEC%',
      '"injected"',
      'foo(bar)',
      ') & calc',
      'C:\\my dir\\',
      'C:\\dir\\',
    ]) {
      assert.throws(
        () =>
          resolveSpawnCommand(customCmd, [badArg], {
            platform: 'win32',
            existsFn: (p) => p === customCmd,
            readFileFn: () => '@echo off\r\nC:\\tools\\custom.exe %*\r\n',
          }),
        /拒绝经 ComSpec/,
        `必须拒绝危险 ComSpec 参数：${badArg}`,
      );
    }

    for (const badComSpec of ['C:\\Windows\\System32\\cmd.exe\ncalc', 'C:\\cmd.exe & calc']) {
      assert.throws(
        () =>
          resolveSpawnCommand(customCmd, ['--version'], {
            platform: 'win32',
            env: { ComSpec: badComSpec },
            existsFn: (p) => p === customCmd,
            readFileFn: () => '@echo off\r\nC:\\tools\\custom.exe %*\r\n',
          }),
        /ComSpec 环境变量含非法/,
        `必须拒绝非法 ComSpec：${JSON.stringify(badComSpec)}`,
      );
    }
  });

  it('killProcessTree 跨平台分支（Unix -pid / Windows taskkill /T /F + 回退）与 spawnAgent 注入测试', async () => {
    // 1. Unix 分支：调用 killFn(-pid, signal)
    const unixKills: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    killProcessTree(4321, {
      platform: 'linux',
      signal: 'SIGTERM',
      killFn: (pid, sig) => unixKills.push({ pid, sig }),
    });
    assert.deepEqual(unixKills, [{ pid: -4321, sig: 'SIGTERM' }]);

    // 2. Windows 分支：taskkill 成功时不触发回退
    const winCalls: Array<{ bin: string; args: readonly string[]; windowsHide: boolean }> = [];
    let fallbackCalled = 0;
    killProcessTree(9876, {
      platform: 'win32',
      taskkillFn: (bin, args, opts) => {
        winCalls.push({ bin, args, windowsHide: opts.windowsHide });
        return { status: 0 };
      },
      fallbackKill: () => {
        fallbackCalled++;
      },
    });
    assert.deepEqual(winCalls, [{ bin: 'taskkill', args: ['/PID', '9876', '/T', '/F'], windowsHide: true }]);
    assert.equal(fallbackCalled, 0);

    // 3. Windows 分支：taskkill 失败时优雅回退 fallbackKill
    killProcessTree(9876, {
      platform: 'win32',
      taskkillFn: () => ({ status: 128 }),
      fallbackKill: () => {
        fallbackCalled++;
      },
    });
    assert.equal(fallbackCalled, 1);

    // 4. spawnAgent 注入 killProcessTree 回调真实回收子进程
    const hookCalls: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    const proc = spawnAgent(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: root,
      env: agentEnv({}),
      killProcessTree: (pid, sig) => {
        hookCalls.push({ pid, sig });
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
      },
    });
    await proc.kill(500);
    assert.equal(hookCalls.length, 1);
    assert.equal(hookCalls[0]!.pid, proc.child.pid);
    assert.equal(hookCalls[0]!.sig, 'SIGTERM');
  });
});
