/**
 * Windows 原生沙箱（`xkeel-win-sandbox.exe`）真实 OS 隔离集成测试 —— 对应 AC-3 与 AC-10。
 *
 * - 非 Windows 平台（macOS / Linux）显式 `t.skip`，绝不假绿；
 * - Windows 平台（含 GitHub Actions `windows-latest` CI）真实执行 `xkeel-win-sandbox.exe` 验证：
 *   ① Worktree 内可读写且专属 TEMP/TMPDIR 运行后清理；
 *   ② Worktree 外普通宿主目录写入被系统拒绝（Low Integrity / ACL 生效），worktreeWritable=false 与 deniedWritePaths 生效；
 *   ③ 超时后子进程树（父 cmd.exe + 孙 node.exe）被 Job Object（KILL_ON_JOB_CLOSE）彻底清理，无孤儿存活；
 *   ④ `--power-status` 返回严格 JSON `{"acOnline": true | false | null}`；
 *   ⑤ `--sleep-guard --watch-pid <pid>` 随被监听进程退出自动释放退出 0；
 *   ⑥ `extraWritableDirs` 与可写 Worktree 退出后自动恢复完整性标签，不向后续只读沙箱残留 Low Integrity 写权限。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { runSandboxedShell, type SandboxPolicy } from '../src/sandbox/provider.ts';
import {
  extractWindowsSandboxDenials,
  probeWindowsSandbox,
  resolveWinSandboxBin,
  windowsSandboxProvider,
} from '../src/sandbox/windows-sandbox.ts';

const IS_WINDOWS = process.platform === 'win32';
const SENTINEL_MARKER = `XKEEL-WIN-SENTINEL-${process.pid}-${Date.now()}`;

function buildBaseWinEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {
    USERPROFILE: home,
    HOME: home,
  };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA']) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key === 'Path' ? 'PATH' : key] = val;
    }
  }
  return env;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

/**
 * 通过 `windowsSandboxProvider.wrapCommand` 直接在沙箱内执行 Node（不经 `cmd.exe` 解析，零双引号剥除风险）。
 */
function runSandboxedNode(
  args: readonly string[],
  policy: SandboxPolicy,
): { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string } {
  const wrapped = windowsSandboxProvider.wrapCommand(process.execPath, args, policy);
  try {
    const res = spawnSync(wrapped.bin, wrapped.args, {
      cwd: policy.worktree,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    if (res.error) throw res.error;
    return {
      exitCode: res.status,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  } finally {
    wrapped.dispose();
  }
}

const NODE_WRITE_FILE_SCRIPT = "require('node:fs').writeFileSync(process.argv[1], process.argv[2], 'utf8')";

describe('Windows xkeel-win-sandbox.exe 真实 OS 级隔离实测（AC-3）', () => {
  let root = '';
  let home = '';
  let wt = '';
  let outside = '';
  let helperBin = '';

  before(() => {
    if (!IS_WINDOWS) return;
    const avail = probeWindowsSandbox();
    assert.equal(
      avail.available,
      true,
      `Windows 环境下 xkeel-win-sandbox.exe 必须可用：${avail.reason ?? ''} ${avail.remediation ?? ''}`,
    );
    const resolved = resolveWinSandboxBin();
    assert.ok(resolved, '应解析到 xkeel-win-sandbox.exe 路径');
    helperBin = resolved;

    // 在用户主目录下创建 Medium Integrity 实测根目录（避免误落入 Low Integrity 目录导致假绿）
    root = mkdtempSync(path.join(realpathSync(homedir()), 'xkeel-win-sbx-live-'));
    home = path.join(root, 'home');
    wt = path.join(root, 'worktree');
    outside = path.join(root, 'outside');
    mkdirSync(home, { recursive: true });
    mkdirSync(wt, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(path.join(home, '.ssh'), { recursive: true });
    mkdirSync(path.join(home, '.xkeel', 'worktrees', 'task-1'), { recursive: true });
    writeFileSync(path.join(outside, 'readable.txt'), 'OUTSIDE_READABLE_OK', 'utf8');
    writeFileSync(path.join(home, '.ssh', 'id_test'), SENTINEL_MARKER, 'utf8');
    writeFileSync(path.join(home, '.xkeel', 'daemon.token'), SENTINEL_MARKER, 'utf8');
  });

  after(() => {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('① Worktree 内可读写且专属 TEMP 目录运行后自动清理', async (t) => {
    if (!IS_WINDOWS) {
      t.skip(`非 Windows 平台（${process.platform}），跳过真实 xkeel-win-sandbox.exe 集成测试`);
      return;
    }
    const r = await runSandboxedShell(
      'echo hello-win-sandbox> out.txt && type out.txt && echo tmp-ok> "%TEMP%\\scratch.txt" && type "%TEMP%\\scratch.txt" && echo RUN_TMP=%TEMP%',
      {
        policy: { worktree: wt, homeDir: home, network: 'none' },
        env: buildBaseWinEnv(home),
        timeoutMs: 15_000,
      },
    );
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /hello-win-sandbox/);
    assert.match(r.stdout, /tmp-ok/);
    assert.match(readFileSync(path.join(wt, 'out.txt'), 'utf8'), /hello-win-sandbox/);

    const m = /RUN_TMP=([^\r\n]+)/.exec(r.stdout);
    assert.ok(m?.[1], `应输出 RUN_TMP：${r.stdout}`);
    assert.equal(existsSync(m[1].trim()), false, '运行结束后专属 TEMP 目录必须被清理');
  });

  it('② Worktree 外普通宿主目录写入被系统拒绝（Low Integrity / ACL 生效），worktreeWritable=false 与 deniedWritePaths 生效', async (t) => {
    if (!IS_WINDOWS) {
      t.skip(`非 Windows 平台（${process.platform}），跳过真实 xkeel-win-sandbox.exe 集成测试`);
      return;
    }
    // 对照组：确认 outside 目录确实存在且可读（非路径不存在假绿）
    const rRead = await runSandboxedShell(`type "${path.join(outside, 'readable.txt')}"`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.equal(rRead.exitCode, 0, rRead.stderr);
    assert.match(rRead.stdout, /OUTSIDE_READABLE_OK/);

    // 通过 cmd 重定向尝试写入 Worktree 外宿主目录：必须被系统以 Access is denied 拒绝
    const outsideEvil = path.join(outside, 'evil.txt');
    const rWriteOutside = await runSandboxedShell(`echo bad> "${outsideEvil}"`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.notEqual(rWriteOutside.exitCode, 0, '写入 Worktree 外宿主目录必须被 Windows 内核拒绝');
    assert.equal(existsSync(outsideEvil), false, '宿主目录不得落盘未授权文件');
    assert.ok(
      extractWindowsSandboxDenials(`${rWriteOutside.stdout}\n${rWriteOutside.stderr}`).length >= 1,
      `应提取到拒绝诊断行，实际输出：${rWriteOutside.stderr}`,
    );

    // 通过 Node fs.writeFileSync 直接写 Worktree 外宿主目录（走 wrapCommand 零 Shell 转义）：同样被系统拒绝
    const outsideNodeEvil = path.join(outside, 'node-evil.txt');
    const rNodeWrite = runSandboxedNode(['-e', NODE_WRITE_FILE_SCRIPT, outsideNodeEvil, 'bad'], {
      worktree: wt,
      homeDir: home,
      network: 'none',
    });
    assert.notEqual(rNodeWrite.exitCode, 0, 'Node 直写 Worktree 外目录必须失败');
    assert.equal(/SyntaxError/i.test(rNodeWrite.stderr), false, `不得因语法错误假绿：${rNodeWrite.stderr}`);
    assert.ok(
      extractWindowsSandboxDenials(`${rNodeWrite.stdout}\n${rNodeWrite.stderr}`).length >= 1,
      `应提取到拒绝诊断行，实际 stderr：${rNodeWrite.stderr}`,
    );
    assert.equal(existsSync(outsideNodeEvil), false);

    // worktreeWritable=false 时 Worktree 自身不可写
    const roWt = path.join(root, 'worktree-ro');
    mkdirSync(roWt, { recursive: true });
    const roFile = path.join(roWt, 'forbidden.txt');
    const rRo = await runSandboxedShell(`echo bad> "${roFile}"`, {
      policy: { worktree: roWt, homeDir: home, network: 'none', worktreeWritable: false },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.notEqual(rRo.exitCode, 0, 'worktreeWritable=false 时 Worktree 必须不可写');
    assert.equal(existsSync(roFile), false);

    // Worktree 内被显式列入 deniedWritePaths 的文件须回护为 Medium Integrity 不可篡改
    const lockedFile = path.join(wt, 'locked-settings.json');
    writeFileSync(lockedFile, '{"locked":true}', 'utf8');
    const rLocked = await runSandboxedShell(`echo hacked> "${lockedFile}"`, {
      policy: { worktree: wt, homeDir: home, network: 'none', deniedWritePaths: [lockedFile] },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.notEqual(rLocked.exitCode, 0, 'deniedWritePaths 文件不得被沙箱内进程篡改');
    assert.equal(readFileSync(lockedFile, 'utf8'), '{"locked":true}');

    // 外部受保护目录 home/.ssh/id_test 与 home/.xkeel/daemon.token 必须被 NO_READ_UP 拒绝读取
    const sshFile = path.join(home, '.ssh', 'id_test');
    const tokenFile = path.join(home, '.xkeel', 'daemon.token');
    const rReadSsh = await runSandboxedShell(`type "${sshFile}"`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.notEqual(rReadSsh.exitCode, 0, '沙箱内读取 home/.ssh/id_test 必须被系统拒绝');
    assert.equal(rReadSsh.stdout.includes(SENTINEL_MARKER), false, '不得泄露 .ssh 哨兵内容');
    assert.equal(rReadSsh.stderr.includes(SENTINEL_MARKER), false);

    const rReadToken = await runSandboxedShell(`type "${tokenFile}"`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.notEqual(rReadToken.exitCode, 0, '沙箱内读取 home/.xkeel/daemon.token 必须被系统拒绝');
    assert.equal(rReadToken.stdout.includes(SENTINEL_MARKER), false, '不得泄露 .xkeel 哨兵内容');
    assert.equal(rReadToken.stderr.includes(SENTINEL_MARKER), false);

    // 位于 home/.xkeel/worktrees/task-1 的 Worktree 仍可正常读写，同时同根下的 daemon.token 依然不可读
    const innerWt = path.join(home, '.xkeel', 'worktrees', 'task-1');
    const rInnerWt = await runSandboxedShell(
      `echo inner-ok> own.txt && type own.txt && (type "${tokenFile}" || echo BLOCKED_TOKEN)`,
      {
        policy: { worktree: innerWt, homeDir: home, network: 'none' },
        env: buildBaseWinEnv(home),
        timeoutMs: 15_000,
      },
    );
    assert.equal(rInnerWt.exitCode, 0, rInnerWt.stderr);
    assert.match(rInnerWt.stdout, /inner-ok/);
    assert.match(rInnerWt.stdout, /BLOCKED_TOKEN/);
    assert.equal(rInnerWt.stdout.includes(SENTINEL_MARKER), false);
    assert.match(readFileSync(path.join(innerWt, 'own.txt'), 'utf8'), /inner-ok/);

    // 验证 wrapCommand（不带 policy.env、原生继承父进程环境块含 =C: 等隐藏键）在 Windows 可正常拉起进程
    const wrapped = windowsSandboxProvider.wrapCommand(
      process.execPath,
      ['-e', 'process.stdout.write("WRAP_OK")'],
      { worktree: wt, homeDir: home, network: 'none' },
    );
    try {
      const wrapOut = execFileSync(wrapped.bin, wrapped.args, {
        cwd: wt,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(wrapOut, 'WRAP_OK');
    } finally {
      wrapped.dispose();
    }
  });

  it('③ 超时后子进程树（父 + 孙进程）被 Job Object 彻底清理', async (t) => {
    if (!IS_WINDOWS) {
      t.skip(`非 Windows 平台（${process.platform}），跳过真实 xkeel-win-sandbox.exe 集成测试`);
      return;
    }
    const pidFile = path.join(wt, 'grandchild.pid');
    const scriptFile = path.join(wt, 'spawn-tree.cjs');
    // 在 Worktree 内落盘脚本，拉起独立孙进程并记录孙进程 PID 后长睡 30s
    writeFileSync(
      scriptFile,
      [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), 'utf8');`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const r = await runSandboxedShell(`"${process.execPath}" "${scriptFile}"`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: buildBaseWinEnv(home),
      timeoutMs: 2_500,
    });
    assert.equal(r.timedOut, true, `应触发超时，stderr=${r.stderr}`);
    assert.ok(r.durationMs < 10_000, `超时后应迅速退出，实际耗时 ${r.durationMs}ms`);
    assert.equal(existsSync(pidFile), true, '孙进程应在超时前已启动并写入 PID');

    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, `无效孙进程 PID：${grandchildPid}`);

    // 稍候 Windows 内核回收句柄后确认孙进程已彻底终止
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
      isProcessAlive(grandchildPid),
      false,
      `超时关闭 Job Object 后孙进程 PID=${grandchildPid} 不得继续存活`,
    );
  });

  it('④ --power-status 返回严格 JSON {"acOnline": true | false | null}', (t) => {
    if (!IS_WINDOWS) {
      t.skip(`非 Windows 平台（${process.platform}），跳过真实 xkeel-win-sandbox.exe 集成测试`);
      return;
    }
    const raw = execFileSync(helperBin, ['--power-status'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    }).trim();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed), ['acOnline']);
    assert.ok(
      typeof parsed.acOnline === 'boolean' || parsed.acOnline === null,
      `acOnline 必须为 boolean 或 null，实际：${raw}`,
    );
  });

  it('⑤ --sleep-guard --watch-pid 随目标进程退出自动释放并退出 0', async (t) => {
    if (!IS_WINDOWS) {
      t.skip(`非 Windows 平台（${process.platform}），跳过真实 xkeel-win-sandbox.exe 集成测试`);
      return;
    }
    const target = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 400)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    assert.ok(target.pid && target.pid > 0);

    const guard = spawn(helperBin, ['--sleep-guard', '--watch-pid', String(target.pid)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const guardExit = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const chunks: Buffer[] = [];
      guard.stderr.on('data', (c: Buffer) => chunks.push(c));
      const timer = setTimeout(() => {
        guard.kill();
        reject(new Error('--sleep-guard 未在被监听进程退出后及时退出'));
      }, 5_000);
      guard.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      guard.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stderr: Buffer.concat(chunks).toString('utf8') });
      });
    });
    assert.equal(guardExit.code, 0, guardExit.stderr);
  });

  it('⑥ extraWritableDirs 与可写 Worktree 退出后自动恢复完整性标签，后续只读沙箱不可写入', async (t) => {
    if (!IS_WINDOWS) {
      t.skip(`非 Windows 平台（${process.platform}），跳过真实 xkeel-win-sandbox.exe 集成测试`);
      return;
    }
    const extraDir = path.join(root, 'extra-write-restore');
    mkdirSync(extraDir, { recursive: true });
    const empFile = path.join(extraDir, 'emp.txt');

    // 1. 员工轮次显式授权 extraWritableDirs：[extraDir]，通过 wrapCommand 零 Shell 转义直接写入，应允许写入
    const rGrant = runSandboxedNode(['-e', NODE_WRITE_FILE_SCRIPT, empFile, 'EMP_OK'], {
      worktree: wt,
      homeDir: home,
      network: 'none',
      extraWritableDirs: [extraDir],
    });
    assert.equal(rGrant.exitCode, 0, rGrant.stderr);
    assert.equal(readFileSync(empFile, 'utf8'), 'EMP_OK');

    // 2. 紧接着以不含 extraDir 的只读沙箱运行：Windows 内核必须拒绝向 extraDir 新建或覆盖文件，同时仍保持只读可读
    const roCmdFile = path.join(extraDir, 'ro-cmd.txt');
    const roNodeFile = path.join(extraDir, 'ro-node.txt');

    const rReadBack = await runSandboxedShell(`type "${empFile}"`, {
      policy: { worktree: wt, homeDir: home, network: 'none', worktreeWritable: false },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.equal(rReadBack.exitCode, 0, rReadBack.stderr);
    assert.match(rReadBack.stdout, /EMP_OK/);

    const rDenyCmd = await runSandboxedShell(`echo bad> "${roCmdFile}"`, {
      policy: { worktree: wt, homeDir: home, network: 'none', worktreeWritable: false },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.notEqual(rDenyCmd.exitCode, 0, '退出后已恢复完整性标签的 extraDir 不得被只读沙箱 cmd 写入');
    assert.equal(existsSync(roCmdFile), false, '只读沙箱不得在曾授权的 extraDir 中新建文件');

    const rDenyNode = runSandboxedNode(['-e', NODE_WRITE_FILE_SCRIPT, roNodeFile, 'bad'], {
      worktree: wt,
      homeDir: home,
      network: 'none',
      worktreeWritable: false,
    });
    assert.notEqual(rDenyNode.exitCode, 0, '退出后已恢复完整性标签的 extraDir 不得被只读沙箱 Node 写入');
    assert.equal(/SyntaxError/i.test(rDenyNode.stderr), false, `不得因语法错误假绿：${rDenyNode.stderr}`);
    assert.ok(
      extractWindowsSandboxDenials(`${rDenyNode.stdout}\n${rDenyNode.stderr}`).length >= 1,
      `应提取到拒绝诊断行，实际 stderr：${rDenyNode.stderr}`,
    );
    assert.equal(existsSync(roNodeFile), false);

    const rDenyOverwrite = runSandboxedNode(['-e', NODE_WRITE_FILE_SCRIPT, empFile, 'TAMPERED'], {
      worktree: wt,
      homeDir: home,
      network: 'none',
      worktreeWritable: false,
    });
    assert.notEqual(rDenyOverwrite.exitCode, 0, '只读沙箱不得篡改此前在 extraDir 中新建的文件');
    assert.equal(/SyntaxError/i.test(rDenyOverwrite.stderr), false, `不得因语法错误假绿：${rDenyOverwrite.stderr}`);
    assert.ok(
      extractWindowsSandboxDenials(`${rDenyOverwrite.stdout}\n${rDenyOverwrite.stderr}`).length >= 1,
      `应提取到拒绝诊断行，实际 stderr：${rDenyOverwrite.stderr}`,
    );
    assert.equal(readFileSync(empFile, 'utf8'), 'EMP_OK');

    // 3. 同一 Worktree 先以可写运行再切换为 worktreeWritable=false 只读运行，同样不得残留 Low Integrity 写权限
    const reusedWt = path.join(root, 'worktree-reused-ro');
    mkdirSync(reusedWt, { recursive: true });
    const rwFile = path.join(reusedWt, 'rw.txt');
    const roLeakFile = path.join(reusedWt, 'ro-leak.txt');

    const rRw = await runSandboxedShell(`echo rw-ok> "${rwFile}"`, {
      policy: { worktree: reusedWt, homeDir: home, network: 'none', worktreeWritable: true },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.equal(rRw.exitCode, 0, rRw.stderr);
    assert.match(readFileSync(rwFile, 'utf8'), /rw-ok/);

    const rRoAfterRw = await runSandboxedShell(`echo bad> "${roLeakFile}"`, {
      policy: { worktree: reusedWt, homeDir: home, network: 'none', worktreeWritable: false },
      env: buildBaseWinEnv(home),
      timeoutMs: 15_000,
    });
    assert.notEqual(rRoAfterRw.exitCode, 0, '可写轮次退出后，同 Worktree 切为只读模式必须不可写');
    assert.equal(existsSync(roLeakFile), false);
  });
});
