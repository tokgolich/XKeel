/**
 * Linux bubblewrap（bwrap）沙箱纯单元测试（零副作用，在 macOS / Linux / Windows 均可全量执行）—— AC-2。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  buildBubblewrapArgs,
  BWRAP_DEFAULT_BIN,
  BWRAP_PROBE_ARGS,
  createBubblewrapProvider,
  defaultLinuxDeniedReadDirs,
  extractBubblewrapDenials,
  LINUX_SENSITIVE_HOME_DIRS,
  probeBubblewrap,
  resolveBwrapBin,
  type BubblewrapDeps,
} from '../src/sandbox/bubblewrap.ts';
import { SandboxUnavailableError } from '../src/sandbox/seatbelt.ts';

/** 查找参数序列 `[flag, ...values]` 首次出现的索引，未找到返回 -1 */
function findFlagSeq(args: readonly string[], seq: readonly string[]): number {
  outer: for (let i = 0; i <= args.length - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) {
      if (args[i + j] !== seq[j]) continue outer;
    }
    return i;
  }
  return -1;
}

describe('bubblewrap 探测与 fail-closed（probeBubblewrap / resolveBwrapBin）', () => {
  it('非 Linux 平台返回 available=false', () => {
    const res = probeBubblewrap({ platform: 'darwin', existsFn: () => true });
    assert.equal(res.available, false);
    assert.equal(res.kind, 'bubblewrap');
    assert.match(res.reason ?? '', /darwin/);
  });

  it('bwrap 缺失时返回明确 apt / dnf 安装指引且不执行自检', () => {
    let execCalled = false;
    const res = probeBubblewrap({
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
      existsFn: () => false,
      probeExecFn: () => {
        execCalled = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(execCalled, false);
    assert.equal(res.available, false);
    assert.equal(res.kind, 'bubblewrap');
    assert.match(res.remediation ?? '', /sudo apt install bubblewrap/);
    assert.match(res.remediation ?? '', /sudo dnf install bubblewrap/);
  });

  it('默认查 /usr/bin/bwrap，缺失时回落查找 PATH 中的绝对目录（忽略相对路径）', () => {
    assert.equal(
      resolveBwrapBin({ existsFn: (p) => p === BWRAP_DEFAULT_BIN, env: { PATH: '/bin' } }),
      BWRAP_DEFAULT_BIN,
    );
    assert.equal(
      resolveBwrapBin({
        existsFn: (p) => p === '/usr/local/bin/bwrap' || p === 'rel/bwrap',
        env: { PATH: 'rel:/usr/local/bin:/usr/bin' },
      }),
      '/usr/local/bin/bwrap',
    );
    assert.equal(
      resolveBwrapBin({
        bwrapBin: '/custom/bin/bwrap',
        existsFn: (p) => p === '/custom/bin/bwrap',
      }),
      '/custom/bin/bwrap',
    );
  });

  it('轻量自检使用 bwrap --ro-bind / / --unshare-pid -- /bin/true，退出码 0 时上报可用', () => {
    let capturedBin = '';
    let capturedArgs: readonly string[] = [];
    const res = probeBubblewrap({
      platform: 'linux',
      existsFn: (p) => p === BWRAP_DEFAULT_BIN,
      probeExecFn: (bin, args) => {
        capturedBin = bin;
        capturedArgs = args;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(capturedBin, BWRAP_DEFAULT_BIN);
    assert.deepEqual(capturedArgs, BWRAP_PROBE_ARGS);
    assert.deepEqual(res, { available: true, kind: 'bubblewrap' });
  });

  it('Ubuntu 24.04 AppArmor / 内核禁止非特权 userns（EPERM / Operation not permitted / setting up uid map）返回 AppArmor 修复指引', () => {
    const cases = [
      { status: 1, stdout: '', stderr: 'bwrap: setting up uid map: Permission denied' },
      { status: 1, stdout: '', stderr: 'bwrap: Creating new namespace failed: Operation not permitted' },
      { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }) },
    ];
    for (const c of cases) {
      const res = probeBubblewrap({
        platform: 'linux',
        existsFn: (p) => p === BWRAP_DEFAULT_BIN,
        probeExecFn: () => c,
      });
      assert.equal(res.available, false);
      assert.equal(res.kind, 'bubblewrap');
      assert.match(res.reason ?? '', /AppArmor|命名空间/);
      assert.match(res.remediation ?? '', /AppArmor/i);
      assert.match(res.remediation ?? '', /bubblewrap/);
    }
  });

  it('createBubblewrapProvider 不可用时 wrapCommand 与 runShell 严格抛 SandboxUnavailableError（携带 remediation）', async () => {
    const missingProvider = createBubblewrapProvider({
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      existsFn: () => false,
    });
    assert.throws(
      () =>
        missingProvider.wrapCommand('/bin/sh', ['-c', 'echo hi'], {
          worktree: '/workspace/wt',
          homeDir: '/home/dev',
          network: 'none',
        }),
      (err: unknown) => {
        assert.ok(err instanceof SandboxUnavailableError);
        assert.equal(err.kind, 'bubblewrap');
        assert.match(err.remediation ?? '', /sudo apt install bubblewrap/);
        return true;
      },
    );

    const appArmorProvider = createBubblewrapProvider({
      platform: 'linux',
      existsFn: (p) => p === BWRAP_DEFAULT_BIN,
      probeExecFn: () => ({ status: 1, stdout: '', stderr: 'bwrap: setting up uid map: Permission denied' }),
    });
    await assert.rejects(
      () =>
        appArmorProvider.runShell('echo hi', {
          policy: { worktree: '/workspace/wt', homeDir: '/home/dev', network: 'none' },
          env: { PATH: '/usr/bin:/bin', HOME: '/home/dev' },
          timeoutMs: 5_000,
        }),
      (err: unknown) => {
        assert.ok(err instanceof SandboxUnavailableError);
        assert.equal(err.kind, 'bubblewrap');
        assert.match(err.remediation ?? '', /AppArmor/i);
        return true;
      },
    );
  });
});

describe('buildBubblewrapArgs 参数构造与安全边界', () => {
  const identityRealpath = (p: string): string => p;

  it('生成完整基础隔离参数、network=none 追加 --unshare-net，且命令参数原样以数组传递不经 Shell', () => {
    const deps: BubblewrapDeps = {
      realpathFn: identityRealpath,
      existsFn: () => false,
    };
    const argsNone = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
      '/tmp/xkeel-sbx-1',
      '/bin/sh',
      ['-c', 'echo "a; rm -rf /" $(whoami)'],
      deps,
    );

    assert.ok(argsNone.includes('--die-with-parent'));
    assert.ok(argsNone.includes('--unshare-pid'));
    assert.ok(argsNone.includes('--unshare-ipc'));
    assert.ok(argsNone.includes('--unshare-uts'));
    assert.ok(argsNone.includes('--unshare-net'));
    assert.ok(findFlagSeq(argsNone, ['--ro-bind', '/', '/']) >= 0);
    assert.ok(findFlagSeq(argsNone, ['--dev', '/dev']) >= 0);
    assert.ok(findFlagSeq(argsNone, ['--proc', '/proc']) >= 0);
    assert.ok(findFlagSeq(argsNone, ['--tmpfs', '/tmp']) >= 0);
    assert.ok(findFlagSeq(argsNone, ['--bind', '/tmp/xkeel-sbx-1', '/tmp/xkeel-sbx-1']) >= 0);
    assert.ok(findFlagSeq(argsNone, ['--bind', '/workspace/app', '/workspace/app']) >= 0);
    assert.ok(findFlagSeq(argsNone, ['--setenv', 'TMPDIR', '/tmp/xkeel-sbx-1']) >= 0);
    assert.ok(findFlagSeq(argsNone, ['--chdir', '/workspace/app']) >= 0);

    const dashIdx = argsNone.indexOf('--');
    assert.ok(dashIdx > 0);
    assert.deepEqual(argsNone.slice(dashIdx), ['--', '/bin/sh', '-c', 'echo "a; rm -rf /" $(whoami)']);

    // localhost / all 不加 --unshare-net
    const argsLocal = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'localhost' },
      '/tmp/xkeel-sbx-1',
      '/bin/true',
      [],
      deps,
    );
    assert.equal(argsLocal.includes('--unshare-net'), false);

    const argsAll = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'all' },
      '/tmp/xkeel-sbx-1',
      '/bin/true',
      [],
      deps,
    );
    assert.equal(argsAll.includes('--unshare-net'), false);
  });

  it('worktreeWritable=false 时以 --ro-bind 锁定只读，不生成 --bind worktree', () => {
    const args = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none', worktreeWritable: false },
      '/tmp/xkeel-sbx-ro',
      '/bin/ls',
      [],
      { realpathFn: identityRealpath, existsFn: () => false },
    );
    assert.equal(findFlagSeq(args, ['--bind', '/workspace/app', '/workspace/app']), -1);
    assert.ok(findFlagSeq(args, ['--ro-bind', '/workspace/app', '/workspace/app']) >= 0);
  });

  it('禁读遮蔽：已存在目录用 --tmpfs，已存在文件用 --ro-bind /dev/null，包含 Linux 密钥环与豁免边界', () => {
    assert.ok(LINUX_SENSITIVE_HOME_DIRS.includes('.local/share/keyrings'));
    assert.ok(LINUX_SENSITIVE_HOME_DIRS.includes('.password-store'));
    const defaults = defaultLinuxDeniedReadDirs('/home/dev');
    assert.ok(defaults.includes('/home/dev/.local/share/keyrings'));
    assert.ok(defaults.includes('/home/dev/.password-store'));
    assert.ok(defaults.includes('/home/dev/.ssh'));

    const existingDirs = new Set([
      '/home/dev/.ssh',
      '/home/dev/.aws',
      '/home/dev/.xkeel',
      '/home/dev/.local/share/keyrings',
      '/home/dev/.password-store',
      '/company/.xkeel',
      '/workspace/app/.secret-dir',
    ]);
    const existingFiles = new Set([
      '/home/dev/.netrc',
      '/home/dev/.claude/.credentials.json',
      '/home/dev/.zshrc',
    ]);

    const args = buildBubblewrapArgs(
      {
        worktree: '/workspace/app',
        homeDir: '/home/dev',
        network: 'none',
        // 尝试豁免默认项 ~/.aws（应生效）和 extraDeniedReadDirs 中的 /company/.xkeel（严禁生效！）
        exemptDefaultDeniedReadDirs: ['/home/dev/.aws', '/company/.xkeel'],
        extraDeniedReadDirs: ['/company/.xkeel', '/home/dev/.zshrc', '/workspace/app/.secret-dir'],
      },
      '/tmp/xkeel-sbx-mask',
      '/bin/sh',
      ['-c', 'true'],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingDirs.has(p) || existingFiles.has(p),
        isDirectoryFn: (p) => existingDirs.has(p),
      },
    );

    // 已存在目录 -> --tmpfs
    assert.ok(findFlagSeq(args, ['--tmpfs', '/home/dev/.ssh']) >= 0);
    assert.ok(findFlagSeq(args, ['--tmpfs', '/home/dev/.xkeel']) >= 0);
    assert.ok(findFlagSeq(args, ['--tmpfs', '/home/dev/.local/share/keyrings']) >= 0);
    assert.ok(findFlagSeq(args, ['--tmpfs', '/home/dev/.password-store']) >= 0);
    assert.ok(findFlagSeq(args, ['--tmpfs', '/company/.xkeel']) >= 0, 'exemptDefaultDeniedReadDirs 不得豁免 extraDeniedReadDirs');

    // 默认项 ~/.aws 被合法豁免
    assert.equal(findFlagSeq(args, ['--tmpfs', '/home/dev/.aws']), -1);

    // 不存在的默认项 ~/.gnupg 不应挂载
    assert.equal(findFlagSeq(args, ['--tmpfs', '/home/dev/.gnupg']), -1);

    // 已存在文件 -> --ro-bind /dev/null <file>
    assert.ok(findFlagSeq(args, ['--ro-bind', '/dev/null', '/home/dev/.netrc']) >= 0);
    assert.ok(findFlagSeq(args, ['--ro-bind', '/dev/null', '/home/dev/.claude/.credentials.json']) >= 0);
    assert.ok(findFlagSeq(args, ['--ro-bind', '/dev/null', '/home/dev/.zshrc']) >= 0);

    // Worktree 内部的禁读目录必须在 --bind worktree 之后遮蔽
    const wtBindIdx = findFlagSeq(args, ['--bind', '/workspace/app', '/workspace/app']);
    const innerMaskIdx = findFlagSeq(args, ['--tmpfs', '/workspace/app/.secret-dir']);
    assert.ok(wtBindIdx >= 0 && innerMaskIdx > wtBindIdx);
  });

  it('extraWritableDirs 仅挂载存在路径，deniedWritePaths 在末尾以 --ro-bind 锁定且不穿透被遮蔽目录', () => {
    const existingDirs = new Set([
      '/home/dev/.xkeel',
      '/home/dev/.codex',
      '/home/dev/.codex/rules',
      '/home/dev/.npm',
    ]);
    const existingFiles = new Set([
      '/home/dev/.codex/config.toml',
      '/home/dev/.xkeel/secret.json',
    ]);

    const args = buildBubblewrapArgs(
      {
        worktree: '/home/dev/.xkeel/worktrees/task-1',
        homeDir: '/home/dev',
        network: 'all',
        extraWritableDirs: ['/home/dev/.codex', '/home/dev/.npm', '/home/dev/.yarn-missing', '/home/dev/.ssh/sub'],
        deniedWritePaths: [
          '/home/dev/.codex/config.toml',
          '/home/dev/.codex/rules',
          '/home/dev/.codex/nonexistent.json',
          '/home/dev/.xkeel/secret.json',
        ],
      },
      '/tmp/xkeel-sbx-dw',
      '/bin/sh',
      ['-c', 'true'],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingDirs.has(p) || existingFiles.has(p),
        isDirectoryFn: (p) => existingDirs.has(p),
      },
    );

    const codexBindIdx = findFlagSeq(args, ['--bind', '/home/dev/.codex', '/home/dev/.codex']);
    const configRoIdx = findFlagSeq(args, ['--ro-bind', '/home/dev/.codex/config.toml', '/home/dev/.codex/config.toml']);
    const rulesRoIdx = findFlagSeq(args, ['--ro-bind', '/home/dev/.codex/rules', '/home/dev/.codex/rules']);
    assert.ok(codexBindIdx >= 0);
    assert.ok(configRoIdx > codexBindIdx, 'deniedWritePaths 必须在可写目录之后锁定只读');
    assert.ok(rulesRoIdx > codexBindIdx);

    // 不存在的路径与落在禁读目录内的 extraWritableDirs 被跳过
    assert.equal(findFlagSeq(args, ['--bind', '/home/dev/.yarn-missing', '/home/dev/.yarn-missing']), -1);
    assert.equal(findFlagSeq(args, ['--bind', '/home/dev/.ssh/sub', '/home/dev/.ssh/sub']), -1);
    assert.equal(findFlagSeq(args, ['--ro-bind', '/home/dev/.codex/nonexistent.json', '/home/dev/.codex/nonexistent.json']), -1);

    // 已被 --tmpfs /home/dev/.xkeel 遮蔽的 secret.json 不得被 --ro-bind 重新暴露
    assert.equal(findFlagSeq(args, ['--ro-bind', '/home/dev/.xkeel/secret.json', '/home/dev/.xkeel/secret.json']), -1);

    // Worktree 位于 ~/.xkeel/worktrees/task-1：先 --tmpfs ~/.xkeel，再 --bind worktree
    const xkeelMaskIdx = findFlagSeq(args, ['--tmpfs', '/home/dev/.xkeel']);
    const wtBindIdx = findFlagSeq(args, ['--bind', '/home/dev/.xkeel/worktrees/task-1', '/home/dev/.xkeel/worktrees/task-1']);
    assert.ok(xkeelMaskIdx >= 0 && wtBindIdx > xkeelMaskIdx);

    // extraWritableDirs 拒绝 / 与 homeDir 自身
    assert.throws(
      () =>
        buildBubblewrapArgs(
          { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none', extraWritableDirs: ['/'] },
          '/tmp/run',
          '/bin/true',
          [],
          { realpathFn: identityRealpath, existsFn: () => true },
        ),
      /根目录|用户主目录/,
    );
    assert.throws(
      () =>
        buildBubblewrapArgs(
          { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none', extraWritableDirs: ['/home/dev'] },
          '/tmp/run',
          '/bin/true',
          [],
          { realpathFn: identityRealpath, existsFn: () => true },
        ),
      /根目录|用户主目录/,
    );
  });

  it('回归防绕过：Worktree 位于 ~/.xkeel/worktrees 下时，Worktree 内部禁读目录与文件仍正确遮蔽', () => {
    const wtInXkeel = '/home/dev/.xkeel/worktrees/task-1';
    const secretDir = `${wtInXkeel}/.secret`;
    const secretNested = `${secretDir}/nested.txt`;
    const secretFile = `${wtInXkeel}/.env.secret`;
    const lockedInsideWt = `${wtInXkeel}/readonly.json`;

    const existingDirs = new Set(['/home/dev/.xkeel', wtInXkeel, secretDir]);
    const existingFiles = new Set([secretNested, secretFile, lockedInsideWt]);

    const args = buildBubblewrapArgs(
      {
        worktree: wtInXkeel,
        homeDir: '/home/dev',
        network: 'none',
        extraDeniedReadDirs: [secretDir, secretNested, secretFile],
        deniedWritePaths: [secretNested, secretFile, lockedInsideWt],
      },
      '/tmp/xkeel-sbx-nested-wt',
      '/bin/sh',
      ['-c', 'true'],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingDirs.has(p) || existingFiles.has(p),
        isDirectoryFn: (p) => existingDirs.has(p),
      },
    );

    const xkeelMaskIdx = findFlagSeq(args, ['--tmpfs', '/home/dev/.xkeel']);
    const wtBindIdx = findFlagSeq(args, ['--bind', wtInXkeel, wtInXkeel]);
    const innerDirMaskIdx = findFlagSeq(args, ['--tmpfs', secretDir]);
    const innerFileMaskIdx = findFlagSeq(args, ['--ro-bind', '/dev/null', secretFile]);
    const lockedRoIdx = findFlagSeq(args, ['--ro-bind', lockedInsideWt, lockedInsideWt]);

    assert.ok(xkeelMaskIdx >= 0, '外层 ~/.xkeel 应被 --tmpfs 遮蔽');
    assert.ok(wtBindIdx > xkeelMaskIdx, 'Worktree 应在 ~/.xkeel 遮蔽后重新绑定');
    assert.ok(innerDirMaskIdx > wtBindIdx, 'Worktree 内禁读目录必须在 --bind worktree 后被 --tmpfs 遮蔽');
    assert.ok(innerFileMaskIdx > wtBindIdx, 'Worktree 内禁读单文件必须在 --bind worktree 后被 /dev/null 遮蔽');
    // 已被内层 --tmpfs / /dev/null 遮蔽的路径不得被 deniedWritePaths 重新 --ro-bind 暴露
    assert.equal(findFlagSeq(args, ['--ro-bind', secretNested, secretNested]), -1);
    assert.equal(findFlagSeq(args, ['--ro-bind', secretFile, secretFile]), -1);
    // Worktree 内普通禁写文件（非禁读）仍正常锁定只读
    assert.ok(lockedRoIdx > wtBindIdx, 'Worktree 内非禁读的 deniedWritePaths 仍应锁定只读');
  });

  it('回归防绕过：被 /dev/null 遮蔽的敏感单文件同时在 deniedWritePaths 中不得被末尾 --ro-bind 覆盖暴露，父目录 ro-bind 亦不冲掉子遮蔽', () => {
    const existingDirs = new Set(['/home/dev/.claude', '/home/dev/.config', '/home/dev/.config/gh']);
    const existingFiles = new Set([
      '/home/dev/.netrc',
      '/home/dev/.claude/.credentials.json',
      '/home/dev/.gemini/config/mcp_config.json',
    ]);

    const args = buildBubblewrapArgs(
      {
        worktree: '/workspace/app',
        homeDir: '/home/dev',
        network: 'all',
        extraWritableDirs: ['/home/dev/.claude'],
        extraDeniedReadDirs: ['/home/dev/.gemini/config/mcp_config.json'],
        deniedWritePaths: [
          '/home/dev/.netrc',
          '/home/dev/.claude/.credentials.json',
          '/home/dev/.gemini/config/mcp_config.json',
          '/home/dev/.claude',
          '/home/dev/.config',
        ],
      },
      '/tmp/xkeel-sbx-file-dw',
      '/bin/sh',
      ['-c', 'true'],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingDirs.has(p) || existingFiles.has(p),
        isDirectoryFn: (p) => existingDirs.has(p),
      },
    );

    // 三个被 /dev/null 遮蔽的敏感单文件均不得再被 --ro-bind <p> <p> 覆盖暴露明文
    for (const f of ['/home/dev/.netrc', '/home/dev/.claude/.credentials.json', '/home/dev/.gemini/config/mcp_config.json']) {
      assert.ok(findFlagSeq(args, ['--ro-bind', '/dev/null', f]) >= 0, `${f} 应被 /dev/null 遮蔽`);
      assert.equal(findFlagSeq(args, ['--ro-bind', f, f]), -1, `${f} 不得被末尾 --ro-bind 重新暴露明文`);
    }

    // 父目录被 deniedWritePaths --ro-bind 后，其下敏感子目录与子文件必须在其后保持遮蔽
    const claudeRoIdx = findFlagSeq(args, ['--ro-bind', '/home/dev/.claude', '/home/dev/.claude']);
    const configRoIdx = findFlagSeq(args, ['--ro-bind', '/home/dev/.config', '/home/dev/.config']);
    assert.ok(claudeRoIdx >= 0 && configRoIdx >= 0);

    // 查找最后一次遮蔽位置，确认晚于父目录 --ro-bind
    let lastCredMaskIdx = -1;
    let lastGhMaskIdx = -1;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--ro-bind' && args[i + 1] === '/dev/null' && args[i + 2] === '/home/dev/.claude/.credentials.json') {
        lastCredMaskIdx = i;
      }
      if (args[i] === '--tmpfs' && args[i + 1] === '/home/dev/.config/gh') {
        lastGhMaskIdx = i;
      }
    }
    assert.ok(lastCredMaskIdx > claudeRoIdx, '父目录 --ro-bind 后须重新确保 .credentials.json 的 /dev/null 遮蔽生效');
    assert.ok(lastGhMaskIdx > configRoIdx, '父目录 --ro-bind 后须重新确保 .config/gh 的 --tmpfs 遮蔽生效');
  });

  it('isolatedReadWriteDirs 防绕过边界：仅放行合规叶子缓存路径，拒绝 home 根目录/凭据目录/deniedWritePaths/非法形态', () => {
    const deps: BubblewrapDeps = {
      realpathFn: identityRealpath,
      existsFn: (p) => p === '/home/dev/.xkeel',
      isDirectoryFn: () => true,
    };

    const validIso = '/home/dev/.xkeel/project-caches/proj-1/sandboxed';
    const args = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none', isolatedReadWriteDirs: [validIso] },
      '/tmp/run',
      '/bin/true',
      [],
      deps,
    );
    const xkeelMaskIdx = findFlagSeq(args, ['--tmpfs', '/home/dev/.xkeel']);
    const isoBindIdx = findFlagSeq(args, ['--bind', validIso, validIso]);
    assert.ok(xkeelMaskIdx >= 0 && isoBindIdx > xkeelMaskIdx, 'isolatedReadWriteDirs 应在运行态目录遮蔽之后穿透挂载');

    const badCases = [
      '/',
      '/home/dev',
      '/home/dev/.xkeel',
      '/home/dev/.xkeel/project-caches',
      '/home/dev/.xkeel/project-caches/proj-1',
      '/home/dev/.xkeel/worktrees/other/sub',
      '/home/dev/.ssh',
      '/home/dev/.ssh/sub',
      '/home/dev/.local/share/keyrings/sub',
      '/home/dev/.password-store/sub',
      '/workspace/locked',
      '/workspace/locked/sub',
    ];
    for (const bad of badCases) {
      assert.throws(
        () =>
          buildBubblewrapArgs(
            {
              worktree: '/workspace/app',
              homeDir: '/home/dev',
              network: 'none',
              deniedWritePaths: ['/workspace/locked'],
              isolatedReadWriteDirs: [bad],
            },
            '/tmp/run',
            '/bin/true',
            [],
            deps,
          ),
        `isolatedReadWriteDirs 应拒绝 ${bad}`,
      );
    }
  });

  it('拒绝相对路径、控制字符（路径/bin/args NUL）并通过 realpath 阻断软链逃逸', () => {
    const deps: BubblewrapDeps = { realpathFn: identityRealpath, existsFn: () => false };

    assert.throws(
      () => buildBubblewrapArgs({ worktree: 'rel/wt', homeDir: '/home/dev', network: 'none' }, '/tmp/run', '/bin/true', [], deps),
      /绝对路径/,
    );
    assert.throws(
      () => buildBubblewrapArgs({ worktree: '/workspace/wt', homeDir: 'home/dev', network: 'none' }, '/tmp/run', '/bin/true', [], deps),
      /绝对路径/,
    );
    assert.throws(
      () => buildBubblewrapArgs({ worktree: '/workspace/wt', homeDir: '/home/dev', network: 'none' }, 'tmp/run', '/bin/true', [], deps),
      /绝对路径/,
    );
    assert.throws(
      () => buildBubblewrapArgs({ worktree: '/workspace/a\nb', homeDir: '/home/dev', network: 'none' }, '/tmp/run', '/bin/true', [], deps),
      /控制字符/,
    );
    assert.throws(
      () => buildBubblewrapArgs({ worktree: '/workspace/wt', homeDir: '/home/dev', network: 'none' }, '/tmp/run', '/bin/sh\x00', [], deps),
      /命令路径无效/,
    );
    assert.throws(
      () => buildBubblewrapArgs({ worktree: '/workspace/wt', homeDir: '/home/dev', network: 'none' }, '/tmp/run', '/bin/sh', ['-c', 'echo\x00bad'], deps),
      /NUL/,
    );

    // 真实与模拟软链逃逸测试：指向 ~/.ssh 的软链（含尚未创建的子路径）必须被 realpath 解析并拒绝
    assert.throws(
      () =>
        buildBubblewrapArgs(
          {
            worktree: '/workspace/wt',
            homeDir: '/home/dev',
            network: 'none',
            isolatedReadWriteDirs: ['/workspace/sneaky-link/nonexistent-child'],
          },
          '/tmp/run',
          '/bin/true',
          [],
          {
            existsFn: () => false,
            realpathFn: (target) => {
              if (target === '/workspace/sneaky-link') return '/home/dev/.ssh';
              if (target === '/workspace/sneaky-link/nonexistent-child') {
                throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
              }
              return target;
            },
          },
        ),
      /凭据目录/,
    );

    // 拒绝 Windows 盘符路径（bubblewrap 仅接受 POSIX 绝对路径）
    assert.throws(
      () => buildBubblewrapArgs({ worktree: 'C:\\workspace\\wt', homeDir: '/home/dev', network: 'none' }, '/tmp/run', '/bin/true', [], deps),
      /绝对路径/,
    );

    // POSIX 宿主机下额外执行真实文件系统软链逃逸测试
    if (process.platform !== 'win32') {
      const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-bwrap-symlink-'));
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
            buildBubblewrapArgs(
              {
                worktree: fakeWt,
                homeDir: fakeHome,
                network: 'none',
                isolatedReadWriteDirs: [path.join(sneakyLink, 'nonexistent-child')],
              },
              fakeRun,
              '/bin/true',
              [],
            ),
          /凭据目录/,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('位于 /tmp 下的可执行 bin 在 --tmpfs /tmp 后以单文件 --ro-bind 挂载，绝不绕过禁读清单或重叠 runTmpDir', () => {
    const fakeBin = '/tmp/xkeel-matrix-bin-abc/fake';
    const existingFiles = new Set([
      fakeBin,
      '/tmp/home/.ssh/evil-bin',
      '/tmp/xkeel-sbx-1/tool',
      '/tmp/link-dir/fake-link',
      '/tmp/real-dir/fake-real',
      '/home/dev/.ssh/id_rsa',
    ]);
    const existingDirs = new Set(['/tmp/some-dir', '/tmp/home/.ssh']);
    const args = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
      '/tmp/xkeel-sbx-1',
      fakeBin,
      ['--version'],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingFiles.has(p) || existingDirs.has(p),
        isDirectoryFn: (p) => existingDirs.has(p),
      },
    );

    const tmpfsIdx = findFlagSeq(args, ['--tmpfs', '/tmp']);
    const binRoIdx = findFlagSeq(args, ['--ro-bind', fakeBin, fakeBin]);
    assert.ok(tmpfsIdx >= 0 && binRoIdx > tmpfsIdx, '/tmp 下可执行 bin 必须在 --tmpfs /tmp 之后只读绑定');
    assert.equal(findFlagSeq(args, ['--bind', fakeBin, fakeBin]), -1, 'bin 必须只读绑定而非可写绑定');
    assert.equal(
      findFlagSeq(args, ['--ro-bind', '/tmp/xkeel-matrix-bin-abc', '/tmp/xkeel-matrix-bin-abc']),
      -1,
      '只绑定 bin 单文件，不得暴露其父目录或宿主 /tmp 其他文件',
    );

    // /tmp 下符号链接指向 /tmp 内合法可执行文件：同时绑定真实目标与链接路径
    const linkArgs = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
      '/tmp/xkeel-sbx-1',
      '/tmp/link-dir/fake-link',
      [],
      {
        realpathFn: (p) => (p === '/tmp/link-dir/fake-link' ? '/tmp/real-dir/fake-real' : p),
        existsFn: (p) => existingFiles.has(p),
        isDirectoryFn: () => false,
      },
    );
    assert.ok(findFlagSeq(linkArgs, ['--ro-bind', '/tmp/real-dir/fake-real', '/tmp/real-dir/fake-real']) >= 0);
    assert.ok(findFlagSeq(linkArgs, ['--ro-bind', '/tmp/real-dir/fake-real', '/tmp/link-dir/fake-link']) >= 0);

    // 落在 deniedRead 内的 /tmp 路径（含软链指向 ~/.ssh）绝不得放行
    const deniedDirectArgs = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/tmp/home', network: 'none' },
      '/tmp/xkeel-sbx-1',
      '/tmp/home/.ssh/evil-bin',
      [],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingFiles.has(p) || existingDirs.has(p),
        isDirectoryFn: (p) => existingDirs.has(p),
      },
    );
    assert.equal(findFlagSeq(deniedDirectArgs, ['--ro-bind', '/tmp/home/.ssh/evil-bin', '/tmp/home/.ssh/evil-bin']), -1);

    const deniedSymlinkArgs = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
      '/tmp/xkeel-sbx-1',
      '/tmp/link-dir/fake-link',
      [],
      {
        realpathFn: (p) => (p === '/tmp/link-dir/fake-link' ? '/home/dev/.ssh/id_rsa' : p),
        existsFn: (p) => existingFiles.has(p),
        isDirectoryFn: () => false,
      },
    );
    assert.equal(findFlagSeq(deniedSymlinkArgs, ['--ro-bind', '/home/dev/.ssh/id_rsa', '/tmp/link-dir/fake-link']), -1);

    // 与 runTmpDir 重叠、指向目录、或非 /tmp 路径/相对命令名均不追加 --ro-bind
    const inRunTmpArgs = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
      '/tmp/xkeel-sbx-1',
      '/tmp/xkeel-sbx-1/tool',
      [],
      { realpathFn: identityRealpath, existsFn: (p) => existingFiles.has(p), isDirectoryFn: () => false },
    );
    assert.equal(findFlagSeq(inRunTmpArgs, ['--ro-bind', '/tmp/xkeel-sbx-1/tool', '/tmp/xkeel-sbx-1/tool']), -1);

    const dirBinArgs = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
      '/tmp/xkeel-sbx-1',
      '/tmp/some-dir',
      [],
      { realpathFn: identityRealpath, existsFn: (p) => existingDirs.has(p), isDirectoryFn: (p) => existingDirs.has(p) },
    );
    assert.equal(findFlagSeq(dirBinArgs, ['--ro-bind', '/tmp/some-dir', '/tmp/some-dir']), -1);

    const relBinArgs = buildBubblewrapArgs(
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
      '/tmp/xkeel-sbx-1',
      'node',
      ['-v'],
      { realpathFn: identityRealpath, existsFn: () => true, isDirectoryFn: () => false },
    );
    assert.equal(findFlagSeq(relBinArgs, ['--ro-bind', 'node', 'node']), -1);
  });

  it('Git Worktree refs/heads/xkeel/task-* 安全挂载父目录可写并立即 --ro-bind 锁定全部兄弟引用，绝不放大到 refs/heads 或 .git 根', () => {
    const refsXkeel = '/repo/.git/refs/heads/xkeel';
    const logsXkeel = '/repo/.git/logs/refs/heads/xkeel';
    const existingDirs = new Set([
      '/repo/.git',
      '/repo/.git/worktrees/task-1',
      '/repo/.git/objects',
      '/repo/.git/refs/heads',
      refsXkeel,
      logsXkeel,
    ]);
    const existingFiles = new Set([
      `${refsXkeel}/task-1`,
      `${refsXkeel}/plan-1`,
      `${refsXkeel}/task-2`,
      `${logsXkeel}/task-1`,
      `${logsXkeel}/plan-1`,
      '/repo/.git/refs/heads/main',
    ]);

    const args = buildBubblewrapArgs(
      {
        worktree: '/home/dev/.xkeel/worktrees/plan-1/task-1',
        homeDir: '/home/dev',
        network: 'none',
        extraWritableDirs: [
          '/repo/.git/worktrees/task-1',
          '/repo/.git/objects',
          `${refsXkeel}/task-1`,
          `${refsXkeel}/task-1.lock`,
          `${logsXkeel}/task-1`,
          '/repo/.git/packed-refs.lock',
        ],
      },
      '/tmp/xkeel-sbx-git',
      '/bin/sh',
      ['-c', 'git commit -m ok'],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingDirs.has(p) || existingFiles.has(p),
        isDirectoryFn: (p) => existingDirs.has(p),
        readDirFn: (p) => {
          if (p === refsXkeel) return ['task-2', 'plan-1', 'task-1'];
          if (p === logsXkeel) return ['plan-1', 'task-1'];
          return [];
        },
      },
    );

    const refsBindIdx = findFlagSeq(args, ['--bind', refsXkeel, refsXkeel]);
    const refsPlanRoIdx = findFlagSeq(args, ['--ro-bind', `${refsXkeel}/plan-1`, `${refsXkeel}/plan-1`]);
    const refsTask2RoIdx = findFlagSeq(args, ['--ro-bind', `${refsXkeel}/task-2`, `${refsXkeel}/task-2`]);
    assert.ok(refsBindIdx >= 0, 'refs/heads/xkeel 父目录应挂载可写以支持 lock+rename');
    assert.ok(refsPlanRoIdx > refsBindIdx, '兄弟引用 plan-1 必须在父目录挂载后立即锁定只读');
    assert.ok(refsTask2RoIdx > refsBindIdx, '兄弟引用 task-2 必须在父目录挂载后立即锁定只读');

    const logsBindIdx = findFlagSeq(args, ['--bind', logsXkeel, logsXkeel]);
    const logsPlanRoIdx = findFlagSeq(args, ['--ro-bind', `${logsXkeel}/plan-1`, `${logsXkeel}/plan-1`]);
    assert.ok(logsBindIdx >= 0, 'logs/refs/heads/xkeel 父目录应挂载可写');
    assert.ok(logsPlanRoIdx > logsBindIdx, 'logs 兄弟条目 plan-1 必须锁定只读');

    // 本任务 task-1 与 task-1.lock 不得单文件 --bind（防止 rename 触发 EBUSY）也不得 --ro-bind
    assert.equal(findFlagSeq(args, ['--bind', `${refsXkeel}/task-1`, `${refsXkeel}/task-1`]), -1);
    assert.equal(findFlagSeq(args, ['--ro-bind', `${refsXkeel}/task-1`, `${refsXkeel}/task-1`]), -1);
    assert.equal(findFlagSeq(args, ['--ro-bind', `${refsXkeel}/task-1.lock`, `${refsXkeel}/task-1.lock`]), -1);

    // 绝不放大挂载 .git 根、refs/heads 根或 main（保证 main / config / hooks 100% 只读）
    assert.equal(findFlagSeq(args, ['--bind', '/repo/.git', '/repo/.git']), -1);
    assert.equal(findFlagSeq(args, ['--bind', '/repo/.git/refs/heads', '/repo/.git/refs/heads']), -1);
    assert.equal(findFlagSeq(args, ['--bind', '/repo/.git/refs/heads/main', '/repo/.git/refs/heads/main']), -1);

    // 即使松散文件 task-1 暂不存在（如刚 pack-refs），只要父目录存在仍正常挂载并锁死兄弟条目
    const packedArgs = buildBubblewrapArgs(
      {
        worktree: '/workspace/wt',
        homeDir: '/home/dev',
        network: 'none',
        extraWritableDirs: [`${refsXkeel}/task-9`, `${refsXkeel}/task-9.lock`],
      },
      '/tmp/xkeel-sbx-git-packed',
      '/bin/true',
      [],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => p === refsXkeel || p === `${refsXkeel}/plan-1`,
        isDirectoryFn: (p) => p === refsXkeel,
        readDirFn: (p) => (p === refsXkeel ? ['plan-1'] : []),
      },
    );
    assert.ok(findFlagSeq(packedArgs, ['--bind', refsXkeel, refsXkeel]) >= 0);
    assert.ok(findFlagSeq(packedArgs, ['--ro-bind', `${refsXkeel}/plan-1`, `${refsXkeel}/plan-1`]) >= 0);

    // 负向：refs/heads/main 或 refs/heads/xkeel/plan-1 不得触发父目录可写放大；位于禁读区内的父目录亦被忽略
    const nonTaskArgs = buildBubblewrapArgs(
      {
        worktree: '/workspace/wt',
        homeDir: '/home/dev',
        network: 'none',
        extraWritableDirs: [
          '/repo/.git/refs/heads/main.lock',
          `${refsXkeel}/plan-1.lock`,
          '/home/dev/.xkeel/repo/.git/refs/heads/xkeel/task-1',
        ],
      },
      '/tmp/xkeel-sbx-git-neg',
      '/bin/true',
      [],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingDirs.has(p) || p === '/home/dev/.xkeel/repo/.git/refs/heads/xkeel',
        isDirectoryFn: () => true,
        readDirFn: () => ['plan-1'],
      },
    );
    assert.equal(findFlagSeq(nonTaskArgs, ['--bind', '/repo/.git/refs/heads', '/repo/.git/refs/heads']), -1);
    assert.equal(findFlagSeq(nonTaskArgs, ['--bind', refsXkeel, refsXkeel]), -1);
    assert.equal(
      findFlagSeq(nonTaskArgs, [
        '--bind',
        '/home/dev/.xkeel/repo/.git/refs/heads/xkeel',
        '/home/dev/.xkeel/repo/.git/refs/heads/xkeel',
      ]),
      -1,
    );
  });

  it('位于 /tmp 下的只读配置目录经 deniedWritePaths 在 --tmpfs /tmp 后以 --ro-bind 挂载，不暴露同级 /tmp 且绝不绕过 deniedRead', () => {
    const turnCfgDir = '/tmp/xkeel-claude-turn1';
    const otherTurnDir = '/tmp/xkeel-claude-other';
    const nestedSecret = `${turnCfgDir}/secret.key`;
    const existingDirs = new Set([turnCfgDir, otherTurnDir, '/tmp/home/.xkeel', '/tmp/home/.ssh']);
    const existingFiles = new Set([nestedSecret, '/tmp/home/.xkeel/daemon.token', '/tmp/home/.ssh/id_rsa']);

    const args = buildBubblewrapArgs(
      {
        worktree: '/workspace/app',
        homeDir: '/tmp/home',
        network: 'all',
        extraDeniedReadDirs: [nestedSecret],
        deniedWritePaths: [turnCfgDir, '/tmp/home/.xkeel/daemon.token', '/tmp/home/.ssh/id_rsa'],
      },
      '/tmp/xkeel-sbx-turncfg',
      '/bin/sh',
      ['-c', 'true'],
      {
        realpathFn: identityRealpath,
        existsFn: (p) => existingDirs.has(p) || existingFiles.has(p),
        isDirectoryFn: (p) => existingDirs.has(p),
      },
    );

    const tmpfsIdx = findFlagSeq(args, ['--tmpfs', '/tmp']);
    const turnRoIdx = findFlagSeq(args, ['--ro-bind', turnCfgDir, turnCfgDir]);
    assert.ok(tmpfsIdx >= 0 && turnRoIdx > tmpfsIdx, '/tmp 下只读配置目录必须在 --tmpfs /tmp 之后以 --ro-bind 挂载');
    assert.equal(findFlagSeq(args, ['--bind', turnCfgDir, turnCfgDir]), -1, '只读配置目录不得挂载为可写');
    assert.equal(findFlagSeq(args, ['--ro-bind', otherTurnDir, otherTurnDir]), -1, '不得暴露同级其他 /tmp 轮次目录');

    // 位于 deniedRead 内的 /tmp 路径绝不得被 deniedWritePaths 的 --ro-bind 穿透暴露
    assert.equal(findFlagSeq(args, ['--ro-bind', '/tmp/home/.xkeel/daemon.token', '/tmp/home/.xkeel/daemon.token']), -1);
    assert.equal(findFlagSeq(args, ['--ro-bind', '/tmp/home/.ssh/id_rsa', '/tmp/home/.ssh/id_rsa']), -1);

    // 若只读配置目录内含显式 extraDeniedReadDirs 子文件，须在 --ro-bind 父目录后继续以 /dev/null 遮蔽
    let lastNestedMaskIdx = -1;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--ro-bind' && args[i + 1] === '/dev/null' && args[i + 2] === nestedSecret) {
        lastNestedMaskIdx = i;
      }
    }
    assert.ok(lastNestedMaskIdx > turnRoIdx, '父目录 --ro-bind 后须恢复其下敏感禁读子文件的遮蔽');
  });
});

describe('bubblewrap wrapCommand 与 extractBubblewrapDenials', () => {
  it('wrapCommand 生成 profileSummary（不含 -- 后子命令参数）且 dispose 清理自建 tmpDir', () => {
    let removedMockDir = '';
    const mockProvider = createBubblewrapProvider({
      platform: 'linux',
      existsFn: (p) => p === BWRAP_DEFAULT_BIN,
      probeExecFn: () => ({ status: 0, stdout: '', stderr: '' }),
      realpathFn: (p) => p,
      mkdtempFn: () => '/tmp/xkeel-sbx-mock',
      rmDirFn: (dir) => {
        removedMockDir = dir;
      },
    });

    const mockWrapped = mockProvider.wrapCommand(
      '/bin/sh',
      ['-c', 'echo SECRET_ARG_SHOULD_NOT_APPEAR_IN_SUMMARY'],
      { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
    );
    assert.equal(mockWrapped.bin, BWRAP_DEFAULT_BIN);
    assert.ok(mockWrapped.args.includes('--unshare-net'));
    assert.match(mockWrapped.profileSummary, /^\/usr\/bin\/bwrap /);
    assert.equal(mockWrapped.profileSummary.includes('SECRET_ARG_SHOULD_NOT_APPEAR_IN_SUMMARY'), false);
    assert.equal(mockWrapped.tmpDir, '/tmp/xkeel-sbx-mock');
    mockWrapped.dispose();
    assert.equal(removedMockDir, '/tmp/xkeel-sbx-mock');

    if (process.platform !== 'win32') {
      const provider = createBubblewrapProvider({
        platform: 'linux',
        existsFn: (p) => p === BWRAP_DEFAULT_BIN,
        probeExecFn: () => ({ status: 0, stdout: '', stderr: '' }),
        realpathFn: (p) => p,
      });

      const wrapped = provider.wrapCommand(
        '/bin/sh',
        ['-c', 'echo SECRET_ARG_SHOULD_NOT_APPEAR_IN_SUMMARY'],
        { worktree: '/workspace/app', homeDir: '/home/dev', network: 'none' },
      );
      assert.equal(wrapped.bin, BWRAP_DEFAULT_BIN);
      assert.ok(wrapped.args.includes('--unshare-net'));
      assert.match(wrapped.profileSummary, /^\/usr\/bin\/bwrap /);
      assert.equal(wrapped.profileSummary.includes('SECRET_ARG_SHOULD_NOT_APPEAR_IN_SUMMARY'), false);
      assert.equal(existsSync(wrapped.tmpDir), true);
      wrapped.dispose();
      assert.equal(existsSync(wrapped.tmpDir), false);
    }
  });

  it('extractBubblewrapDenials 提取 bwrap / Read-only file system / Permission denied 并去重', () => {
    const sample = [
      'hello world',
      'bwrap: Can\'t mkdir /tmp/foo: Permission denied',
      'sh: 1: cannot create /var/tmp/outside/evil.txt: Read-only file system',
      'sh: 1: cannot create /var/tmp/outside/evil.txt: Read-only file system',
      'Error: EROFS: read-only file system, open \'/etc/hosts\'',
      'cat: /home/dev/.ssh/id_rsa: Permission denied',
    ].join('\n');
    const denials = extractBubblewrapDenials(sample);
    assert.equal(denials.length, 4);
    assert.match(denials[0] ?? '', /bwrap:/);
    assert.match(denials[1] ?? '', /Read-only file system/);
    assert.match(denials[2] ?? '', /EROFS/);
    assert.match(denials[3] ?? '', /Permission denied/);
  });
});
