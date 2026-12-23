#!/usr/bin/env node
/**
 * Daemon 命令行入口：`npm run daemon`
 * 登录链接只打印到本终端（一次性、10 分钟有效）；员工进程看不到这个终端。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { normalizePathForComparison, stripWindowsVerbatimPrefix } from '@xkeel/core';

import { detectAdapters } from './adapters/registry.ts';
import { attachHostControl, hostLine, hostModeOf } from './host.ts';
import { isWindowsNamedPipePath } from './http/cli-socket.ts';
import {
  auditEnvFromEnv,
  ConfigError,
  DEFAULT_LIMITS,
  limitsFromEnv,
  resolveAuditStatus,
  resolveDataDir,
  shouldAttachRawLog,
  startDaemon,
  webDirFromEnv,
  type RunningDaemon,
} from './index.ts';
import { RawLog } from './runtime/raw-log.ts';
import { XKEEL_VERSION } from './version.ts';

/**
 * 监听非宿主模式管道 stdin 的 `shutdown\n` 优雅退出指令：
 * - 仅响应精确一行 `shutdown`（兼容 LF/CRLF），用于跨平台（尤其 Windows）优雅关闭 SQLite WAL；
 * - 严格忽略 stdin EOF（`end`/`close`），保持非宿主模式 CLI/脚本关闭 stdin 时 Daemon 不误退（见 host-mode.test.ts）。
 */
export function attachGracefulShutdownStdin(input: Readable, onShutdown: (reason: string) => void): () => void {
  let buf = '';
  let triggered = false;

  const onData = (chunk: string | Buffer): void => {
    if (triggered) return;
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    // 防止意外灌入超大无换行数据占满内存
    if (buf.length > 4096) {
      buf = buf.slice(-512);
    }
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '').trim();
      buf = buf.slice(idx + 1);
      if (line === 'shutdown') {
        triggered = true;
        cleanup();
        onShutdown('stdin shutdown 指令');
        return;
      }
    }
  };
  const onError = (): void => {
    // 忽略管道错误，绝不让 Daemon 崩溃
  };

  const cleanup = (): void => {
    input.off('data', onData);
    input.off('error', onError);
  };

  input.on('data', onData);
  input.on('error', onError);
  return cleanup;
}

const WIN_SID_RE = /^S-1-(?:\d+-){2,15}\d+$/;

/** 解析 `whoami /user /fo csv /nh` 输出中的当前用户 SID（校验严格 SID 格式防注入） */
export function parseWhoamiUserSid(stdout: string): string | null {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols: string[] = [];
    let i = 0;
    while (i < line.length) {
      if (line[i] === '"') {
        let val = '';
        i++;
        while (i < line.length) {
          if (line[i] === '"') {
            if (line[i + 1] === '"') {
              val += '"';
              i += 2;
              continue;
            }
            i++;
            break;
          }
          val += line[i++];
        }
        cols.push(val);
        while (i < line.length && line[i] !== ',') i++;
        if (line[i] === ',') i++;
      } else {
        const comma = line.indexOf(',', i);
        if (comma === -1) {
          cols.push(line.slice(i).trim());
          break;
        }
        cols.push(line.slice(i, comma).trim());
        i = comma + 1;
      }
    }
    const sid = (cols[1] ?? '').trim();
    if (WIN_SID_RE.test(sid)) return sid;
  }
  return null;
}

export interface HardenWindowsDataDirOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly userProfile?: string;
  readonly execFile?: (
    file: string,
    args: readonly string[],
    opts: { readonly encoding: 'utf8'; readonly timeout: number; readonly windowsHide: true },
  ) => string;
  readonly ensureDir?: (dir: string) => void;
  readonly warn?: (message: string) => void;
  readonly log?: (message: string) => void;
}

export interface HardenWindowsDataDirResult {
  readonly status: 'skipped_non_windows' | 'inside_user_profile' | 'hardened' | 'warned';
  readonly warning?: string;
}

/**
 * Windows 运行态目录安全检查（AC-5 / design.md §4）：
 * 若在 Windows 下且 `dataDir` 位于 `%USERPROFILE%` 之外，尝试通过 `whoami` + `icacls.exe`
 * 收紧 NTFS ACL 为仅当前用户 SID 与内置 `SYSTEM`（`*S-1-5-18`）可读写；失败时记录清晰警告，绝不崩溃。
 */
export function hardenWindowsDataDirAcl(dataDir: string, opts: HardenWindowsDataDirOptions = {}): HardenWindowsDataDirResult {
  const targetPlatform = opts.platform ?? process.platform;
  if (targetPlatform !== 'win32') return { status: 'skipped_non_windows' };

  const env = opts.env ?? process.env;
  const userProfile = opts.userProfile ?? env.USERPROFILE?.trim() ?? homedir();
  const normData = normalizePathForComparison(dataDir, { platform: 'win32' });
  const normProfile = normalizePathForComparison(userProfile, { platform: 'win32' });

  const insideProfile =
    normProfile.length > 0 &&
    (normData === normProfile || (normProfile.endsWith('/') ? normData.startsWith(normProfile) : normData.startsWith(`${normProfile}/`)));
  if (insideProfile) {
    return { status: 'inside_user_profile' };
  }

  const warn = opts.warn ?? ((m: string) => console.warn(m));
  const log = opts.log ?? ((m: string) => console.log(m));
  const ensureDir = opts.ensureDir ?? ((dir: string) => mkdirSync(dir, { recursive: true }));
  const execFn =
    opts.execFile ??
    ((file, args, execOpts) => execFileSync(file, [...args], execOpts));

  const systemRoot = env.SystemRoot?.trim() || 'C:\\Windows';
  const whoamiBin = path.win32.join(systemRoot, 'System32', 'whoami.exe');
  const icaclsBin = path.win32.join(systemRoot, 'System32', 'icacls.exe');
  const strippedDir = stripWindowsVerbatimPrefix(dataDir);
  const cleanDir = /^[A-Za-z]:[\\/]+$/.test(strippedDir) ? `${strippedDir[0]}:\\` : strippedDir.replace(/[\\/]+$/, '');

  try {
    ensureDir(cleanDir);
    const whoamiOut = execFn(whoamiBin, ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    });
    const sid = parseWhoamiUserSid(whoamiOut);
    if (!sid) {
      throw new Error('未能从 whoami 解析出当前用户 SID');
    }
    execFn(
      icaclsBin,
      [cleanDir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'],
      {
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
      },
    );
    log(`[xkeel] 运行态目录位于 %USERPROFILE% 之外，已自动收紧 NTFS ACL 为仅当前用户与 SYSTEM 访问：${cleanDir}`);
    return { status: 'hardened' };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const warning = `[xkeel] ⚠️ 运行态目录 ${dataDir} 位于 %USERPROFILE% 之外，自动收紧 NTFS ACL 失败（${detail}）。请手动限制该目录仅当前用户可读，避免本机其他账户访问凭据与数据库。`;
    warn(warning);
    return { status: 'warned', warning };
  }
}

async function runMain(): Promise<void> {
  const cliFlags = parseArgs({
    args: process.argv.slice(2),
    strict: false,
    options: {
      'data-dir': { type: 'string' },
      'company-dir': { type: 'string' },
      port: { type: 'string' },
    },
  }).values;

  const dataDir = resolveDataDir(typeof cliFlags['data-dir'] === 'string' ? cliFlags['data-dir'] : undefined);
  hardenWindowsDataDirAcl(dataDir);
  const explicitCompanyDir = typeof cliFlags['company-dir'] === 'string' ? cliFlags['company-dir'] : undefined;
  const portRaw = typeof cliFlags.port === 'string' ? cliFlags.port : process.env.XKEEL_PORT;
  const port = portRaw !== undefined && portRaw !== '' ? Number(portRaw) : 3737;
  // 宿主模式（桌面壳拉起）：登录链接只经私有 stdout 交给壳，见 host.ts
  const hostMode = hostModeOf(process.env);
  if (hostMode === 'invalid') {
    console.error('[xkeel] XKEEL_HOST 只支持 desktop（由桌面壳设置）；不用桌面壳时请不要设置它。');
    process.exit(1);
  }
  const webDir = webDirFromEnv();
  const only = process.env.XKEEL_ADAPTERS?.split(',').map((s) => s.trim()).filter(Boolean);
  console.log(`[xkeel] XKeel ${XKEEL_VERSION}：正在检测本机 Agent 工具…`);
  const sandboxOff = process.env.XKEEL_AGENT_SANDBOX === 'off';
  let auditEnv;
  try {
    auditEnv = auditEnvFromEnv(process.env);
  } catch (e) {
    if (hostMode) console.log(hostLine('FATAL', { code: 'config_invalid' }));
    console.error(`[xkeel] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  // 仅在未设置全局急停且未显式禁用 XKEEL_RAW_LOG=off 时挂载 RawLog 实例（构造不落盘；由单轮 recordRawLog 门控）
  const rawLog = shouldAttachRawLog(auditEnv) ? new RawLog({ dataDir, retentionDays: auditEnv.rawLogRetentionDays ?? 14 }) : null;
  const initialAudit = resolveAuditStatus(auditEnv);
  const detect = () => detectAdapters({
    approvalWaitMs: limitsFromEnv().approvalWaitMs ?? DEFAULT_LIMITS.approvalWaitMs,
    osSandbox: sandboxOff ? null : { protectDirs: [dataDir] },
    rawLog,
    ...(only?.length ? { only } : {}),
  });
  const { adapters, tools, sandboxed } = await detect();
  for (const t of tools) {
    const state = !t.probe.installed ? '未安装' : !t.probe.loggedIn ? '已安装但未登录（请先在终端登录该工具）' : t.unusable ? `不可用：${t.unusable}` : '可用';
    console.log(`[xkeel]   ${t.key}：${state}${t.probe.version ? `（${t.probe.version}）` : ''}`);
  }
  console.log(
    sandboxed
      ? '[xkeel] Agent 进程运行在 OS 沙箱中（只能写本任务 Worktree，不能读 ~/.ssh、Daemon 凭据等）'
      : `[xkeel] ⚠️ Agent 进程未启用 OS 沙箱（${sandboxOff ? 'XKEEL_AGENT_SANDBOX=off' : '当前平台 OS 沙箱不可用'}），安全只依赖意图层拦截`,
  );
  console.log(
    initialAudit.level === 'off' && !initialAudit.rawLogEnabled
      ? '[xkeel] 本地审计与原始事件日志默认关闭（设置 XKEEL_AUDIT_LEVEL=metrics 仅记录轻量结构化埋点，或 full 同时开启强脱敏原始帧日志）'
      : `[xkeel] 本地审计：level=${initialAudit.level}，原始事件日志=${initialAudit.rawLogEnabled ? `${path.join(dataDir, 'runs')}（已脱敏，保留 ${initialAudit.rawLogRetentionDays} 天）` : '关闭'}${initialAudit.eventsRetentionDays ? `，events 保留 ${initialAudit.eventsRetentionDays} 天` : '，events 不自动清理'}`,
  );
  let daemon: RunningDaemon;
  try {
    daemon = await startDaemon({
      dataDir,
      ...(explicitCompanyDir ? { companyDir: explicitCompanyDir } : {}),
      port,
      adapters,
      tools,
      redetect: detect,
      rawLog,
      auditEnv,
      webDir,
    });
  } catch (e) {
    if (hostMode && (e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      console.log(hostLine('FATAL', { code: 'port_in_use', port }));
      process.exit(2);
    }
    if (hostMode && e instanceof ConfigError) console.log(hostLine('FATAL', { code: 'config_invalid' }));
    if (!(e instanceof ConfigError)) throw e;
    console.error(`[xkeel] ${e.message}`);
    console.error('[xkeel] 工作区配置无效，请按上面的提示修改 .xkeel/ 下的文件后重启（格式见 packages/daemon/README.md）。');
    process.exit(1);
  }
  if (daemon.mode === 'setup') {
    console.log(`[xkeel] ${daemon.setupProblem}`);
    console.log('[xkeel] 打开下面的登录链接换一个目录，或用环境变量 XKEEL_COMPANY_DIR 指定后重启。');
  } else {
    console.log(`[xkeel] ${daemon.initialized ? '已准备好工作区' : '工作区目录'}：${daemon.companyDir}`);
    const effectiveAudit = daemon.orchestrator.auditStatus();
    if (
      effectiveAudit.level !== initialAudit.level ||
      effectiveAudit.rawLogEnabled !== initialAudit.rawLogEnabled ||
      effectiveAudit.eventsRetentionDays !== initialAudit.eventsRetentionDays ||
      effectiveAudit.rawLogRetentionDays !== initialAudit.rawLogRetentionDays
    ) {
      console.log(
        `[xkeel] 本地审计（含工作区配置）：level=${effectiveAudit.level}，原始事件日志=${effectiveAudit.rawLogEnabled ? `开启（保留 ${effectiveAudit.rawLogRetentionDays} 天）` : '关闭'}${effectiveAudit.eventsRetentionDays ? `，events 保留 ${effectiveAudit.eventsRetentionDays} 天` : '，events 不自动清理'}`,
      );
    }
  }
  if (!adapters.size) console.log('[xkeel] 提示：没有可用的 Agent 工具，任务会停在 QUEUED。安装并登录 claude、codex 或 agy 后，在控制台点「重新检测」。');

  if (!existsSync(path.join(webDir, 'index.html'))) {
    console.log(
      process.env.XKEEL_WEB_DIR?.trim()
        ? `[xkeel] 提示：XKEEL_WEB_DIR 指向的目录里没有 Web 控制台（${webDir}）。`
        : '[xkeel] 提示：Web 控制台尚未构建，请先在仓库根目录运行 npm run build，再打开登录链接。',
    );
  }
  console.log(`[xkeel] Daemon 已启动：http://127.0.0.1:${daemon.port}（仅本机）`);
  if (daemon.cliSocketPath) {
    console.log(
      isWindowsNamedPipePath(daemon.cliSocketPath)
        ? `[xkeel] 本地 CLI Named Pipe：${daemon.cliSocketPath}（仅本机当前安全上下文，仅只读查询与普通派活）`
        : `[xkeel] 本地 CLI Socket：${daemon.cliSocketPath}（0600，仅只读查询与普通派活）`,
    );
  }
  console.log(`[xkeel] 只读密钥文件：${daemon.readKeyFile}`);
  if (!hostMode) console.log(`[xkeel] 登录链接（一次性，10 分钟内有效，请勿分享）：\n  ${daemon.loginUrl}`);

  let closing = false;
  let detachStdinShutdown: (() => void) | null = null;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    detachStdinShutdown?.();
    detachStdinShutdown = null;
    console.log(`[xkeel] 收到 ${signal}，正在关闭…`);
    await daemon.close();
    await Promise.all([...adapters.values()].map((a) => a.close()));
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  if (process.platform === 'win32') {
    process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
  }
  if (hostMode) {
    console.log(hostLine('READY', { port: daemon.port, loginUrl: daemon.loginUrl, mode: daemon.mode, readKeyFile: daemon.readKeyFile, version: XKEEL_VERSION }));
    attachHostControl({
      input: process.stdin,
      write: (line) => console.log(line),
      login: () => daemon.newLoginUrl(),
      shutdown: (reason) => void shutdown(reason === 'host' ? '桌面壳关闭指令' : '桌面壳断开（stdin 关闭）'),
      warn: (m) => console.error(m),
    });
  } else if (!process.stdin.isTTY) {
    // 非宿主模式下经管道接收 `shutdown\n` 优雅退出（供 supervisor / Windows 控制通道使用；EOF 不触发退出）
    detachStdinShutdown = attachGracefulShutdownStdin(process.stdin, (reason) => void shutdown(reason));
  }
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const canonical = (p: string): string => {
    try {
      return normalizePathForComparison(stripWindowsVerbatimPrefix(realpathSync.native(p)));
    } catch {
      return normalizePathForComparison(path.resolve(p));
    }
  };
  return canonical(fileURLToPath(import.meta.url)) === canonical(entry);
}

if (isMainEntry()) {
  void runMain();
}
