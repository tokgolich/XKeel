/**
 * M1 过夜调度核心全链路测试（AC-7 / AC-8.1 / AC-8.2 / AC-9 / AC-10）。
 * 覆盖：两阶段睡前就绪检查（临时 Worktree + 固定 guarded 沙箱探活）、单分支隔离与审批槽位上限、
 * 全链路限流冷却与双计数器分离、账单致命错不重试、pendingNote 保留、12h 过夜截止、
 * 进程身份校验防 PID 复用误杀、VERIFYING 崩溃只重验、全终态/全失败收口、单计划隔离、
 * 会话冷启动降级、以及 SleepGuard 随过夜 Plan 生命周期自动启停。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  RiskPolicyEngine,
  StubAdapter,
  type AgentEvent,
  type AgentRuntimeAdapter,
  type ProbeResult,
  type StubScript,
  type StubStep,
  type TaskResult,
  type TurnHandle,
  type TurnSpec,
} from '@xkeel/core';

import { ConfigStore } from '../src/config/company-config.ts';
import { Store } from '../src/db/store.ts';
import { Workflow } from '../src/domain/workflow.ts';
import { EventBus } from '../src/events/bus.ts';
import {
  clampRateLimitDelayMs,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  DEFAULT_RATE_LIMIT_JITTER_MAX_MS,
  DEFAULT_RATE_LIMIT_JITTER_MIN_MS,
  defaultProcessControl,
  isBillingFatalTurnError,
  MAX_RETRY_AFTER_MS,
  MIN_RETRY_AFTER_MS,
  Orchestrator,
  parsePsLstartCommand,
  parsePsLstartMs,
  type OrchestratorDeps,
  type OrchestratorLimits,
  type ProcessControl,
  type ProcessGroupMember,
  type ProcessIdentity,
} from '../src/runtime/orchestrator.ts';
import {
  parsePmsetBattOutput,
  parseWindowsPowerStatusOutput,
  readLinuxPowerStatus,
  readPowerStatus,
  readWindowsPowerStatus,
  runReadinessCheck,
  type ReadinessPowerStatus,
} from '../src/runtime/readiness.ts';
import { SleepGuard, type SleepGuardChild } from '../src/runtime/sleep-guard.ts';
import { createUnsandboxedGrant } from '../src/runtime/trust-grants.ts';
import { git, makeRepo } from './helpers.ts';

const roots: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

after(async () => {
  for (const fn of closers.reverse()) {
    try {
      await fn();
    } catch {
      // 忽略清理异常
    }
  }
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const okResult = (summary = '已完成'): TaskResult => ({
  status: 'completed',
  summary,
  changed_files: [],
  verification_notes: '',
  open_questions: [],
});

const doneStep = (summary = '已完成'): StubStep => ({
  emit: { type: 'completed', result: okResult(summary), finalText: summary },
});

const sessionStep = (sessionId: string): StubStep => ({
  emit: { type: 'session_started', sessionId },
});

const askStep = (approvalId: string, toolName: string, input: Record<string, unknown>): StubStep => ({
  emit: { type: 'approval_required', request: { approvalId, toolName, input } },
});

function writeCommitStep(files: Record<string, string>, check?: (spec: TurnSpec) => void): StubStep {
  return {
    run: async (spec) => {
      check?.(spec);
      for (const [f, c] of Object.entries(files)) {
        const abs = path.join(spec.cwd, f);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, c);
      }
      git(spec.cwd, 'add', '-A');
      git(spec.cwd, 'commit', '-q', '-m', `update ${Object.keys(files).join(',')}`);
    },
  };
}

async function waitFor(label: string, pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
}

function createMockSleepGuard() {
  const spawns: Array<{ cmd: string; args: readonly string[]; pid: number; kills: string[] }> = [];
  let nextPid = 81_000;
  const guard = new SleepGuard({
    platform: 'darwin',
    caffeinateBin: '/usr/bin/caffeinate',
    watchPid: 12_345,
    existsFn: () => true,
    spawnFn: (cmd, args) => {
      const pid = nextPid++;
      const kills: string[] = [];
      const ee = new EventEmitter() as EventEmitter & SleepGuardChild;
      Object.defineProperty(ee, 'pid', { value: pid, enumerable: true });
      ee.unref = () => undefined;
      ee.kill = (sig?: NodeJS.Signals | number) => {
        kills.push(String(sig ?? 'SIGTERM'));
        ee.emit('exit', 0, sig ?? 'SIGTERM');
        return true;
      };
      spawns.push({ cmd, args, pid, kills });
      return ee;
    },
  });
  return { guard, spawns };
}

interface HarnessOpts {
  readonly root?: string;
  readonly repo?: string;
  readonly verifyCmd?: string;
  readonly executionMode?: 'guarded' | 'auto_in_sandbox';
  readonly globalConcurrency?: number;
  readonly perAdapterDefault?: number;
  readonly employees?: Array<{ id: string; adapter: string }>;
  readonly devScripts?: readonly StubScript[];
  readonly mgrScripts?: readonly StubScript[];
  readonly adapters?: Map<string, AgentRuntimeAdapter>;
  readonly limits?: Partial<OrchestratorLimits>;
  readonly rateLimitBackoffMs?: readonly number[];
  readonly now?: () => number;
  readonly random?: () => number;
  readonly processControl?: ProcessControl;
  readonly sleepGuard?: SleepGuard;
  readonly readPowerStatus?: () => Promise<ReadinessPowerStatus>;
  readonly osSandboxAvailable?: () => boolean;
  readonly machineIdHash?: string;
  readonly reuseDb?: boolean;
}

function createHarness(opts: HarnessOpts = {}) {
  const root = opts.root ?? mkdtempSync(path.join(tmpdir(), 'xkeel-overnight-'));
  if (!opts.root) roots.push(root);
  const repo = opts.repo ?? makeRepo(path.join(root, 'repo'));
  const companyDir = path.join(root, 'company');
  const dataDir = path.join(root, 'data');
  const homeDir = path.join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const cfg = path.join(companyDir, '.xkeel');
  mkdirSync(path.join(cfg, 'projects'), { recursive: true });
  mkdirSync(path.join(cfg, 'employees'), { recursive: true });
  writeFileSync(
    path.join(cfg, 'company.yaml'),
    `name: 过夜测试公司\nconcurrency:\n  global: ${opts.globalConcurrency ?? 4}\n  perAdapterDefault: ${opts.perAdapterDefault ?? 2}\n`,
  );
  const verifyLine = opts.verifyCmd ? `verify_cmd: ${JSON.stringify(opts.verifyCmd)}\n` : '';
  const modeLine = opts.executionMode ? `executionMode: ${opts.executionMode}\n` : '';
  writeFileSync(
    path.join(cfg, 'projects', 'demo.yaml'),
    `id: demo\nname: 演示项目\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: mgr\n${verifyLine}${modeLine}`,
  );
  writeFileSync(path.join(cfg, 'employees', 'mgr.yaml'), 'id: mgr\nname: 主管\nrole: manager\nadapter: stub-mgr\n');
  for (const e of opts.employees ?? [{ id: 'dev', adapter: 'stub-dev' }]) {
    writeFileSync(path.join(cfg, 'employees', `${e.id}.yaml`), `id: ${e.id}\nname: 员工 ${e.id}\nrole: developer\nadapter: ${e.adapter}\n`);
  }

  const bus = new EventBus();
  const store = new Store(path.join(dataDir, 'daemon.sqlite'), bus);
  const workflow = new Workflow(store);
  const config = new ConfigStore(companyDir, { dataDir });
  const dev = new StubAdapter(opts.devScripts ?? []);
  const mgr = new StubAdapter(opts.mgrScripts ?? []);
  const adapters =
    opts.adapters ??
    new Map<string, AgentRuntimeAdapter>([
      ['stub-dev', dev],
      ['stub-mgr', mgr],
    ]);
  const mockGuard = createMockSleepGuard();
  const sleepGuard = opts.sleepGuard ?? mockGuard.guard;
  const machineIdHash = opts.machineIdHash ?? 'b'.repeat(64);
  const deps: OrchestratorDeps = {
    store,
    workflow,
    config,
    adapters,
    dataDir,
    homeDir,
    mcpUrl: () => 'http://127.0.0.1:1/mcp',
    risk: new RiskPolicyEngine(),
    sleepGuard,
    machineIdHash,
    limits: {
      managerDebounceMs: 10,
      crashResumeDelayMs: 25,
      rateLimitJitterMinMs: 0,
      rateLimitJitterMaxMs: 0,
      minRetryAfterMs: 20,
      ...opts.limits,
    },
    ...(opts.rateLimitBackoffMs ? { rateLimitBackoffMs: opts.rateLimitBackoffMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.random ? { random: opts.random } : {}),
    ...(opts.processControl ? { processControl: opts.processControl } : {}),
    ...(opts.readPowerStatus ? { readPowerStatus: opts.readPowerStatus } : {}),
    ...(opts.osSandboxAvailable ? { osSandboxAvailable: opts.osSandboxAvailable } : {}),
  };
  const orchestrator = new Orchestrator(deps);
  const closer = async () => {
    await orchestrator.close();
    store.close();
  };
  closers.push(closer);

  return {
    root,
    repo,
    companyDir,
    dataDir,
    homeDir,
    bus,
    store,
    workflow,
    config,
    dev,
    mgr,
    adapters,
    orchestrator,
    sleepGuard,
    sleepSpawns: mockGuard.spawns,
    machineIdHash,
    closeNow: async () => {
      const idx = closers.indexOf(closer);
      if (idx >= 0) closers.splice(idx, 1);
      await closer();
    },
  };
}

describe('AC-8.1 两阶段睡前就绪检查（pre_dispatch / pre_execute）', () => {
  it('parsePmsetBattOutput 与 pre_dispatch：电源/防休眠告警、离线与未登录 blocker、冷却 warning、无沙箱租期不足 blocker', async () => {
    assert.deepEqual(
      parsePmsetBattOutput("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t42%; discharging; 2:10 remaining"),
      {
        source: 'battery',
        batteryPercent: 42,
        raw: "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t42%; discharging; 2:10 remaining",
      },
    );
    assert.equal(parsePmsetBattOutput("Now drawing from 'AC Power'\n -InternalBattery-0\t100%; charged").source, 'ac');

    const baseNow = Date.parse('2026-12-16T22:00:00.000Z');
    const h = createHarness({
      now: () => baseNow,
      sleepGuard: new SleepGuard({ platform: 'linux', existsFn: () => false }),
      readPowerStatus: async () => ({ source: 'battery', batteryPercent: 35 }),
    });
    // 给项目签发一个只剩 4 小时就过期的无沙箱授权（不足以覆盖 12h 过夜截止）
    const grant = await createUnsandboxedGrant('demo', h.repo, {
      now: new Date(baseNow - 29 * 86_400_000 - 20 * 3600_000),
      leaseDays: 30,
      machineIdHash: h.machineIdHash,
    });
    h.store.upsertProjectTrustGrant({ ...grant, lastUsedAt: new Date(baseNow).toISOString() });

    const plan = await h.orchestrator.createPlan({
      projectId: 'demo',
      title: '过夜就绪检查计划',
      goal: 'g',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 12 * 3600_000 },
    });

    // 通过底层 runReadinessCheck 直接验证未登录/冷却/租期不足组合
    const report = await runReadinessCheck({
      stage: 'pre_dispatch',
      plan,
      project: h.config.snapshot.projects.get('demo')!,
      sleepGuardStatus: h.orchestrator.getSleepGuardStatus(),
      adapters: [
        { adapter: 'claude', online: false, detail: '已熔断' },
        { adapter: 'codex', online: true, loggedIn: false },
        { adapter: 'agy', online: true, loggedIn: true, cooldownUntilMs: baseNow + 300_000 },
      ],
      trustGrant: h.store.getProjectTrustGrant('demo'),
      now: new Date(baseNow),
      machineIdHash: h.machineIdHash,
      platform: 'linux',
      readPowerStatus: async () => ({ source: 'battery', batteryPercent: 35 }),
    });

    assert.equal(report.ok, false);
    assert.equal(report.stage, 'pre_dispatch');
    const blockerCodes = report.blockers.map((b) => b.code);
    const warningCodes = report.warnings.map((w) => w.code);
    assert.ok(blockerCodes.includes('adapter_offline'), '离线适配器应报 blocker');
    assert.ok(blockerCodes.includes('adapter_not_logged_in'), '未登录适配器应报 blocker');
    assert.ok(blockerCodes.includes('unsandboxed_lease_insufficient'), '无沙箱租期不足以覆盖 12h 截止应报 blocker');
    assert.ok(warningCodes.includes('power_on_battery'), '电池供电应报 warning');
    assert.ok(warningCodes.includes('sleep_guard_unsupported'), '非 macOS 防休眠不可用应报 warning');
    assert.ok(warningCodes.includes('adapter_cooling_down'), '适配器冷却中应报 warning');

    // 通过 orchestrator.runPlanReadiness 端到端验证：也检出无沙箱租期不足
    const orchReport = await h.orchestrator.runPlanReadiness(plan.id, { stage: 'pre_dispatch' });
    assert.equal(orchReport.ok, false);
    assert.ok(orchReport.blockers.some((b) => b.code === 'unsandboxed_lease_insufficient'));
  });

  it('pre_execute：即使项目启用无沙箱，基线 verify_cmd 探活仍强制临时 Worktree + 固定 guarded 沙箱，不碰主仓且自动清理', async () => {
    const h = createHarness({
      // verify_cmd 在当前工作目录写入标记文件并成功退出：验证不污染主仓且临时 Worktree 被清理
      verifyCmd:
        process.platform === 'win32'
          ? `echo probe-temp > .probe-artifact && node -e "process.exit(require('node:fs').existsSync('README.md')?0:1)"`
          : 'echo probe-temp > .probe-artifact && test -f README.md',
    });
    const grant = await createUnsandboxedGrant('demo', h.repo, { machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);

    // 1) 未进入 EXECUTING 时报 plan_not_executing blocker
    const createdPlan = await h.orchestrator.createPlan({
      projectId: 'demo',
      title: '未开工计划',
      goal: 'g',
      inputTrust: 'trusted_local',
    });
    const notExec = await h.orchestrator.runPlanReadiness(createdPlan.id, { stage: 'pre_execute', skipVerifyProbe: true });
    assert.equal(notExec.ok, false);
    assert.ok(notExec.blockers.some((b) => b.code === 'plan_not_executing'));
    assert.ok(notExec.warnings.some((w) => w.code === 'verify_probe_skipped'));

    // 2) 进入 EXECUTING 后跑真实基线探活（临时 Worktree + guarded 沙箱）
    const { plan } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '探活隔离测试',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });
    // 让任务先完成不干扰检查
    h.dev.enqueue({ steps: [doneStep()] });
    const execReport = await h.orchestrator.runPlanReadiness(plan.id, { stage: 'pre_execute' });
    assert.equal(execReport.ok, true, JSON.stringify(execReport));
    assert.equal((execReport.checks.verifyProbe as { sandboxMode?: string }).sandboxMode, 'guarded');
    assert.equal((execReport.checks.verifyProbe as { ok?: boolean }).ok, true);
    assert.equal(existsSync(path.join(h.repo, '.probe-artifact')), false, '基线探活绝不可污染主工作区');
    const wtList = git(h.repo, 'worktree', 'list', '--porcelain');
    assert.doesNotMatch(wtList, /xkeel-verify-probe-/, '探活结束后临时 Worktree 必须被彻底清理');

    // 3) 若 verify_cmd 企图读取主仓外部敏感目录（.xkeel）在 macOS guarded 沙箱下必须被拦截，绝不继承无沙箱档
    if (process.platform === 'darwin') {
      const secretCheck = await runReadinessCheck({
        stage: 'pre_execute',
        plan,
        project: {
          ...h.config.snapshot.projects.get('demo')!,
          verify_cmd: `cat ${JSON.stringify(path.join(h.companyDir, '.xkeel', 'company.yaml'))}`,
        },
        trustGrant: h.store.getProjectTrustGrant('demo'),
        companyDir: h.companyDir,
        homeDir: h.homeDir,
      });
      assert.equal(secretCheck.ok, false, 'guarded 沙箱探活必须拦截读取 .xkeel，绝不继承项目无沙箱档');
      assert.ok(secretCheck.blockers.some((b) => b.code === 'baseline_verify_failed'));
    }

    // 4) 待决审批汇总告警
    const withPending = await runReadinessCheck({
      stage: 'pre_execute',
      plan,
      project: h.config.snapshot.projects.get('demo')!,
      skipVerifyProbe: true,
      pendingApprovalsCount: 2,
    });
    assert.ok(withPending.warnings.some((w) => w.code === 'pending_approvals'));
  });

  it('三端电源预检：Linux /sys/class/power_supply（插电/拔电/台式机）与 Windows --power-status（含缺失/异常优雅降级）', async () => {
    const mockSysfs = (files: Record<string, string>) => {
      const rootDir = '/sys/class/power_supply';
      const topEntries = [...new Set(Object.keys(files).map((k) => k.split('/')[0]!).filter(Boolean))];
      return {
        powerSupplyDir: rootDir,
        readdirFn: (dir: string) => {
          assert.equal(dir, rootDir);
          return topEntries;
        },
        readFileFn: (filePath: string) => {
          const rel = path.relative(rootDir, filePath).replaceAll('\\', '/');
          if (!(rel in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return files[rel]!;
        },
      };
    };

    // 1. Linux 笔记本插电（Mains online=1 + Battery 88%）
    const linuxAc = await readPowerStatus({
      platform: 'linux',
      linux: mockSysfs({
        'AC/type': 'Mains\n',
        'AC/online': '1\n',
        'BAT0/type': 'Battery\n',
        'BAT0/capacity': '88\n',
        'BAT0/status': 'Charging\n',
      }),
    });
    assert.equal(linuxAc.source, 'ac');
    assert.equal(linuxAc.batteryPercent, 88);

    // 2. Linux 笔记本拔电（Mains online=0 + Battery 37% Discharging）
    const linuxBatt = await readPowerStatus({
      platform: 'linux',
      linux: mockSysfs({
        'AC/type': 'Mains\n',
        'AC/online': '0\n',
        'BAT0/type': 'Battery\n',
        'BAT0/capacity': '37\n',
        'BAT0/status': 'Discharging\n',
      }),
    });
    assert.equal(linuxBatt.source, 'battery');
    assert.equal(linuxBatt.batteryPercent, 37);

    // 3. Linux 台式机：空目录或仅有无线外设电池（scope=Device），无系统 Battery → 判为 AC 不误报电池告警
    const linuxDesktopEmpty = readLinuxPowerStatus({
      powerSupplyDir: '/sys/class/power_supply',
      readdirFn: () => [],
      readFileFn: () => {
        throw new Error('unexpected');
      },
    });
    assert.equal(linuxDesktopEmpty.source, 'ac');
    assert.equal(linuxDesktopEmpty.batteryPercent, null);

    const linuxDesktopPeripheral = readLinuxPowerStatus(
      mockSysfs({
        'hidpp_battery_0/type': 'Battery\n',
        'hidpp_battery_0/scope': 'Device\n',
        'hidpp_battery_0/capacity': '55\n',
      }),
    );
    assert.equal(linuxDesktopPeripheral.source, 'ac');
    assert.equal(linuxDesktopPeripheral.batteryPercent, null);

    // 3b. Linux 空电池槽（present=0）必须跳过，判为台式机 AC
    const linuxEmptyBay = readLinuxPowerStatus(
      mockSysfs({
        'BAT0/type': 'Battery\n',
        'BAT0/present': '0\n',
        'BAT0/capacity': '0\n',
        'BAT0/status': 'Discharging\n',
      }),
    );
    assert.equal(linuxEmptyBay.source, 'ac');
    assert.equal(linuxEmptyBay.batteryPercent, null);

    // 3c. Linux 现代 USB-C PD 笔记本：空闲端口 online=0 不计离线，接通的 USB_PD/USB_C online=1 计 AC；scope=Device 外设不误判 AC
    const linuxUsbPdAc = readLinuxPowerStatus(
      mockSysfs({
        'ucsi-source-psy-0/type': 'USB_PD\n',
        'ucsi-source-psy-0/online': '0\n',
        'ucsi-source-psy-1/type': 'USB_PD\n',
        'ucsi-source-psy-1/online': '1\n',
        'BAT0/type': 'Battery\n',
        'BAT0/present': '1\n',
        'BAT0/capacity': '76\n',
        'BAT0/status': 'Charging\n',
      }),
    );
    assert.equal(linuxUsbPdAc.source, 'ac');
    assert.equal(linuxUsbPdAc.batteryPercent, 76);

    const linuxUsbPdUnplugged = readLinuxPowerStatus(
      mockSysfs({
        'ucsi-source-psy-0/type': 'USB_C\n',
        'ucsi-source-psy-0/online': '0\n',
        'usb_mouse_dock/type': 'USB_PD\n',
        'usb_mouse_dock/scope': 'Device\n',
        'usb_mouse_dock/online': '1\n',
        'BAT0/type': 'Battery\n',
        'BAT0/present': '1\n',
        'BAT0/capacity': '49\n',
        'BAT0/status': 'Discharging\n',
      }),
    );
    assert.equal(linuxUsbPdUnplugged.source, 'battery');
    assert.equal(linuxUsbPdUnplugged.batteryPercent, 49);

    // 3d. Linux 充电阈值保护（Not charging，且空闲 USB_PD online=0 不误报离线）→ 判为 AC；双电池中一块 Discharging 仍判 battery
    const linuxThresholdAc = readLinuxPowerStatus(
      mockSysfs({
        'ucsi-source-psy-0/type': 'USB_PD_DRP\n',
        'ucsi-source-psy-0/online': '0\n',
        'BAT0/type': 'Battery\n',
        'BAT0/present': '1\n',
        'BAT0/capacity': '80\n',
        'BAT0/status': 'Not charging\n',
      }),
    );
    assert.equal(linuxThresholdAc.source, 'ac');
    assert.equal(linuxThresholdAc.batteryPercent, 80);

    const linuxDualBattDischarging = readLinuxPowerStatus(
      mockSysfs({
        'BAT0/type': 'Battery\n',
        'BAT0/present': '1\n',
        'BAT0/capacity': '80\n',
        'BAT0/status': 'Not charging\n',
        'BAT1/type': 'Battery\n',
        'BAT1/present': '1\n',
        'BAT1/capacity': '60\n',
        'BAT1/status': 'Discharging\n',
      }),
    );
    assert.equal(linuxDualBattDischarging.source, 'battery');
    assert.equal(linuxDualBattDischarging.batteryPercent, 70);

    // 4. Linux /sys/class/power_supply 缺失 → 优雅返回 unknown
    const linuxMissing = readLinuxPowerStatus({
      readdirFn: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    assert.equal(linuxMissing.source, 'unknown');

    // 5. Windows --power-status：AC / Battery / null / 缺失 / 调用失败 / 非法 JSON
    const execCalls: Array<{ bin: string; args: readonly string[]; windowsHide: boolean }> = [];
    const winHelper = 'C:\\Program Files\\XKeel\\runtime\\xkeel-win-sandbox.exe';

    const winAc = await readPowerStatus({
      platform: 'win32',
      windows: {
        winHelperBin: winHelper,
        execFn: async (bin, args, opts) => {
          execCalls.push({ bin, args, windowsHide: opts.windowsHide });
          return { stdout: '{"acOnline":true,"batteryPercent":100}\n' };
        },
      },
    });
    assert.equal(winAc.source, 'ac');
    assert.equal(winAc.batteryPercent, 100);
    assert.deepEqual(execCalls[0], { bin: winHelper, args: ['--power-status'], windowsHide: true });

    const winBatt = await readWindowsPowerStatus({
      env: { XKEEL_WIN_SANDBOX_BIN: winHelper },
      existsFn: (p) => p === winHelper,
      execFn: async () => ({ stdout: '{"acOnline":false,"batteryPercent":24}' }),
    });
    assert.equal(winBatt.source, 'battery');
    assert.equal(winBatt.batteryPercent, 24);

    assert.equal(parseWindowsPowerStatusOutput('{"acOnline":null}').source, 'unknown');
    assert.equal(parseWindowsPowerStatusOutput('not-json').source, 'unknown');
    assert.ok(parseWindowsPowerStatusOutput('not-json').warning);

    // Helper 缺失与执行失败均优雅返回 unknown + warning，在 runReadinessCheck 中不崩溃
    const winMissing = await readWindowsPowerStatus({ env: {}, existsFn: () => false });
    assert.equal(winMissing.source, 'unknown');
    assert.match(winMissing.warning ?? '', /xkeel-win-sandbox\.exe/);

    const winErr = await readWindowsPowerStatus({
      winHelperBin: winHelper,
      execFn: async () => {
        throw new Error('Access denied');
      },
    });
    assert.equal(winErr.source, 'unknown');
    assert.match(winErr.warning ?? '', /Access denied/);

    // 端到端接入 runReadinessCheck：台式机不报电池告警；Windows helper 缺失报非阻塞 power_status_unknown 告警
    const h = createHarness();
    const plan = await h.orchestrator.createPlan({
      projectId: 'demo',
      title: '三端电源就绪验证',
      goal: 'g',
      inputTrust: 'trusted_local',
    });
    const proj = h.config.snapshot.projects.get('demo')!;

    const desktopReport = await runReadinessCheck({
      stage: 'pre_dispatch',
      plan,
      project: proj,
      platform: 'linux',
      sleepGuardStatus: { active: false, supported: true, pid: null, activeCount: 0 },
      osSandboxAvailable: true,
      readPowerStatus: async () => linuxDesktopEmpty,
    });
    assert.equal(desktopReport.ok, true);
    assert.equal(desktopReport.warnings.some((w) => w.code === 'power_on_battery'), false, '台式机不应误报电池告警');

    const winMissingReport = await runReadinessCheck({
      stage: 'pre_dispatch',
      plan,
      project: proj,
      platform: 'win32',
      sleepGuardStatus: { active: false, supported: false, pid: null, activeCount: 0, warning: 'win helper missing' },
      osSandboxAvailable: true,
      readPowerStatus: async () => winMissing,
    });
    assert.equal(winMissingReport.ok, true, 'helper 缺失电源未知应为警告而非阻断');
    assert.ok(winMissingReport.warnings.some((w) => w.code === 'power_status_unknown'));
  });
});

describe('AC-8.2 单分支隔离与审批挂起槽位释放/硬上限', () => {
  it('APPROVAL_PENDING 释放逻辑并发槽且受 maxPendingApprovalTurns=2 硬上限保护，无关并行任务不受拖死', async () => {
    const h = createHarness({
      globalConcurrency: 4,
      perAdapterDefault: 1,
      limits: { maxPendingApprovalTurns: 2 },
      devScripts: [
        // 任务 1：进入 APPROVAL_PENDING 等待批准
        {
          steps: [
            askStep('ap-1', 'Bash', { command: 'rm -rf tmp1' }),
            { awaitApproval: 'ap-1', onAllow: [writeCommitStep({ 't1.txt': '1\n' }), doneStep('t1 ok')], onDeny: [doneStep('deny')] },
          ],
        },
        // 任务 2：进入 APPROVAL_PENDING 等待批准（与任务 1 合计达到硬上限 2）
        {
          steps: [
            askStep('ap-2', 'Bash', { command: 'rm -rf tmp2' }),
            { awaitApproval: 'ap-2', onAllow: [writeCommitStep({ 't2.txt': '2\n' }), doneStep('t2 ok')], onDeny: [doneStep('deny')] },
          ],
        },
        // 任务 3：普通并行任务，需等审批挂起降到 < 2 才启动，启动后直接完工
        {
          steps: [writeCommitStep({ 't3.txt': '3\n' }), doneStep('t3 ok')],
        },
      ],
    });

    const { plan, task: t1 } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '审批挂起 1',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });
    await waitFor('t1 进 APPROVAL_PENDING', () => h.store.getTask(t1.id)?.state === 'APPROVAL_PENDING');

    // t1 释放逻辑槽后，perAdapterDefault=1 仍可立刻启动同引擎任务 t2
    const t2 = await h.orchestrator.addTask(plan.id, { title: '审批挂起 2', brief: 'x', employeeId: 'dev', dependsOn: [] });
    await waitFor('t2 进 APPROVAL_PENDING', () => h.store.getTask(t2.id)?.state === 'APPROVAL_PENDING');

    // 已达 maxPendingApprovalTurns=2 硬上限，第 3 个同引擎任务 t3 必须保持 QUEUED 不拉起新子进程
    const t3 = await h.orchestrator.addTask(plan.id, { title: '排队任务 3', brief: 'x', employeeId: 'dev', dependsOn: [] });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.store.getTask(t3.id)?.state, 'QUEUED', '达到 maxPendingApprovalTurns=2 硬上限后 t3 必须排队');
    assert.equal(h.dev.startedTurns.length, 2);

    // 批准 t1 → t1 完工释放并让待审批数降到 1 → t3 立即启动并完工，即使 t2 仍在 APPROVAL_PENDING
    await h.orchestrator.bossTaskEvent(t1.id, 'APPROVAL_ALLOWED');
    await waitFor('t1 完工', () => h.store.getTask(t1.id)?.state === 'REVIEWING');
    await waitFor('t3 在 t2 仍挂起时照常完工', () => h.store.getTask(t3.id)?.state === 'REVIEWING');
    assert.equal(h.store.getTask(t2.id)?.state, 'APPROVAL_PENDING', 't2 仍挂起但未阻塞 t3');

    // 清理 t2 审批以便优雅退出
    await h.orchestrator.bossTaskEvent(t2.id, 'APPROVAL_ALLOWED');
    await waitFor('t2 完工', () => h.store.getTask(t2.id)?.state === 'REVIEWING');
  });
});

describe('AC-9 全链路限流冷却、双计数器分离、账单致命错与 12h 截止', () => {
  it('clampRateLimitDelayMs：6 档退避总计 >5h + 15-45s 抖动，第 7 次停止，上游 retryAfterMs 钳位 [30s, 6h]', () => {
    const sumMinutes = DEFAULT_RATE_LIMIT_BACKOFF_MS.reduce((a, b) => a + b, 0) / 60_000;
    assert.equal(DEFAULT_RATE_LIMIT_BACKOFF_MS.length, 6);
    assert.ok(sumMinutes > 300, `6 档退避总计应 > 5h（300m），实际=${sumMinutes}m`);

    // random=0 → 基准 + 15s；random=0.999 → 基准 + 44.9s
    for (let i = 0; i < 6; i++) {
      const minD = clampRateLimitDelayMs({
        attemptIndex: i,
        retryAfterMs: null,
        backoffMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
        jitterMs: [DEFAULT_RATE_LIMIT_JITTER_MIN_MS, DEFAULT_RATE_LIMIT_JITTER_MAX_MS],
        minRetryAfterMs: MIN_RETRY_AFTER_MS,
        maxRetryAfterMs: MAX_RETRY_AFTER_MS,
        random: () => 0,
      });
      const maxD = clampRateLimitDelayMs({
        attemptIndex: i,
        retryAfterMs: null,
        backoffMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
        jitterMs: [DEFAULT_RATE_LIMIT_JITTER_MIN_MS, DEFAULT_RATE_LIMIT_JITTER_MAX_MS],
        minRetryAfterMs: MIN_RETRY_AFTER_MS,
        maxRetryAfterMs: MAX_RETRY_AFTER_MS,
        random: () => 0.9999,
      });
      assert.equal(minD, DEFAULT_RATE_LIMIT_BACKOFF_MS[i]! + 15_000);
      assert.ok(maxD! >= DEFAULT_RATE_LIMIT_BACKOFF_MS[i]! + 44_000 && maxD! <= DEFAULT_RATE_LIMIT_BACKOFF_MS[i]! + 45_000);
    }
    // 第 7 次超限返回 null
    assert.equal(
      clampRateLimitDelayMs({
        attemptIndex: 6,
        retryAfterMs: null,
        backoffMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
        jitterMs: [15_000, 45_000],
        minRetryAfterMs: MIN_RETRY_AFTER_MS,
        maxRetryAfterMs: MAX_RETRY_AFTER_MS,
        random: () => 0.5,
      }),
      null,
    );
    // 上游 retryAfterMs 钳位下限 30s 与上限 6h
    assert.equal(
      clampRateLimitDelayMs({
        attemptIndex: 0,
        retryAfterMs: 1_000,
        backoffMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
        jitterMs: [15_000, 45_000],
        minRetryAfterMs: MIN_RETRY_AFTER_MS,
        maxRetryAfterMs: MAX_RETRY_AFTER_MS,
        random: () => 0.5,
      }),
      MIN_RETRY_AFTER_MS,
    );
    assert.equal(
      clampRateLimitDelayMs({
        attemptIndex: 0,
        retryAfterMs: 24 * 3600_000,
        backoffMs: DEFAULT_RATE_LIMIT_BACKOFF_MS,
        jitterMs: [15_000, 45_000],
        minRetryAfterMs: MIN_RETRY_AFTER_MS,
        maxRetryAfterMs: MAX_RETRY_AFTER_MS,
        random: () => 0.5,
      }),
      MAX_RETRY_AFTER_MS,
    );
  });

  it('员工限流：双计数器彻底分离（2 次限流 + 2 次崩溃互不挤占、reworkCount=0），且 pendingNote 保留至真正完成才消费', async () => {
    const seenPrompts: string[] = [];
    const h = createHarness({
      rateLimitBackoffMs: [40, 40, 40, 40, 40, 40],
      limits: { crashResumeDelayMs: 30, adapterFailureThreshold: 10 },
      devScripts: [
        // 第 1 轮：带 pendingNote 启动 → 触发限流 1
        {
          steps: [
            { run: async (spec) => void seenPrompts.push(spec.prompt) },
            { emit: { type: 'rate_limited', retryAfterMs: 35 } },
          ],
        },
        // 第 2 轮：自动恢复 → 再次触发限流 2（pendingNote 必须仍在）
        {
          steps: [
            { run: async (spec) => void seenPrompts.push(spec.prompt) },
            { emit: { type: 'rate_limited', retryAfterMs: 35 } },
          ],
        },
        // 第 3 轮：自动恢复 → 触发非致命崩溃 1
        {
          steps: [
            { run: async (spec) => void seenPrompts.push(spec.prompt) },
            { emit: { type: 'failed', error: 'ECONNRESET: upstream closed' } },
          ],
        },
        // 第 4 轮：自动恢复 → 触发非致命崩溃 2（达到 maxCrashResumes=2 仍可再恢复最后一次）
        {
          steps: [
            { run: async (spec) => void seenPrompts.push(spec.prompt) },
            { emit: { type: 'failed', error: 'socket hang up' } },
          ],
        },
        // 第 5 轮：最终完工，此时才消费 pendingNote
        {
          steps: [
            { run: async (spec) => void seenPrompts.push(spec.prompt) },
            writeCommitStep({ 'survived.txt': 'yes\n' }),
            doneStep('历经限流与崩溃后成功完工'),
          ],
        },
      ],
    });

    const { plan, task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '双计数器与 pendingNote 保留测试',
      brief: '实现持久功能',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000, maxCrashResumes: 2 },
    });
    // 写入一条重要 pendingNote（模拟老板补充指示）
    h.store.patchTask(task.id, { pendingNote: '老板特别要求：请保留兼容旧接口' });

    await waitFor('经历 2 次限流 + 2 次崩溃后完工', () => h.store.getTask(task.id)?.state === 'REVIEWING', 10_000);

    const finalTask = h.store.getTask(task.id)!;
    assert.equal(finalTask.rateLimitResumeCount, 2, 'rate_limit_resume_count 必须精确为 2');
    assert.equal(finalTask.crashResumeCount, 2, 'crash_resume_count 必须精确为 2（未被限流挤占）');
    assert.equal(finalTask.ctx.reworkCount, 0, '限流与崩溃自动续跑绝不消耗 reworkCount');
    assert.equal(finalTask.pendingNote, null, '轮次真正完工后应消费清空 pendingNote');
    assert.equal(seenPrompts.length, 5);
    // 第 2~5 轮（限流与崩溃恢复后）都必须仍收到该 pendingNote
    for (let i = 1; i < seenPrompts.length; i++) {
      assert.match(seenPrompts[i]!, /请保留兼容旧接口/, `第 ${i + 1} 轮恢复时 pendingNote 不得丢失`);
    }
    assert.equal(h.store.getPlan(plan.id)?.overnightEnabled, true);
  });

  it('主管限流：写入全链路统一冷却、过夜计划不转 FAILED 且不消耗 managerWakes，冷却后自动重唤醒并提交计划', async () => {
    let sawCooldown = false;
    let planIdRef = '';
    const h = createHarness({
      rateLimitBackoffMs: [80, 80, 80],
      mgrScripts: [
        // 第 1 次唤醒：触发限流
        { steps: [{ emit: { type: 'rate_limited', retryAfterMs: 80 } }] },
        // 冷却后自动重唤醒：调用 planPropose 推进计划至 PLAN_PENDING
        {
          steps: [
            {
              run: async () => {
                await h.orchestrator.planPropose(planIdRef, {
                  summary: '冷却后规划方案',
                  tasks: [{ key: 't1', title: '子任务 1', brief: '实现功能', employee: 'dev', depends_on: [] }],
                });
              },
            },
            doneStep('主管冷却后完成规划'),
          ],
        },
      ],
    });

    const plan = await h.orchestrator.createPlan({
      projectId: 'demo',
      title: '主管限流续航测试',
      goal: '规划模块',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000 },
    });
    planIdRef = plan.id;
    await h.orchestrator.bossPlanEvent(plan.id, 'BOSS_REQUEST');

    await waitFor('主管触发限流并写入统一冷却', () => {
      const cd = h.orchestrator.adapterCooldownUntilMs('stub-mgr');
      if (cd !== null && cd > Date.now()) {
        sawCooldown = true;
        return true;
      }
      return h.store.listEntityEvents('plan', plan.id).some((e) => e.type === 'plan.manager_rate_limited');
    });
    assert.equal(h.store.getPlan(plan.id)?.state, 'PLANNING', '主管限流冷却期间不得转 FAILED 或 AWAITING_BOSS');

    await waitFor('主管自动重唤醒并提交计划', () => h.store.getPlan(plan.id)?.state === 'PLAN_PENDING', 8_000);
    await waitFor('主管第 2 轮收尾', () => h.store.listEntityEvents('plan', plan.id).filter((e) => e.type === 'plan.manager_turn_ended').length === 2);

    const pAfter = h.store.getPlan(plan.id)!;
    assert.equal(pAfter.state, 'PLAN_PENDING');
    assert.equal(pAfter.managerWakes, 1, '限流触发的那次唤醒不得消耗 managerWakes');
    assert.ok(sawCooldown || h.store.listEntityEvents('plan', plan.id).some((e) => e.type === 'plan.manager_rate_limited'));
  });

  it('账单致命错（[billing_fatal] / 402 / insufficient credits）：绝不自动重试并记 task.billing_fatal', async () => {
    assert.equal(isBillingFatalTurnError('[billing_fatal] spending limit reached'), true);
    assert.equal(isBillingFatalTurnError('HTTP 402 Payment Required: insufficient credits'), true);
    assert.equal(isBillingFatalTurnError('ECONNRESET transient'), false);

    const h = createHarness({
      devScripts: [
        { steps: [{ emit: { type: 'failed', error: '[billing_fatal] HTTP 402 insufficient credits' } }] },
        { steps: [doneStep('绝不应重试到第 2 轮')] },
      ],
    });

    const { plan, task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '账单致命错测试',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000, maxCrashResumes: 3 },
    });

    await waitFor('账单致命错直接 FAILED', () => h.store.getTask(task.id)?.state === 'FAILED');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.dev.startedTurns.length, 1, '账单致命错绝不可自动重试');
    assert.equal(h.store.getTask(task.id)?.crashResumeCount, 0);
    assert.ok(h.store.listEntityEvents('task', task.id).some((e) => e.type === 'task.billing_fatal'));
    // 全失败过夜计划同时自动收口为 FAILED 并释放防休眠
    assert.equal(h.store.getPlan(plan.id)?.state, 'FAILED');
    assert.equal(h.orchestrator.getSleepGuardStatus().active, false);
  });

  it('冷却定时器比系统时钟早到一点：重新定时，排队的任务不会一直等下去', async () => {
    let late: number | null = null;
    const h = createHarness({
      now: () => late ?? Date.now(),
      devScripts: [{ steps: [{ run: async () => void (late = Date.now()) }, { emit: { type: 'rate_limited', retryAfterMs: 60 } }] }, { steps: [doneStep('恢复后完成')] }],
    });
    const { task } = await h.orchestrator.directDispatch({ projectId: 'demo', title: '限流', brief: 'x', employeeId: 'dev' });
    await waitFor('限流', () => h.store.getTask(task.id)?.state === 'RATE_LIMITED');
    await h.orchestrator.bossTaskEvent(task.id, 'RETRY');
    await new Promise((r) => setTimeout(r, 150)); // 定时器已到，时钟还停在冷却结束之前
    assert.equal(h.dev.startedTurns.length, 1, '冷却没结束，不能提前派发');
    late = null;
    await waitFor('冷却结束后自动继续', () => h.dev.startedTurns.length === 2);
  });

  it('12h 过夜截止到达后：同时阻断新派发与自动续跑，并释放 SleepGuard', async () => {
    let clockMs = Date.parse('2026-12-16T22:00:00.000Z');
    const h = createHarness({
      now: () => clockMs,
      rateLimitBackoffMs: [30_000],
      devScripts: [
        {
          steps: [
            {
              run: async () => {
                // 推进虚拟时钟越过 12h 过夜截止
                clockMs += 13 * 3600_000;
              },
            },
            { emit: { type: 'failed', error: 'timeout after deadline' } },
          ],
        },
        { steps: [doneStep('截止后绝不应派发')] },
      ],
    });

    const { plan, task: t1 } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '截止前任务',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 12 * 3600_000, maxCrashResumes: 2 },
    });
    const t2 = await h.orchestrator.addTask(plan.id, {
      title: '截止后待派发任务',
      brief: 'x',
      employeeId: 'dev',
      dependsOn: [t1.id],
    });
    assert.equal(h.orchestrator.getSleepGuardStatus().active, true, '过夜运行期间防休眠应激活');

    await waitFor('t1 在越过截止后停在 FAILED', () => h.store.getTask(t1.id)?.state === 'FAILED');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.dev.startedTurns.length, 1, '超过过夜截止后绝不自动续跑或派发新任务');
    assert.equal(h.store.getTask(t1.id)?.crashResumeCount, 0);
    assert.equal(h.store.getTask(t2.id)?.state, 'PENDING');
    assert.ok(h.store.listEntityEvents('plan', plan.id).some((e) => e.type === 'plan.overnight_deadline_reached'));
    assert.equal(h.orchestrator.getSleepGuardStatus().active, false, '越过过夜截止后应释放防休眠');
  });
});

describe('AC-7 & AC-10 崩溃恢复、进程身份校验、只重验、全终态收口与会话冷启动', () => {
  it('进程身份校验：匹配旧 PGID 发 SIGTERM→SIGKILL 清理；PID 复用不匹配跳过绝不误杀并记事件', async () => {
    assert.deepEqual(
      parsePsLstartCommand('Wed Dec 16 21:00:05 2026 /usr/local/bin/claude --print'),
      { startedAt: 'Wed Dec 16 21:00:05 2026', command: '/usr/local/bin/claude --print' },
    );
    assert.equal(parsePsLstartCommand('三 12/16 21:00:05 2026 /usr/local/bin/claude'), null, '非 C locale 格式必须返回 null');
    assert.ok(parsePsLstartMs('Wed Dec 16 21:00:05 2026') !== null);

    // M1 回归：即便宿主环境透传 zh_CN.UTF-8，defaultProcessControl.inspect 也强制 LC_ALL=C/LANG=C 正确解析当前进程
    const prevLang = process.env.LANG;
    const prevLcAll = process.env.LC_ALL;
    process.env.LANG = 'zh_CN.UTF-8';
    process.env.LC_ALL = 'zh_CN.UTF-8';
    try {
      const selfIdent = await defaultProcessControl.inspect(process.pid);
      assert.ok(selfIdent !== null, '中文 LANG/LC_ALL 下 defaultProcessControl.inspect 仍必须成功解析 C locale lstart');
      assert.ok(parsePsLstartMs(selfIdent.startedAt) !== null, '解析出的 startedAt 必须是合法 C locale 时间戳');
      assert.ok(selfIdent.command.length > 0);
    } finally {
      if (prevLang === undefined) delete process.env.LANG;
      else process.env.LANG = prevLang;
      if (prevLcAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = prevLcAll;
    }

    const h1 = createHarness();
    // 准备两条带 active_pgid 的崩溃残留任务：A 身份匹配、B 模拟 PID 被无关进程复用
    const plan = h1.workflow.createPlan({ projectId: 'demo', title: '进程校验计划', goal: 'g', inputTrust: 'trusted_local' });
    const pRow = h1.store.getPlan(plan.id)!;
    h1.store.updatePlanState(plan.id, pRow.version, 'EXECUTING', { ...pRow.ctx, reviewer: 'boss' });
    const tMatch = h1.workflow.addTask(plan.id, { title: '匹配任务', brief: 'x', employeeId: 'dev', dependsOn: [] });
    const tReused = h1.workflow.addTask(plan.id, { title: 'PID复用任务', brief: 'x', employeeId: 'dev', dependsOn: [] });

    h1.store.updateTaskState(tMatch.id, h1.store.getTask(tMatch.id)!.version, 'RUNNING', tMatch.ctx);
    h1.store.updateTaskState(tReused.id, h1.store.getTask(tReused.id)!.version, 'RUNNING', tReused.ctx);
    h1.store.setTaskActiveProcess(tMatch.id, {
      pgid: 44_001,
      startedAt: 'Wed Dec 16 21:00:05 2026',
      cmdSig: '/usr/local/bin/claude --print',
    });
    h1.store.setTaskActiveProcess(tReused.id, {
      pgid: 44_002,
      startedAt: 'Wed Dec 16 21:00:05 2026',
      cmdSig: '/usr/local/bin/claude --print',
    });
    await h1.closeNow();

    // 模拟重启并注入 processControl：44001 身份一致且在 SIGTERM 后仍活从而触发 SIGKILL；44002 已被 /usr/bin/vim 复用
    const kills: Array<{ pgid: number; signal: string }> = [];
    const alive = new Set<number>([44_001, 44_002]);
    const procTable = new Map<number, ProcessIdentity>([
      [44_001, { startedAt: 'Wed Dec 16 21:00:05 2026', command: '/usr/local/bin/claude --print --model opus' }],
      [44_002, { startedAt: 'Wed Dec 16 21:05:00 2026', command: '/usr/bin/vim /etc/hosts' }],
    ]);
    const processControl: ProcessControl = {
      async inspect(pid: number) {
        return alive.has(pid) ? (procTable.get(pid) ?? null) : null;
      },
      killGroup(pgid: number, signal: NodeJS.Signals) {
        kills.push({ pgid, signal });
        if (signal === 'SIGKILL') alive.delete(pgid);
      },
      graceMs: 1,
      sleep: async () => undefined,
    };

    const h2 = createHarness({ root: h1.root, repo: h1.repo, processControl });
    await h2.orchestrator.recover();

    assert.deepEqual(
      kills,
      [
        { pgid: 44_001, signal: 'SIGTERM' },
        { pgid: 44_001, signal: 'SIGKILL' },
      ],
      '身份匹配旧 PGID 应先 SIGTERM 后 SIGKILL，PID 复用进程 44002 绝不可发信号',
    );
    assert.equal(h2.store.getTask(tMatch.id)?.activePgid, null);
    assert.equal(h2.store.getTask(tReused.id)?.activePgid, null);
    const cleaned = h2.store.listEntityEvents('task', tMatch.id).find((e) => e.type === 'task.orphan_process_cleaned');
    assert.ok(cleaned, '身份匹配的孤儿进程应写入 task.orphan_process_cleaned');
    assert.equal((cleaned.payload as { escalatedSigkill?: boolean }).escalatedSigkill, true);
    assert.ok(h2.store.listEntityEvents('task', tReused.id).some((e) => e.type === 'task.orphan_process_skipped'));

    // leader 已退出但组内残留孙进程兜底：时间晚于 leader 的成员应清理，早于 leader（PGID 复用）应跳过防误杀
    const h3 = createHarness();
    const pGrp = h3.workflow.createPlan({ projectId: 'demo', title: '组员兜底测试', goal: 'g', inputTrust: 'trusted_local' });
    const pGrpRow = h3.store.getPlan(pGrp.id)!;
    h3.store.updatePlanState(pGrp.id, pGrpRow.version, 'EXECUTING', { ...pGrpRow.ctx, reviewer: 'boss' });
    const tChildAlive = h3.workflow.addTask(pGrp.id, { title: '残留子进程', brief: 'x', employeeId: 'dev', dependsOn: [] });
    const tPgidReused = h3.workflow.addTask(pGrp.id, { title: 'PGID 复用', brief: 'x', employeeId: 'dev', dependsOn: [] });
    h3.store.updateTaskState(tChildAlive.id, h3.store.getTask(tChildAlive.id)!.version, 'RUNNING', tChildAlive.ctx);
    h3.store.updateTaskState(tPgidReused.id, h3.store.getTask(tPgidReused.id)!.version, 'RUNNING', tPgidReused.ctx);
    h3.store.setTaskActiveProcess(tChildAlive.id, { pgid: 55_001, startedAt: 'Wed Dec 16 21:00:05 2026', cmdSig: 'claude' });
    h3.store.setTaskActiveProcess(tPgidReused.id, { pgid: 55_002, startedAt: 'Wed Dec 16 21:00:05 2026', cmdSig: 'claude' });
    await h3.closeNow();

    const grpKills: Array<{ pgid: number; signal: string }> = [];
    const groupMembers = new Map<number, ProcessGroupMember[]>([
      [55_001, [{ pid: 55_099, identity: { startedAt: 'Wed Dec 16 21:00:12 2026', command: 'node worker.js' } }]],
      [55_002, [{ pid: 55_088, identity: { startedAt: 'Wed Dec 16 20:55:00 2026', command: 'unrelated daemon' } }]],
    ]);
    const h4 = createHarness({
      root: h3.root,
      repo: h3.repo,
      processControl: {
        async inspect() {
          return null; // 模拟两个进程组的 leader 均已退出
        },
        async listGroupMembers(pgid: number) {
          return groupMembers.get(pgid) ?? [];
        },
        killGroup(pgid: number, signal: NodeJS.Signals) {
          grpKills.push({ pgid, signal });
          if (signal === 'SIGKILL') groupMembers.delete(pgid);
        },
        graceMs: 1,
        sleep: async () => undefined,
      },
    });
    await h4.orchestrator.recover();
    assert.deepEqual(
      grpKills,
      [
        { pgid: 55_001, signal: 'SIGTERM' },
        { pgid: 55_001, signal: 'SIGKILL' },
      ],
      'leader 退出后对晚于 leader 启动的残留孙进程组应清理，对早于 leader 的 PGID 复用组绝不误杀',
    );
    assert.ok(h4.store.listEntityEvents('task', tChildAlive.id).some((e) => e.type === 'task.orphan_process_cleaned'));
    assert.ok(h4.store.listEntityEvents('task', tPgidReused.id).some((e) => e.type === 'task.orphan_process_skipped'));
  });

  it('过夜 VERIFYING 崩溃：recover() 直接经 VERIFYING + AUTO_RESUME 只重跑 verify_cmd，不重跑员工、不消耗 reworkCount', async () => {
    const verifyVerifiedCmd =
      process.platform === 'win32'
        ? `node -e "process.exit(require('node:fs').existsSync('verified.txt')?0:1)"`
        : 'test -f verified.txt';
    const h1 = createHarness({
      verifyCmd: verifyVerifiedCmd,
      devScripts: [{ steps: [writeCommitStep({ 'verified.txt': 'ok\n' }), doneStep()] }],
    });
    const { plan, task } = await h1.orchestrator.directDispatch({
      projectId: 'demo',
      title: '验证中崩溃只重验',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000, maxCrashResumes: 2 },
    });
    await waitFor('首次完成进入 REVIEWING', () => h1.store.getTask(task.id)?.state === 'REVIEWING');
    // 把状态拨回 VERIFYING 模拟“正在跑 verify_cmd 时 Daemon 崩溃”
    const cur = h1.store.getTask(task.id)!;
    h1.store.updateTaskState(task.id, cur.version, 'VERIFYING', cur.ctx);
    h1.store.patchTask(task.id, { verify: null });
    await h1.closeNow();

    const h2 = createHarness({
      root: h1.root,
      repo: h1.repo,
      verifyCmd: verifyVerifiedCmd,
      devScripts: [{ steps: [doneStep('绝不应拉起员工')] }],
    });
    await h2.orchestrator.recover();
    await waitFor('只重验后进入 REVIEWING', () => h2.store.getTask(task.id)?.state === 'REVIEWING');

    assert.equal(h2.dev.startedTurns.length, 0, 'VERIFYING 崩溃只重跑验证，绝不可重跑员工轮次');
    const recovered = h2.store.getTask(task.id)!;
    assert.equal(recovered.ctx.reworkCount, 0, '只重验绝不消耗 reworkCount');
    assert.equal(recovered.crashResumeCount, 1, '只重验应计入 crash_resume_count');
    assert.equal((recovered.verify as { passed?: boolean })?.passed, true);
    assert.ok(h2.store.listEntityEvents('task', task.id).some((e) => e.type === 'task.verify_auto_resumed'));
    assert.equal(h2.store.getPlan(plan.id)?.overnightEnabled, true);
  });

  it('单计划崩溃隔离 + 过夜 INTERRUPTED 自动恢复 + PLANNING/REVIEWING 主管重唤醒 + SleepGuard 联动', async () => {
    const h1 = createHarness();
    // 计划 A：归属一个稍后会从公司配置中删除的项目（构造 recover 异常以测单计划隔离）
    const ghostPlan = h1.workflow.createPlan({ projectId: 'ghost-proj', title: '坏项目计划', goal: 'g', inputTrust: 'trusted_local' });
    const gRow = h1.store.getPlan(ghostPlan.id)!;
    h1.store.updatePlanState(ghostPlan.id, gRow.version, 'EXECUTING', gRow.ctx);
    const gTask = h1.workflow.addTask(ghostPlan.id, { title: '孤儿任务', brief: 'x', employeeId: 'dev', dependsOn: [] });
    h1.store.updateTaskState(gTask.id, h1.store.getTask(gTask.id)!.version, 'QUEUED', gTask.ctx);

    // 计划 B：正常过夜 EXECUTING 计划（任务停在 RUNNING → 重启后经 ORPHAN_DETECTED + AUTO_RESUME 自动续跑完工）
    const { plan: okPlan, task: okTask } = await h1.orchestrator.directDispatch({
      projectId: 'demo',
      title: '可恢复过夜任务',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000, maxCrashResumes: 2 },
    });
    h1.dev.enqueue({ steps: [{ hang: true }] });
    await waitFor('okTask 进入 RUNNING', () => h1.store.getTask(okTask.id)?.state === 'RUNNING');

    // 计划 C：PLANNING 计划（重启后自动重唤醒主管）
    const planningPlan = await h1.orchestrator.createPlan({
      projectId: 'demo',
      title: '重启重唤醒主管计划',
      goal: 'g',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000 },
    });
    const ppRow = h1.store.getPlan(planningPlan.id)!;
    h1.store.updatePlanState(planningPlan.id, ppRow.version, 'PLANNING', ppRow.ctx);

    await h1.closeNow();

    // 重启 Daemon 并 recover()
    const h2 = createHarness({
      root: h1.root,
      repo: h1.repo,
      devScripts: [{ steps: [writeCommitStep({ 'recovered.txt': 'ok\n' }), doneStep('恢复完工')] }],
      mgrScripts: [{ steps: [doneStep('主管重启恢复完成')] }],
    });
    // 把 okTask 设回 RUNNING（h1.closeNow 会取消挂起轮次但我们需要模拟硬崩溃现场）
    const okRow = h2.store.getTask(okTask.id)!;
    if (okRow.state !== 'RUNNING' && okRow.state !== 'INTERRUPTED') {
      h2.store.updateTaskState(okTask.id, okRow.version, 'RUNNING', okRow.ctx);
    }

    await h2.orchestrator.recover();

    // 1) 坏计划 A 的异常被隔离并写入 plan.recover_error
    assert.ok(h2.store.listEntityEvents('plan', ghostPlan.id).some((e) => e.type === 'plan.recover_error'));
    // 2) 正常过夜计划 B 自动续跑并完工（不消耗 reworkCount）
    await waitFor('okTask 自动恢复完工', () => h2.store.getTask(okTask.id)?.state === 'REVIEWING');
    assert.equal(h2.store.getTask(okTask.id)?.ctx.reworkCount, 0);
    assert.equal(h2.store.getTask(okTask.id)?.crashResumeCount, 1);
    // 3) PLANNING 计划 C 的主管自动重唤醒
    await waitFor('PLANNING 主管重唤醒', () => h2.mgr.startedTurns.length >= 1);
    // 4) 活跃过夜计划驱动 SleepGuard 激活，close 后立即释放
    assert.equal(h2.orchestrator.getSleepGuardStatus().active, true);
    assert.ok(h2.sleepSpawns.length >= 1);
    await h2.closeNow();
    assert.equal(h2.sleepGuard.status().active, false);
    assert.equal(h2.store.db.isOpen, false);
    void okPlan;
  });

  it('过夜计划全终态收口（≥1 COMPLETED 进 READY_FOR_BOSS；0 COMPLETED 全失败自动收口 FAILED 释放 SleepGuard）', async () => {
    // 场景 1：0 COMPLETED 全失败过夜计划自动收口 FAILED，且保留任务 FAILED 现场不改为 CANCELLED
    const hFail = createHarness({
      devScripts: [
        { steps: [{ emit: { type: 'failed', error: 'crash 1' } }] },
        { steps: [{ emit: { type: 'failed', error: 'crash 2' } }] },
      ],
    });
    const { plan: failPlan, task: failTask } = await hFail.orchestrator.directDispatch({
      projectId: 'demo',
      title: '必然失败任务',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000, maxCrashResumes: 1 },
    });
    await waitFor('全失败过夜计划自动收口为 FAILED', () => hFail.store.getPlan(failPlan.id)?.state === 'FAILED');
    assert.equal(hFail.store.getTask(failTask.id)?.state, 'FAILED', '收口不得篡改已结算 FAILED 任务现场为 CANCELLED');
    assert.equal(hFail.orchestrator.getSleepGuardStatus().active, false, '终结后必须立即释放 SleepGuard');

    // 场景 2：≥1 COMPLETED 的重启全终态收口
    const hDone = createHarness();
    const donePlan = hDone.workflow.createPlan({
      projectId: 'demo',
      title: '全完成收口计划',
      goal: 'g',
      inputTrust: 'trusted_local',
      overnightEnabled: true,
      overnightDeadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const dpRow = hDone.store.getPlan(donePlan.id)!;
    hDone.store.updatePlanState(donePlan.id, dpRow.version, 'EXECUTING', { ...dpRow.ctx, reviewer: 'boss' });
    const doneTask = hDone.workflow.addTask(donePlan.id, { title: '已完成子任务', brief: 'x', employeeId: 'dev', dependsOn: [] });
    hDone.store.updateTaskState(doneTask.id, hDone.store.getTask(doneTask.id)!.version, 'COMPLETED', doneTask.ctx);

    await hDone.orchestrator.recover();
    assert.equal(hDone.store.getPlan(donePlan.id)?.state, 'READY_FOR_BOSS');
    assert.equal(hDone.orchestrator.getSleepGuardStatus().active, false, '进入 READY_FOR_BOSS 后不再占用过夜防休眠');
  });

  it('AC-10.3 会话失效与跨引擎切换：清空 sessionId、计入 crashResumeCount 并附 Worktree 改动摘要冷启动', async () => {
    // 场景 A：带 sessionId 续接失败 → 自动冷启动一次并注入 Worktree git status / diff --stat
    const hA = createHarness({
      devScripts: [
        // 第 1 轮：建立会话、写部分文件、触发限流后恢复续接
        {
          steps: [
            sessionStep('stale-sess-1'),
            writeCommitStep({ 'partial.ts': 'export const x = 1;\n' }),
            {
              run: async (spec) => {
                // 另留一个未提交文件检验 git status 摘要
                writeFileSync(path.join(spec.cwd, 'wip.txt'), 'half done\n');
              },
            },
            { emit: { type: 'rate_limited', retryAfterMs: 30 } },
          ],
        },
        // 第 2 轮：带 stale-sess-1 续接 → 模拟会话过期失败
        {
          steps: [
            { run: async (spec) => assert.equal(spec.sessionId, 'stale-sess-1') },
            { emit: { type: 'failed', error: 'session not found: stale-sess-1' } },
          ],
        },
        // 第 3 轮：自动冷启动（sessionId 为空，prompt 携带 Worktree 改动摘要与冷启动说明）
        {
          steps: [
            {
              run: async (spec) => {
                assert.equal(spec.sessionId, undefined, '冷启动必须清空 sessionId');
                assert.match(spec.prompt, /会话冷启动降级|前序会话已失效|冷启动/);
                assert.match(spec.prompt, /<untrusted_employee_output>[\s\S]*wip\.txt[\s\S]*<\/untrusted_employee_output>/);
                assert.match(spec.prompt, /<untrusted_employee_output>[\s\S]*partial\.ts[\s\S]*<\/untrusted_employee_output>/);
              },
            },
            writeCommitStep({ 'final.ts': 'export const ok = true;\n' }),
            doneStep('冷启动完工'),
          ],
        },
      ],
      rateLimitBackoffMs: [30, 30],
    });

    const { task: taskA } = await hA.orchestrator.directDispatch({
      projectId: 'demo',
      title: '会话失效冷启动',
      brief: '完成模块',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000, maxCrashResumes: 2 },
    });
    await waitFor('场景 A 冷启动完工', () => hA.store.getTask(taskA.id)?.state === 'REVIEWING', 10_000);
    assert.equal(hA.store.getTask(taskA.id)?.crashResumeCount, 1);
    assert.ok(hA.store.listEntityEvents('task', taskA.id).some((e) => e.type === 'task.session_cold_start'));

    // 场景 B：员工切换引擎（sessionAdapter='old-engine' 与当前 'stub-dev' 不匹配）→ 自动冷启动
    const hB = createHarness({
      devScripts: [
        {
          steps: [
            {
              run: async (spec) => {
                assert.equal(spec.sessionId, undefined, '跨引擎切换必须清空旧 sessionId');
                assert.match(spec.prompt, /old-engine.*stub-dev|跨引擎/);
              },
            },
            writeCommitStep({ 'switched.txt': 'ok\n' }),
            doneStep('跨引擎冷启动完工'),
          ],
        },
      ],
    });
    const { task: taskB } = await hB.orchestrator.directDispatch({
      projectId: 'demo',
      title: '跨引擎切换冷启动',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
      overnight: { enabled: true, maxOvernightMs: 3600_000, maxCrashResumes: 2 },
    });
    // 预先植入跨引擎旧会话标记（需在轮次拉起前或在重试时测试）
    await waitFor('首次完工', () => hB.store.getTask(taskB.id)?.state === 'REVIEWING');
    hB.store.setTaskSession(taskB.id, 'foreign-sess-99', 'old-engine');
    hB.dev.enqueue({
      steps: [
        {
          run: async (spec) => {
            assert.equal(spec.sessionId, undefined, 'sessionAdapter 不匹配必须清空 sessionId 冷启动');
            assert.match(spec.prompt, /old-engine/);
            assert.match(spec.prompt, /stub-dev/);
          },
        },
        writeCommitStep({ 'switched-v2.txt': 'v2\n' }),
        doneStep('切引擎返工完工'),
      ],
    });
    await hB.orchestrator.reviewDecision(taskB.id, 'request_changes', '请按新引擎继续完善', { kind: 'boss' });
    await waitFor('切引擎后冷启动完工', () => hB.dev.startedTurns.length === 2 && hB.store.getTask(taskB.id)?.state === 'REVIEWING');
    const coldEvents = hB.store.listEntityEvents('task', taskB.id).filter((e) => e.type === 'task.session_cold_start');
    assert.ok(coldEvents.some((e) => (e.payload as { reason?: string }).reason === 'adapter_changed'));
  });

  it('启动子进程时自动落库 activePgid / activeProcStartedAt / activeProcCmdSig 与 sessionAdapter', async () => {
    const fakeIdentity: ProcessIdentity = { startedAt: 'Wed Dec 16 21:30:00 2026', command: '/usr/local/bin/codex exec' };
    let capturedDuringRun: { pgid: number | null; startedAt: string | null; cmdSig: string | null; sessionAdapter: string | null } | null = null;
    const customAdapter: AgentRuntimeAdapter = {
      adapterType: 'custom-pgid',
      async probe(): Promise<ProbeResult> {
        return {
          installed: true,
          version: '1.0',
          loggedIn: true,
          capabilities: { streamEvents: true, resume: true, structuredOutput: true, midTurnInput: false, approvalCallback: true, mcp: true, sandbox: true },
        };
      },
      async startTurn(spec: TurnSpec): Promise<TurnHandle> {
        async function* events(): AsyncGenerator<AgentEvent> {
          yield { type: 'session_started', sessionId: 'sess-pgid-1' };
          // 等待异步落库 activePgid
          await new Promise((r) => setTimeout(r, 40));
          const t = h.store.listTasks()[0]!;
          capturedDuringRun = {
            pgid: t.activePgid,
            startedAt: t.activeProcStartedAt,
            cmdSig: t.activeProcCmdSig,
            sessionAdapter: t.sessionAdapter,
          };
          yield { type: 'completed', result: okResult('ok'), finalText: 'ok' };
        }
        return Object.assign({ turnId: spec.turnId, events: events() }, { pgid: 77_888 });
      },
      async respondApproval() {},
      async cancel() {},
    };

    const h = createHarness({
      employees: [{ id: 'dev', adapter: 'custom-pgid' }],
      adapters: new Map<string, AgentRuntimeAdapter>([
        ['custom-pgid', customAdapter],
        ['stub-mgr', new StubAdapter([])],
      ]),
      processControl: {
        async inspect(pid: number) {
          return pid === 77_888 ? fakeIdentity : null;
        },
        killGroup() {},
      },
    });

    const { task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '进程身份持久化测试',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });
    await waitFor('任务完工', () => h.store.getTask(task.id)?.state === 'REVIEWING');
    assert.deepEqual(capturedDuringRun, {
      pgid: 77_888,
      startedAt: fakeIdentity.startedAt,
      cmdSig: fakeIdentity.command,
      sessionAdapter: 'custom-pgid',
    });
    // 轮次结束后应清空 activePgid，保留 sessionAdapter
    const afterTask = h.store.getTask(task.id)!;
    assert.equal(afterTask.activePgid, null);
    assert.equal(afterTask.sessionId, 'sess-pgid-1');
    assert.equal(afterTask.sessionAdapter, 'custom-pgid');
  });
});
