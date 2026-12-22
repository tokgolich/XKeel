/**
 * Windows 原生沙箱（`xkeel-win-sandbox.exe` / `windows-sandbox.ts`）零副作用单元测试 —— 对应 AC-3。
 * 在 macOS / Linux / Windows 均可全量执行，覆盖路径归一化、策略防绕过、探测 fail-closed、policy.json 写入清理与拒绝提取。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { getSandboxProvider } from '../src/sandbox/provider.ts';
import { SandboxUnavailableError } from '../src/sandbox/seatbelt.ts';
import {
  buildWindowsSandboxPolicy,
  createWindowsSandboxProvider,
  defaultWindowsDeniedReadDirs,
  extractWindowsSandboxDenials,
  normalizeWindowsSandboxPath,
  probeWindowsSandbox,
  resolveWinSandboxBin,
  WIN_SANDBOX_BIN_NAME,
  WIN_SANDBOX_MAX_TIMEOUT_MS,
  WINDOWS_SENSITIVE_HOME_DIRS,
  windowsSandboxProvider,
  type BuildWindowsPolicyOptions,
} from '../src/sandbox/windows-sandbox.ts';

describe('resolveWinSandboxBin 辅助程序查找优先级与 fail-closed', () => {
  it('优先使用显式 helperBin 与 XKEEL_WIN_SANDBOX_BIN（显式设置但缺失时不静默回落）', () => {
    const customBin = 'C:\\Program Files\\XKeel\\runtime\\xkeel-win-sandbox.exe';
    assert.equal(
      resolveWinSandboxBin({
        helperBin: `\\\\?\\${customBin}`,
        existsFn: (p) => p === customBin,
      }),
      customBin,
    );

    // 显式 helperBin 不存在时返回 null，不回落仓库目录
    assert.equal(
      resolveWinSandboxBin({
        helperBin: 'C:\\missing\\xkeel-win-sandbox.exe',
        repoRoot: 'C:\\repo',
        existsFn: (p) => p === `C:\\repo\\packages\\desktop\\win-sandbox\\target\\release\\${WIN_SANDBOX_BIN_NAME}`,
      }),
      null,
    );

    // 环境变量大小写不敏感匹配；存在时直接命中
    assert.equal(
      resolveWinSandboxBin({
        env: { xkeel_win_sandbox_bin: customBin },
        existsFn: (p) => p === customBin,
      }),
      customBin,
    );

    // 环境变量显式指向缺失路径时返回 null（绝不静默切换其他二进制）
    assert.equal(
      resolveWinSandboxBin({
        env: { XKEEL_WIN_SANDBOX_BIN: 'C:\\bad\\missing.exe' },
        repoRoot: 'C:\\repo',
        existsFn: (p) => p === `C:\\repo\\packages\\desktop\\win-sandbox\\target\\release\\${WIN_SANDBOX_BIN_NAME}`,
      }),
      null,
    );

    // 含控制字符的路径直接拒绝
    assert.equal(
      resolveWinSandboxBin({
        env: { XKEEL_WIN_SANDBOX_BIN: 'C:\\bad\npath\\xkeel-win-sandbox.exe' },
        existsFn: () => true,
      }),
      null,
    );
  });

  it('未设置环境变量时按 release > debug > bundle-resources 顺序探测仓库构建产物', () => {
    const releasePath = `C:\\repo\\packages\\desktop\\win-sandbox\\target\\release\\${WIN_SANDBOX_BIN_NAME}`;
    const debugPath = `C:\\repo\\packages\\desktop\\win-sandbox\\target\\debug\\${WIN_SANDBOX_BIN_NAME}`;
    const bundlePath = `C:\\repo\\packages\\desktop\\src-tauri\\bundle-resources\\${WIN_SANDBOX_BIN_NAME}`;

    assert.equal(
      resolveWinSandboxBin({
        env: {},
        repoRoot: 'C:\\repo',
        existsFn: (p) => p === releasePath || p === debugPath,
      }),
      releasePath,
    );

    assert.equal(
      resolveWinSandboxBin({
        env: {},
        repoRoot: 'C:\\repo',
        existsFn: (p) => p === debugPath || p === bundlePath,
      }),
      debugPath,
    );

    assert.equal(
      resolveWinSandboxBin({
        env: {},
        repoRoot: 'C:\\repo',
        existsFn: (p) => p === bundlePath,
      }),
      bundlePath,
    );

    assert.equal(
      resolveWinSandboxBin({
        env: {},
        repoRoot: 'C:\\repo',
        existsFn: () => false,
      }),
      null,
    );
  });
});

describe('probeWindowsSandbox 与 fail-closed 契约', () => {
  it('非 win32 平台返回 available=false（kind=windows-sandbox）且不执行探针', () => {
    let called = false;
    const avail = probeWindowsSandbox({
      platform: 'darwin',
      helperBin: 'C:\\runtime\\xkeel-win-sandbox.exe',
      existsFn: () => true,
      probeExecFn: () => {
        called = true;
        return { status: 0, stdout: 'xkeel-win-sandbox 0.1.1', stderr: '' };
      },
    });
    assert.equal(called, false);
    assert.equal(avail.available, false);
    assert.equal(avail.kind, 'windows-sandbox');
    assert.match(avail.reason ?? '', /darwin/);
  });

  it('win32 缺失 helper 时返回明确 reason 与 remediation 且不执行探针', () => {
    let called = false;
    const avail = probeWindowsSandbox({
      platform: 'win32',
      env: {},
      repoRoot: 'C:\\repo',
      existsFn: () => false,
      probeExecFn: () => {
        called = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(called, false);
    assert.equal(avail.available, false);
    assert.equal(avail.kind, 'windows-sandbox');
    assert.match(avail.reason ?? '', /xkeel-win-sandbox\.exe/);
    assert.match(avail.remediation ?? '', /XKEEL_WIN_SANDBOX_BIN/);

    // 显式设置 XKEEL_WIN_SANDBOX_BIN 但文件缺失时指出环境变量原因
    const envMissing = probeWindowsSandbox({
      platform: 'win32',
      env: { XKEEL_WIN_SANDBOX_BIN: 'C:\\nope\\xkeel-win-sandbox.exe' },
      existsFn: () => false,
    });
    assert.equal(envMissing.available, false);
    assert.match(envMissing.reason ?? '', /XKEEL_WIN_SANDBOX_BIN/);
  });

  it('win32 下以 --version 探针检测：退出 0 可用，非 0 或 spawn 报错 fail-closed', async () => {
    const helper = 'C:\\runtime\\xkeel-win-sandbox.exe';
    let seenBin = '';
    let seenArgs: readonly string[] = [];
    const okAvail = probeWindowsSandbox({
      platform: 'win32',
      helperBin: helper,
      existsFn: (p) => p === helper,
      probeExecFn: (bin, args) => {
        seenBin = bin;
        seenArgs = args;
        return { status: 0, stdout: 'xkeel-win-sandbox 0.1.1\n', stderr: '' };
      },
    });
    assert.equal(seenBin, helper);
    assert.deepEqual(seenArgs, ['--version']);
    assert.deepEqual(okAvail, { available: true, kind: 'windows-sandbox' });

    const badExitProvider = createWindowsSandboxProvider({
      platform: 'win32',
      helperBin: helper,
      existsFn: (p) => p === helper,
      probeExecFn: () => ({ status: 1, stdout: '', stderr: 'Access is denied' }),
    });
    const badAvail = badExitProvider.probe();
    assert.equal(badAvail.available, false);
    assert.equal(badAvail.kind, 'windows-sandbox');
    assert.match(badAvail.reason ?? '', /--version/);

    assert.throws(
      () =>
        badExitProvider.wrapCommand(
          'C:\\Windows\\System32\\cmd.exe',
          ['/d', '/s', '/c', 'echo hi'],
          { worktree: 'C:\\repo\\wt', homeDir: 'C:\\Users\\dev', network: 'none' },
        ),
      (err: unknown) => {
        assert.ok(err instanceof SandboxUnavailableError);
        assert.equal(err.kind, 'windows-sandbox');
        assert.ok(err.remediation);
        return true;
      },
    );

    const spawnErrProvider = createWindowsSandboxProvider({
      platform: 'win32',
      helperBin: helper,
      existsFn: (p) => p === helper,
      probeExecFn: () => ({
        status: null,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
      }),
    });
    await assert.rejects(
      () =>
        spawnErrProvider.runShell('echo hi', {
          policy: { worktree: 'C:\\repo\\wt', homeDir: 'C:\\Users\\dev', network: 'none' },
          env: { PATH: 'C:\\Windows\\System32' },
          timeoutMs: 5_000,
        }),
      (err: unknown) => {
        assert.ok(err instanceof SandboxUnavailableError);
        assert.equal(err.kind, 'windows-sandbox');
        return true;
      },
    );
  });

  it('provider.ts 默认为 win32 注册 windowsSandboxProvider', () => {
    assert.equal(getSandboxProvider('win32'), windowsSandboxProvider);
    assert.equal(getSandboxProvider('win32')?.kind, 'windows-sandbox');
  });
});

describe('buildWindowsSandboxPolicy 路径归一化与安全防绕过', () => {
  const strictDeps: BuildWindowsPolicyOptions = {
    strictWindowsPaths: true,
    realpathFn: (p) => p,
  };

  it('剥离 \\\\?\\ 与 \\\\?\\UNC\\ 前缀、整合受保护目录与 Windows 敏感目录，并严格限定豁免边界', () => {
    for (const rel of WINDOWS_SENSITIVE_HOME_DIRS) {
      assert.ok(
        defaultWindowsDeniedReadDirs('C:\\Users\\dev').includes(path.win32.join('C:\\Users\\dev', ...rel.split('/'))),
        `默认禁读应包含 ${rel}`,
      );
    }

    const policy = buildWindowsSandboxPolicy(
      {
        worktree: '\\\\?\\c:\\Repo/Worktree/',
        homeDir: 'C:\\Users\\dev\\',
        network: 'localhost',
        extraWritableDirs: ['C:\\Users\\dev\\.npm', 'C:\\Users\\dev\\.ssh\\sub', 'C:\\Users\\dev\\.claude\\settings.json'],
        extraDeniedReadDirs: ['D:\\Company\\.xkeel'],
        // 尝试大小写混合豁免默认 ~/.aws（合法）和 extraDeniedReadDirs 中的 D:\Company\.xkeel（严禁生效！）
        exemptDefaultDeniedReadDirs: ['c:\\users\\DEV\\.AWS', 'd:\\company\\.xkeel'],
        deniedWritePaths: ['C:\\Users\\dev\\.claude\\settings.json'],
      },
      '\\\\?\\C:\\Users\\dev\\AppData\\Local\\Temp\\xkeel-sbx-1',
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', 'echo ok'],
      { ...strictDeps, timeoutMs: 30_000, env: { Path: 'C:\\old', PATH: 'C:\\Windows\\System32' } },
    );

    assert.equal(policy.mode, 'run');
    assert.equal(policy.cwd, 'C:\\Repo\\Worktree');
    assert.equal(policy.bin, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(policy.args, ['/d', '/s', '/c', 'echo ok']);
    assert.equal(policy.network, 'localhost');
    assert.equal(policy.timeoutMs, 30_000);
    assert.deepEqual(policy.env, { PATH: 'C:\\Windows\\System32' });

    // writableDirs 含 worktree、runTmpDir 与合规 extraWritableDirs；跳过落在禁读与禁写路径下的项
    assert.ok(policy.writableDirs.includes('C:\\Repo\\Worktree'));
    assert.ok(policy.writableDirs.includes('C:\\Users\\dev\\AppData\\Local\\Temp\\xkeel-sbx-1'));
    assert.ok(policy.writableDirs.includes('C:\\Users\\dev\\.npm'));
    assert.equal(
      policy.writableDirs.some((d) => d.toLowerCase().includes('\\.ssh')),
      false,
    );
    assert.equal(
      policy.writableDirs.some((d) => d.toLowerCase().includes('settings.json')),
      false,
    );

    // 默认敏感目录与 extraDeniedReadDirs 均生效，豁免仅作用于默认项
    assert.ok(policy.deniedReadDirs.includes('C:\\Users\\dev\\.ssh'));
    assert.ok(policy.deniedReadDirs.includes('C:\\Users\\dev\\AppData\\Roaming\\Microsoft\\Credentials'));
    assert.ok(policy.deniedReadDirs.includes('D:\\Company\\.xkeel'), 'exemptDefaultDeniedReadDirs 不得豁免 extraDeniedReadDirs');
    assert.equal(
      policy.deniedReadDirs.some((d) => d.toLowerCase() === 'c:\\users\\dev\\.aws'),
      false,
      '默认项 ~/.aws 应被大小写不敏感豁免',
    );
    assert.deepEqual(policy.deniedWritePaths, ['C:\\Users\\dev\\.claude\\settings.json']);

    // worktreeWritable=false 时 worktree 不得出现在 writableDirs 中
    const roPolicy = buildWindowsSandboxPolicy(
      { worktree: 'C:\\Repo\\Worktree', homeDir: 'C:\\Users\\dev', network: 'none', worktreeWritable: false },
      'C:\\Users\\dev\\AppData\\Local\\Temp\\xkeel-sbx-ro',
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', 'dir'],
      strictDeps,
    );
    assert.equal(roPolicy.writableDirs.includes('C:\\Repo\\Worktree'), false);
    assert.ok(roPolicy.writableDirs.includes('C:\\Users\\dev\\AppData\\Local\\Temp\\xkeel-sbx-ro'));
  });

  it('拒绝相对路径、控制字符、设备路径、NTFS ADS、穿越段、非法 bin 与越界 timeoutMs', () => {
    const badPaths = [
      '',
      '   ',
      'rel\\wt',
      '.\\wt',
      '..\\wt',
      'C:rel',
      '/unix/path',
      'C:\\repo\\..\\Windows',
      'C:\\repo\\.\\wt',
      '\\\\.\\PhysicalDrive0',
      '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1',
      '\\\\?\\Volume{1234}\\foo',
      'C:\\repo\\wt\\file.txt:evil',
      'C:\\repo\\wt\nbad',
      'C:\\repo\\wt\x00bad',
    ];
    for (const bad of badPaths) {
      assert.throws(
        () => normalizeWindowsSandboxPath(bad, 'test', { strictWindowsPaths: true }),
        `应拒绝非法路径：${JSON.stringify(bad)}`,
      );
    }

    assert.equal(
      normalizeWindowsSandboxPath('\\\\?\\UNC\\filesrv\\share\\proj\\', 'test', { strictWindowsPaths: true }),
      '\\\\filesrv\\share\\proj',
    );

    // 相对 bin / 含 NUL 的 args / 越界 timeoutMs
    assert.throws(
      () =>
        buildWindowsSandboxPolicy(
          { worktree: 'C:\\repo\\wt', homeDir: 'C:\\Users\\dev', network: 'none' },
          'C:\\Temp\\run',
          'cmd.exe',
          [],
          strictDeps,
        ),
      /绝对路径/,
    );
    assert.throws(
      () =>
        buildWindowsSandboxPolicy(
          { worktree: 'C:\\repo\\wt', homeDir: 'C:\\Users\\dev', network: 'none' },
          'C:\\Temp\\run',
          'C:\\Windows\\System32\\cmd.exe',
          ['/c', 'echo\x00bad'],
          strictDeps,
        ),
      /NUL/,
    );
    for (const badTimeout of [0, -1, 1.5, WIN_SANDBOX_MAX_TIMEOUT_MS + 1]) {
      assert.throws(
        () =>
          buildWindowsSandboxPolicy(
            { worktree: 'C:\\repo\\wt', homeDir: 'C:\\Users\\dev', network: 'none' },
            'C:\\Temp\\run',
            'C:\\Windows\\System32\\cmd.exe',
            [],
            { ...strictDeps, timeoutMs: badTimeout },
          ),
        /timeoutMs/,
      );
    }
  });

  it('isolatedReadWriteDirs 与 extraWritableDirs 防绕过：拦截系统目录、凭据目录、大小写变体、非法形态与软链逃逸', () => {
    const validIso = 'C:\\Users\\dev\\.xkeel\\project-caches\\proj-1\\sandboxed';
    const okPolicy = buildWindowsSandboxPolicy(
      {
        worktree: 'C:\\Users\\dev\\.xkeel\\worktrees\\task-1',
        homeDir: 'C:\\Users\\dev',
        network: 'all',
        isolatedReadWriteDirs: [validIso],
      },
      'C:\\Users\\dev\\AppData\\Local\\Temp\\xkeel-sbx-iso',
      'C:\\Program Files\\nodejs\\node.exe',
      ['-v'],
      strictDeps,
    );
    assert.ok(okPolicy.writableDirs.includes(validIso));

    const badIsolated = [
      'C:\\',
      '\\\\server\\share',
      'C:\\Windows',
      'C:\\Windows\\System32',
      'C:\\Program Files',
      'C:\\ProgramData',
      'C:\\Users',
      'C:\\Users\\dev',
      'c:\\users\\DEV\\.XKEEL',
      'C:\\Users\\dev\\.xkeel\\project-caches',
      'C:\\Users\\dev\\.xkeel\\project-caches\\proj-1',
      'C:\\Users\\dev\\.xkeel\\worktrees\\other\\sub',
      'C:\\Users\\dev\\.SSH',
      'C:\\Users\\dev\\.SSH\\sub',
      'C:\\Users\\dev\\AppData\\Roaming\\Microsoft\\Credentials\\sub',
      'C:\\repo\\locked',
      'C:\\repo\\locked\\child',
    ];
    for (const bad of badIsolated) {
      assert.throws(
        () =>
          buildWindowsSandboxPolicy(
            {
              worktree: 'C:\\repo\\wt',
              homeDir: 'C:\\Users\\dev',
              network: 'none',
              deniedWritePaths: ['C:\\repo\\locked'],
              isolatedReadWriteDirs: [bad],
            },
            'C:\\Users\\dev\\AppData\\Local\\Temp\\run',
            'C:\\Windows\\System32\\cmd.exe',
            [],
            strictDeps,
          ),
        `isolatedReadWriteDirs 应拒绝 ${bad}`,
      );
    }

    for (const badExtra of [
      'C:\\',
      'C:\\Windows',
      'C:\\Program Files\\Node',
      'C:\\Users',
      'C:\\Users\\dev',
      'C:\\Users\\dev\\AppData',
      'c:\\users\\DEV\\appdata\\roaming',
      'C:\\Users\\dev\\AppData\\Local',
      'C:\\Users\\dev\\.config',
      'C:\\Users\\dev\\.claude',
    ]) {
      assert.throws(
        () =>
          buildWindowsSandboxPolicy(
            {
              worktree: 'C:\\repo\\wt',
              homeDir: 'C:\\Users\\dev',
              network: 'none',
              extraWritableDirs: [badExtra],
            },
            'C:\\Users\\dev\\AppData\\Local\\Temp\\run',
            'C:\\Windows\\System32\\cmd.exe',
            [],
            strictDeps,
          ),
        `extraWritableDirs 应拒绝 ${badExtra}`,
      );
    }

    assert.throws(
      () =>
        buildWindowsSandboxPolicy(
          {
            worktree: 'C:\\Users\\dev\\AppData',
            homeDir: 'C:\\Users\\dev',
            network: 'none',
          },
          'C:\\Users\\dev\\AppData\\Local\\Temp\\run',
          'C:\\Windows\\System32\\cmd.exe',
          [],
          strictDeps,
        ),
      /受保护凭据目录/,
    );

    // 真实文件系统软链逃逸测试（在当前宿主机临时目录下验证 realpath 阻断指向 ~/.ssh 的符号链接）
    if (process.platform !== 'win32') {
      const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-win-sbx-symlink-'));
      try {
        const fakeHome = path.join(dir, 'home');
        const fakeWt = path.join(dir, 'wt');
        const fakeRun = path.join(dir, 'run');
        const sshDir = path.join(fakeHome, '.ssh');
        mkdirSync(sshDir, { recursive: true });
        mkdirSync(fakeWt, { recursive: true });
        mkdirSync(fakeRun, { recursive: true });
        writeFileSync(path.join(sshDir, 'id_rsa'), 'SECRET');
        const sneakyLink = path.join(dir, 'sneaky-link');
        symlinkSync(sshDir, sneakyLink);

        assert.throws(
          () =>
            buildWindowsSandboxPolicy(
              {
                worktree: fakeWt,
                homeDir: fakeHome,
                network: 'none',
                isolatedReadWriteDirs: [path.join(sneakyLink, 'nonexistent-child')],
              },
              fakeRun,
              '/usr/bin/env',
              [],
            ),
          /凭据目录/,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe('wrapCommand policy.json 写入/清理 与 extractWindowsSandboxDenials', () => {
  it('wrapCommand 写入 runTmpDir/policy.json（不含秘密参数于摘要）并由 dispose() 完整清理', () => {
    const helperBin = 'C:\\runtime\\xkeel-win-sandbox.exe';
    const provider = createWindowsSandboxProvider({
      platform: 'win32',
      helperBin,
      existsFn: (p) => p === helperBin,
      probeExecFn: () => ({ status: 0, stdout: 'xkeel-win-sandbox 0.1.1', stderr: '' }),
      strictWindowsPaths: false,
    });

    const wrapped = provider.wrapCommand(
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', 'echo SECRET_ARG_MUST_NOT_LEAK_IN_SUMMARY'],
      { worktree: 'C:\\repo\\wt', homeDir: 'C:\\Users\\dev', network: 'localhost' },
    );
    assert.equal(wrapped.bin, helperBin);
    assert.equal(wrapped.args[0], '--run-policy');
    const policyFile = wrapped.args[1]!;
    assert.equal(policyFile, path.join(wrapped.tmpDir, 'policy.json'));
    assert.equal(existsSync(policyFile), true);

    if (process.platform !== 'win32') {
      const mode = statSync(policyFile).mode & 0o777;
      assert.equal(mode, 0o600, 'policy.json 在 POSIX 上应为 0600 仅所有者可读');
    }

    const written = JSON.parse(readFileSync(policyFile, 'utf8')) as { mode: string; cwd: string; bin: string; args: string[] };
    assert.equal(written.mode, 'run');
    assert.equal(written.cwd, 'C:\\repo\\wt');
    assert.equal(written.bin, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(written.args, ['/d', '/s', '/c', 'echo SECRET_ARG_MUST_NOT_LEAK_IN_SUMMARY']);

    // profileSummary 为合法 JSON 且不含原始 args 秘密
    const summary = JSON.parse(wrapped.profileSummary) as Record<string, unknown>;
    assert.equal(summary.mode, 'run');
    assert.equal(summary.cwd, 'C:\\repo\\wt');
    assert.equal(wrapped.profileSummary.includes('SECRET_ARG_MUST_NOT_LEAK_IN_SUMMARY'), false);

    wrapped.dispose();
    assert.equal(existsSync(policyFile), false);
    assert.equal(existsSync(wrapped.tmpDir), false);

    // 外部传入 runTmpDir 时，dispose 仅清理 policy.json，不删除调用方目录
    const callerTmp = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-win-caller-tmp-'));
    try {
      const wrappedExt = provider.wrapCommand(
        'C:\\Windows\\System32\\cmd.exe',
        ['/d', '/s', '/c', 'echo ok'],
        { worktree: 'C:\\repo\\wt', homeDir: 'C:\\Users\\dev', network: 'none' },
        { runTmpDir: callerTmp },
      );
      const extPolicyFile = wrappedExt.args[1]!;
      assert.equal(existsSync(extPolicyFile), true);
      wrappedExt.dispose();
      assert.equal(existsSync(extPolicyFile), false);
      assert.equal(existsSync(callerTmp), true);
    } finally {
      rmSync(callerTmp, { recursive: true, force: true });
    }
  });

  it('extractWindowsSandboxDenials 提取并去重 [xkeel-win-sandbox] / Access is denied / ERROR_ACCESS_DENIED 行', () => {
    const sample = [
      'normal output',
      '[xkeel-win-sandbox] denied: refusing to lower integrity on deniedReadDir: C:\\Users\\dev\\.ssh',
      'Access is denied.',
      'Access is denied.',
      'Error: ERROR_ACCESS_DENIED opening C:\\outside\\evil.txt',
      'Error: EPERM: operation not permitted, open "C:\\outside\\evil.txt"',
      '拒绝访问。',
    ].join('\r\n');
    const denials = extractWindowsSandboxDenials(sample);
    assert.equal(denials.length, 5);
    assert.match(denials[0] ?? '', /\[xkeel-win-sandbox\]/);
    assert.match(denials[1] ?? '', /Access is denied/);
    assert.match(denials[2] ?? '', /ERROR_ACCESS_DENIED/);
    assert.match(denials[3] ?? '', /EPERM/);
    assert.match(denials[4] ?? '', /拒绝访问/);
  });
});
