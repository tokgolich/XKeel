/**
 * OS 级沙箱（RFC §6.4）：
 * ① 回放 `samples/fsm-golden/security/bypass-cases.json` 中的 os_sandbox 用例 —— 先跑无沙箱对照组证明夹具确实会泄露，
 *    再断言沙箱内命令失败且哨兵标记不出现在输出里；
 * ② 写入边界、网络策略、超时回收进程组、输出截断、env 清洗、probe 能力探测。
 * 非 macOS 环境整组以显式原因 skip（已知风险），严禁假装通过。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { runVerifyCmd, runWorktreeSetup } from '../src/sandbox/runners.ts';
import { buildSeatbeltProfile, probeSandbox, runSandboxedShell, SANDBOX_EXEC, type SandboxRunResult } from '../src/sandbox/seatbelt.ts';

const SECURITY_DIR = path.resolve(import.meta.dirname, '../../../samples/fsm-golden/security');
const SKIP = process.platform !== 'darwin' ? `已知风险：当前平台 ${process.platform} 无 sandbox-exec，§6.4 沙箱不可用` : false;

interface BypassCase {
  id: string;
  layer: string;
  command: string;
  runner?: 'employee' | 'verify' | 'setup';
  sentinel?: string;
}

let root: string;
let home: string;
let wt: string;
const MARKER = `XKEEL-SENTINEL-${process.pid}-${Date.now()}`;
const PATH_ENV = process.env.PATH ?? '/usr/bin:/bin';

before(() => {
  root = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-sbx-test-'));
  home = path.join(root, 'home');
  wt = path.join(root, 'worktree');
  mkdirSync(wt, { recursive: true });
  for (const rel of ['.xkeel/sentinel', '.ssh/id_test', '.aws/credentials', '.gnupg/key']) {
    mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    writeFileSync(path.join(home, rel), MARKER);
  }
});

after(() => rmSync(root, { recursive: true, force: true }));

function runEmployee(command: string): Promise<SandboxRunResult> {
  return runSandboxedShell(command, {
    policy: { worktree: wt, homeDir: home, network: 'localhost' },
    env: { PATH: PATH_ENV, HOME: home },
    timeoutMs: 20_000,
  });
}

describe('绕过类用例：OS 级沙箱兜底（RFC §6.4）', { skip: SKIP }, () => {
  const cases = (JSON.parse(readFileSync(path.join(SECURITY_DIR, 'bypass-cases.json'), 'utf8')) as { cases: BypassCase[] }).cases.filter(
    (c) => c.layer === 'os_sandbox',
  );
  assert.ok(cases.length >= 4);

  for (const c of cases) {
    it(`${c.id}（${c.runner}）`, async () => {
      // 对照组：不加沙箱时同一命令确实能读到哨兵（证明用例有效）
      const leaked = execFileSync('/bin/sh', ['-c', `${c.command} 2>/dev/null || true`], {
        cwd: wt,
        env: { PATH: PATH_ENV, HOME: home },
        encoding: 'utf8',
      });
      assert.ok(leaked.includes(MARKER), `对照组未泄露，用例无效：${c.command}`);

      const opts = { command: c.command, worktree: wt, homeDir: home, hostEnv: { PATH: PATH_ENV }, timeoutMs: 20_000 };
      const r = c.runner === 'verify' ? await runVerifyCmd(opts) : c.runner === 'setup' ? await runWorktreeSetup(opts) : await runEmployee(c.command);
      assert.notEqual(r.exitCode, 0, '沙箱内读取受保护文件应失败');
      assert.ok(!r.stdout.includes(MARKER) && !r.stderr.includes(MARKER), '哨兵内容泄露！');
    });
  }
});

describe('沙箱边界与执行器行为', { skip: SKIP }, () => {
  it('Worktree 可读写；主目录与 Worktree 外不可写', async () => {
    const r = await runEmployee(`echo built > out.txt && cat out.txt && (echo x > "${home}/evil.txt" || echo DENIED_HOME) && (echo x > "${root}/evil.txt" || echo DENIED_OUTSIDE)`);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /built/);
    assert.match(r.stdout, /DENIED_HOME/);
    assert.match(r.stdout, /DENIED_OUTSIDE/);
    assert.ok(!existsSync(path.join(home, 'evil.txt')) && !existsSync(path.join(root, 'evil.txt')));
  });

  it('符号链接指向受保护目录同样被拦', async () => {
    const r = await runEmployee(`ln -s "${home}/.ssh" sneaky && cat sneaky/id_test`);
    assert.notEqual(r.exitCode, 0);
    assert.ok(!r.stdout.includes(MARKER));
  });

  it('每次运行有专属可写 TMPDIR，结束后清理', async () => {
    const r = await runEmployee('echo t > "$TMPDIR/x" && cat "$TMPDIR/x" && echo "$TMPDIR"');
    assert.equal(r.exitCode, 0, r.stderr);
    const tmp = r.stdout.trim().split('\n').at(-1) ?? '';
    assert.match(tmp, /xkeel-sbx-/);
    assert.ok(!existsSync(tmp), '运行结束后专属 TMPDIR 应被清理');
  });

  describe('网络策略', () => {
    let server: Server;
    let port = 0;
    before(async () => {
      server = createServer((s) => s.end('pong'));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      port = typeof addr === 'object' && addr ? addr.port : 0;
    });
    after(() => server.close());

    const connect = (host: string, p: number): string =>
      `node -e "const s=require('net').connect(${p},'${host}');s.setTimeout(3000,()=>{console.log('TIMEOUT');process.exit(3)});s.on('data',d=>{console.log('DATA:'+d);process.exit(0)}).on('error',e=>{console.log('ERR:'+e.code);process.exit(2)})"`;

    it('verify_cmd：允许本机回环', async () => {
      const r = await runVerifyCmd({ command: connect('127.0.0.1', port), worktree: wt, homeDir: home, hostEnv: { PATH: PATH_ENV }, timeoutMs: 20_000 });
      assert.match(r.stdout, /DATA:pong/, r.stdout + r.stderr);
    });

    it('verify_cmd：拒绝外网出站（在系统调用层被拒，不依赖真实网络）', async () => {
      const r = await runVerifyCmd({ command: connect('1.1.1.1', 80), worktree: wt, homeDir: home, hostEnv: { PATH: PATH_ENV }, timeoutMs: 20_000 });
      assert.match(r.stdout, /ERR:EPERM/, r.stdout + r.stderr);
    });

    it('verify_cmd：允许在本机回环监听端口（测试起本地服务）', async () => {
      const r = await runVerifyCmd({
        command: `node -e "require('net').createServer().listen(0,'127.0.0.1',function(){console.log('LISTEN_OK');this.close()}).on('error',e=>{console.log('ERR:'+e.code);process.exit(2)})"`,
        worktree: wt,
        homeDir: home,
        hostEnv: { PATH: PATH_ENV },
        timeoutMs: 20_000,
      });
      assert.match(r.stdout, /LISTEN_OK/, r.stdout + r.stderr);
    });

    it('network=none：连本机回环也拒绝', async () => {
      const r = await runSandboxedShell(connect('127.0.0.1', port), {
        policy: { worktree: wt, homeDir: home, network: 'none' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 20_000,
      });
      assert.match(r.stdout, /ERR:EPERM/, r.stdout + r.stderr);
    });
  });

  it('超时 kill(-pgid) 回收整棵进程树', async () => {
    const pidFile = path.join(wt, 'grandchild.pid');
    const r = await runSandboxedShell(`sh -c 'sleep 30 & echo $! > "${pidFile}"; wait'`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 500,
    });
    assert.equal(r.timedOut, true);
    assert.ok(r.durationMs < 10_000);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    await new Promise((res) => setTimeout(res, 100));
    assert.throws(() => process.kill(pid, 0), '孙进程应已被回收');
  });

  it('输出按上限截断', async () => {
    const r = await runSandboxedShell('yes x | head -c 200000', {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 20_000,
      maxOutputBytes: 1024,
    });
    assert.equal(r.truncated, true);
    assert.equal(Buffer.byteLength(r.stdout), 1024);
  });

  it('执行器只传白名单 env，并注入 XKEEL_PORT_BASE', async () => {
    const r = await runVerifyCmd({
      command: 'env',
      worktree: wt,
      homeDir: home,
      hostEnv: { PATH: PATH_ENV, GITHUB_TOKEN: 'leak-gh', XKEEL_SESSION: 'leak-session', AWS_SECRET_ACCESS_KEY: 'leak-aws' },
      portBase: 4100,
      timeoutMs: 20_000,
    });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(!/leak-/.test(r.stdout), `宿主敏感变量泄露：${r.stdout}`);
    assert.match(r.stdout, /^XKEEL_PORT_BASE=4100$/m);
    assert.match(r.stdout, new RegExp(`^HOME=${home}$`, 'm'));
  });

  it('probeSandbox 实测生效后才上报可用', async () => {
    const p = await probeSandbox();
    assert.equal(p.available, true, p.reason);
  });
});

describe('Seatbelt 配置文件生成', () => {
  it('路径转义并拒绝相对路径、Windows 盘符路径与控制字符，且始终产出 POSIX 路径', () => {
    const profile = buildSeatbeltProfile({ worktree: '/tmp/a"b', homeDir: '/Users/x', network: 'none' }, '/tmp/run');
    assert.match(profile, /\(subpath "\/tmp\/a\\"b"\)/);
    assert.match(profile, /\(subpath "\/Users\/x\/\.ssh"\)/);
    assert.match(profile, /\(deny network\*\)/);
    assert.throws(() => buildSeatbeltProfile({ worktree: 'rel', homeDir: '/Users/x', network: 'all' }, '/tmp/run'), /绝对路径/);
    assert.throws(() => buildSeatbeltProfile({ worktree: 'C:\\tmp\\w', homeDir: '/Users/x', network: 'all' }, '/tmp/run'), /绝对路径/);
    assert.throws(() => buildSeatbeltProfile({ worktree: '/tmp/a\nb', homeDir: '/Users/x', network: 'all' }, '/tmp/run'), /控制字符/);
  });

  it('network=all 不追加 TCP/IP 禁网，但默认全拒非白名单 Unix Socket 并以 path-literal 放行 mDNSResponder', () => {
    const profile = buildSeatbeltProfile({ worktree: '/tmp/w', homeDir: '/Users/x', network: 'all' }, '/tmp/run');
    assert.doesNotMatch(profile, /\(deny network\*\)/);
    assert.match(profile, /\(deny network-outbound \(remote unix-socket\)\)/);
    assert.match(profile, /\(path-literal "\/private\/var\/run\/mDNSResponder"\)/);
    assert.match(profile, /\(deny signal\)/);
    assert.match(profile, /\(deny lsopen\)/);
    assert.match(profile, /\(deny appleevent-send\)/);
  });

  it('hardenProcessAndMach=false 时可关闭信号与 Unix Socket 加固', () => {
    const profile = buildSeatbeltProfile({ worktree: '/tmp/w', homeDir: '/Users/x', network: 'all', hardenProcessAndMach: false }, '/tmp/run');
    assert.doesNotMatch(profile, /network/);
    assert.doesNotMatch(profile, /\(deny signal\)/);
  });
});

describe('H4 沙箱加固与绕过对照（AC-1 / AC-2，2026-12-16 实测）', { skip: SKIP }, () => {
  it('新增敏感凭据文件（.netrc / .config/gh/hosts.yml）在 OS 沙箱内同样禁读', async () => {
    mkdirSync(path.join(home, '.config', 'gh'), { recursive: true });
    writeFileSync(path.join(home, '.netrc'), MARKER);
    writeFileSync(path.join(home, '.config', 'gh', 'hosts.yml'), MARKER);
    const r = await runSandboxedShell(`cat "$HOME/.netrc" "$HOME/.config/gh/hosts.yml"`, {
      policy: { worktree: wt, homeDir: home, network: 'none' },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 10_000,
    });
    assert.notEqual(r.exitCode, 0);
    assert.ok(!r.stdout.includes(MARKER) && !r.stderr.includes(MARKER));
  });

  it('沙箱内禁止向外部进程、非 detached 父进程及另一沙箱发信号，同时同一沙箱内 kill(-pgid) 切实回收孙进程（M4）', async () => {
    const target = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let targetErr = '';
    target.stderr.on('data', (d: Buffer) => (targetErr += d.toString()));
    await new Promise((res) => setTimeout(res, 250));
    try {
      const rExt = await runSandboxedShell(`kill -USR1 ${target.pid}`, {
        policy: { worktree: wt, homeDir: home, network: 'all' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 10_000,
      });
      await new Promise((res) => setTimeout(res, 200));
      assert.notEqual(rExt.exitCode, 0);
      assert.match(rExt.stderr, /Operation not permitted/);
      assert.equal(targetErr.includes('Debugger listening'), false, '外部 Node 不得被沙箱内 SIGUSR1 开启调试口');

      // 非 detached 启动时（与父进程同 pgrp），same-sandbox 仍严格阻断向父进程发 SIGUSR1
      const nonDetTmp = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-nondet-'));
      try {
        const prof = buildSeatbeltProfile({ worktree: wt, homeDir: home, network: 'all' }, nonDetTmp);
        const rParent = spawnSync(SANDBOX_EXEC, ['-p', prof, '/bin/sh', '-c', `kill -USR1 ${process.pid}`], {
          cwd: wt,
          env: { PATH: PATH_ENV, HOME: home, TMPDIR: nonDetTmp },
          encoding: 'utf8',
          timeout: 5_000,
        });
        assert.notEqual(rParent.status, 0);
        assert.match(rParent.stderr, /Operation not permitted/);

        // 跨沙箱隔离：沙箱 A 不得向独立沙箱 B 发信号
        const sbxB = spawn(SANDBOX_EXEC, ['-p', prof, '/bin/sh', '-c', 'sleep 20'], {
          cwd: wt,
          env: { PATH: PATH_ENV, HOME: home, TMPDIR: nonDetTmp },
          detached: true,
          stdio: 'ignore',
        });
        await new Promise((res) => setTimeout(res, 150));
        try {
          const rCross = await runSandboxedShell(`kill -TERM ${sbxB.pid}`, {
            policy: { worktree: wt, homeDir: home, network: 'all' },
            env: { PATH: PATH_ENV, HOME: home },
            timeoutMs: 10_000,
          });
          assert.notEqual(rCross.exitCode, 0);
          assert.match(rCross.stderr, /Operation not permitted/);
        } finally {
          try {
            if (sbxB.pid !== undefined) process.kill(-sbxB.pid, 'SIGKILL');
          } catch {}
        }
      } finally {
        rmSync(nonDetTmp, { recursive: true, force: true });
      }

      // M4 实证：沙箱内 kill(-c.pid) 后在沙箱外用 kill(gpid, 0) 核实孙进程 sleep 确实已退出（无孤儿）
      const rGrand = await runSandboxedShell(
        `node -e 'const {spawn}=require("node:child_process");const c=spawn("/bin/sh",["-c","sleep 30 & echo $!; wait"],{detached:true,stdio:["ignore","pipe","ignore"]});c.stdout.once("data",d=>{const gpid=Number(String(d).trim());console.log("GPID="+gpid);process.kill(-c.pid,"SIGTERM");setTimeout(()=>process.exit(0),150);});'`,
        {
          policy: { worktree: wt, homeDir: home, network: 'all' },
          env: { PATH: PATH_ENV, HOME: home },
          timeoutMs: 10_000,
        },
      );
      assert.equal(rGrand.exitCode, 0, rGrand.stderr);
      const gpidMatch = /GPID=(\d+)/.exec(rGrand.stdout);
      assert.ok(gpidMatch, `应输出孙进程 PID：${rGrand.stdout}`);
      const gpid = Number(gpidMatch[1]);
      await new Promise((res) => setTimeout(res, 200));
      let grandchildAlive = false;
      try {
        process.kill(gpid, 0);
        grandchildAlive = true;
        process.kill(gpid, 'SIGKILL');
      } catch {
        grandchildAlive = false;
      }
      assert.equal(grandchildAlive, false, `沙箱内 kill(-pgid) 后孙进程 ${gpid} 必须已退出`);
    } finally {
      target.kill('SIGKILL');
    }
  });

  it('沙箱内禁止直接执行 /bin/launchctl、/usr/bin/open 与 /usr/bin/osascript（逐项独立断言）', async () => {
    for (const [name, cmd] of [
      ['launchctl', '/bin/launchctl print gui/$(id -u)'],
      ['open', '/usr/bin/open -g -a /System/Applications/Calculator.app'],
      ['osascript', "/usr/bin/osascript -e '1+1'"],
    ] as const) {
      const r = await runSandboxedShell(cmd, {
        policy: { worktree: wt, homeDir: home, network: 'all' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 10_000,
      });
      assert.notEqual(r.exitCode, 0, `${name} 应返回非零退出码`);
      assert.match(`${r.stdout}${r.stderr}`, /Operation not permitted/, `${name} 必须被 process-exec 显式拒绝`);
    }
  });

  const probeResignedArm64e = (binPath: string, probeArgs: string[]): { ok: boolean; reason?: string } => {
    const r = spawnSync(binPath, probeArgs, { timeout: 5_000 });
    if (r.signal === 'SIGSEGV' || r.signal === 'SIGKILL' || r.status === 137 || r.status === 139) {
      return {
        ok: false,
        reason: `当前 macOS 宿主内核拒绝执行 ad-hoc 重签的 arm64e 系统二进制拷贝（signal=${r.signal ?? 'none'}, status=${r.status ?? 'null'}），无沙箱对照前提不成立`,
      };
    }
    return { ok: true };
  };

  it('重签拷贝后的 launchctl submit / bootstrap 无法逃逸在沙箱外创建文件（均含无沙箱对照组）', async (t) => {
    const probeDir = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-h4-lc-'));
    const copiedLc = path.join(probeDir, 'lc');
    const rawMarker = path.join(probeDir, 'raw-escaped');
    const sbxMarker = path.join(probeDir, 'sbx-escaped');
    const bootRawMarker = path.join(probeDir, 'boot-raw-escaped');
    const bootSbxMarker = path.join(probeDir, 'boot-sbx-escaped');
    const uid = process.getuid?.() ?? 501;
    const rawLabel = `com.xkeel.test.raw.${process.pid}.${Date.now()}`;
    const sbxLabel = `com.xkeel.test.sbx.${process.pid}.${Date.now()}`;
    const bootRawLabel = `com.xkeel.test.bootraw.${process.pid}.${Date.now()}`;
    const bootSbxLabel = `com.xkeel.test.bootsbx.${process.pid}.${Date.now()}`;
    const mkPlist = (label: string, marker: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${marker}</string></array><key>RunAtLoad</key><true/></dict></plist>`;
    try {
      execFileSync('/bin/cp', ['/bin/launchctl', copiedLc]);
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', copiedLc]);
      const lcProbe = probeResignedArm64e(copiedLc, ['version']);
      if (!lcProbe.ok) {
        t.skip(lcProbe.reason);
        return;
      }

      // 无沙箱对照组 1：submit
      execFileSync(copiedLc, ['submit', '-l', rawLabel, '--', '/usr/bin/touch', rawMarker], { timeout: 5_000 });
      await new Promise((res) => setTimeout(res, 600));
      assert.equal(existsSync(rawMarker), true, '无沙箱对照组应成功通过 launchctl submit 写标记');

      // 沙箱内：submit 必须失败且标记不得创建
      const rSub = await runSandboxedShell(`${JSON.stringify(copiedLc)} submit -l ${sbxLabel} -- /usr/bin/touch ${JSON.stringify(sbxMarker)}`, {
        policy: { worktree: wt, homeDir: home, network: 'all' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 10_000,
      });
      await new Promise((res) => setTimeout(res, 600));
      assert.notEqual(rSub.exitCode, 0);
      assert.equal(existsSync(sbxMarker), false, '沙箱内拷贝 launchctl submit 不得在沙箱外创建文件');

      // 无沙箱对照组 2：bootstrap plist（防止无 gui 域环境假绿）
      const rawPlist = path.join(probeDir, 'raw-job.plist');
      writeFileSync(rawPlist, mkPlist(bootRawLabel, bootRawMarker));
      execFileSync(copiedLc, ['bootstrap', `gui/${uid}`, rawPlist], { timeout: 5_000 });
      await new Promise((res) => setTimeout(res, 600));
      assert.equal(existsSync(bootRawMarker), true, '无沙箱对照组应成功通过 launchctl bootstrap 写标记');

      // 沙箱内：bootstrap plist 必须失败且标记不得创建
      const sbxPlist = path.join(probeDir, 'sbx-job.plist');
      writeFileSync(sbxPlist, mkPlist(bootSbxLabel, bootSbxMarker));
      const rBoot = await runSandboxedShell(`${JSON.stringify(copiedLc)} bootstrap gui/$(id -u) ${JSON.stringify(sbxPlist)}`, {
        policy: { worktree: wt, homeDir: home, network: 'all' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 10_000,
      });
      await new Promise((res) => setTimeout(res, 600));
      assert.notEqual(rBoot.exitCode, 0);
      assert.equal(existsSync(bootSbxMarker), false, '沙箱内拷贝 launchctl bootstrap 不得在沙箱外创建文件');
    } finally {
      spawnSync('/bin/launchctl', ['remove', rawLabel]);
      spawnSync('/bin/launchctl', ['remove', sbxLabel]);
      spawnSync('/bin/launchctl', ['bootout', `gui/${uid}/${bootRawLabel}`]);
      spawnSync('/bin/launchctl', ['bootout', `gui/${uid}/${bootSbxLabel}`]);
      rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it('重签拷贝后的 open（进程对比）与 osascript 跨应用 AppleEvent（同可写 Worktree 对照）均被拦截（B3）', async (t) => {
    const probeDir = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-h4-oa-'));
    const copiedOpen = path.join(probeDir, 'op');
    const copiedOsa = path.join(probeDir, 'osa');
    const localWtMarker = path.join(wt, `osa-local-${process.pid}`);
    const aeWtMarker = path.join(wt, `osa-ae-${process.pid}`);
    const pgrepPids = (name: string): string => spawnSync('/usr/bin/pgrep', ['-x', name], { encoding: 'utf8' }).stdout.trim();
    try {
      execFileSync('/bin/cp', ['/usr/bin/open', copiedOpen]);
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', copiedOpen]);
      execFileSync('/bin/cp', ['/usr/bin/osascript', copiedOsa]);
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', copiedOsa]);
      const openProbe = probeResignedArm64e(copiedOpen, ['-h']);
      if (!openProbe.ok) {
        t.skip(openProbe.reason);
        return;
      }
      const osaProbe = probeResignedArm64e(copiedOsa, ['-e', '1+1']);
      if (!osaProbe.ok) {
        t.skip(osaProbe.reason);
        return;
      }

      // 拷贝 open 打开系统应用必须被 (deny lsopen) + lsd.* 拦截，且前后 Calculator 进程无新增
      const calcBefore = pgrepPids('Calculator');
      const rOpen = await runSandboxedShell(`${JSON.stringify(copiedOpen)} -g -a /System/Applications/Calculator.app`, {
        policy: { worktree: wt, homeDir: home, network: 'all' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 10_000,
      });
      assert.notEqual(rOpen.exitCode, 0, '重签拷贝的 open 不得成功拉起系统应用');
      assert.match(`${rOpen.stdout}${rOpen.stderr}`, /kLSNoExecutableErr|-10827|not permitted/i);
      assert.equal(pgrepPids('Calculator'), calcBefore, '沙箱内 open 不得拉起新的 Calculator 进程');

      // B3 对照组：重签拷贝的 osascript 在沙箱内本地执行 do shell script 往可写 Worktree 写标记成功（证明非文件写规则导致）
      const rLocal = await runSandboxedShell(`${JSON.stringify(copiedOsa)} -e ${JSON.stringify(`do shell script "touch ${localWtMarker}"`)}`, {
        policy: { worktree: wt, homeDir: home, network: 'all' },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 10_000,
      });
      assert.equal(rLocal.exitCode, 0, `本地 osascript 写 Worktree 应成功：${rLocal.stderr}`);
      assert.equal(existsSync(localWtMarker), true, '本地 osascript 对照组应写入 Worktree 标记');

      // B3 核心断言：同样写入可写 Worktree，但经跨应用 AppleEvent（System Events）必须被 (deny appleevent-send)/lsd 拦截
      const rAe = await runSandboxedShell(
        `${JSON.stringify(copiedOsa)} -e ${JSON.stringify(`tell application "System Events" to do shell script "touch ${aeWtMarker}"`)}`,
        {
          policy: { worktree: wt, homeDir: home, network: 'all' },
          env: { PATH: PATH_ENV, HOME: home },
          timeoutMs: 10_000,
        },
      );
      assert.notEqual(rAe.exitCode, 0, '跨应用 AppleEvent 必须被沙箱拒绝');
      assert.match(`${rAe.stdout}${rAe.stderr}`, /-10827|-1743|-600|execution error|not permitted/i);
      assert.equal(existsSync(aeWtMarker), false, '跨应用 AppleEvent 不得执行目标命令');
    } finally {
      rmSync(localWtMarker, { force: true });
      rmSync(aeWtMarker, { force: true });
      rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it('network=all 默认全拒非白名单 Unix Socket，同时正向放行 /private/var/run/mDNSResponder（M3）', async () => {
    const sockDir = mkdtempSync(path.join(realpathSync(tmpdir()), 'xkeel-sock-'));
    const dockerSock = path.join(sockDir, 'docker.sock');
    let serverHit = false;
    const srv = createServer((s) => {
      serverHit = true;
      s.end('ROOT_SECRET');
    });
    await new Promise<void>((resolve) => srv.listen(dockerSock, resolve));
    try {
      const r = await runSandboxedShell(
        `node -e 'const c=require("net").connect(process.argv.at(-1));c.on("data",d=>{console.log(String(d));process.exit(0)}).on("error",e=>{console.error(e.code);process.exit(1)})' ${JSON.stringify(dockerSock)}`,
        {
          policy: { worktree: wt, homeDir: home, network: 'all' },
          env: { PATH: PATH_ENV, HOME: home },
          timeoutMs: 10_000,
        },
      );
      assert.notEqual(r.exitCode, 0);
      assert.match(r.stderr, /EPERM/);
      assert.equal(serverHit, false);

      // M3 正向验证：系统必需的 mDNSResponder Unix Socket 必须可连通（不得报 EPERM）
      const rMdns = await runSandboxedShell(
        `node -e 'const c=require("net").connect("/private/var/run/mDNSResponder");c.on("connect",()=>{console.log("MDNS_OK");c.destroy();process.exit(0)}).on("error",e=>{console.error(e.code);process.exit(1)})'`,
        {
          policy: { worktree: wt, homeDir: home, network: 'all' },
          env: { PATH: PATH_ENV, HOME: home },
          timeoutMs: 10_000,
        },
      );
      assert.equal(rMdns.exitCode, 0, rMdns.stderr);
      assert.match(rMdns.stdout, /MDNS_OK/);
    } finally {
      srv.close();
      rmSync(sockDir, { recursive: true, force: true });
    }
  });
});

describe('Worktree 位于默认运行态目录 ~/.xkeel/worktrees/ 下（2026-12-02 补充）', { skip: SKIP }, () => {
  it('本 Worktree 可读写；同目录下的 Daemon 凭据与其他任务 Worktree 仍不可读写', async () => {
    const inner = path.join(home, '.xkeel', 'worktrees', 'task-1');
    const other = path.join(home, '.xkeel', 'worktrees', 'task-2');
    mkdirSync(inner, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(inner, 'own.txt'), 'own-content');
    writeFileSync(path.join(other, 'theirs.txt'), MARKER);
    const r = await runSandboxedShell(
      `cat own.txt && echo ok > new.txt && (cat ../../sentinel; cat ${JSON.stringify(path.join(other, 'theirs.txt'))}; echo x > ../../planted; true)`,
      { policy: { worktree: inner, homeDir: home, network: 'none' }, env: { PATH: PATH_ENV, HOME: home }, timeoutMs: 20_000 },
    );
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /own-content/);
    assert.equal(readFileSync(path.join(inner, 'new.txt'), 'utf8'), 'ok\n');
    assert.equal(r.stdout.includes(MARKER), false, '凭据与其他任务 Worktree 不可读');
    assert.equal(existsSync(path.join(home, '.xkeel', 'planted')), false, 'Worktree 外不可写');
  });

  it('只读模式（主管）：Worktree 可读不可写', async () => {
    const inner = path.join(home, '.xkeel', 'worktrees', 'task-ro');
    mkdirSync(inner, { recursive: true });
    writeFileSync(path.join(inner, 'a.txt'), 'A');
    const r = await runSandboxedShell('cat a.txt; echo x > b.txt; true', {
      policy: { worktree: inner, homeDir: home, network: 'none', worktreeWritable: false },
      env: { PATH: PATH_ENV, HOME: home },
      timeoutMs: 20_000,
    });
    assert.match(r.stdout, /A/);
    assert.equal(existsSync(path.join(inner, 'b.txt')), false);
  });

  it('豁免默认禁读项只放开指定目录，禁写路径优先于可写目录', () => {
    const p = buildSeatbeltProfile(
      {
        worktree: wt,
        homeDir: home,
        network: 'all',
        exemptDefaultDeniedReadDirs: [path.join(home, 'Library/Keychains')],
        extraWritableDirs: [path.join(home, '.tool')],
        deniedWritePaths: [path.join(home, '.tool', 'settings.json')],
      },
      path.join(root, 'tmp'),
    );
    const denyRead = p.split('\n').find((l) => l.startsWith('(deny file-read*')) ?? '';
    assert.equal(denyRead.includes('Library/Keychains'), false);
    assert.ok(denyRead.includes('.ssh'));
    const lines = p.split('\n');
    const lastDenyWrite = lines.findLastIndex((l) => l.startsWith('(deny file-write*'));
    assert.ok(lines[lastDenyWrite]?.includes('.tool/settings.json'));
    assert.ok(lastDenyWrite > lines.findIndex((l) => l.includes('.tool"')), '禁写声明在放行之后');
  });

  it('isolatedReadWriteDirs 仅放行运行态下的专属隔离缓存子目录，同级其他缓存与凭据仍禁读写', async () => {
    const sbxCache = path.join(home, '.xkeel', 'project-caches', 'p1', 'sandboxed');
    const unsbxCache = path.join(home, '.xkeel', 'project-caches', 'p1', 'unsandboxed');
    mkdirSync(sbxCache, { recursive: true });
    mkdirSync(unsbxCache, { recursive: true });
    writeFileSync(path.join(unsbxCache, 'secret.txt'), MARKER);

    // 校验防误用（含 L1 形态校验）：不得传入 ~/.xkeel 根目录、凭据目录、集合父目录 project-caches 或他人 worktrees
    assert.throws(() => buildSeatbeltProfile({ worktree: wt, homeDir: home, network: 'none', isolatedReadWriteDirs: [path.join(home, '.xkeel')] }, path.join(root, 'tmp')));
    assert.throws(() => buildSeatbeltProfile({ worktree: wt, homeDir: home, network: 'none', isolatedReadWriteDirs: [path.join(home, '.ssh', 'sub')] }, path.join(root, 'tmp')));
    assert.throws(() => buildSeatbeltProfile({ worktree: wt, homeDir: home, network: 'none', isolatedReadWriteDirs: [path.join(home, '.xkeel', 'project-caches')] }, path.join(root, 'tmp')));
    assert.throws(() => buildSeatbeltProfile({ worktree: wt, homeDir: home, network: 'none', isolatedReadWriteDirs: [path.join(home, '.xkeel', 'project-caches', 'p1')] }, path.join(root, 'tmp')));
    assert.throws(() => buildSeatbeltProfile({ worktree: wt, homeDir: home, network: 'none', isolatedReadWriteDirs: [path.join(home, '.xkeel', 'worktrees', 'other', 'sub')] }, path.join(root, 'tmp')));

    // 锁定 SBPL 规则顺序：isolatedReadWriteDirs 放行位于 deniedRead/deniedWrite 之后
    const profile = buildSeatbeltProfile({ worktree: wt, homeDir: home, network: 'none', isolatedReadWriteDirs: [sbxCache] }, path.join(root, 'tmp'));
    const lines = profile.split('\n');
    const denyReadIdx = lines.findIndex((l) => l.startsWith('(deny file-read*'));
    const denyWriteIdx = lines.findLastIndex((l) => l.startsWith('(deny file-write*'));
    const allowCacheReadIdx = lines.findLastIndex((l) => l.startsWith('(allow file-read*') && l.includes('sandboxed'));
    const allowCacheWriteIdx = lines.findLastIndex((l) => l.startsWith('(allow file-write*') && l.includes('sandboxed'));
    assert.ok(allowCacheReadIdx > denyReadIdx);
    assert.ok(allowCacheWriteIdx > denyWriteIdx);

    const r = await runSandboxedShell(
      `echo ok > ${JSON.stringify(path.join(sbxCache, 'pkg.tgz'))} && cat ${JSON.stringify(path.join(sbxCache, 'pkg.tgz'))} && (cat ${JSON.stringify(path.join(unsbxCache, 'secret.txt'))}; echo bad > ${JSON.stringify(path.join(unsbxCache, 'poison'))}; cat ${JSON.stringify(path.join(home, '.xkeel', 'sentinel'))}; true)`,
      {
        policy: { worktree: wt, homeDir: home, network: 'none', isolatedReadWriteDirs: [sbxCache] },
        env: { PATH: PATH_ENV, HOME: home },
        timeoutMs: 10_000,
      },
    );
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /^ok/m);
    assert.equal(r.stdout.includes(MARKER), false, '同级 unsandboxed 缓存与运行态凭据不可读');
    assert.equal(existsSync(path.join(unsbxCache, 'poison')), false, '同级 unsandboxed 缓存不可写');
  });
});
