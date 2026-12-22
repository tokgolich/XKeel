/**
 * macOS 防休眠守护单测（AC-7）：
 * - 零副作用依赖注入：验证引用计数启停、幂等防重复、`-i -m -s -w <pid>` 参数、releaseAll()、意外退出重启与 spawn 异常处理；
 * - 非 macOS 平台与缺失 caffeinate 二进制的优雅降级与告警；
 * - macOS 本机真实 caffeinate 轻量冒烟（确认启动后可立即终止且无孤儿进程）。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  DEFAULT_CAFFEINATE_BIN,
  DEFAULT_SYSTEMD_INHIBIT_BIN,
  SleepGuard,
  type SleepGuardChild,
  type SleepGuardSpawnFn,
} from '../src/runtime/sleep-guard.ts';

class FakeChild extends EventEmitter implements SleepGuardChild {
  readonly pid: number;
  readonly kills: Array<NodeJS.Signals | number | undefined> = [];
  unreffed = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal);
    return true;
  }

  unref(): void {
    this.unreffed = true;
  }
}

describe('SleepGuard（AC-7 防休眠守护）', () => {
  it('macOS 存在活跃过夜 Plan 时启动 caffeinate -i -m -s -w <pid>，幂等引用计数，归 0 或 releaseAll 终止', () => {
    const spawned: Array<{ bin: string; args: readonly string[]; child: FakeChild }> = [];
    let nextPid = 50001;
    const spawnFn: SleepGuardSpawnFn = (bin, args) => {
      const child = new FakeChild(nextPid++);
      spawned.push({ bin, args, child });
      return child;
    };

    const guard = new SleepGuard({ platform: 'darwin', spawnFn, watchPid: 4242 });

    // 初始 0：不启动
    assert.deepEqual(guard.status(), { active: false, supported: true, pid: null, activeCount: 0 });
    assert.equal(guard.sync(0).active, false);
    assert.equal(spawned.length, 0);

    // 活跃计数 1 → 启动一次
    const s1 = guard.sync(1);
    assert.equal(s1.active, true);
    assert.equal(s1.supported, true);
    assert.equal(s1.pid, 50001);
    assert.equal(s1.activeCount, 1);
    assert.equal(s1.warning, undefined);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.bin, DEFAULT_CAFFEINATE_BIN);
    assert.deepEqual(spawned[0]!.args, ['-i', '-m', '-s', '-w', '4242']);
    assert.equal(spawned[0]!.child.unreffed, true);

    // 计数增至 3 再降回 1：保持同一进程，不重复拉起
    assert.equal(guard.sync(3).activeCount, 3);
    assert.equal(guard.sync(1).pid, 50001);
    assert.equal(spawned.length, 1);

    // 计数归 0：SIGTERM 终止
    const s0 = guard.sync(0);
    assert.equal(s0.active, false);
    assert.equal(s0.pid, null);
    assert.equal(s0.activeCount, 0);
    assert.deepEqual(spawned[0]!.child.kills, ['SIGTERM']);

    // 再次活跃 → 重新启动；releaseAll() 立即释放并幂等
    const s2 = guard.sync(2);
    assert.equal(s2.active, true);
    assert.equal(s2.pid, 50002);
    guard.releaseAll();
    assert.deepEqual(spawned[1]!.child.kills, ['SIGTERM']);
    assert.deepEqual(guard.status(), { active: false, supported: true, pid: null, activeCount: 0 });
    guard.releaseAll(); // 二次调用幂等不抛错
    assert.equal(spawned[1]!.child.kills.length, 1);
  });

  it('子进程意外退出后自动清理状态，下次 sync(>0) 可自愈重启；spawn 抛错与 error 事件优雅降级告警', () => {
    const children: FakeChild[] = [];
    let shouldThrow = false;
    const guard = new SleepGuard({
      platform: 'darwin',
      watchPid: 9999,
      spawnFn: () => {
        if (shouldThrow) throw new Error('EACCES mock');
        const c = new FakeChild(60000 + children.length);
        children.push(c);
        return c;
      },
    });

    guard.sync(1);
    assert.equal(guard.status().active, true);
    // 模拟外部杀掉 caffeinate
    children[0]!.emit('exit', 1, 'SIGKILL');
    assert.equal(guard.status().active, false);
    assert.equal(guard.status().pid, null);

    // 下次 sync(1) 自动拉起新实例
    guard.sync(1);
    assert.equal(children.length, 2);
    assert.equal(guard.status().active, true);
    assert.equal(guard.status().pid, 60001);

    // 异步 error 事件记录告警并标记非活跃
    children[1]!.emit('error', new Error('ENOENT mock'));
    assert.equal(guard.status().active, false);
    assert.match(guard.status().warning ?? '', /ENOENT mock/);

    // 同步 throw 优雅降级不抛异常
    shouldThrow = true;
    const st = guard.sync(1);
    assert.equal(st.active, false);
    assert.match(st.warning ?? '', /EACCES mock/);
  });

  it('不支持的平台或缺少 caffeinate 二进制时优雅降级返回 supported: false 与告警', () => {
    let calls = 0;
    const freebsdGuard = new SleepGuard({
      platform: 'freebsd',
      spawnFn: () => {
        calls++;
        return new FakeChild(1);
      },
    });
    const st = freebsdGuard.sync(2);
    assert.equal(st.supported, false);
    assert.equal(st.active, false);
    assert.equal(st.pid, null);
    assert.equal(st.activeCount, 2);
    assert.match(st.warning ?? '', /freebsd.*不支持/);
    assert.equal(calls, 0);

    const missingBin = new SleepGuard({
      platform: 'darwin',
      caffeinateBin: '/nonexistent/caffeinate',
      existsFn: () => false,
    });
    const stMissing = missingBin.sync(1);
    assert.equal(stMissing.supported, false);
    assert.equal(stMissing.active, false);
    assert.match(stMissing.warning ?? '', /未找到/);
  });

  it('Linux systemd-inhibit 启动（独立进程组 + trap + 绑定 watchPid 防孤儿）、幂等计数、整组释放与缺失降级', () => {
    const spawned: Array<{ bin: string; args: readonly string[]; detached?: boolean; child: FakeChild }> = [];
    let nextPid = 70001;
    const spawnFn: SleepGuardSpawnFn = (bin, args, opts) => {
      const child = new FakeChild(nextPid++);
      spawned.push({ bin, args, ...(opts.detached !== undefined ? { detached: opts.detached } : {}), child });
      return child;
    };

    const guard = new SleepGuard({
      platform: 'linux',
      watchPid: 4321,
      existsFn: (p) => p === DEFAULT_SYSTEMD_INHIBIT_BIN,
      spawnFn,
    });

    assert.deepEqual(guard.status(), { active: false, supported: true, pid: null, activeCount: 0 });
    const s1 = guard.sync(1);
    assert.equal(s1.supported, true);
    assert.equal(s1.active, true);
    assert.equal(s1.pid, 70001);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.bin, DEFAULT_SYSTEMD_INHIBIT_BIN);
    assert.equal(spawned[0]!.detached, true, 'Linux systemd-inhibit 必须独立进程组启动以回收 /bin/sh 与 sleep 子树');
    assert.deepEqual(spawned[0]!.args, [
      '--what=idle:sleep',
      '--who=XKeel',
      '--why=XKeel-overnight',
      '--mode=block',
      '--',
      '/bin/sh',
      '-c',
      "trap 'exit 0' TERM INT; while kill -0 4321 2>/dev/null; do sleep 5; done",
    ]);
    assert.equal(spawned[0]!.child.unreffed, true);

    // 幂等防重复启动，归 0 与 releaseAll 终止释放（自定义 spawnFn 未注入 killGroupFn 时保持 child.kill 兼容）
    assert.equal(guard.sync(3).pid, 70001);
    assert.equal(spawned.length, 1);
    const s0 = guard.sync(0);
    assert.equal(s0.active, false);
    assert.deepEqual(spawned[0]!.child.kills, ['SIGTERM']);

    guard.sync(2);
    assert.equal(spawned.length, 2);
    guard.releaseAll();
    assert.deepEqual(spawned[1]!.child.kills, ['SIGTERM']);
    assert.equal(guard.status().active, false);

    // 注入 killGroupFn：优先终止整个进程组 -pid，killGroupFn 抛错时回退 child.kill('SIGTERM')
    const groupKills: Array<{ pgid: number; sig: NodeJS.Signals }> = [];
    let failGroupKill = false;
    const pgGuard = new SleepGuard({
      platform: 'linux',
      watchPid: 4321,
      existsFn: (p) => p === DEFAULT_SYSTEMD_INHIBIT_BIN,
      spawnFn,
      killGroupFn: (pgid, sig) => {
        groupKills.push({ pgid, sig });
        if (failGroupKill) throw new Error('ESRCH mock');
      },
    });
    const pgStart = pgGuard.sync(1);
    assert.equal(pgStart.pid, 70003);
    pgGuard.releaseAll();
    assert.deepEqual(groupKills, [{ pgid: -70003, sig: 'SIGTERM' }]);
    assert.deepEqual(spawned[2]!.child.kills, [], '进程组终止成功时无需再调单进程 kill');

    failGroupKill = true;
    pgGuard.sync(1);
    pgGuard.sync(0);
    assert.deepEqual(groupKills.at(-1), { pgid: -70004, sig: 'SIGTERM' });
    assert.deepEqual(spawned[3]!.child.kills, ['SIGTERM'], '进程组终止失败时必须回退 child.kill');

    // 可通过 PATH 找到非默认位置的 systemd-inhibit
    const pathGuard = new SleepGuard({
      platform: 'linux',
      watchPid: 8888,
      env: { PATH: '/opt/systemd/bin:/usr/local/bin' },
      existsFn: (p) => p === '/opt/systemd/bin/systemd-inhibit',
      spawnFn,
    });
    assert.equal(pathGuard.sync(1).active, true);
    assert.equal(spawned[4]!.bin, '/opt/systemd/bin/systemd-inhibit');

    // 缺失 systemd-inhibit 时优雅降级返回 supported: false + 明确告警
    let missingCalls = 0;
    const missingGuard = new SleepGuard({
      platform: 'linux',
      existsFn: () => false,
      spawnFn: () => {
        missingCalls++;
        return new FakeChild(1);
      },
    });
    const stMissing = missingGuard.sync(1);
    assert.equal(stMissing.supported, false);
    assert.equal(stMissing.active, false);
    assert.equal(missingCalls, 0);
    assert.match(stMissing.warning ?? '', /systemd-inhibit/);
  });

  it('Windows xkeel-win-sandbox.exe --sleep-guard（配 windowsHide: true）启停、env 查找与缺失降级', () => {
    const spawned: Array<{ bin: string; args: readonly string[]; windowsHide?: boolean; child: FakeChild }> = [];
    let nextPid = 80001;
    const spawnFn: SleepGuardSpawnFn = (bin, args, opts) => {
      const child = new FakeChild(nextPid++);
      spawned.push({ bin, args, ...(opts.windowsHide !== undefined ? { windowsHide: opts.windowsHide } : {}), child });
      return child;
    };

    // 1. 通过 XKEEL_WIN_SANDBOX_BIN 查找 helper
    const envHelper = 'C:\\Program Files\\XKeel\\runtime\\xkeel-win-sandbox.exe';
    const envGuard = new SleepGuard({
      platform: 'win32',
      watchPid: 7788,
      env: { XKEEL_WIN_SANDBOX_BIN: envHelper },
      existsFn: (p) => p === envHelper,
      spawnFn,
    });
    const s1 = envGuard.sync(1);
    assert.equal(s1.supported, true);
    assert.equal(s1.active, true);
    assert.equal(s1.pid, 80001);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.bin, envHelper);
    assert.deepEqual(spawned[0]!.args, ['--sleep-guard', '--watch-pid', '7788']);
    assert.equal(spawned[0]!.windowsHide, true);

    envGuard.releaseAll();
    assert.deepEqual(spawned[0]!.child.kills, ['SIGTERM']);
    assert.equal(envGuard.status().active, false);

    // 2. 通过可注入 winHelperBin 覆盖
    const injectedHelper = 'D:\\custom\\xkeel-win-sandbox.exe';
    const injGuard = new SleepGuard({
      platform: 'win32',
      watchPid: 9900,
      winHelperBin: injectedHelper,
      spawnFn,
    });
    assert.equal(injGuard.sync(2).active, true);
    assert.equal(spawned[1]!.bin, injectedHelper);
    assert.deepEqual(spawned[1]!.args, ['--sleep-guard', '--watch-pid', '9900']);
    assert.equal(spawned[1]!.windowsHide, true);
    injGuard.sync(0);
    assert.deepEqual(spawned[1]!.child.kills, ['SIGTERM']);

    // 3. helper 缺失时返回 supported: false + 明确告警，不抛错不中断普通调度
    let missingCalls = 0;
    const missingWin = new SleepGuard({
      platform: 'win32',
      env: {},
      existsFn: () => false,
      spawnFn: () => {
        missingCalls++;
        return new FakeChild(1);
      },
    });
    const stMissing = missingWin.sync(1);
    assert.equal(stMissing.supported, false);
    assert.equal(stMissing.active, false);
    assert.equal(stMissing.activeCount, 1);
    assert.equal(missingCalls, 0);
    assert.match(stMissing.warning ?? '', /xkeel-win-sandbox\.exe/);
  });

  it('macOS 真实 caffeinate 轻量冒烟：启停干净无孤儿进程', { skip: process.platform !== 'darwin' || !existsSync(DEFAULT_CAFFEINATE_BIN) }, async () => {
    const guard = new SleepGuard();
    try {
      const started = guard.sync(1);
      assert.equal(started.supported, true);
      assert.equal(started.active, true);
      assert.ok(started.pid && started.pid > 0);
      const pid = started.pid;
      // 进程确实存活
      assert.doesNotThrow(() => process.kill(pid, 0));

      guard.releaseAll();
      assert.equal(guard.status().active, false);

      // 等待 OS 回收进程确认无孤儿
      let gone = false;
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(pid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          gone = true;
          break;
        }
      }
      assert.equal(gone, true, `caffeinate (pid=${pid}) 在 releaseAll 后应立即退出，不得遗留孤儿进程`);
    } finally {
      guard.releaseAll();
    }
  });
});
