/**
 * 两阶段“睡前就绪检查”（AC-5 / AC-8.1 / design.md §3.3 & §3.4）：
 * - `pre_dispatch`：查三端电源状态（macOS `pmset -g batt`、Linux `/sys/class/power_supply/`、Windows `xkeel-win-sandbox.exe --power-status`，均支持依赖注入）、
 *   三端防休眠可用性、目标适配器在线/登录/冷却状态、项目 `auto_in_sandbox` 沙箱可用性（含平台修复指引），
 *   以及无沙箱项目 `evaluateUnsandboxedGrant` 租期是否覆盖至过夜截止时间；
 * - `pre_execute`：查计划处于 `EXECUTING` 且未冻结；若配置了 `verify_cmd` 且未跳过探活，
 *   则强制在**临时分离头 Worktree + 固定 `guarded` OS 沙箱**中试跑基线 `verify_cmd`（绝不继承项目无沙箱档、
 *   绝不碰主工作区、完后清理临时 Worktree）；并汇总待决权限与告警。
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { runVerifyCmd } from '@xkeel/core';

import { agentSandboxAvailability, agentSandboxDisabledByEnv } from '../adapters/agent-sandbox.ts';
import type { ProjectConfig } from '../config/company-config.ts';
import type { PlanRow, ProjectTrustGrant, TaskRow } from '../db/store.ts';
import { planBranch, runSafeGit, withTempVerifyWorktree } from './git-ops.ts';
import {
  resolveWinSandboxHelperBin,
  SleepGuard,
  WIN_SANDBOX_HELPER_NAME,
  type SleepGuardStatus,
} from './sleep-guard.ts';
import { evaluateUnsandboxedGrant, type RunGitFn } from './trust-grants.ts';

const execFileAsync = promisify(execFile);
const DEFAULT_OVERNIGHT_WINDOW_MS = 12 * 3600_000;
export const DEFAULT_LINUX_POWER_SUPPLY_DIR = '/sys/class/power_supply';

export interface ReadinessItem {
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
}

export interface ReadinessReport {
  readonly ok: boolean;
  readonly stage: 'pre_dispatch' | 'pre_execute';
  readonly blockers: ReadinessItem[];
  readonly warnings: ReadinessItem[];
  readonly checks: Record<string, unknown>;
}

export interface ReadinessPowerStatus {
  readonly source: 'ac' | 'battery' | 'unknown';
  readonly batteryPercent?: number | null;
  readonly raw?: string;
  readonly warning?: string;
}

export interface LinuxPowerSupplyDeps {
  readonly powerSupplyDir?: string;
  readonly readdirFn?: (dir: string) => readonly string[];
  readonly readFileFn?: (filePath: string, encoding: 'utf8') => string;
}

export interface WindowsPowerStatusDeps {
  readonly winHelperBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly existsFn?: (filePath: string) => boolean;
  readonly execFn?: (
    bin: string,
    args: readonly string[],
    opts: { readonly timeout: number; readonly windowsHide: true },
  ) => Promise<{ readonly stdout: string; readonly stderr?: string }>;
}

export interface ReadPowerStatusOptions {
  readonly platform?: NodeJS.Platform;
  readonly linux?: LinuxPowerSupplyDeps;
  readonly windows?: WindowsPowerStatusDeps;
  readonly execPmsetFn?: (
    bin: string,
    args: readonly string[],
    opts: { readonly timeout: number },
  ) => Promise<{ readonly stdout: string }>;
}

export interface ReadinessAdapterCheck {
  readonly adapter: string;
  readonly online: boolean;
  readonly loggedIn?: boolean;
  readonly cooldownUntilMs?: number | null;
  readonly detail?: string;
}

export interface ReadinessVerifyProbeResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string;
  readonly durationMs?: number;
}

export interface ReadinessCheckOptions {
  readonly stage: 'pre_dispatch' | 'pre_execute';
  readonly plan: PlanRow;
  readonly project: ProjectConfig;
  readonly tasks?: readonly TaskRow[];
  readonly sleepGuardStatus?: SleepGuardStatus;
  readonly adapters?: readonly ReadinessAdapterCheck[];
  readonly trustGrant?: ProjectTrustGrant | null;
  readonly deadlineAt?: Date;
  readonly machineIdHash?: string;
  readonly now?: Date;
  readonly skipVerifyProbe?: boolean;
  readonly pendingApprovalsCount?: number;
  readonly homeDir?: string;
  readonly companyDir?: string;
  readonly verifyTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  /** 可注入电源探测（默认 macOS 执行 `pmset -g batt`） */
  readonly readPowerStatus?: () => Promise<ReadinessPowerStatus>;
  /** 可注入基线 verify 探活执行器（生产默认强制使用 guarded 沙箱 runVerifyCmd） */
  readonly runVerifyProbe?: (worktreePath: string, command: string) => Promise<ReadinessVerifyProbeResult>;
  /** 可注入 Git 执行器（默认使用叠加 `-c core.fsmonitor=` 的 runSafeGit） */
  readonly runGit?: RunGitFn;
  /** 可注入 OS 沙箱可用性判定（单测用） */
  readonly osSandboxAvailable?: boolean;
}

/** 解析 macOS `pmset -g batt` 输出为结构化电源状态 */
export function parsePmsetBattOutput(stdout: string): ReadinessPowerStatus {
  const trimmed = stdout.trim();
  if (!trimmed) return { source: 'unknown', batteryPercent: null, raw: '' };
  const source: ReadinessPowerStatus['source'] = /AC Power/i.test(trimmed)
    ? 'ac'
    : /Battery Power/i.test(trimmed)
      ? 'battery'
      : 'unknown';
  const pctMatch = /(\d{1,3})%/.exec(trimmed);
  const batteryPercent = pctMatch ? Number(pctMatch[1]) : null;
  return { source, batteryPercent, raw: trimmed.slice(0, 300) };
}

const LINUX_USB_AC_TYPES = new Set(['usb', 'usb_pd', 'usb_c', 'usb_dcp', 'usb_cdp', 'usb_pd_drp']);

/**
 * 读取 Linux `/sys/class/power_supply/` 电源状态（支持目录与读取函数注入，零副作用单测）：
 * - 任一非 `Device` 作用域的 `Mains` 或 USB-C PD 供电（`USB`/`USB_PD`/`USB_C`/`USB_DCP`/`USB_CDP`/`USB_PD_DRP`）`online === '1'` 判为 AC 供电；
 * - 跳过 `scope === 'Device'` 外设电源与 `present === '0'` 空电池槽/虚拟电池；无在位系统级 `Battery` 时判为台式机 AC 供电，避免误报电池告警；
 * - 存在系统级在位电池时：任一电池 `Discharging` 判为电池供电；否则处于 `Charging`/`Full`/`Not charging`（充电阈值保护）判为 AC 供电；其余依据 `Mains` 离线判电池供电。
 */
export function readLinuxPowerStatus(deps: LinuxPowerSupplyDeps = {}): ReadinessPowerStatus {
  const dir = deps.powerSupplyDir ?? DEFAULT_LINUX_POWER_SUPPLY_DIR;
  const readdirFn = deps.readdirFn ?? ((d: string) => readdirSync(d));
  const readFileFn = deps.readFileFn ?? ((p: string, enc: 'utf8') => readFileSync(p, enc));

  const tryRead = (filePath: string): string | null => {
    try {
      return readFileFn(filePath, 'utf8').trim();
    } catch {
      return null;
    }
  };

  let entries: readonly string[];
  try {
    entries = [...readdirFn(dir)].sort();
  } catch {
    return { source: 'unknown', batteryPercent: null };
  }

  let acOnline = false;
  let mainsOffline = false;
  let hasSystemBattery = false;
  let batteryDischarging = false;
  let batteryOnAcStatus = false;
  const batteryCapacities: number[] = [];
  const rawParts: string[] = [];

  for (const name of entries) {
    const devDir = path.join(dir, name);
    const devType = tryRead(path.join(devDir, 'type'));
    if (!devType) continue;
    const typeLower = devType.toLowerCase();
    const scope = tryRead(path.join(devDir, 'scope'));
    if (scope && scope.toLowerCase() === 'device') continue;

    if (typeLower === 'mains') {
      const online = tryRead(path.join(devDir, 'online'));
      rawParts.push(`${name}:Mains=${online ?? '?'}`);
      if (online === '1') acOnline = true;
      else if (online === '0') mainsOffline = true;
      continue;
    }

    if (LINUX_USB_AC_TYPES.has(typeLower)) {
      const online = tryRead(path.join(devDir, 'online'));
      rawParts.push(`${name}:${devType}=${online ?? '?'}`);
      if (online === '1') acOnline = true;
      // 空闲 USB-C 端口 online=0 属常态，不记为 mainsOffline
      continue;
    }

    if (typeLower === 'battery') {
      const present = tryRead(path.join(devDir, 'present'));
      if (present === '0') continue;
      hasSystemBattery = true;
      const capStr = tryRead(path.join(devDir, 'capacity'));
      const statusStr = tryRead(path.join(devDir, 'status'));
      const cap = capStr !== null && /^\d{1,3}$/.test(capStr) ? Number(capStr) : null;
      if (cap !== null && cap >= 0 && cap <= 100) batteryCapacities.push(cap);
      if (statusStr) {
        const stLower = statusStr.toLowerCase();
        if (stLower === 'discharging') batteryDischarging = true;
        else if (stLower === 'charging' || stLower === 'full' || stLower === 'not charging') batteryOnAcStatus = true;
      }
      rawParts.push(`${name}:Battery=${cap !== null ? `${cap}%` : '?'}${statusStr ? `(${statusStr})` : ''}`);
    }
  }

  const batteryPercent =
    batteryCapacities.length > 0
      ? Math.round(batteryCapacities.reduce((sum, v) => sum + v, 0) / batteryCapacities.length)
      : null;
  const raw = rawParts.join(', ').slice(0, 300);

  if (acOnline) {
    return { source: 'ac', batteryPercent, ...(raw ? { raw } : {}) };
  }
  if (!hasSystemBattery) {
    return { source: 'ac', batteryPercent: null, raw: raw || 'desktop (no battery)' };
  }
  if (batteryDischarging) {
    return { source: 'battery', batteryPercent, ...(raw ? { raw } : {}) };
  }
  if (batteryOnAcStatus) {
    return { source: 'ac', batteryPercent, ...(raw ? { raw } : {}) };
  }
  if (mainsOffline) {
    return { source: 'battery', batteryPercent, ...(raw ? { raw } : {}) };
  }
  return { source: 'unknown', batteryPercent, ...(raw ? { raw } : {}) };
}

/** 解析 Windows `xkeel-win-sandbox.exe --power-status` 输出的 JSON（`{ acOnline: boolean | null }`） */
export function parseWindowsPowerStatusOutput(stdout: string): ReadinessPowerStatus {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      source: 'unknown',
      batteryPercent: null,
      raw: '',
      warning: `${WIN_SANDBOX_HELPER_NAME} --power-status 返回空输出，无法确认电源供电状态`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        source: 'unknown',
        batteryPercent: null,
        raw: trimmed.slice(0, 300),
        warning: `${WIN_SANDBOX_HELPER_NAME} --power-status 输出格式无效，无法确认电源供电状态`,
      };
    }
    const obj = parsed as { acOnline?: unknown; batteryPercent?: unknown };
    const batteryPercent =
      typeof obj.batteryPercent === 'number' && Number.isFinite(obj.batteryPercent) && obj.batteryPercent >= 0 && obj.batteryPercent <= 100
        ? Math.round(obj.batteryPercent)
        : null;
    if (obj.acOnline === true) {
      return { source: 'ac', batteryPercent, raw: trimmed.slice(0, 300) };
    }
    if (obj.acOnline === false) {
      return { source: 'battery', batteryPercent, raw: trimmed.slice(0, 300) };
    }
    return { source: 'unknown', batteryPercent, raw: trimmed.slice(0, 300) };
  } catch {
    return {
      source: 'unknown',
      batteryPercent: null,
      raw: trimmed.slice(0, 300),
      warning: `${WIN_SANDBOX_HELPER_NAME} --power-status 返回非 JSON 内容，无法确认电源供电状态`,
    };
  }
}

/** 读取 Windows 电源状态（经 `xkeel-win-sandbox.exe --power-status` + `windowsHide: true`；缺失或失败时优雅返回 unknown + 警告） */
export async function readWindowsPowerStatus(deps: WindowsPowerStatusDeps = {}): Promise<ReadinessPowerStatus> {
  const helperBin = resolveWinSandboxHelperBin({
    ...(deps.winHelperBin !== undefined ? { winHelperBin: deps.winHelperBin } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.existsFn ? { existsFn: deps.existsFn } : {}),
    allowUncheckedExplicit: Boolean(deps.execFn),
  });
  if (!helperBin) {
    return {
      source: 'unknown',
      batteryPercent: null,
      warning: `未找到 ${WIN_SANDBOX_HELPER_NAME}，无法自动探测 Windows 电源供电状态`,
    };
  }

  const execFn =
    deps.execFn ??
    ((bin, args, execOpts) => execFileAsync(bin, [...args], { timeout: execOpts.timeout, windowsHide: execOpts.windowsHide }));
  try {
    const { stdout } = await execFn(helperBin, ['--power-status'], { timeout: 5_000, windowsHide: true });
    return parseWindowsPowerStatusOutput(stdout);
  } catch (err) {
    return {
      source: 'unknown',
      batteryPercent: null,
      warning: `调用 ${WIN_SANDBOX_HELPER_NAME} --power-status 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** 读取三端跨平台本机电源状态（macOS `pmset -g batt` / Linux `/sys/class/power_supply/` / Windows `xkeel-win-sandbox.exe --power-status`） */
export async function readPowerStatus(opts: ReadPowerStatusOptions = {}): Promise<ReadinessPowerStatus> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'darwin') {
    try {
      const execFn = opts.execPmsetFn ?? ((bin, args, execOpts) => execFileAsync(bin, [...args], execOpts));
      const { stdout } = await execFn('pmset', ['-g', 'batt'], { timeout: 5_000 });
      return parsePmsetBattOutput(stdout);
    } catch {
      return { source: 'unknown', batteryPercent: null };
    }
  }
  if (platform === 'linux') {
    return readLinuxPowerStatus(opts.linux);
  }
  if (platform === 'win32') {
    return readWindowsPowerStatus(opts.windows);
  }
  return { source: 'unknown', batteryPercent: null };
}

/** 读取本机电源状态（向后兼容旧名称，内部已委托跨平台 `readPowerStatus`） */
export async function readMacPowerStatus(platform: NodeJS.Platform = process.platform): Promise<ReadinessPowerStatus> {
  return readPowerStatus({ platform });
}

function tailText(s: string, max = 2000): string {
  return s.length > max ? `…（已截断前 ${s.length - max} 字符）\n${s.slice(-max)}` : s;
}

export async function runReadinessCheck(opts: ReadinessCheckOptions): Promise<ReadinessReport> {
  const blockers: ReadinessItem[] = [];
  const warnings: ReadinessItem[] = [];
  const checks: Record<string, unknown> = {};
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const platform = opts.platform ?? process.platform;
  const { plan, project } = opts;

  if (plan.frozenReason !== null) {
    blockers.push({
      code: 'plan_frozen',
      message: `计划已因安全事后核对异常冻结：${plan.frozenReason}`,
      hint: '请先在控制台核查主仓差异并手动解冻计划后再继续。',
    });
  }

  if (opts.stage === 'pre_dispatch') {
    // 1. 电源状态
    const power = await (opts.readPowerStatus ? opts.readPowerStatus() : readPowerStatus({ platform }));
    checks.power = power;
    if (power.source === 'battery') {
      const pctText = power.batteryPercent !== null && power.batteryPercent !== undefined ? `（当前电量 ${power.batteryPercent}%）` : '';
      warnings.push({
        code: 'power_on_battery',
        message: `当前设备正在使用电池供电${pctText}，过夜运行可能因电量耗尽或合盖休眠中断`,
        hint: '建议接通外接电源后再开启过夜续航。',
      });
    } else if (power.source === 'unknown' && power.warning) {
      warnings.push({
        code: 'power_status_unknown',
        message: power.warning,
        hint: '建议确认已接通外接电源后再开启过夜续航。',
      });
    }

    // 2. 防休眠守护可用性
    const sleepGuard = opts.sleepGuardStatus ?? new SleepGuard({ platform }).status();
    checks.sleepGuard = sleepGuard;
    if (!sleepGuard.supported) {
      warnings.push({
        code: 'sleep_guard_unsupported',
        message: sleepGuard.warning ?? `当前平台 ${platform} 不支持防休眠守护`,
        hint: '请手动关闭系统自动休眠设置，避免过夜任务中途挂起。',
      });
    }

    // 3. 目标适配器在线、登录与冷却状态
    const adapterChecks = opts.adapters ?? [];
    checks.adapters = adapterChecks.map((a) => ({
      adapter: a.adapter,
      online: a.online,
      ...(a.loggedIn !== undefined ? { loggedIn: a.loggedIn } : {}),
      cooldownUntil: a.cooldownUntilMs && a.cooldownUntilMs > nowMs ? new Date(a.cooldownUntilMs).toISOString() : null,
    }));
    for (const a of adapterChecks) {
      if (!a.online) {
        blockers.push({
          code: 'adapter_offline',
          message: `目标适配器 ${a.adapter} 当前离线或已熔断${a.detail ? `（${a.detail}）` : ''}`,
          hint: `请检查 ${a.adapter} 安装/登录状态，或在控制台重置已熔断适配器。`,
        });
      } else if (a.loggedIn === false) {
        blockers.push({
          code: 'adapter_not_logged_in',
          message: `目标适配器 ${a.adapter} 尚未完成登录鉴权`,
          hint: `请先在终端完成 ${a.adapter} 登录验证。`,
        });
      } else if (a.cooldownUntilMs && a.cooldownUntilMs > nowMs) {
        warnings.push({
          code: 'adapter_cooling_down',
          message: `目标适配器 ${a.adapter} 正处于限流冷却中（预计至 ${new Date(a.cooldownUntilMs).toISOString()}）`,
          hint: '启用过夜续航后，冷却结束将自动恢复派发。',
        });
      }
    }

    // 4. 项目 auto_in_sandbox 沙箱可用性
    const sandboxAvail = agentSandboxAvailability(platform);
    const hasSandbox = opts.osSandboxAvailable ?? (sandboxAvail.available && !agentSandboxDisabledByEnv());
    checks.osSandboxAvailable = hasSandbox;
    checks.osSandbox = sandboxAvail;
    if (project.executionMode === 'auto_in_sandbox' && !hasSandbox) {
      const detail = agentSandboxDisabledByEnv()
        ? 'XKEEL_AGENT_SANDBOX=off 已关闭 OS 沙箱'
        : (sandboxAvail.reason ?? '当前环境无可用 OS 沙箱');
      blockers.push({
        code: 'os_sandbox_unavailable',
        message: `项目配置为 auto_in_sandbox，但当前环境无可用 OS 沙箱（${detail}）`,
        hint: sandboxAvail.remediation ?? '请切换为 guarded 模式或恢复 OS 沙箱。',
      });
    }

    // 5. 无沙箱授权租期覆盖检查（AC-4.2 / AC-8.1 / Q1）
    if (opts.trustGrant && opts.trustGrant.revokedAt === null) {
      const deadlineAt =
        opts.deadlineAt ??
        (plan.overnightDeadlineAt
          ? new Date(plan.overnightDeadlineAt)
          : plan.overnightEnabled
            ? new Date(nowMs + DEFAULT_OVERNIGHT_WINDOW_MS)
            : undefined);
      const evalRes = await evaluateUnsandboxedGrant(opts.trustGrant, project.repo, {
        now,
        ...(deadlineAt ? { deadlineAt } : {}),
        ...(opts.machineIdHash ? { machineIdHash: opts.machineIdHash } : {}),
        runGit: opts.runGit ?? runSafeGit,
      });
      checks.trustGrant = evalRes;
      if (!evalRes.valid) {
        if (evalRes.reason === 'lease_insufficient_for_overnight') {
          blockers.push({
            code: 'unsandboxed_lease_insufficient',
            message: evalRes.detail ?? '无沙箱剩余租期不足以覆盖整晚过夜截止时间',
            hint: '请先在控制台续期项目无沙箱授权，或改用沙箱模式运行。',
          });
        } else {
          warnings.push({
            code: 'unsandboxed_grant_invalid',
            message: evalRes.detail ?? `项目无沙箱授权已失效（${evalRes.reason ?? 'unknown'}），派发时将自动回落 guarded 沙箱`,
            hint: '如需继续使用无沙箱模式，请先在控制台复核并重新授权。',
          });
        }
      } else if (plan.inputTrust !== 'trusted_local') {
        warnings.push({
          code: 'untrusted_plan_locked_guarded',
          message: '计划输入来源非 trusted_local，整盘任务将强制锁定在 guarded 沙箱（忽略项目无沙箱授权）',
        });
      }
    } else {
      checks.trustGrant = { enabled: false };
    }

    return { ok: blockers.length === 0, stage: 'pre_dispatch', blockers, warnings, checks };
  }

  // ───────── pre_execute（计划批准后开跑前） ─────────
  checks.planState = plan.state;
  checks.frozenReason = plan.frozenReason;

  if (plan.state !== 'EXECUTING') {
    blockers.push({
      code: 'plan_not_executing',
      message: `计划当前状态为 ${plan.state}，尚未批准进入 EXECUTING 状态`,
      hint: '请先在控制台批准计划，再执行开跑前就绪检查。',
    });
  }

  if (plan.overnightEnabled && plan.overnightDeadlineAt !== null) {
    const deadlineMs = Date.parse(plan.overnightDeadlineAt);
    checks.overnightDeadlineAt = plan.overnightDeadlineAt;
    if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
      blockers.push({
        code: 'overnight_deadline_passed',
        message: `过夜截止时间（${plan.overnightDeadlineAt}）已过`,
        hint: '请重新开启过夜续航并设置未来的截止时间。',
      });
    }
  }

  // 基线 verify_cmd 探活：强制在临时分离头 Worktree + 固定 guarded 沙箱执行，绝不继承项目无沙箱档、绝不碰主工作区
  if (!project.verify_cmd) {
    checks.verifyProbe = { skipped: true, reason: 'no_verify_cmd' };
  } else if (opts.skipVerifyProbe) {
    checks.verifyProbe = { skipped: true, reason: 'skip_requested' };
    warnings.push({
      code: 'verify_probe_skipped',
      message: '已按请求跳过基线 verify_cmd 探活检查',
      hint: '若基线分支本身测试失败，过夜任务可能会重复失败消耗重做次数。',
    });
  } else if (plan.frozenReason === null) {
    const probeRef = plan.integrationPath && existsSync(plan.integrationPath) ? planBranch(plan.id) : project.targetBranch;
    try {
      const probeRes = await withTempVerifyWorktree(
        project.repo,
        probeRef,
        async (wtPath) => {
          if (opts.runVerifyProbe) {
            return opts.runVerifyProbe(wtPath, project.verify_cmd as string);
          }
          const r = await runVerifyCmd({
            command: project.verify_cmd as string,
            worktree: wtPath,
            homeDir: opts.homeDir ?? homedir(),
            timeoutMs: opts.verifyTimeoutMs ?? 120_000,
            ...(opts.companyDir ? { extraDeniedReadDirs: [path.join(opts.companyDir, '.xkeel')] } : {}),
          });
          return {
            ok: r.exitCode === 0 && !r.timedOut,
            exitCode: r.exitCode,
            timedOut: r.timedOut,
            durationMs: r.durationMs,
            output: tailText(r.stdout + r.stderr),
          };
        },
        { copyFiles: project.worktree.copy },
      );
      checks.verifyProbe = {
        skipped: false,
        sandboxMode: 'guarded',
        ref: probeRef,
        command: project.verify_cmd,
        ...probeRes,
      };
      if (!probeRes.ok) {
        blockers.push({
          code: 'baseline_verify_failed',
          message: `基线 verify_cmd 在临时 Worktree（guarded 沙箱）中失败（exit=${probeRes.exitCode ?? 'null'}${probeRes.timedOut ? '，超时' : ''}）`,
          hint: '请先确保基线分支通过 verify_cmd，或传入 skipVerifyProbe 显式跳过探活。',
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      checks.verifyProbe = { skipped: false, sandboxMode: 'guarded', ref: probeRef, ok: false, error: msg };
      blockers.push({
        code: 'baseline_verify_error',
        message: `基线 verify_cmd 探活执行异常：${msg}`,
        hint: '请检查仓库状态、目标分支与 verify_cmd 配置。',
      });
    }
  }

  // 待决权限与任务阻塞汇总
  const tasks = opts.tasks ?? [];
  const approvalTasks = tasks.filter((t) => t.state === 'APPROVAL_PENDING').length;
  const pendingApprovals = Math.max(approvalTasks, opts.pendingApprovalsCount ?? 0);
  const needsInputTasks = tasks.filter((t) => t.state === 'NEEDS_INPUT').length;
  const blockedTasks = tasks.filter((t) => t.state === 'BLOCKED').length;
  checks.permissions = {
    inputTrust: plan.inputTrust,
    projectYamlMode: project.executionMode,
    pendingApprovals,
    needsInputTasks,
    blockedTasks,
  };
  if (pendingApprovals > 0) {
    warnings.push({
      code: 'pending_approvals',
      message: `当前有 ${pendingApprovals} 项待人工确认的高危审批`,
      hint: '建议睡前在控制台处理待决审批，避免对应分支挂起等待。',
    });
  }
  if (needsInputTasks > 0) {
    warnings.push({
      code: 'pending_questions',
      message: `当前有 ${needsInputTasks} 个任务在等待澄清答复（NEEDS_INPUT）`,
      hint: '单分支挂起不会阻断无依赖的并行任务，但该分支下游会暂停等待答复。',
    });
  }

  return { ok: blockers.length === 0, stage: 'pre_execute', blockers, warnings, checks };
}
