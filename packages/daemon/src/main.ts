#!/usr/bin/env node
/**
 * Daemon 命令行入口：`npm run daemon`
 * 登录链接只打印到本终端（一次性、10 分钟有效）；员工进程看不到这个终端。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { detectAdapters } from './adapters/registry.ts';
import { attachHostControl, hostLine, hostModeOf } from './host.ts';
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
const { adapters, tools, sandboxed } = await detectAdapters({
  approvalWaitMs: limitsFromEnv().approvalWaitMs ?? DEFAULT_LIMITS.approvalWaitMs,
  osSandbox: sandboxOff ? null : { protectDirs: [dataDir] },
  rawLog,
  ...(only?.length ? { only } : {}),
});
for (const t of tools) {
  const state = !t.probe.installed ? '未安装' : !t.probe.loggedIn ? '已安装但未登录（请先在终端登录该工具）' : t.unusable ? `不可用：${t.unusable}` : '可用';
  console.log(`[xkeel]   ${t.key}：${state}${t.probe.version ? `（${t.probe.version}）` : ''}`);
}
console.log(
  sandboxed
    ? '[xkeel] Agent 进程运行在 OS 沙箱中（只能写本任务 Worktree，不能读 ~/.ssh、Daemon 凭据等）'
    : `[xkeel] ⚠️ Agent 进程未启用 OS 沙箱（${sandboxOff ? 'XKEEL_AGENT_SANDBOX=off' : '当前平台不支持 sandbox-exec'}），安全只依赖意图层拦截`,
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
  console.error('[xkeel] 公司配置无效，请按上面的提示修改 .xkeel/ 下的文件后重启（格式见 packages/daemon/README.md）。');
  process.exit(1);
}
if (daemon.mode === 'setup') {
  console.log(`[xkeel] 还没有公司：已进入创建向导模式，打开下面的登录链接完成创建（默认公司目录 ${daemon.companyDir}）`);
} else {
  console.log(`[xkeel] 公司目录：${daemon.companyDir}`);
  const effectiveAudit = daemon.orchestrator.auditStatus();
  if (
    effectiveAudit.level !== initialAudit.level ||
    effectiveAudit.rawLogEnabled !== initialAudit.rawLogEnabled ||
    effectiveAudit.eventsRetentionDays !== initialAudit.eventsRetentionDays ||
    effectiveAudit.rawLogRetentionDays !== initialAudit.rawLogRetentionDays
  ) {
    console.log(
      `[xkeel] 本地审计（含公司配置）：level=${effectiveAudit.level}，原始事件日志=${effectiveAudit.rawLogEnabled ? `开启（保留 ${effectiveAudit.rawLogRetentionDays} 天）` : '关闭'}${effectiveAudit.eventsRetentionDays ? `，events 保留 ${effectiveAudit.eventsRetentionDays} 天` : '，events 不自动清理'}`,
    );
  }
}
if (!adapters.size) console.log('[xkeel] 提示：没有可用的 Agent 工具，任务会停在 QUEUED。安装并登录 claude、agy 或 codex 后重启 Daemon。');

if (!existsSync(path.join(webDir, 'index.html'))) {
  console.log(
    process.env.XKEEL_WEB_DIR?.trim()
      ? `[xkeel] 提示：XKEEL_WEB_DIR 指向的目录里没有 Web 控制台（${webDir}）。`
      : '[xkeel] 提示：Web 控制台尚未构建，请先在仓库根目录运行 npm run build，再打开登录链接。',
  );
}
console.log(`[xkeel] Daemon 已启动：http://127.0.0.1:${daemon.port}（仅本机）`);
if (daemon.cliSocketPath) console.log(`[xkeel] 本地 CLI Socket：${daemon.cliSocketPath}（0600，仅只读查询与普通派活）`);
console.log(`[xkeel] 只读密钥文件：${daemon.readKeyFile}`);
if (!hostMode) console.log(`[xkeel] 老板登录链接（一次性，10 分钟内有效，请勿分享）：\n  ${daemon.loginUrl}`);

let closing = false;
const shutdown = async (signal: string): Promise<void> => {
  if (closing) return;
  closing = true;
  console.log(`[xkeel] 收到 ${signal}，正在关闭…`);
  await daemon.close();
  await Promise.all([...adapters.values()].map((a) => a.close()));
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
if (hostMode) {
  console.log(hostLine('READY', { port: daemon.port, loginUrl: daemon.loginUrl, mode: daemon.mode, readKeyFile: daemon.readKeyFile, version: XKEEL_VERSION }));
  attachHostControl({
    input: process.stdin,
    write: (line) => console.log(line),
    login: () => daemon.newLoginUrl(),
    shutdown: (reason) => void shutdown(reason === 'host' ? '桌面壳关闭指令' : '桌面壳断开（stdin 关闭）'),
    warn: (m) => console.error(m),
  });
}
