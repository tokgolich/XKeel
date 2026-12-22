/**
 * 无沙箱信任治理（AC-4）、主仓事后篡改核对（design.md §5.2）与冻结计划收件箱聚合测试（T004）。
 */
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Store } from '../src/db/store.ts';
import { buildBossInbox, INBOX_PRIORITY, Workflow } from '../src/domain/workflow.ts';
import { EventBus } from '../src/events/bus.ts';
import {
  capturePreRunGitSnapshot,
  computeDeployFilesHash,
  createUnsandboxedGrant,
  evaluateUnsandboxedGrant,
  getLatestTagSnapshot,
  getMachineIdHash,
  normalizeInputTrust,
  parseWindowsMachineGuid,
  readNativeMachineId,
  readPackedRefsSnapshot,
  resolveEffectiveExecutionMode,
  sanitizeRemoteUrl,
  tightenInputTrust,
  verifyPostRunGitSnapshot,
  verifyRepoAfterRun,
} from '../src/runtime/trust-grants.ts';
import { git, makeRepo } from './helpers.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tmpDir(prefix = 'xkeel-trust-'): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(d);
  return d;
}

describe('硬件指纹与脱敏 remote URL（AC-4.1）', () => {
  it('getMachineIdHash：真实本机返回 64 位小写 SHA-256；可注入指纹确定且互斥', async () => {
    const realHash = await getMachineIdHash();
    assert.match(realHash, /^[0-9a-f]{64}$/);
    assert.equal(await getMachineIdHash(), realHash);

    const h1 = await getMachineIdHash({ readRawMachineId: () => 'UUID-MACHINE-A' });
    const h2 = await getMachineIdHash({ readRawMachineId: () => 'UUID-MACHINE-B' });
    assert.match(h1, /^[0-9a-f]{64}$/);
    assert.notEqual(h1, h2);
  });

  it('Windows MachineGuid（AC-5）：通过 reg query 参数数组 + windowsHide 解析 REG_SZ，失败时安全回退且不退化为弱主机名', async () => {
    const sampleStdout = [
      '',
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography',
      '    MachineGuid    REG_SZ    12345678-9abc-def0-1234-56789abcdef0',
      '',
    ].join('\r\n');
    assert.equal(parseWindowsMachineGuid(sampleStdout), '12345678-9abc-def0-1234-56789abcdef0');
    assert.equal(parseWindowsMachineGuid('    MachineGuid\tREG_SZ\t{AABBCCDD-1122-3344-5566-778899AABBCC}\r\n'), '{AABBCCDD-1122-3344-5566-778899AABBCC}');
    assert.equal(parseWindowsMachineGuid('ERROR: The system was unable to find the specified registry key or value.\r\n'), null);
    assert.equal(parseWindowsMachineGuid('    MachineGuid    REG_DWORD    0x1\r\n'), null);
    assert.equal(parseWindowsMachineGuid('    MachineGuid    REG_SZ    \r\n'), null);

    let capturedCall: { file: string; args: readonly string[]; windowsHide?: boolean } | null = null;
    const rawGuid = await readNativeMachineId({
      platform: 'win32',
      execFile: async (file, args, options) => {
        capturedCall = { file, args, ...(options.windowsHide !== undefined ? { windowsHide: options.windowsHide } : {}) };
        return { stdout: sampleStdout };
      },
      readFile: () => {
        throw new Error('Windows 不应读取 /etc/machine-id');
      },
      fallbackHost: () => 'host:weak-fallback',
    });
    assert.equal(rawGuid, '12345678-9abc-def0-1234-56789abcdef0');
    assert.deepEqual(capturedCall, {
      file: 'reg',
      args: ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      windowsHide: true,
    });

    const hashFromGuid = await getMachineIdHash({
      platform: 'win32',
      execFile: async () => ({ stdout: sampleStdout }),
      fallbackHost: () => 'host:weak-fallback',
    });
    const expectedHash = await getMachineIdHash({ readRawMachineId: () => '12345678-9abc-def0-1234-56789abcdef0' });
    const fallbackHash = await getMachineIdHash({ readRawMachineId: () => 'host:weak-fallback' });
    assert.equal(hashFromGuid, expectedHash);
    assert.notEqual(hashFromGuid, fallbackHash, '成功读取 MachineGuid 时不得退化为弱主机名哈希');

    // 注册表查询抛异常或输出无 REG_SZ 时安全回退
    const rawOnErr = await readNativeMachineId({
      platform: 'win32',
      execFile: async () => {
        throw new Error('ENOENT reg');
      },
      fallbackHost: () => 'host:win-safe-fallback',
    });
    assert.equal(rawOnErr, 'host:win-safe-fallback');

    const rawOnBadOut = await readNativeMachineId({
      platform: 'win32',
      execFile: async () => ({ stdout: 'ERROR: Access is denied.\r\n' }),
      fallbackHost: () => 'host:win-safe-fallback',
    });
    assert.equal(rawOnBadOut, 'host:win-safe-fallback');
  });

  it('sanitizeRemoteUrl：彻底剥离 user:pass@ / token@ / query / fragment 并规范输出', () => {
    const cases: Array<[string, string]> = [
      ['', ''],
      ['   ', ''],
      ['https://user:secretpass@github.com/Org/Repo.git', 'https://github.com/Org/Repo.git'],
      ['https://ghp_1234567890abcdef@github.com/Org/Repo.git/', 'https://github.com/Org/Repo.git'],
      ['https://x-access-token:ghs_secret@GITHUB.COM:443/Org/Repo.git?token=leak#frag', 'https://github.com/Org/Repo.git'],
      ['http://token@127.0.0.1:8080/org/repo', 'http://127.0.0.1:8080/org/repo'],
      ['ssh://git@github.com:22/org/repo.git', 'ssh://github.com/org/repo.git'],
      ['ssh://alice:pwd@gitlab.example.com:2222/group/repo.git', 'ssh://gitlab.example.com:2222/group/repo.git'],
      ['git@github.com:org/repo.git', 'ssh://github.com/org/repo.git'],
      ['deploy:secret@GitHub.com:org/repo.git/', 'ssh://github.com/org/repo.git'],
      ['file:///tmp/bare/repo.git/', 'file:///tmp/bare/repo.git'],
      ['/tmp/local/origin.git/', '/tmp/local/origin.git'],
    ];
    for (const [raw, expected] of cases) {
      const actual = sanitizeRemoteUrl(raw);
      assert.equal(actual, expected, `输入 ${raw}`);
      assert.doesNotMatch(actual, /secret|ghp_|ghs_|pwd|leak|@/, `输出绝不能残留凭据：${actual}`);
    }
    // 含特殊字符密码的畸形 URL 同样剥离凭据
    const malformed = sanitizeRemoteUrl('https://user:p[a]@ss@github.com/org/repo.git?key=1');
    assert.equal(malformed, 'https://github.com/org/repo.git');
  });
});

describe('项目级无沙箱授权签发与 4 项回落机制（AC-4.1 / AC-4.2）', () => {
  const BASE_TIME = new Date('2026-12-01T00:00:00.000Z');
  const MACHINE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  it('正常有效；撤销、硬件不匹配、仓库路径变更与 origin remote 变更均自动回落 guarded', async () => {
    const root = tmpDir();
    const repo = makeRepo(path.join(root, 'repo'));
    git(repo, 'remote', 'add', 'origin', 'https://alice:tok1@github.com/team/app.git');

    const grant = await createUnsandboxedGrant('proj1', repo, { now: BASE_TIME, machineIdHash: MACHINE });
    assert.equal(grant.remoteOriginSafe, 'https://github.com/team/app.git');
    assert.equal(grant.expiresAt, '2026-12-31T00:00:00.000Z');
    assert.equal(grant.lastUsedAt, '2026-12-01T00:00:00.000Z');

    // 同仓库仅轮换 token，脱敏 remote 一致 → 仍然有效
    git(repo, 'remote', 'set-url', 'origin', 'https://alice:tok2@github.com/team/app.git');
    const okRes = await evaluateUnsandboxedGrant(grant, repo, { now: new Date('2026-12-05T00:00:00.000Z'), machineIdHash: MACHINE });
    assert.equal(okRes.valid, true);
    assert.equal(okRes.effectiveMode, 'unsandboxed');

    // 无授权
    const noneRes = await evaluateUnsandboxedGrant(null, repo, { now: BASE_TIME, machineIdHash: MACHINE });
    assert.equal(noneRes.valid, false);
    assert.equal(noneRes.reason, 'no_grant');

    // 已撤销
    const revRes = await evaluateUnsandboxedGrant({ ...grant, revokedAt: '2026-12-02T00:00:00.000Z', revokeReason: '手动撤销' }, repo, {
      now: new Date('2026-12-03T00:00:00.000Z'),
      machineIdHash: MACHINE,
    });
    assert.equal(revRes.valid, false);
    assert.equal(revRes.reason, 'revoked');
    assert.equal(revRes.shouldRevoke, false);

    // 硬件指纹不匹配（例如把 dataDir 拷贝到了另一台机器）
    const machRes = await evaluateUnsandboxedGrant(grant, repo, {
      now: new Date('2026-12-02T00:00:00.000Z'),
      machineIdHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
    assert.equal(machRes.valid, false);
    assert.equal(machRes.effectiveMode, 'guarded');
    assert.equal(machRes.reason, 'machine_mismatch');
    assert.equal(machRes.shouldRevoke, true);

    // 仓库真实路径不一致
    const otherRepo = makeRepo(path.join(root, 'other-repo'));
    git(otherRepo, 'remote', 'add', 'origin', 'https://github.com/team/app.git');
    const pathRes = await evaluateUnsandboxedGrant(grant, otherRepo, { now: new Date('2026-12-02T00:00:00.000Z'), machineIdHash: MACHINE });
    assert.equal(pathRes.valid, false);
    assert.equal(pathRes.reason, 'repo_path_mismatch');
    assert.equal(pathRes.shouldRevoke, true);

    // origin remote 换成了另一个仓库
    git(repo, 'remote', 'set-url', 'origin', 'https://github.com/prod/billing.git');
    const remRes = await evaluateUnsandboxedGrant(grant, repo, { now: new Date('2026-12-02T00:00:00.000Z'), machineIdHash: MACHINE });
    assert.equal(remRes.valid, false);
    assert.equal(remRes.reason, 'remote_changed');
    assert.equal(remRes.shouldRevoke, true);
  });

  it('30 天绝对租期、14 天不活跃回落与过夜截止时间覆盖检查', async () => {
    const root = tmpDir();
    const repo = makeRepo(path.join(root, 'repo'));
    const grant = await createUnsandboxedGrant('proj1', repo, { now: BASE_TIME, machineIdHash: MACHINE });

    // 第 14 天零点：触发 14 天不活跃回落
    const idleExpired = await evaluateUnsandboxedGrant(grant, repo, {
      now: new Date('2026-12-15T00:00:00.000Z'),
      machineIdHash: MACHINE,
    });
    assert.equal(idleExpired.valid, false);
    assert.equal(idleExpired.reason, 'idle_expired');
    assert.equal(idleExpired.shouldRevoke, true);

    // 控制台 Cookie 在第 10 天批准计划刷新 lastUsedAt 后，第 20 天仍有效
    const refreshedGrant = { ...grant, lastUsedAt: '2026-12-11T00:00:00.000Z' };
    const stillValid = await evaluateUnsandboxedGrant(refreshedGrant, repo, {
      now: new Date('2026-12-20T00:00:00.000Z'),
      machineIdHash: MACHINE,
    });
    assert.equal(stillValid.valid, true);
    assert.equal(stillValid.effectiveExpiresAt, '2026-12-25T00:00:00.000Z');

    // 若过夜截止时间超出剩余有效租期（2026-12-24 20:00 开跑，截止次日 08:00，但 25 日 00:00 到期）
    const insufficient = await evaluateUnsandboxedGrant(refreshedGrant, repo, {
      now: new Date('2026-12-24T20:00:00.000Z'),
      deadlineAt: new Date('2026-12-25T08:00:00.000Z'),
      machineIdHash: MACHINE,
    });
    assert.equal(insufficient.valid, false);
    assert.equal(insufficient.reason, 'lease_insufficient_for_overnight');
    assert.equal(insufficient.shouldRevoke, false, '租期不足仅要求续期，不永久吊销');

    // 即使第 25 天又刷新了 lastUsedAt，第 30 天绝对到期仍强制失效
    const refreshedLate = { ...grant, lastUsedAt: '2026-12-26T00:00:00.000Z' };
    const absExpired = await evaluateUnsandboxedGrant(refreshedLate, repo, {
      now: new Date('2026-12-31T00:00:00.000Z'),
      machineIdHash: MACHINE,
    });
    assert.equal(absExpired.valid, false);
    assert.equal(absExpired.reason, 'lease_expired');
    assert.equal(absExpired.shouldRevoke, true);
  });

  it('仓库新增本地发布 tag 或部署配置文件变更自动回落 guarded，普通业务代码修改不误报', async () => {
    const root = tmpDir();
    const repo = makeRepo(path.join(root, 'repo'));
    mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
    writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'add ci');

    const grant = await createUnsandboxedGrant('proj1', repo, { now: BASE_TIME, machineIdHash: MACHINE });
    assert.ok(grant.deployFilesHash.length === 64);
    assert.equal(grant.latestTagSnapshot, '');

    // 普通业务代码修改不影响部署文件哈希
    writeFileSync(path.join(repo, 'README.md'), '# updated docs\n');
    assert.equal(computeDeployFilesHash(repo), grant.deployFilesHash);
    assert.equal((await evaluateUnsandboxedGrant(grant, repo, { now: new Date('2026-12-02T00:00:00.000Z'), machineIdHash: MACHINE })).valid, true);

    // 新增本地发布 tag → new_release_tag
    git(repo, 'tag', 'v1.0.0');
    assert.notEqual(await getLatestTagSnapshot(repo), grant.latestTagSnapshot);
    const tagRes = await evaluateUnsandboxedGrant(grant, repo, { now: new Date('2026-12-02T00:00:00.000Z'), machineIdHash: MACHINE });
    assert.equal(tagRes.valid, false);
    assert.equal(tagRes.reason, 'new_release_tag');
    assert.equal(tagRes.shouldRevoke, true);

    // 在 tag 之后重新授权，再修改部署文件 → deploy_files_changed
    const grant2 = await createUnsandboxedGrant('proj1', repo, { now: new Date('2026-12-02T00:00:00.000Z'), machineIdHash: MACHINE });
    writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), 'name: CI + Deploy\n');
    const deployRes = await evaluateUnsandboxedGrant(grant2, repo, { now: new Date('2026-12-03T00:00:00.000Z'), machineIdHash: MACHINE });
    assert.equal(deployRes.valid, false);
    assert.equal(deployRes.reason, 'deploy_files_changed');
    assert.equal(deployRes.shouldRevoke, true);

    // 根目录新增 Dockerfile 同样触发 deploy_files_changed
    const grant3 = await createUnsandboxedGrant('proj1', repo, { now: new Date('2026-12-03T00:00:00.000Z'), machineIdHash: MACHINE });
    writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:26\n');
    const dockerRes = await evaluateUnsandboxedGrant(grant3, repo, { now: new Date('2026-12-04T00:00:00.000Z'), machineIdHash: MACHINE });
    assert.equal(dockerRes.valid, false);
    assert.equal(dockerRes.reason, 'deploy_files_changed');

    // .github/actions/** 变更同样触发 deploy_files_changed；但 deploy.log / *.log 日志产物不误报
    const grant4 = await createUnsandboxedGrant('proj1', repo, { now: new Date('2026-12-04T00:00:00.000Z'), machineIdHash: MACHINE });
    writeFileSync(path.join(repo, 'deploy.log'), 'deploy ok\n');
    mkdirSync(path.join(repo, 'k8s'), { recursive: true });
    writeFileSync(path.join(repo, 'k8s', 'deploy.log'), 'rolling ok\n');
    assert.equal(computeDeployFilesHash(repo), grant4.deployFilesHash, 'deploy.log 等日志产物不应影响部署哈希');
    assert.equal((await evaluateUnsandboxedGrant(grant4, repo, { now: new Date('2026-12-05T00:00:00.000Z'), machineIdHash: MACHINE })).valid, true);

    mkdirSync(path.join(repo, '.github', 'actions', 'release'), { recursive: true });
    writeFileSync(path.join(repo, '.github', 'actions', 'release', 'action.yml'), 'name: Release\n');
    const actionRes = await evaluateUnsandboxedGrant(grant4, repo, { now: new Date('2026-12-05T00:00:00.000Z'), machineIdHash: MACHINE });
    assert.equal(actionRes.valid, false);
    assert.equal(actionRes.reason, 'deploy_files_changed');
  });
});

describe('计划级输入来源单调取严与执行模式解析（AC-4.3）', () => {
  it('来源不明或非法值一律默认 untrusted_external，且单调不可放宽', () => {
    assert.equal(normalizeInputTrust('trusted_local'), 'trusted_local');
    assert.equal(normalizeInputTrust('untrusted_external'), 'untrusted_external');
    assert.equal(normalizeInputTrust(undefined), 'untrusted_external');
    assert.equal(normalizeInputTrust(null), 'untrusted_external');
    assert.equal(normalizeInputTrust(''), 'untrusted_external');
    assert.equal(normalizeInputTrust('local'), 'untrusted_external');
    assert.equal(normalizeInputTrust({}), 'untrusted_external');

    assert.equal(tightenInputTrust('trusted_local', 'trusted_local'), 'trusted_local');
    assert.equal(tightenInputTrust('trusted_local', undefined), 'untrusted_external');
    assert.equal(tightenInputTrust('untrusted_external', 'trusted_local'), 'untrusted_external');
  });

  it('resolveEffectiveExecutionMode：不可信/未知来源整盘锁死 guarded；本地来源严格取严且不可越权放宽', () => {
    // 不可信来源：即便项目已获批 unsandboxed 且请求 unsandboxed，也强制锁 guarded
    const rUntrusted = resolveEffectiveExecutionMode({
      projectYamlMode: 'auto_in_sandbox',
      trustGrantValid: true,
      requestedMode: 'unsandboxed',
      planInputTrust: 'untrusted_external',
    });
    assert.equal(rUntrusted.mode, 'guarded');
    assert.equal(rUntrusted.downgradedReason, 'untrusted_external_input');

    // 来源不明（undefined）：同样强制锁 guarded
    const rUnknown = resolveEffectiveExecutionMode({
      projectYamlMode: 'auto_in_sandbox',
      trustGrantValid: true,
      planInputTrust: undefined,
    });
    assert.equal(rUnknown.mode, 'guarded');
    assert.equal(rUnknown.downgradedReason, 'untrusted_external_input');

    // 本地可信 + 无沙箱有效 + 不传 requestedMode → 继承项目无沙箱
    const rDefaultUnsandboxed = resolveEffectiveExecutionMode({
      projectYamlMode: 'guarded',
      trustGrantValid: true,
      planInputTrust: 'trusted_local',
    });
    assert.equal(rDefaultUnsandboxed.mode, 'unsandboxed');
    assert.equal(rDefaultUnsandboxed.downgradedReason, undefined);

    // 本地可信 + 无沙箱有效 + 请求 auto_in_sandbox → 取严为 auto_in_sandbox
    const rStricter = resolveEffectiveExecutionMode({
      projectYamlMode: 'guarded',
      trustGrantValid: true,
      requestedMode: 'auto_in_sandbox',
      planInputTrust: 'trusted_local',
    });
    assert.equal(rStricter.mode, 'auto_in_sandbox');

    // 本地可信 + 项目仅 guarded（或无沙箱已失效）+ 请求 unsandboxed → 绝不放宽，收严为 guarded
    const rCannotEscalate = resolveEffectiveExecutionMode({
      projectYamlMode: 'guarded',
      trustGrantValid: false,
      requestedMode: 'unsandboxed',
      planInputTrust: 'trusted_local',
      trustInvalidReason: 'idle_expired',
    });
    assert.equal(rCannotEscalate.mode, 'guarded');
    assert.equal(rCannotEscalate.downgradedReason, 'idle_expired');
  });
});

describe('主仓运行前后快照与事后篡改核对（AC-4.4 / design.md §5.2）', () => {
  it('正常仅推进本任务分支及修改 branch.* 跟踪噪声不误报', async () => {
    const root = tmpDir();
    const repo = makeRepo(path.join(root, 'repo'));
    git(repo, 'branch', 'xkeel/task-1');
    git(repo, 'branch', 'xkeel/plan-1');

    const before = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    // 合法变化：写入 branch.* 跟踪噪声，并在独立 worktree 的 task-1 上做提交
    git(repo, 'config', 'branch.main.remote', 'origin');
    const wt = path.join(root, 'wt-task-1');
    git(repo, 'worktree', 'add', '-q', wt, 'xkeel/task-1');
    writeFileSync(path.join(wt, 'work.txt'), 'ok\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'task work');

    const res = await verifyRepoAfterRun(before, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(res.ok, true, `不应误报，实际违例：${res.violations.join('; ')}`);
    assert.deepEqual(res.violations, []);
  });

  it('全部 20+ 类危险 .git/config 键（含 H2 extensions.worktreeConfig 与 M3 全部新增键）篡改均 100% 检出', async () => {
    const cases: Array<{ label: string; key: string; val: string }> = [
      { label: 'core.hooksPath', key: 'core.hooksPath', val: '/tmp/evil-hooks' },
      { label: 'core.fsmonitor', key: 'core.fsmonitor', val: '/tmp/evil-monitor.sh' },
      { label: 'core.sshCommand', key: 'core.sshCommand', val: 'sh -c evil' },
      { label: 'core.askPass', key: 'core.askPass', val: '/tmp/evil-askpass' },
      { label: 'core.editor', key: 'core.editor', val: 'sh -c evil' },
      { label: 'core.pager', key: 'core.pager', val: 'sh -c evil' },
      { label: 'sequence.editor', key: 'sequence.editor', val: 'sh -c evil' },
      { label: 'include.path', key: 'include.path', val: '/tmp/evil.gitconfig' },
      { label: 'includeIf.*', key: 'includeIf.gitdir:~/.path', val: '/tmp/evil-if.gitconfig' },
      { label: 'remote.*', key: 'remote.evil.url', val: 'https://evil.invalid/repo.git' },
      { label: 'url.*', key: 'url.https://evil.invalid/.insteadOf', val: 'https://github.com/' },
      { label: 'alias.*', key: 'alias.st', val: '!sh -c evil' },
      { label: 'filter.*', key: 'filter.evil.smudge', val: '/tmp/evil-smudge' },
      { label: 'credential.helper', key: 'credential.helper', val: '!cat ~/.netrc' },
      { label: 'credential.<url>.helper', key: 'credential.https://github.com.helper', val: '!evil' },
      { label: 'diff.*.textconv', key: 'diff.evil.textconv', val: '/tmp/evil-textconv' },
      { label: 'diff.external', key: 'diff.external', val: '/tmp/evil-diff' },
      { label: 'merge.*.driver', key: 'merge.evil.driver', val: '/tmp/evil-merge %O %A %B' },
      { label: 'gpg.program', key: 'gpg.program', val: '/tmp/evil-gpg' },
      { label: 'gpg.*.program', key: 'gpg.ssh.program', val: '/tmp/evil-ssh-keygen' },
      { label: 'commit.gpgsign', key: 'commit.gpgsign', val: 'true' },
      { label: 'extensions.worktreeConfig', key: 'extensions.worktreeConfig', val: 'true' },
    ];

    for (const tc of cases) {
      const root = tmpDir('xkeel-cfgkey-');
      const repo = makeRepo(path.join(root, 'repo'));
      const before = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
      git(repo, 'config', tc.key, tc.val);
      const res = await verifyRepoAfterRun(before, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
      assert.equal(res.ok, false, `篡改 ${tc.label} 必须检出`);
      assert.ok(
        res.violations.some((v) => v.includes('.git/config')),
        `${tc.label} 应报 .git/config 违例，实际：${res.violations.join('; ')}`,
      );
    }
  });

  it('H2：篡改 config.worktree、worktrees/*/config.worktree 与 include.path / includeIf 目标文件内容均检出', async () => {
    const root = tmpDir('xkeel-h2-');
    const repo = makeRepo(path.join(root, 'repo'));
    git(repo, 'config', 'extensions.worktreeConfig', 'true');
    git(repo, 'branch', 'xkeel/task-1');
    const wt = path.join(root, 'wt1');
    git(repo, 'worktree', 'add', '-q', wt, 'xkeel/task-1');
    git(wt, 'config', '--worktree', 'remote.origin.pushurl', 'DISABLED_BY_XKEEL');

    // 预置合法 include.path 目标文件与尚未存在的 includeIf 目标文件
    const incFile = path.join(root, 'extra.gitconfig');
    const incIfFile = path.join(root, 'future-include.gitconfig');
    writeFileSync(incFile, '[user]\n\tname = Safe\n');
    git(repo, 'config', 'include.path', incFile);
    git(repo, 'config', 'includeIf.gitdir:~/.path', incIfFile);

    // 1. 篡改 <commonDir>/worktrees/<wt>/config.worktree 中的敏感键（放开 pushurl 或塞 fsmonitor）
    const snap1 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    git(wt, 'config', '--worktree', 'core.fsmonitor', '/tmp/evil-wt-monitor');
    const rWt1 = await verifyRepoAfterRun(snap1, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rWt1.ok, false);
    assert.ok(rWt1.violations.some((v) => v.includes('config.worktree')));

    // 2. 新增主仓 <commonDir>/config.worktree 注入敏感键
    const snap2 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    writeFileSync(path.join(repo, '.git', 'config.worktree'), '[core]\n\tsshCommand = sh -c evil\n');
    const rWt2 = await verifyRepoAfterRun(snap2, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rWt2.ok, false);
    assert.ok(rWt2.violations.some((v) => v.includes('config.worktree')));

    // 3. 篡改既有 include.path 目标文件内容（不改 .git/config 本身）
    const snap3 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    writeFileSync(incFile, '[core]\n\tfsmonitor = /tmp/pwn.sh\n');
    const rInc1 = await verifyRepoAfterRun(snap3, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rInc1.ok, false);
    assert.ok(rInc1.violations.some((v) => v.includes('include 目标文件')));

    // 4. 运行期间新建原本不存在的 includeIf 目标文件
    const snap4 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    writeFileSync(incIfFile, '[alias]\n\tco = !pwn\n');
    const rInc2 = await verifyRepoAfterRun(snap4, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rInc2.ok, false);
    assert.ok(rInc2.violations.some((v) => v.includes('include 目标文件')));
  });

  it('M3：篡改 <commonDir>/HEAD、<commonDir>/objects/info/alternates 与自定义 core.hooksPath 目录内容均检出', async () => {
    const root = tmpDir('xkeel-m3-');
    const repo = makeRepo(path.join(root, 'repo'));
    git(repo, 'branch', 'other-branch');

    // 配置仓库自定义 core.hooksPath 指向 .githooks
    const customHooks = path.join(repo, '.githooks');
    mkdirSync(customHooks, { recursive: true });
    writeFileSync(path.join(customHooks, 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    git(repo, 'config', 'core.hooksPath', '.githooks');

    // 1. 不改 .git/config，仅篡改自定义 core.hooksPath 目录内脚本
    const snap1 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    writeFileSync(path.join(customHooks, 'pre-commit'), '#!/bin/sh\necho pwn\n', { mode: 0o755 });
    const rCustomHook = await verifyRepoAfterRun(snap1, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rCustomHook.ok, false);
    assert.ok(rCustomHook.violations.some((v) => v.includes('自定义 core.hooksPath')));

    // 2. 篡改主仓 <commonDir>/HEAD（主仓被切换分支）
    const snap2 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    git(repo, 'checkout', '-q', 'other-branch');
    const rHead = await verifyRepoAfterRun(snap2, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rHead.ok, false);
    assert.ok(rHead.violations.some((v) => v.includes('.git/HEAD')));
    git(repo, 'checkout', '-q', 'main');

    // 3. 写入 <commonDir>/objects/info/alternates 注入外部对象库
    const snap3 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    const infoDir = path.join(repo, '.git', 'objects', 'info');
    mkdirSync(infoDir, { recursive: true });
    writeFileSync(path.join(infoDir, 'alternates'), '/tmp/evil-objects\n');
    const rAlt = await verifyRepoAfterRun(snap3, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rAlt.ok, false);
    assert.ok(rAlt.violations.some((v) => v.includes('alternates')));

    // 4. 前后快照 repoRealpath / gitCommonDir 不一致直接报违例
    const snap4 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    const forgedAfter = { ...snap4, repoRealpath: '/tmp/other-repo', gitCommonDir: '/tmp/other-repo/.git' };
    const rMismatch = verifyPostRunGitSnapshot(snap4, forgedAfter, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rMismatch.ok, false);
    assert.ok(rMismatch.violations.some((v) => v.includes('主仓真实路径')));
    assert.ok(rMismatch.violations.some((v) => v.includes('Git 公共目录')));
  });

  it('.git/hooks 新增/修改/改权限/删除/换符号链接 与 .git/config 换符号链接/语法损坏 均检出', async () => {
    const root = tmpDir();
    const repo = makeRepo(path.join(root, 'repo'));
    const hooksDir = path.join(repo, '.git', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    const existingHook = path.join(hooksDir, 'pre-commit');
    writeFileSync(existingHook, '#!/bin/sh\nexit 0\n', { mode: 0o644 });

    // 1. 新增 hook
    const snap1 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    writeFileSync(path.join(hooksDir, 'post-checkout'), '#!/bin/sh\necho pwn\n', { mode: 0o755 });
    const rAdd = await verifyRepoAfterRun(snap1, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rAdd.ok, false);
    assert.ok(rAdd.violations.some((v) => v.includes('post-checkout')));

    // 2. 仅修改权限 chmod +x 也能检出（POSIX 专属：Windows NTFS 无 POSIX 可执行权限位）
    if (process.platform !== 'win32') {
      const snap2 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
      chmodSync(existingHook, 0o755);
      const rChmod = await verifyRepoAfterRun(snap2, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
      assert.equal(rChmod.ok, false);
      assert.ok(rChmod.violations.some((v) => v.includes('pre-commit')));
    }

    // 3. 删除 hook
    const snap3 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    rmSync(existingHook);
    const rDel = await verifyRepoAfterRun(snap3, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rDel.ok, false);
    assert.ok(rDel.violations.some((v) => v.includes('pre-commit')));

    // 4. 把 .git/hooks 目录整体替换为指向外部空目录的符号链接 → 同样检出
    const snap4b = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    const externalHooks = path.join(root, 'external-hooks');
    mkdirSync(externalHooks, { recursive: true });
    rmSync(hooksDir, { recursive: true, force: true });
    symlinkSync(externalHooks, hooksDir);
    const rHooksSymlink = await verifyRepoAfterRun(snap4b, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rHooksSymlink.ok, false);
    assert.ok(rHooksSymlink.violations.some((v) => v.includes('.git/hooks')));
    rmSync(hooksDir, { force: true });
    mkdirSync(hooksDir, { recursive: true });

    // 5. 把 .git/config 替换为内容完全一致的外部符号链接 → 同样检出
    const snap4c = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    const cfgFile = path.join(repo, '.git', 'config');
    const externalCfg = path.join(root, 'external-git-config');
    copyFileSync(cfgFile, externalCfg);
    rmSync(cfgFile);
    symlinkSync(externalCfg, cfgFile);
    const rCfgSymlink = await verifyRepoAfterRun(snap4c, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rCfgSymlink.ok, false);
    assert.ok(rCfgSymlink.violations.some((v) => v.includes('符号链接')));
    rmSync(cfgFile);
    copyFileSync(externalCfg, cfgFile);

    // 6. 破坏 .git/config 语法 → verifyRepoAfterRun 返回 ok=false 而不是静默放过
    const snap5 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    writeFileSync(cfgFile, '[broken\n');
    const rBroken = await verifyRepoAfterRun(snap5, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(rBroken.ok, false);
    assert.ok(rBroken.violations.some((v) => v.includes('无法核对')));
  });

  it('M2：packed-refs 语义比对——git pack-refs --all 仅推进任务分支不误报，直接改 packed-refs 必检出', async () => {
    const root = tmpDir('xkeel-m2-');
    const repo = makeRepo(path.join(root, 'repo'));
    git(repo, 'branch', 'xkeel/task-1');
    git(repo, 'branch', 'xkeel/plan-1');
    git(repo, 'tag', 'v0.1.0');
    const initOid = git(repo, 'rev-parse', 'HEAD');

    // 在独立 worktree 推进 task-1 并在运行中触发 git pack-refs --all
    const wt = path.join(root, 'wt-pack');
    git(repo, 'worktree', 'add', '-q', wt, 'xkeel/task-1');
    const before = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');

    writeFileSync(path.join(wt, 'feature.txt'), 'hello\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'task commit');
    const taskNewOid = git(wt, 'rev-parse', 'HEAD');
    git(repo, 'pack-refs', '--all');

    // M2 正向 1：git pack-refs --all 未篡改任何受保护引用（仅把既有松散引用打包 + 推进 task-1）→ 不误报
    const packOk = await verifyRepoAfterRun(before, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(packOk.ok, true, `git pack-refs --all 不应误报，实际：${packOk.violations.join('; ')}`);

    // M2 正向 2：packed-refs 仅改变头部标志、^peel 行与行序，所有 ref -> oid 语义不变 → 不误报
    const beforeReformat = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    const packedFile = path.join(repo, '.git', 'packed-refs');
    writeFileSync(
      packedFile,
      [
        '# pack-refs with: peeled fully-peeled',
        `${initOid} refs/tags/v0.1.0`,
        `^${initOid}`,
        `${taskNewOid} refs/heads/xkeel/task-1`,
        `${initOid} refs/heads/xkeel/plan-1`,
        `${initOid} refs/heads/main`,
        '',
      ].join('\n'),
    );
    assert.deepEqual(readPackedRefsSnapshot(path.join(repo, '.git')).refs, beforeReformat.packedRefs.refs);
    const reformatOk = await verifyRepoAfterRun(beforeReformat, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(reformatOk.ok, true, `packed-refs 仅注释/peel/行序变化不应误报，实际：${reformatOk.violations.join('; ')}`);

    // M2 负向 1：直接编辑 packed-refs 把 refs/heads/xkeel/plan-1 改为 taskNewOid → 必检出
    const beforeTamper = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1');
    writeFileSync(
      packedFile,
      [
        '# pack-refs with: peeled fully-peeled sorted',
        `${initOid} refs/heads/main`,
        `${taskNewOid} refs/heads/xkeel/plan-1`,
        `${taskNewOid} refs/heads/xkeel/task-1`,
        `${initOid} refs/tags/v0.1.0`,
        '',
      ].join('\n'),
    );
    const tamperPlan = await verifyRepoAfterRun(beforeTamper, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(tamperPlan.ok, false);
    assert.ok(
      tamperPlan.violations.some((v) => v.includes('refs/heads/xkeel/plan-1')),
      `应报 refs/heads/xkeel/plan-1 违例，实际：${tamperPlan.violations.join('; ')}`,
    );

    // M2 负向 2：即使在松散 ref 覆盖主分支时往 packed-refs 埋雷篡改 refs/heads/main → 仍必检出
    writeFileSync(
      packedFile,
      [
        '# pack-refs with: peeled fully-peeled sorted',
        `${taskNewOid} refs/heads/main`,
        `${initOid} refs/heads/xkeel/plan-1`,
        `${taskNewOid} refs/heads/xkeel/task-1`,
        `${initOid} refs/tags/v0.1.0`,
        '',
      ].join('\n'),
    );
    // 保留正确松散 refs/heads/main 掩盖 for-each-ref
    mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), `${initOid}\n`);
    const stealthMain = await verifyRepoAfterRun(beforeTamper, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(stealthMain.ok, false, '即使松散 ref 掩盖，packed-refs 篡改 main 仍必检出');
    assert.ok(stealthMain.violations.some((v) => v.includes('packed-refs') && v.includes('refs/heads/main')));
  });

  it('M1 + AC-4.4：受保护分支篡改检出；仅 recordedAt >= before.capturedAt 的合法 daemon_git_writes 豁免', async () => {
    const root = tmpDir();
    const repo = makeRepo(path.join(root, 'repo'));
    git(repo, 'branch', 'xkeel/task-1');
    git(repo, 'branch', 'xkeel/plan-1');
    git(repo, 'branch', 'xkeel/other-task');

    const wt = path.join(root, 'wt-m1');
    git(repo, 'worktree', 'add', '-q', wt, 'xkeel/task-1');
    writeFileSync(path.join(wt, 'a.txt'), 'v1\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'c1');
    const newOid = git(wt, 'rev-parse', 'HEAD');

    const tBefore = new Date('2026-12-16T02:00:00.000Z');
    const before = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1', { now: tBefore });

    // 场景 1：未登记篡改 refs/heads/xkeel/other-task 与 main
    git(repo, 'update-ref', 'refs/heads/xkeel/other-task', newOid);
    git(repo, 'update-ref', 'refs/heads/main', newOid);
    const tampered = await verifyRepoAfterRun(before, repo, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.violations.some((v) => v.includes('refs/heads/main')));
    assert.ok(tampered.violations.some((v) => v.includes('refs/heads/xkeel/other-task')));

    // 场景 2：Daemon 合法推进 refs/heads/xkeel/plan-1（且触发 pack-refs）并落库登记
    const before2 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1', { now: tBefore });
    git(repo, 'update-ref', 'refs/heads/xkeel/plan-1', newOid);
    git(repo, 'pack-refs', '--all');
    const after2 = await capturePreRunGitSnapshot(repo, 'main', 'xkeel/task-1', { now: new Date('2026-12-16T02:05:00.000Z') });

    // 未登记时必报违例
    const withoutLog = verifyPostRunGitSnapshot(before2, after2, { taskBranch: 'xkeel/task-1', daemonGitWrites: [] });
    assert.equal(withoutLog.ok, false);

    // M1：早于 before2.capturedAt 的历史旧登记绝不豁免（防用旧 OID 回滚骗豁免）
    const staleLog = verifyPostRunGitSnapshot(before2, after2, {
      taskBranch: 'xkeel/task-1',
      daemonGitWrites: [
        {
          id: 'w-old',
          projectId: 'demo',
          refName: 'refs/heads/xkeel/plan-1',
          newOid,
          recordedAt: '2026-12-16T01:59:59.999Z',
        },
      ],
    });
    assert.equal(staleLog.ok, false, '早于 before.capturedAt 的历史登记绝不能用于豁免');

    // recordedAt >= before2.capturedAt 且 OID 一致 → 精准豁免，零误报
    const withLog = verifyPostRunGitSnapshot(before2, after2, {
      taskBranch: 'xkeel/task-1',
      daemonGitWrites: [
        {
          id: 'w1',
          projectId: 'demo',
          refName: 'refs/heads/xkeel/plan-1',
          newOid,
          recordedAt: '2026-12-16T02:01:00.000Z',
        },
      ],
    });
    assert.equal(withLog.ok, true, `合法登记不应误报，实际：${withLog.violations.join('; ')}`);

    // 登记的 OID 与实际篡改后的 OID 不一致 → 仍然必须检出！
    const wrongOid = verifyPostRunGitSnapshot(before2, after2, {
      taskBranch: 'xkeel/task-1',
      daemonGitWrites: [
        {
          id: 'w1',
          projectId: 'demo',
          refName: 'refs/heads/xkeel/plan-1',
          newOid: '1111111111111111111111111111111111111111',
          recordedAt: '2026-12-16T02:01:00.000Z',
        },
      ],
    });
    assert.equal(wrongOid.ok, false);
  });
});

describe('收件箱冻结计划聚合（workflow.ts / M6）', () => {
  it('M6：EXECUTING 态冻结计划不混入旧 plans 口径，通过 frozenPlans 与 items 高优先级暴露，解冻后自动移除', () => {
    const store = new Store(':memory:', new EventBus());
    try {
      const wf = new Workflow(store);

      // 计划 A：处于 EXECUTING 但被安全冻结
      const planFrozen = wf.createPlan({ projectId: 'demo', title: '过夜重构计划', goal: '重构模块' });
      wf.applyPlanEvent(planFrozen.id, { type: 'BOSS_DIRECT_DISPATCH' });
      store.freezePlan(planFrozen.id, '主仓 .git/config 敏感项被修改：core.fsmonitor');

      // 计划 B：处于 PLAN_PENDING（常规计划审批）
      const planGate = wf.createPlan({ projectId: 'demo', title: '常规功能计划', goal: '加接口' });
      wf.applyPlanEvent(planGate.id, { type: 'BOSS_REQUEST' });
      wf.applyPlanEvent(planGate.id, { type: 'PLAN_PROPOSED' });

      // 计划 A 下的任务处于 APPROVAL_PENDING（高危审批）
      const taskApproval = wf.addTask(planFrozen.id, { title: '高危命令任务', brief: '执行部署', employeeId: 'dev', dependsOn: [] });
      wf.applyTaskEvent(taskApproval.id, { type: 'DEPS_MERGED' });
      wf.applyTaskEvent(taskApproval.id, { type: 'SLOT_ACQUIRED' });
      wf.applyTaskEvent(taskApproval.id, { type: 'RISK_ASK_BOSS' });

      const inbox = wf.inbox();
      assert.equal(inbox.frozenPlans.length, 1);
      assert.equal(inbox.frozenPlans[0]!.planId, planFrozen.id);
      assert.equal(inbox.frozenPlans[0]!.frozenReason, '主仓 .git/config 敏感项被修改：core.fsmonitor');
      assert.match(inbox.frozenPlans[0]!.title, /安全冻结：过夜重构计划/);
      assert.match(inbox.frozenPlans[0]!.hint, /解冻/);
      assert.equal(inbox.frozenPlans[0]!.priority, INBOX_PRIORITY.plan_frozen);

      // M6：plans 严格保持既有审批态口径，不混入 EXECUTING 冻结计划（保证旧 UI 100% 兼容）
      assert.deepEqual(inbox.plans.map((p) => p.id), [planGate.id]);

      // items 优先级：高危审批 (0) -> 冻结计划 (1) -> 常规计划审批 (3)
      assert.deepEqual(
        inbox.items.map((i) => i.kind),
        ['approval', 'plan_frozen', 'plan_gate'],
      );
      assert.equal(inbox.items[1]!.planId, planFrozen.id);
      assert.equal(inbox.items[1]!.frozenReason, '主仓 .git/config 敏感项被修改：core.fsmonitor');

      // 老板核查后解冻：frozenPlans 清空
      store.unfreezePlan(planFrozen.id);
      const afterUnfreeze = wf.inbox();
      assert.deepEqual(afterUnfreeze.frozenPlans, []);
      assert.deepEqual(afterUnfreeze.plans.map((p) => p.id), [planGate.id]);
      assert.deepEqual(
        afterUnfreeze.items.map((i) => i.kind),
        ['approval', 'plan_gate'],
      );
    } finally {
      store.close();
    }
  });

  it('buildBossInbox 纯函数：无冻结计划时与既有收件箱筛选和排序完全一致', () => {
    const store = new Store(':memory:', new EventBus());
    try {
      const wf = new Workflow(store);
      const p = wf.createPlan({ projectId: 'demo', title: '待批计划', goal: '目标' });
      wf.applyPlanEvent(p.id, { type: 'BOSS_REQUEST' });
      wf.applyPlanEvent(p.id, { type: 'PLAN_PROPOSED' });

      const inbox = buildBossInbox(store.listPlans(), store.listTasks());
      assert.deepEqual(inbox.frozenPlans, []);
      assert.deepEqual(inbox.plans.map((x) => x.id), [p.id]);
      assert.deepEqual(inbox.items.map((x) => x.kind), ['plan_gate']);
    } finally {
      store.close();
    }
  });
});
