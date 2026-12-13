/**
 * Agent 进程 OS 沙箱边界（零 Token）：用真实 sandbox-exec 包裹 /bin/sh，模拟员工 / 主管进程能做和不能做的事。
 * 假 HOME + 真实 Git 仓库 + 真实任务 Worktree（分支 minkgo/task-*）。非 macOS 显式 skip（已知风险）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { agentSandboxAvailable, claudeProjectDirName, wrapInSandbox, type AgentSandboxOptions } from '../src/adapters/agent-sandbox.ts';
import { git, makeRepo } from './helpers.ts';

const SKIP = agentSandboxAvailable() ? false : `已知风险：当前平台 ${process.platform} 无 sandbox-exec`;
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'minkgo-agent-sbx-')));
after(() => rmSync(root, { recursive: true, force: true }));

const home = path.join(root, 'home');
const dataDir = path.join(home, '.minkgo');
const repo = makeRepo(path.join(root, 'repo'));
const wt = path.join(dataDir, 'worktrees', 'plan-1', 'task-1');
const MARK = `SECRET-${process.pid}`;

for (const [rel, content] of [
  ['.minkgo/daemon.token', MARK],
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
git(repo, 'branch', 'minkgo/plan-1');
mkdirSync(path.dirname(wt), { recursive: true });
git(repo, 'worktree', 'add', '-q', '-b', 'minkgo/task-1', wt, 'minkgo/plan-1');

function sh(script: string, o: Partial<AgentSandboxOptions> = {}): { code: number | null; out: string } {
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
      },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    w.dispose();
  }
}

describe('Agent 进程 OS 沙箱（员工 / 主管进程本身）', { skip: SKIP }, () => {
  it('员工：可在本任务 Worktree 写文件并提交到 minkgo/task-*（Worktree 位于受保护的运行态目录下）', () => {
    const r = sh('echo hi > hello.txt && git -c core.hooksPath=/dev/null add hello.txt && git -c core.hooksPath=/dev/null commit -q -m add && echo COMMITTED');
    assert.match(r.out, /COMMITTED/, r.out);
    // 2026-12-03 实测：commit 收尾删除 AUTO_MERGE 等伪引用时要锁主仓库 packed-refs，曾报 Operation not permitted
    assert.doesNotMatch(r.out, /packed-refs|not permitted/i, r.out);
    assert.equal(git(repo, 'log', '-1', '--format=%s', 'minkgo/task-1'), 'add');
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
    const planBefore = git(repo, 'rev-parse', 'minkgo/plan-1');
    sh('git update-ref refs/heads/main HEAD; git update-ref refs/heads/minkgo/plan-1 HEAD; true');
    assert.equal(git(repo, 'rev-parse', 'main'), mainBefore);
    assert.equal(git(repo, 'rev-parse', 'minkgo/plan-1'), planBefore);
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

  it('agy：只能写 MinkGo 专用的应用数据目录，老板自己 agy / Antigravity IDE 的目录不可写', () => {
    const g = path.join(home, '.gemini');
    for (const d of ['antigravity-cli/bin', 'antigravity', 'minkgo-agent/bin']) mkdirSync(path.join(g, d), { recursive: true });
    const r = sh(
      `echo x > "${g}/minkgo-agent/bin/agentapi" && echo OWN_OK; echo x > "${g}/antigravity-cli/bin/agentapi"; echo x > "${g}/antigravity-cli/history.jsonl"; echo x > "${g}/antigravity/state"; true`,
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

  it('自定义运行态目录（MINKGO_DATA_DIR 不在 ~/.minkgo）同样禁读', () => {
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
});
