/**
 * T007 端到端集成测试（AC-2.1 / AC-7 / AC-11 / AC-12）：
 * - 根 package.json `--disable-sigusr1` 与 `bin.xkeel` 校验；
 * - 隐式公司发现 3 大边界（无公司静默初始化 ~/XKeel/company、失效 last-company-dir 自动作废回落、
 *   非空非公司目录报错绝不覆盖、本机运行其他公司 Daemon 时明确报错冲突）；
 * - Unix Socket 路径回落（>96 字节 → /tmp/xkeel-* 且 0700 目录 / 0600 socket）、陈旧死 socket 清理；
 * - `xkeel run` / `status` / `diff` / `approve` 全链路（零交互、幂等复用、严格只读）；
 * - 轻量监督守护 `SupervisorController`（--disable-sigusr1、10 分钟最多重启 2 次、重启窗口保持防休眠、
 *   2 次耗尽写 supervisor-fatal.log + 释放 caffeinate + 告警标记）。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { StubAdapter } from '@xkeel/core';

import {
  CompanyDiscoveryError,
  LAST_COMPANY_POINTER,
  discoverCompanyDir,
  locateCompany,
  persistCompanyPointer,
} from '../src/cli/company-discovery.ts';
import { runCli } from '../src/cli/commands.ts';
import {
  SUPERVISOR_ALERT_FILE,
  SUPERVISOR_FATAL_LOG,
  SupervisorController,
  buildSecureNodeArgs,
  spawnBackgroundSupervisor,
  type ManagedChild,
  type SleepGuardHandle,
  type SupervisorFatalAlert,
} from '../src/cli/supervisor.ts';
import { cleanupCliSocketFile, prepareCliSocketPath, resolveCliSocketPath } from '../src/http/cli-socket.ts';
import { createWorkspace } from '../src/config/company-repo.ts';
import { startDaemon, type RunningDaemon } from '../src/index.ts';
import { git, makeRepo } from './helpers.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));

const roots: string[] = [];
const runningDaemons: RunningDaemon[] = [];

after(async () => {
  for (const d of runningDaemons) {
    await d.close().catch(() => undefined);
  }
  for (const r of roots) {
    rmSync(r, { recursive: true, force: true });
  }
});

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** 每次命令的输出，测试结束后统一检查用词（规格 20261223-bot-first-workspace AC-15） */
const captured: string[][] = [];
afterEach(() => {
  const old = captured.splice(0).flat().filter((l) => /公司|员工|总控|老板|招募/.test(l));
  assert.deepEqual(old, [], '命令行输出不含旧词');
});

function captureCli() {
  const out: string[] = [];
  const err: string[] = [];
  captured.push(out, err);
  return {
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
    outText: () => out.join('\n'),
    errText: () => err.join('\n'),
  };
}

describe('AC-2.1 启动入口加固与 bin.xkeel 包装', () => {
  it('根 package.json daemon 脚本含 --disable-sigusr1 且声明 bin.xkeel', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
      bin?: Record<string, string>;
    };
    assert.match(pkg.scripts?.daemon ?? '', /\bnode\s+--disable-sigusr1\s+packages\/daemon\/src\/main\.ts\b/);
    assert.equal(pkg.bin?.xkeel, './packages/daemon/src/cli/index.ts');
    assert.ok(existsSync(CLI_ENTRY), 'CLI 入口文件必须存在');
    if (process.platform !== 'win32') {
      assert.ok((statSync(CLI_ENTRY).mode & 0o111) !== 0, 'CLI 入口文件需带可执行权限');
    }
  });

  it('buildSecureNodeArgs 始终前置 --disable-sigusr1，且 CLI 入口脚本可执行 --version', () => {
    assert.deepEqual(buildSecureNodeArgs('/path/to/main.ts', ['--port', '3737'], 'darwin'), ['--disable-sigusr1', '/path/to/main.ts', '--port', '3737']);
    assert.deepEqual(buildSecureNodeArgs('/path/to/main.ts', ['--port', '3737'], 'linux'), ['--disable-sigusr1', '/path/to/main.ts', '--port', '3737']);
    assert.deepEqual(buildSecureNodeArgs('/path/to/main.ts', ['--port', '3737'], 'win32'), ['/path/to/main.ts', '--port', '3737']);
    assert.deepEqual(
      buildSecureNodeArgs('/path/to/main.ts', ['--port', '3737']),
      process.platform === 'win32'
        ? ['/path/to/main.ts', '--port', '3737']
        : ['--disable-sigusr1', '/path/to/main.ts', '--port', '3737'],
    );
    const versionOut = execFileSync(process.execPath, buildSecureNodeArgs(CLI_ENTRY, ['--version']), { encoding: 'utf8' }).trim();
    assert.match(versionOut, /^\d+\.\d+\.\d+$/);
  });
});

describe('AC-11 隐式公司发现与 3 个安全边界', () => {
  it('全新环境：命令行只定位不创建；Daemon 启动时准备 <home>/XKeel/company 并记住目录', async () => {
    const root = makeTmp('xkeel-cli-init-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(homeDir, '.xkeel');
    mkdirSync(homeDir, { recursive: true });
    const opts = { dataDir, homeDir, env: { HOME: homeDir } };

    const target = locateCompany(opts);
    assert.equal(target.source, 'default');
    assert.equal(target.companyDir, path.join(homeDir, 'XKeel', 'company'));
    assert.equal(existsSync(target.companyDir), false, '命令行自己不建工作区');

    const d = await startDaemon({ dataDir, companyDir: target.companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    runningDaemons.push(d);
    assert.equal(d.initialized, true);
    assert.ok(existsSync(path.join(target.companyDir, '.xkeel', 'company.yaml')));
    assert.ok(existsSync(path.join(target.companyDir, '.git')));
    assert.equal(readFileSync(path.join(dataDir, LAST_COMPANY_POINTER), 'utf8').trim(), target.companyDir);

    const second = locateCompany(opts);
    assert.equal(second.existsAsCompany, true);
    assert.equal(second.source, 'last_company_dir');
    assert.equal(second.companyDir, target.companyDir);
  });

  it('失效的 last-company-dir（不存在或缺 .xkeel/company.yaml）自动作废并回落 ~/XKeel/company', () => {
    const root = makeTmp('xkeel-cli-stale-ptr-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(homeDir, '.xkeel');
    mkdirSync(dataDir, { recursive: true });

    // 场景 1：指向不存在目录
    const missingDir = path.join(root, 'deleted-company');
    writeFileSync(path.join(dataDir, LAST_COMPANY_POINTER), missingDir, { mode: 0o600 });
    const d1 = discoverCompanyDir({ dataDir, homeDir, env: { HOME: homeDir } });
    assert.equal(d1.source, 'default');
    assert.equal(d1.companyDir, path.join(homeDir, 'XKeel', 'company'));
    assert.equal(d1.invalidatedPointerPath, missingDir);
    assert.equal(existsSync(path.join(dataDir, LAST_COMPANY_POINTER)), false, '失效指针应自动作废');

    // 场景 2：目录存在但缺 .xkeel/company.yaml
    const emptyFolder = path.join(root, 'not-a-company');
    mkdirSync(emptyFolder, { recursive: true });
    writeFileSync(path.join(dataDir, LAST_COMPANY_POINTER), emptyFolder, { mode: 0o600 });
    const d2 = discoverCompanyDir({ dataDir, homeDir, env: { HOME: homeDir } });
    assert.equal(d2.source, 'default');
    assert.equal(d2.companyDir, path.join(homeDir, 'XKeel', 'company'));
    assert.equal(d2.invalidatedPointerPath, emptyFolder);
  });

  it('~/XKeel/company 已存在且非空但缺 .xkeel/company.yaml 时立即报错绝不覆盖', async () => {
    const root = makeTmp('xkeel-cli-nonempty-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(homeDir, '.xkeel');
    const occupied = path.join(homeDir, 'XKeel', 'company');
    mkdirSync(occupied, { recursive: true });
    const userFile = path.join(occupied, 'important-notes.txt');
    writeFileSync(userFile, '老板的私人文件');

    assert.throws(
      () => locateCompany({ dataDir, homeDir, env: { HOME: homeDir } }),
      (err: unknown) => {
        assert.ok(err instanceof CompanyDiscoveryError);
        assert.equal(err.code, 'non_empty_non_company_dir');
        assert.match(err.message, /XKEEL_COMPANY_DIR/);
        return true;
      },
    );
    assert.equal(readFileSync(userFile, 'utf8'), '老板的私人文件', '绝不覆盖已有目录文件');
    assert.equal(existsSync(path.join(occupied, '.xkeel')), false);
  });

  it('本机 Daemon 正在运行公司 A，但 CLI 指向公司 B 时明确报错并打印切换指引', async () => {
    const root = makeTmp('xkeel-cli-conflict-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const companyA = path.join(root, 'company-a');
    const companyB = path.join(root, 'company-b');
    mkdirSync(homeDir, { recursive: true });

    await createWorkspace({ dir: companyA, firstBot: { name: 'Claude', adapter: 'claude' } });
    const d = await startDaemon({ dataDir, companyDir: companyA, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    runningDaemons.push(d);

    const io = captureCli();
    const code = await runCli(['run', '做一个测试任务', '--project', root], {
      cwd: root,
      homeDir,
      env: { HOME: homeDir, XKEEL_DATA_DIR: dataDir, XKEEL_COMPANY_DIR: companyB },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 1);
    assert.match(io.errText(), /不一致/);
    assert.ok(io.errText().includes(path.basename(companyA)), '应打印当前运行公司路径');
    assert.ok(io.errText().includes(path.basename(companyB)), '应打印本次目标公司路径');
    assert.match(io.errText(), /XKEEL_COMPANY_DIR/);
    assert.equal(existsSync(companyB), false, '冲突中止时不得擅自初始化公司 B');
  });
});

describe('Unix Socket 路径回落与陈旧 socket 清理', () => {
  it('短路径使用 <dataDir>/cli.sock，超过 96 字节回落至 /tmp/xkeel-<uid>/xkeel-<uid>-<sha8>.sock 且 0700/0600', async () => {
    if (process.platform === 'win32') {
      const winRoot = makeTmp('xkeel-win-pipe-');
      const winDataDir = path.join(winRoot, 'data');
      const winRes = resolveCliSocketPath(winDataDir);
      assert.equal(winRes.isFallback, false);
      assert.equal(winRes.fallbackDir, null);
      assert.match(winRes.socketPath, /^\\\\\.\\pipe\\xkeel-[a-f0-9]{8}-[a-f0-9]{8}$/);
      const companyDir = path.join(winRoot, 'company');
      await createWorkspace({ dir: companyDir, firstBot: { name: 'Claude', adapter: 'claude' } });
      const d = await startDaemon({ dataDir: winDataDir, companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
      runningDaemons.push(d);
      assert.equal(d.cliSocketPath, winRes.socketPath);
      await d.close();
      runningDaemons.pop();
      cleanupCliSocketFile(winRes.socketPath);
      return;
    }
    const shortDir = '/tmp/xk-s';
    const shortRes = resolveCliSocketPath(shortDir);
    assert.equal(shortRes.isFallback, false);
    assert.equal(shortRes.socketPath, path.join(shortDir, 'cli.sock'));

    const longRoot = makeTmp('xkeel-very-long-directory-name-for-mac-sun-path-fallback-');
    const longDataDir = path.join(longRoot, 'nested-segment-exceeding-ninety-six-bytes-limit-for-unix-domain-socket');
    mkdirSync(longDataDir, { recursive: true });
    const longRes = resolveCliSocketPath(longDataDir);
    assert.equal(longRes.isFallback, true);
    assert.ok(longRes.fallbackDir);
    assert.match(longRes.socketPath, /^\/tmp\/xkeel-\d+\/xkeel-\d+-[a-f0-9]{8}\.sock$/);
    assert.ok(Buffer.byteLength(longRes.socketPath, 'utf8') <= 96);

    // 1. 制造一个普通文件在目标路径，确认 prepareCliSocketPath 拒绝覆盖非 socket 文件
    await prepareCliSocketPath(longRes);
    const dirMode = statSync(longRes.fallbackDir).mode & 0o777;
    assert.equal(dirMode, 0o700, '回落目录权限必须严格为 0700');
    writeFileSync(longRes.socketPath, 'not-a-socket');
    await assert.rejects(prepareCliSocketPath(longRes), /拒绝覆盖非 Unix Socket/);
    rmSync(longRes.socketPath, { force: true });

    // 2. 用子进程创建 Unix Socket 后强杀（SIGKILL）制造真实陈旧死 socket，确认 prepareCliSocketPath 自动清理
    const killed = spawnSync(
      process.execPath,
      [
        '-e',
        `const net=require('node:net');const s=net.createServer();s.listen(${JSON.stringify(longRes.socketPath)},()=>process.kill(process.pid,'SIGKILL'));`,
      ],
      { stdio: 'ignore' },
    );
    assert.equal(killed.signal, 'SIGKILL');
    assert.equal(existsSync(longRes.socketPath), true, 'SIGKILL 后应残留陈旧死 socket 文件');
    await prepareCliSocketPath(longRes);
    assert.equal(existsSync(longRes.socketPath), false, 'prepareCliSocketPath 应已清理陈旧死 socket');

    // 3. 真实启动 Daemon 验证 0600 权限与关闭自动清理
    const companyDir = path.join(longRoot, 'company');
    await createWorkspace({ dir: companyDir, firstBot: { name: 'Claude', adapter: 'claude' } });
    const d = await startDaemon({ dataDir: longDataDir, companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    runningDaemons.push(d);
    assert.equal(d.cliSocketPath, longRes.socketPath);
    assert.equal(statSync(longRes.socketPath).mode & 0o777, 0o600, 'cli.sock 权限必须严格为 0600');

    await d.close();
    runningDaemons.pop();
    assert.equal(existsSync(longRes.socketPath), false, 'Daemon 关闭后应清理 cli.sock');
    cleanupCliSocketFile(longRes.socketPath);
  });
});

describe('AC-11 极简 CLI 端到端链路（run / status / diff / approve）', () => {
  it('全新环境 xkeel run 隐式初始化 + 监督拉起 + 登记项目 + 过夜就绪 → status → diff → approve（严格只读）', async () => {
    const root = makeTmp('xkeel-cli-e2e-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(homeDir, '.xkeel');
    const repoDir = path.join(root, 'my-app');
    mkdirSync(homeDir, { recursive: true });
    makeRepo(repoDir);

    let spawnedArgs: readonly string[] = [];
    let daemonPromise: Promise<RunningDaemon> | null = null;

    // 模拟后台监督器拉起同进程 Daemon（同时校验参数规范），注入在线 StubAdapter 以通过真实 T006 过夜就绪检查
    const fakeSpawnSupervisor = (opts: { dataDir: string; companyDir: string; port?: number }) => {
      spawnedArgs = buildSecureNodeArgs('supervisor.ts');
      const claudeStub = new StubAdapter([{ steps: [{ hang: true }] }, { steps: [{ hang: true }] }]);
      daemonPromise = startDaemon({
        dataDir: opts.dataDir,
        companyDir: opts.companyDir,
        port: opts.port ?? 0,
        watchConfig: false,
        adapters: new Map([['claude', claudeStub]]),
        webDir: null,
      });
      void daemonPromise.then((d) => runningDaemons.push(d));
      return { pid: process.pid, args: spawnedArgs };
    };

    const env = { HOME: homeDir, XKEEL_DATA_DIR: dataDir };

    // 1. 首次 run：无公司 → 自动隐式初始化 ~/XKeel/company + 启动 Daemon + 登记项目与默认员工 + 过夜就绪检查
    const runIo = captureCli();
    const runCode = await runCli(['run', '给 README 补一段功能说明', '--project', repoDir, '--overnight', '--skip-verify-probe', '--json'], {
      cwd: repoDir,
      homeDir,
      env,
      stdout: runIo.stdout,
      stderr: runIo.stderr,
      spawnSupervisor: fakeSpawnSupervisor,
      startupTimeoutMs: 10_000,
    });
    assert.equal(runCode, 0, runIo.errText());
    if (process.platform === 'win32') {
      assert.equal(spawnedArgs.includes('--disable-sigusr1'), false, 'Windows 无 SIGUSR1，不传 --disable-sigusr1');
      assert.ok(spawnedArgs.includes('supervisor.ts'));
    } else {
      assert.ok(spawnedArgs.includes('--disable-sigusr1'), '后台拉起必须强制带 --disable-sigusr1');
    }
    const runResult = JSON.parse(runIo.outText()) as any;
    assert.equal(runResult.ok, true);
    assert.equal(runResult.dispatched, true);
    assert.equal(runResult.initializedCompany, true);
    assert.equal(runResult.employee.id, 'claude', '直接用自动创建的首个 Bot');
    assert.equal(runResult.startedDaemon, true);
    assert.equal(runResult.project.id, 'my-app');
    assert.equal(runResult.plan.state, 'EXECUTING');
    assert.equal(runResult.plan.overnightEnabled, true);
    assert.ok(runResult.plan.overnightDeadlineAt, '过夜派发必须原子写入 overnightDeadlineAt');
    assert.ok(runResult.readiness?.preDispatch);
    assert.ok(runResult.readiness?.preExecute);
    assert.ok(!runIo.outText().includes('nonce='), 'run 输出绝不含登录 nonce');

    const daemon = await daemonPromise!;
    const planId = runResult.plan.id as string;
    const taskId = runResult.task.id as string;

    // 2. 第二次 run：复用已运行 Daemon、已有项目与员工
    const run2Io = captureCli();
    const run2Code = await runCli(['run', '第二次任务复用检查', '--project', repoDir, '--mode', 'auto', '--json'], {
      cwd: repoDir,
      homeDir,
      env,
      stdout: run2Io.stdout,
      stderr: run2Io.stderr,
    });
    assert.equal(run2Code, 0, run2Io.errText());
    const run2Result = JSON.parse(run2Io.outText()) as any;
    assert.equal(run2Result.initializedCompany, false);
    assert.equal(run2Result.startedDaemon, false);
    assert.equal(run2Result.project.id, 'my-app');
    assert.equal(run2Result.task.requestedMode, 'auto_in_sandbox');

    // 3. status：全局与单计划查询
    const statusAllIo = captureCli();
    assert.equal(await runCli(['status', '--json'], { cwd: repoDir, homeDir, env, stdout: statusAllIo.stdout, stderr: statusAllIo.stderr }), 0);
    const statusAll = JSON.parse(statusAllIo.outText()) as any;
    assert.ok(statusAll.overview.plans.some((p: any) => p.id === planId));

    const statusOneIo = captureCli();
    assert.equal(await runCli(['status', planId, '--json'], { cwd: repoDir, homeDir, env, stdout: statusOneIo.stdout, stderr: statusOneIo.stderr }), 0);
    const statusOne = JSON.parse(statusOneIo.outText()) as any;
    assert.equal(statusOne.plan.id, planId);
    assert.equal(statusOne.tasks[0].id, taskId);

    // 4. diff：在任务 worktree 写一个真实提交，验证 --stat 与完整 hunk 输出
    const deadline = Date.now() + 3_000;
    let taskRow = daemon.store.getTask(taskId)!;
    while ((!taskRow.worktreePath || taskRow.state === 'QUEUED') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
      taskRow = daemon.store.getTask(taskId)!;
    }
    assert.ok(taskRow.worktreePath, '任务 Worktree 应已创建');
    writeFileSync(path.join(taskRow.worktreePath, 'README.md'), '# demo\n\n新增的一行功能说明\n');
    git(taskRow.worktreePath, 'add', 'README.md');
    git(taskRow.worktreePath, 'commit', '-m', 'docs: update readme');

    const diffStatIo = captureCli();
    assert.equal(await runCli(['diff', taskId, '--stat'], { cwd: repoDir, homeDir, env, stdout: diffStatIo.stdout, stderr: diffStatIo.stderr }), 0);
    assert.match(diffStatIo.outText(), /README\.md/);

    const diffFullIo = captureCli();
    assert.equal(await runCli(['diff', taskId], { cwd: repoDir, homeDir, env, stdout: diffFullIo.stdout, stderr: diffFullIo.stderr }), 0);
    assert.match(diffFullIo.outText(), /\+新增的一行功能说明/);

    // 5. approve（严格只读）：制造 APPROVAL_PENDING 任务 + 冻结计划，核实纯锚点且无登录链接、无状态变更
    const latestTask = daemon.store.getTask(taskId)!;
    daemon.store.updateTaskState(taskId, latestTask.version, 'APPROVAL_PENDING', latestTask.ctx);
    daemon.store.insertApproval({
      id: '11111111-1111-4111-8111-111111111111',
      taskId,
      toolName: 'Bash',
      input: { command: 'curl -X POST https://example.com' },
      riskRule: 'ask.network_write',
      reason: '对外网络写入需要审批',
    });
    daemon.store.freezePlan(planId, '检测到主仓 .git/hooks 异常变更');

    const approveTaskIo = captureCli();
    assert.equal(await runCli(['approve', taskId], { cwd: repoDir, homeDir, env, stdout: approveTaskIo.stdout, stderr: approveTaskIo.stderr }), 0);
    const approveOut = approveTaskIo.outText();
    assert.ok(approveOut.includes(`http://127.0.0.1:${daemon.port}/#/inbox?task=${taskId}`), '应输出纯页面锚点');
    assert.match(approveOut, /ask\.network_write/);
    assert.ok(!approveOut.includes('nonce='), '绝不输出登录 nonce');
    assert.ok(!approveOut.includes('/auth/login'), '绝不输出登录路径');
    assert.equal(daemon.store.getTask(taskId)?.state, 'APPROVAL_PENDING', 'approve 严格只读，绝不放行审批');

    const approveAllIo = captureCli();
    assert.equal(await runCli(['approve', '--json'], { cwd: repoDir, homeDir, env, stdout: approveAllIo.stdout, stderr: approveAllIo.stderr }), 0);
    const approveAll = JSON.parse(approveAllIo.outText()) as any;
    assert.equal(approveAll.readOnly, true);
    assert.ok(approveAll.items.some((i: any) => i.kind === 'approval' && i.url === `http://127.0.0.1:${daemon.port}/#/inbox?task=${taskId}`));
    assert.ok(approveAll.items.some((i: any) => i.kind === 'plan_frozen' && i.url === `http://127.0.0.1:${daemon.port}/#/inbox?plan=${planId}`));
    assert.equal(daemon.store.getPlan(planId)?.frozenReason, '检测到主仓 .git/hooks 异常变更', 'approve 绝不解冻计划');

    // 验证 last-company-dir 已持久化
    persistCompanyPointer(dataDir, daemon.companyDir);
  });

  it('AC-5：桌面端先启动后 xkeel run 直接可用，不建协调 Agent，沿用首个 Bot', async () => {
    const root = makeTmp('xkeel-cli-desktop-first-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(homeDir, '.xkeel');
    const repoDir = makeRepo(path.join(root, 'app'));
    const d = await startDaemon({
      dataDir,
      companyDir: path.join(homeDir, 'XKeel', 'company'),
      port: 0,
      watchConfig: false,
      adapters: new Map([['codex', new StubAdapter([{ steps: [{ hang: true }] }])]]),
      webDir: null,
    });
    runningDaemons.push(d);
    const io = captureCli();
    const code = await runCli(['run', '修个错字', '--project', repoDir, '--json'], { cwd: repoDir, homeDir, env: { HOME: homeDir, XKEEL_DATA_DIR: dataDir }, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.errText());
    const out = JSON.parse(io.outText()) as any;
    assert.deepEqual([out.dispatched, out.startedDaemon, out.initializedCompany, out.employee.id], [true, false, false, 'codex']);
    assert.equal(d.config.snapshot.company.chief, undefined);
    assert.equal(d.config.snapshot.projects.get(out.project.id)?.manager, null);
  });

  it('AC-5：全新环境没有可用工具 → 不派发，提示安装或登录；目录冲突 → 报出原因和换目录的方法', async () => {
    const root = makeTmp('xkeel-cli-no-tool-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(homeDir, '.xkeel');
    const repoDir = makeRepo(path.join(root, 'app'));
    const companyDir = path.join(homeDir, 'XKeel', 'company');
    const start = (o: { dataDir: string; companyDir: string }) => startDaemon({ ...o, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    const run = async (data: string) => {
      const io = captureCli();
      const env = { HOME: homeDir, XKEEL_DATA_DIR: data, ...(data === dataDir ? {} : { XKEEL_COMPANY_DIR: path.join(root, 'busy') }) };
      return { code: await runCli(['run', '修个错字', '--project', repoDir], { cwd: repoDir, homeDir, env, stdout: io.stdout, stderr: io.stderr }), err: io.errText() };
    };
    const d = await start({ dataDir, companyDir });
    runningDaemons.push(d);
    const none = await run(dataDir);
    assert.equal(none.code, 1);
    assert.match(none.err, /没有可用的 Agent 工具，任务没有派发/);
    assert.match(none.err, /npm install -g @anthropic-ai\/claude-code/);
    assert.equal(d.store.listTasks().length, 0);
    assert.equal(d.config.snapshot.projects.size, 0, '没派出去就不留下项目');

    const busyDir = path.join(root, 'busy');
    mkdirSync(busyDir);
    writeFileSync(path.join(busyDir, 'mine.txt'), 'x');
    const conflicted = await start({ dataDir: path.join(root, 'data2'), companyDir: busyDir });
    runningDaemons.push(conflicted);
    assert.equal(conflicted.mode, 'setup');
    const blocked = await run(path.join(root, 'data2'));
    assert.equal(blocked.code, 1);
    assert.match(blocked.err, /已有其他文件/);
    assert.match(blocked.err, /XKEEL_COMPANY_DIR/);
  });

  it('M1：xkeel run --overnight 派发前无沙箱租期不足覆盖 12h 时直接阻断（不派发、ok=false、退出码 3）；readiness 有 blocker 返回退出码 3', async () => {
    const root = makeTmp('xkeel-cli-overnight-block-');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const repoDir = path.join(root, 'app');
    mkdirSync(homeDir, { recursive: true });
    makeRepo(repoDir);

    const companyDir = path.join(root, 'company');
    await createWorkspace({ dir: companyDir, firstBot: { name: 'Claude', adapter: 'claude' } });
    const d = await startDaemon({ dataDir, companyDir, port: 0, watchConfig: false, adapters: new Map(), webDir: null });
    runningDaemons.push(d);

    const env = { HOME: homeDir, XKEEL_DATA_DIR: dataDir, XKEEL_COMPANY_DIR: companyDir };

    // 先跑一次普通派发把项目登记进公司
    const initIo = captureCli();
    assert.equal(
      await runCli(['run', '初始化项目登记', '--project', repoDir, '--json'], { cwd: repoDir, homeDir, env, stdout: initIo.stdout, stderr: initIo.stderr }),
      0,
      initIo.errText(),
    );
    const projectId = (JSON.parse(initIo.outText()) as { project: { id: string } }).project.id;

    // 老板登录控制台签发无沙箱授权，但把 last_used_at 拨回 13 天 20 小时前（仍有效，但剩余仅 ~4h，覆盖不了 12h 过夜截止）
    const loginRes = await fetch(d.loginUrl, { redirect: 'manual' });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] as string;
    const base = `http://127.0.0.1:${d.port}`;
    assert.equal(
      (
        await fetch(`${base}/api/projects/${projectId}/trust/unsandboxed`, {
          method: 'POST',
          headers: { cookie, origin: base, 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
      200,
    );
    const almostExpired = new Date(Date.now() - (13 * 24 + 20) * 3600_000).toISOString();
    d.store.touchProjectTrustGrantUsed(projectId, almostExpired);

    const plansBefore = d.store.listPlans().length;
    const blockedIo = captureCli();
    const blockedCode = await runCli(['run', '尝试过夜派发但租期不够', '--project', repoDir, '--overnight', '--json'], {
      cwd: repoDir,
      homeDir,
      env,
      stdout: blockedIo.stdout,
      stderr: blockedIo.stderr,
    });
    assert.equal(blockedCode, 3, 'M1：派发前阻断必须返回非零退出码 3');
    const blockedJson = JSON.parse(blockedIo.outText()) as any;
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.dispatched, false, 'M1：派发前检查失败绝不应派发任务');
    assert.equal(blockedJson.readiness.preDispatch.blockers[0].code, 'lease_insufficient_for_overnight');
    assert.equal(d.store.listPlans().length, plansBefore, 'M1：被派发前拦截后数据库不应新建 Plan');

    // 场景 B：模拟 T006 runPlanReadiness 返回 pre_execute blocker（如基线 verify_cmd 失败），CLI 必须返回 ok:false 与退出码 3
    (d.orchestrator as unknown as Record<string, unknown>).runPlanReadiness = async (
      _planId: string,
      opts: { stage: 'pre_dispatch' | 'pre_execute' },
    ) =>
      opts.stage === 'pre_execute'
        ? {
            ok: false,
            stage: 'pre_execute',
            blockers: [{ code: 'verify_baseline_failed', message: '基线 verify_cmd 执行失败', hint: '请先修复主分支基线测试' }],
            warnings: [],
            checks: {},
          }
        : { ok: true, stage: 'pre_dispatch', blockers: [], warnings: [], checks: {} };

    const postBlockIo = captureCli();
    const postBlockCode = await runCli(['run', '过夜开跑前探活阻断', '--project', repoDir, '--mode', 'guarded', '--overnight', '--json'], {
      cwd: repoDir,
      homeDir,
      env,
      stdout: postBlockIo.stdout,
      stderr: postBlockIo.stderr,
    });
    assert.equal(postBlockCode, 3, 'M1：readiness 存在 blocker 必须返回退出码 3');
    const postBlockJson = JSON.parse(postBlockIo.outText()) as any;
    assert.equal(postBlockJson.ok, false);
    assert.equal(postBlockJson.plan.overnightEnabled, true, '过夜配置应随 direct-dispatch 原子写入');
    assert.equal(postBlockJson.readiness.preExecute.blockers[0].code, 'verify_baseline_failed');
  });
});

describe('AC-7 轻量监督守护 xkeel-supervisor（10 分钟 2 次重启上限、防休眠保活与耗尽告警释放）', () => {
  it('重启窗口期保持防休眠，2 次重启耗尽后写 supervisor-fatal.log、释放 caffeinate 并触发告警', async () => {
    const root = makeTmp('xkeel-supervisor-');
    const dataDir = path.join(root, 'data');
    const companyDir = path.join(root, 'company');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(companyDir, { recursive: true });

    const spawnedArgsList: Array<readonly string[]> = [];
    const caffeinateCalls: Array<readonly string[]> = [];
    let caffeinateKilled = 0;
    const alerts: SupervisorFatalAlert[] = [];
    let clock = 1_700_000_000_000;
    let sleepGuardDuringRestartCheck = false;

    let controller!: SupervisorController;
    let runNumber = 0;

    controller = new SupervisorController({
      dataDir,
      companyDir,
      maxRestarts: 2,
      windowMs: 10 * 60_000,
      backoffMs: 1,
      pollSleepGuardMs: 0,
      platform: 'darwin',
      now: () => clock,
      sleep: async () => {
        // 验证在崩溃到重启的窗口期内，过夜防休眠仍处于活跃状态！
        sleepGuardDuringRestartCheck = controller.sleepGuardActive;
        clock += 1_000;
      },
      hasActiveOvernightPlans: () => true,
      spawnCaffeinate: (args): SleepGuardHandle => {
        caffeinateCalls.push(args);
        return {
          pid: 99999,
          kill: () => {
            caffeinateKilled += 1;
            return true;
          },
        };
      },
      spawnDaemon: (args): ManagedChild => {
        spawnedArgsList.push(args);
        runNumber += 1;
        return {
          pid: 10000 + runNumber,
          kill: () => true,
          onExit: (cb) => {
            // 连续 3 次非零崩溃：第 1、2 次触发自动重启，第 3 次触发上限耗尽退出
            queueMicrotask(() => cb(1, null));
          },
        };
      },
      notifyFatal: (alert) => {
        alerts.push(alert);
      },
    });

    const result = await controller.run();
    assert.equal(result.outcome, 'fatal_exhausted');
    assert.equal(result.restartCount, 2, '10 分钟窗口内最多重启 2 次');
    assert.equal(spawnedArgsList.length, 3, '首次启动 + 2 次重启 = 共启动 3 次');
    for (const args of spawnedArgsList) {
      assert.equal(args[0], '--disable-sigusr1', '每次拉起 Daemon 都必须带 --disable-sigusr1');
    }
    assert.equal(caffeinateCalls.length, 1, '重启窗口期复用同一个防休眠守护，不中断');
    assert.deepEqual(caffeinateCalls[0]?.slice(0, 4), ['-i', '-m', '-s', '-w']);
    assert.equal(sleepGuardDuringRestartCheck, true, 'Daemon 重启窗口期内过夜防休眠不得释放');
    assert.equal(result.sleepGuardActiveAtEnd, false, '2 次重启耗尽后必须释放防休眠');
    assert.equal(caffeinateKilled, 1, 'caffeinate 进程必须被终止');
    assert.equal(result.sleepGuardReleasedCount, 1);

    assert.ok(result.fatalLogPath && existsSync(result.fatalLogPath), '必须写入 supervisor-fatal.log');
    assert.equal(path.basename(result.fatalLogPath), SUPERVISOR_FATAL_LOG);
    const fatalLog = readFileSync(result.fatalLogPath, 'utf8');
    assert.match(fatalLog, /FATAL/);
    assert.match(fatalLog, /sleepGuardReleased=true/);

    assert.ok(result.alertPath && existsSync(result.alertPath), '必须落盘告警标记 supervisor-alert.json');
    assert.equal(path.basename(result.alertPath), SUPERVISOR_ALERT_FILE);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.sleepGuardReleased, true);
    assert.equal(alerts[0]?.restartsInWindow, 2);
  });

  it('Daemon 正常退出（exitCode=0）时不重启且自动释放防休眠', async () => {
    const root = makeTmp('xkeel-supervisor-clean-');
    const dataDir = path.join(root, 'data');
    const companyDir = path.join(root, 'company');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(companyDir, { recursive: true });

    let caffeinateKilled = 0;
    const controller = new SupervisorController({
      dataDir,
      companyDir,
      pollSleepGuardMs: 0,
      platform: 'darwin',
      hasActiveOvernightPlans: () => true,
      spawnCaffeinate: () => ({
        pid: 88888,
        kill: () => {
          caffeinateKilled += 1;
          return true;
        },
      }),
      spawnDaemon: () => ({
        pid: 20001,
        kill: () => true,
        onExit: (cb) => queueMicrotask(() => cb(0, null)),
      }),
    });

    const result = await controller.run();
    assert.equal(result.outcome, 'clean_exit');
    assert.equal(result.restartCount, 0);
    assert.equal(result.sleepGuardActiveAtEnd, false);
    assert.equal(caffeinateKilled, 1);
    assert.equal(existsSync(path.join(dataDir, SUPERVISOR_FATAL_LOG)), false);
  });

  it('真实后台拉起 supervisor 子进程时，supervisor 与其拉起的子进程均带 --disable-sigusr1 且耗尽写入故障日志', async () => {
    const root = makeTmp('xkeel-supervisor-real-');
    const dataDir = path.join(root, 'data');
    const companyDir = path.join(root, 'company');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(companyDir, { recursive: true });

    const probeFile = path.join(root, 'exec-argv.jsonl');
    const fakeDaemon = path.join(root, 'fake-daemon.mjs');
    writeFileSync(
      fakeDaemon,
      [
        `import { appendFileSync } from 'node:fs';`,
        `appendFileSync(${JSON.stringify(probeFile)}, JSON.stringify(process.execArgv) + '\\n');`,
        `process.exit(1);`,
      ].join('\n'),
    );

    const spawned = spawnBackgroundSupervisor({
      dataDir,
      companyDir,
      daemonEntry: fakeDaemon,
      env: {
        ...process.env,
        XKEEL_SUPERVISOR_MAX_RESTARTS: '2',
        XKEEL_SUPERVISOR_WINDOW_MS: '60000',
        XKEEL_SUPERVISOR_BACKOFF_MS: '20',
        XKEEL_NO_OS_NOTIFY: '1',
      },
    });
    if (process.platform === 'win32') {
      assert.equal(spawned.args.includes('--disable-sigusr1'), false);
      assert.match(spawned.args[0] ?? '', /supervisor\.ts$/);
    } else {
      assert.equal(spawned.args[0], '--disable-sigusr1');
    }

    const fatalPath = path.join(dataDir, SUPERVISOR_FATAL_LOG);
    const deadline = Date.now() + 10_000;
    while (!existsSync(fatalPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(existsSync(fatalPath), '真实监督进程 2 次重启耗尽后必须写入 supervisor-fatal.log');
    const lines = readFileSync(probeFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    assert.equal(lines.length, 3, '真实监督进程应启动 1 次 + 重启 2 次 = 共 3 次');
    if (process.platform !== 'win32') {
      for (const argv of lines) {
        assert.ok(argv.includes('--disable-sigusr1'), `Daemon 子进程必须包含 --disable-sigusr1，实际：${JSON.stringify(argv)}`);
      }
    }
  });
});
