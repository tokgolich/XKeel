/**
 * 跨平台 SandboxProvider 抽象、注册表分派、fail-closed 与 runners.ts 跨平台适配测试（AC-1 / AC-2 / AC-3 契约）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import * as core from '../src/index.ts';
import { bubblewrapProvider } from '../src/sandbox/bubblewrap.ts';
import {
  getSandboxProvider,
  registerSandboxProvider,
  runSandboxedShell,
  sandboxAvailability,
  SandboxUnavailableError,
  type SandboxProvider,
  type SandboxRunResult,
} from '../src/sandbox/provider.ts';
import {
  buildRunnerEnv,
  packageCacheDirs,
  RUNNER_ENV_ALLOWLIST,
  runVerifyCmd,
  runWorktreeSetup,
  sanitizeRunnerEnv,
} from '../src/sandbox/runners.ts';
import {
  createSeatbeltProvider,
  extractSeatbeltDenials,
  seatbeltProvider,
} from '../src/sandbox/seatbelt.ts';
import { windowsSandboxProvider } from '../src/sandbox/windows-sandbox.ts';

let root: string;
let home: string;
let wt: string;

before(() => {
  root = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-provider-test-'));
  home = path.join(root, 'home');
  wt = path.join(root, 'wt');
  mkdirSync(home, { recursive: true });
  mkdirSync(wt, { recursive: true });
});

after(() => {
  registerSandboxProvider('win32', null);
  registerSandboxProvider('linux', null);
  registerSandboxProvider('darwin', null);
  registerSandboxProvider('freebsd', null);
  rmSync(root, { recursive: true, force: true });
});

describe('SandboxProvider 平台分派与 fail-closed 契约', () => {
  it('默认平台分派：darwin -> seatbelt，linux -> bubblewrap，win32 -> windows-sandbox，未支持平台 -> null', () => {
    assert.equal(getSandboxProvider('darwin'), seatbeltProvider);
    assert.equal(getSandboxProvider('darwin')?.kind, 'seatbelt');
    assert.equal(getSandboxProvider('linux'), bubblewrapProvider);
    assert.equal(getSandboxProvider('linux')?.kind, 'bubblewrap');
    assert.equal(getSandboxProvider('win32'), windowsSandboxProvider);
    assert.equal(getSandboxProvider('win32')?.kind, 'windows-sandbox');
    assert.equal(getSandboxProvider('freebsd'), null);
  });

  it('未支持平台（freebsd）与缺 helper 的 win32 均返回 available=false 且 runSandboxedShell 严格 fail-closed', async () => {
    const freebsdAvail = sandboxAvailability('freebsd');
    assert.equal(freebsdAvail.available, false);
    assert.equal(freebsdAvail.kind, 'none');

    await assert.rejects(
      () =>
        runSandboxedShell('echo should-not-run', {
          policy: { worktree: wt, homeDir: home, network: 'none' },
          env: { PATH: '/usr/bin:/bin', HOME: home },
          timeoutMs: 5_000,
          platform: 'freebsd',
        }),
      (err: unknown) => {
        assert.ok(err instanceof SandboxUnavailableError);
        assert.equal(err.kind, 'none');
        assert.match(err.message, /OS 级沙箱不可用/);
        return true;
      },
    );

    // 默认 win32 提供方在非 Windows 或缺少 helper 时严格返回 windows-sandbox 不可用并 fail-closed
    if (process.platform !== 'win32') {
      const avail = sandboxAvailability('win32');
      assert.equal(avail.available, false);
      assert.equal(avail.kind, 'windows-sandbox');
      assert.match(avail.reason ?? '', /Windows|xkeel-win-sandbox\.exe/i);
      assert.match(avail.remediation ?? '', /xkeel-win-sandbox\.exe|XKEEL_WIN_SANDBOX_BIN/);

      await assert.rejects(
        () =>
          runSandboxedShell('echo should-not-run', {
            policy: { worktree: wt, homeDir: home, network: 'none' },
            env: { PATH: '/usr/bin:/bin', HOME: home },
            timeoutMs: 5_000,
            platform: 'win32',
          }),
        (err: unknown) => {
          assert.ok(err instanceof SandboxUnavailableError);
          assert.equal(err.kind, 'windows-sandbox');
          assert.ok(err.remediation && err.remediation.includes('xkeel-win-sandbox.exe'));
          assert.match(err.message, /OS 级沙箱不可用/);
          return true;
        },
      );
    }
  });

  it('自定义提供方 probe() 返回不可用时严禁静默降级且不得调用 runShell', async () => {
    let runCalled = false;
    const brokenWinProvider: SandboxProvider = {
      kind: 'windows-sandbox',
      probe: () => ({
        available: false,
        kind: 'windows-sandbox',
        reason: 'xkeel-win-sandbox.exe 缺失',
        remediation: '请重新安装 XKeel Windows 安装包',
      }),
      wrapCommand: () => {
        throw new Error('不应调用 wrapCommand');
      },
      runShell: async () => {
        runCalled = true;
        return { exitCode: 0, signal: null, timedOut: false, stdout: 'UNSAFE', stderr: '', truncated: false, durationMs: 1 };
      },
      extractDenials: () => [],
    };

    registerSandboxProvider('win32', brokenWinProvider);
    try {
      const avail = sandboxAvailability('win32');
      assert.equal(avail.available, false);
      assert.equal(avail.kind, 'windows-sandbox');

      await assert.rejects(
        () =>
          runSandboxedShell('echo unsafe', {
            policy: { worktree: wt, homeDir: home, network: 'none' },
            env: { PATH: 'C:\\Windows\\System32' },
            timeoutMs: 5_000,
            platform: 'win32',
          }),
        (err: unknown) => {
          assert.ok(err instanceof SandboxUnavailableError);
          assert.equal(err.kind, 'windows-sandbox');
          assert.equal(err.remediation, '请重新安装 XKeel Windows 安装包');
          return true;
        },
      );
      assert.equal(runCalled, false, '沙箱不可用时严禁执行 runShell');
    } finally {
      registerSandboxProvider('win32', null);
    }
    assert.equal(getSandboxProvider('win32'), windowsSandboxProvider);
  });

  it('注册自定义提供方后 runSandboxedShell / runVerifyCmd / runWorktreeSetup 均正确分派', async () => {
    const calls: Array<{ command: string; network: string; extraWritableDirs?: readonly string[]; env: Readonly<Record<string, string>> }> = [];
    const okResult: SandboxRunResult = {
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: 'mock-sandbox-ok',
      stderr: '',
      truncated: false,
      durationMs: 5,
    };

    const mockWinProvider: SandboxProvider = {
      kind: 'windows-sandbox',
      probe: () => ({ available: true, kind: 'windows-sandbox' }),
      wrapCommand: (bin, args, _policy, opts) => ({
        bin: 'C:\\runtime\\xkeel-win-sandbox.exe',
        args: ['--run', bin, ...args],
        tmpDir: opts?.runTmpDir ?? 'C:\\Temp\\xkeel-sbx',
        profileSummary: '{"mode":"run"}',
        dispose: () => {},
      }),
      runShell: async (command, opts) => {
        calls.push({
          command,
          network: opts.policy.network,
          ...(opts.policy.extraWritableDirs ? { extraWritableDirs: opts.policy.extraWritableDirs } : {}),
          env: opts.env,
        });
        return okResult;
      },
      extractDenials: () => [],
    };

    registerSandboxProvider('win32', mockWinProvider);
    try {
      assert.equal(sandboxAvailability('win32').available, true);

      const verifyRes = await runVerifyCmd({
        command: 'npm test',
        worktree: 'C:\\repo\\wt',
        homeDir: 'C:\\Users\\dev',
        hostEnv: { Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', GITHUB_TOKEN: 'secret' },
        portBase: 4200,
        platform: 'win32',
      });
      assert.equal(verifyRes.stdout, 'mock-sandbox-ok');

      const setupRes = await runWorktreeSetup({
        command: 'npm ci',
        worktree: 'C:\\repo\\wt',
        homeDir: 'C:\\Users\\dev',
        hostEnv: { Path: 'C:\\Windows\\System32', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        platform: 'win32',
      });
      assert.equal(setupRes.stdout, 'mock-sandbox-ok');

      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.network, 'localhost');
      assert.equal(calls[0]?.env.PATH, 'C:\\Windows\\System32');
      assert.equal(calls[0]?.env.SystemRoot, 'C:\\Windows');
      assert.equal(calls[0]?.env.GITHUB_TOKEN, undefined);
      assert.equal(calls[0]?.env.XKEEL_PORT_BASE, '4200');

      assert.equal(calls[1]?.network, 'all');
      assert.ok(calls[1]?.extraWritableDirs?.includes('C:\\Users\\dev\\AppData\\Local\\npm-cache'));
      assert.ok(calls[1]?.extraWritableDirs?.includes('C:\\Users\\dev\\AppData\\Local\\pnpm'));
      assert.ok(calls[1]?.extraWritableDirs?.includes('C:\\Users\\dev\\AppData\\Roaming\\npm-cache'));
    } finally {
      registerSandboxProvider('win32', null);
    }
  });
});

describe('Seatbelt 提供方接口与 @xkeel/core 向后兼容导出（AC-1）', () => {
  it('@xkeel/core 保留全部既有导出并新增跨平台沙箱导出', () => {
    assert.equal(typeof core.SANDBOX_EXEC, 'string');
    assert.ok(Array.isArray(core.DEFAULT_ALLOWED_UNIX_SOCKETS));
    assert.equal(typeof core.SandboxUnavailableError, 'function');
    assert.equal(typeof core.defaultDeniedReadDirs, 'function');
    assert.equal(typeof core.buildSeatbeltProfile, 'function');
    assert.equal(typeof core.runSandboxedShell, 'function');
    assert.equal(typeof core.probeSandbox, 'function');
    assert.equal(typeof core.runVerifyCmd, 'function');
    assert.equal(typeof core.runWorktreeSetup, 'function');
    assert.equal(typeof core.packageCacheDirs, 'function');

    // 新增跨平台导出
    assert.equal(core.seatbeltProvider.kind, 'seatbelt');
    assert.equal(core.bubblewrapProvider.kind, 'bubblewrap');
    assert.equal(core.windowsSandboxProvider.kind, 'windows-sandbox');
    assert.equal(typeof core.registerSandboxProvider, 'function');
    assert.equal(typeof core.getSandboxProvider, 'function');
    assert.equal(typeof core.sandboxAvailability, 'function');
    assert.equal(typeof core.createBubblewrapProvider, 'function');
    assert.equal(typeof core.buildBubblewrapArgs, 'function');
    assert.equal(typeof core.probeBubblewrap, 'function');
    assert.equal(typeof core.createWindowsSandboxProvider, 'function');
    assert.equal(typeof core.buildWindowsSandboxPolicy, 'function');
    assert.equal(typeof core.probeWindowsSandbox, 'function');
    assert.equal(typeof core.resolveWinSandboxBin, 'function');
    assert.equal(core.runSandboxedShell, runSandboxedShell);
  });

  it('createSeatbeltProvider 依赖注入验证 probe / wrapCommand / dispose 与 fail-closed', () => {
    const posixWt = '/workspace/wt';
    const posixHome = '/Users/dev';

    const unavailableOnLinux = createSeatbeltProvider({ platform: 'linux', existsFn: () => true });
    assert.equal(unavailableOnLinux.probe().available, false);
    assert.throws(
      () => unavailableOnLinux.wrapCommand('/bin/echo', ['hi'], { worktree: posixWt, homeDir: posixHome, network: 'none' }),
      SandboxUnavailableError,
    );

    const missingBin = createSeatbeltProvider({ platform: 'darwin', existsFn: () => false });
    const missingProbe = missingBin.probe();
    assert.equal(missingProbe.available, false);
    assert.ok(missingProbe.remediation);

    // 全平台（含 Windows）通过 POSIX 虚拟路径与 mkdtempFn/rmDirFn 验证 wrapCommand / dispose 契约
    const removedDirs: string[] = [];
    const mockReady = createSeatbeltProvider({
      platform: 'darwin',
      existsFn: () => true,
      mkdtempFn: () => '/tmp/xkeel-sbx-mock',
      rmDirFn: (dir) => {
        removedDirs.push(dir);
      },
    });
    assert.deepEqual(mockReady.probe(), { available: true, kind: 'seatbelt' });

    const mockWrapped = mockReady.wrapCommand('/bin/echo', ['hello'], { worktree: posixWt, homeDir: posixHome, network: 'none' });
    assert.equal(mockWrapped.bin, '/usr/bin/sandbox-exec');
    assert.equal(mockWrapped.args[0], '-p');
    assert.equal(mockWrapped.args[2], '/bin/echo');
    assert.equal(mockWrapped.args[3], 'hello');
    assert.equal(mockWrapped.tmpDir, '/tmp/xkeel-sbx-mock');
    assert.match(mockWrapped.profileSummary, /\(deny signal\)/);
    assert.match(mockWrapped.profileSummary, /\(deny lsopen\)/);
    assert.match(mockWrapped.profileSummary, /\(subpath "\/workspace\/wt"\)/);
    mockWrapped.dispose();
    assert.deepEqual(removedDirs, ['/tmp/xkeel-sbx-mock']);

    // 外部传入 runTmpDir 时 dispose 不得删除调用方目录
    const callerPosixTmp = '/tmp/xkeel-caller-tmp';
    const mockWrappedExt = mockReady.wrapCommand(
      '/bin/echo',
      ['hi'],
      { worktree: posixWt, homeDir: posixHome, network: 'none' },
      { runTmpDir: callerPosixTmp },
    );
    assert.equal(mockWrappedExt.tmpDir, callerPosixTmp);
    mockWrappedExt.dispose();
    assert.deepEqual(removedDirs, ['/tmp/xkeel-sbx-mock']);

    // POSIX 宿主机（macOS / Linux）额外保留真实宿主文件系统 mkdtempSync / dispose 清理断言
    if (process.platform !== 'win32') {
      const ready = createSeatbeltProvider({ platform: 'darwin', existsFn: () => true });
      const wrapped = ready.wrapCommand('/bin/echo', ['hello'], { worktree: wt, homeDir: home, network: 'none' });
      assert.equal(wrapped.bin, '/usr/bin/sandbox-exec');
      assert.equal(wrapped.args[0], '-p');
      assert.equal(wrapped.args[2], '/bin/echo');
      assert.equal(wrapped.args[3], 'hello');
      assert.match(wrapped.profileSummary, /\(deny signal\)/);
      assert.match(wrapped.profileSummary, /\(deny lsopen\)/);
      assert.equal(existsSync(wrapped.tmpDir), true);
      wrapped.dispose();
      assert.equal(existsSync(wrapped.tmpDir), false);

      const callerTmp = path.join(root, 'caller-tmp');
      mkdirSync(callerTmp, { recursive: true });
      const wrappedExt = ready.wrapCommand('/bin/echo', ['hi'], { worktree: wt, homeDir: home, network: 'none' }, { runTmpDir: callerTmp });
      assert.equal(wrappedExt.tmpDir, callerTmp);
      wrappedExt.dispose();
      assert.equal(existsSync(callerTmp), true);
    }
  });

  it('extractSeatbeltDenials 提取去重后的拒绝诊断行', () => {
    const text = [
      'normal output line',
      'cat: /Users/boss/.ssh/id_rsa: Operation not permitted',
      'cat: /Users/boss/.ssh/id_rsa: Operation not permitted',
      'sandbox-exec: denied file-write-create /etc/hosts',
      'Error: EPERM: operation not permitted, open "/Users/boss/.xkeel/token"',
    ].join('\n');
    const denials = extractSeatbeltDenials(text);
    assert.equal(denials.length, 3);
    assert.match(denials[0] ?? '', /Operation not permitted/);
    assert.match(denials[1] ?? '', /sandbox-exec:/);
    assert.match(denials[2] ?? '', /EPERM/);
  });
});

describe('runners.ts 跨平台缓存目录与环境变量清洗', () => {
  it('packageCacheDirs 按 darwin / linux / win32 返回对应平台包缓存目录', () => {
    const macDirs = packageCacheDirs('/Users/alice', 'darwin');
    assert.deepEqual(macDirs, [
      '/Users/alice/.npm',
      '/Users/alice/.cache',
      '/Users/alice/Library/pnpm',
      '/Users/alice/Library/Caches',
      '/Users/alice/.yarn',
    ]);

    const linuxDirs = packageCacheDirs('/home/alice', 'linux');
    assert.deepEqual(linuxDirs, [
      '/home/alice/.npm',
      '/home/alice/.cache',
      '/home/alice/.local/share/pnpm',
      '/home/alice/.yarn',
    ]);

    const winDirs = packageCacheDirs('C:\\Users\\alice', 'win32');
    assert.deepEqual(winDirs, [
      'C:\\Users\\alice\\.npm',
      'C:\\Users\\alice\\.yarn',
      'C:\\Users\\alice\\AppData\\Local\\npm-cache',
      'C:\\Users\\alice\\AppData\\Local\\pnpm',
      'C:\\Users\\alice\\AppData\\Roaming\\npm-cache',
    ]);
  });

  it('RUNNER_ENV_ALLOWLIST 含跨平台必需变量，sanitizeRunnerEnv 与 buildRunnerEnv 大小写不敏感匹配并剥离敏感凭据', () => {
    for (const key of [
      'XDG_CACHE_HOME',
      'XDG_CONFIG_HOME',
      'SystemRoot',
      'ComSpec',
      'PATHEXT',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'TEMP',
      'TMP',
    ]) {
      assert.ok(RUNNER_ENV_ALLOWLIST.includes(key), `白名单缺少 ${key}`);
    }

    const sanitized = sanitizeRunnerEnv({
      Path: 'C:\\Windows\\System32',
      systemroot: 'C:\\Windows',
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      pathext: '.COM;.EXE;.BAT;.CMD',
      userprofile: 'C:\\Users\\dev',
      appdata: 'C:\\Users\\dev\\AppData\\Roaming',
      localappdata: 'C:\\Users\\dev\\AppData\\Local',
      temp: 'C:\\Temp',
      tmp: 'C:\\Tmp',
      xdg_cache_home: '/home/dev/.cache',
      xdg_config_home: '/home/dev/.config',
      GITHUB_TOKEN: 'ghp_secret',
      XKEEL_SESSION: 'xkeel_secret',
      OPENAI_API_KEY: 'sk-secret',
    });

    assert.equal(sanitized.PATH, 'C:\\Windows\\System32');
    assert.equal(sanitized.Path, undefined, '应规范为白名单标准大小写键名避免重复');
    assert.equal(sanitized.SystemRoot, 'C:\\Windows');
    assert.equal(sanitized.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(sanitized.PATHEXT, '.COM;.EXE;.BAT;.CMD');
    assert.equal(sanitized.USERPROFILE, 'C:\\Users\\dev');
    assert.equal(sanitized.APPDATA, 'C:\\Users\\dev\\AppData\\Roaming');
    assert.equal(sanitized.LOCALAPPDATA, 'C:\\Users\\dev\\AppData\\Local');
    assert.equal(sanitized.TEMP, 'C:\\Temp');
    assert.equal(sanitized.TMP, 'C:\\Tmp');
    assert.equal(sanitized.XDG_CACHE_HOME, '/home/dev/.cache');
    assert.equal(sanitized.XDG_CONFIG_HOME, '/home/dev/.config');
    assert.equal(sanitized.GITHUB_TOKEN, undefined);
    assert.equal(sanitized.XKEEL_SESSION, undefined);
    assert.equal(sanitized.OPENAI_API_KEY, undefined);

    // 同时存在精确大小写与非精确大小写时，精确大小写优先
    const exactWins = sanitizeRunnerEnv({ Path: 'C:\\old', PATH: 'C:\\exact' });
    assert.equal(exactWins.PATH, 'C:\\exact');
    assert.equal(Object.keys(exactWins).length, 1);

    const built = buildRunnerEnv({
      command: 'echo ok',
      worktree: wt,
      homeDir: home,
      hostEnv: { Path: '/usr/bin', XKEEL_TOKEN: 'secret' },
      portBase: 4500,
    });
    assert.equal(built.PATH, '/usr/bin');
    assert.equal(built.HOME, home);
    assert.equal(built.CI, '1');
    assert.equal(built.XKEEL_PORT_BASE, '4500');
    assert.equal(built.XKEEL_TOKEN, undefined);
  });
});
