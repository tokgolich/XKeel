import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AgentRuntimeAdapter } from '@xkeel/core';

import { Sessions } from './auth/sessions.ts';
import type { DetectedTool } from './adapters/registry.ts';
import { BotChatDesk } from './company/bot-chat.ts';
import { discoverCompanyDir, persistCompanyPointer } from './cli/company-discovery.ts';
import { AutomationScheduler } from './runtime/automations.ts';
import {
  auditEnvFromEnv,
  resolveAuditStatus,
  resolveBuildAnchor,
  resolveEffectiveAudit,
  shouldAttachRawLog,
  warmupBuildAnchor,
  type AuditEnvConfig,
  type AuditLevel,
  type AuditStatusSnapshot,
  type BuildAnchor,
  type CompanyAuditConfig,
  type EffectiveAudit,
  type FreezeVerdict,
  type ReasonCode,
  type TaskKind,
  type TaskPhase,
  type ToolCallSummary,
  type TurnPurpose,
} from './runtime/audit.ts';
import { ProposalDesk } from './company/proposals.ts';
import { ConfigStore } from './config/company-config.ts';
import { createCompany } from './config/company-repo.ts';
import { Store } from './db/store.ts';
import { Workflow } from './domain/workflow.ts';
import { EventBus } from './events/bus.ts';
import { createApp } from './http/app.ts';
import { cleanupCliSocketFile, createCliSocketFetchHandler, prepareCliSocketPath, resolveCliSocketPath } from './http/cli-socket.ts';
import { createSetupApp } from './http/setup-app.ts';
import { serve, serveUnix } from './http/node-server.ts';
import { Orchestrator, type OrchestratorLimits } from './runtime/orchestrator.ts';
import type { RawLog } from './runtime/raw-log.ts';

export { ConfigStore, ConfigError, loadCompanyConfig } from './config/company-config.ts';
export { Orchestrator, DEFAULT_LIMITS, CommandRejectedError, CommandInvalidError } from './runtime/orchestrator.ts';
export { createApp } from './http/app.ts';
export { resolveCliSocketPath, createCliSocketFetchHandler, isCliSocketRouteAllowed } from './http/cli-socket.ts';
export { Sessions, SESSION_COOKIE } from './auth/sessions.ts';
export { Store } from './db/store.ts';
export { EventBus } from './events/bus.ts';
export { Workflow } from './domain/workflow.ts';
export { serve, serveUnix } from './http/node-server.ts';
export { runCli } from './cli/commands.ts';
export { SupervisorController, buildSecureNodeArgs, spawnBackgroundSupervisor } from './cli/supervisor.ts';
export { discoverCompanyDir, ensureCompanyInitialized, assertNoCompanyConflict, CompanyDiscoveryError } from './cli/company-discovery.ts';
export { auditEnvFromEnv, resolveAuditStatus, resolveBuildAnchor, resolveEffectiveAudit, shouldAttachRawLog };
export type { AuditEnvConfig, AuditLevel, AuditStatusSnapshot, BuildAnchor, CompanyAuditConfig, EffectiveAudit, FreezeVerdict, ReasonCode, TaskKind, TaskPhase, ToolCallSummary, TurnPurpose };
export type {
  ApprovalRow,
  BossOverride,
  BotThreadRow,
  ChatImageAttachment,
  ChatMessage,
  ChatMessageMeta,
  ChatStepSummary,
  DeliverableStatusFilter,
  DeliverableTaskRecord,
  DiffFile,
  PlanRow,
  PlanTimelineEvents,
  ProposalRow,
  RecentEventsPage,
  TaskRow,
  UsageGroup,
  UsageGroupBy,
  UsageTotals,
} from './db/store.ts';
export type {
  ConcurrencySnapshot,
  MergePreviewExcludedTask,
  MergePreviewIncludedTask,
  PlanMergePreview,
  ProjectReadinessReport,
} from './runtime/orchestrator.ts';
export type { ReadinessItem, ReadinessReport } from './runtime/readiness.ts';
export type {
  CreateProjectResponse,
  DeliverableItem,
  DeliverableStatus,
  DeliverablesResponse,
  DiagnosticsBackupEntry,
  DiagnosticsResponse,
  KnowledgeEntryView,
  KnowledgeListResponse,
  OverviewSleepGuard,
  PatchCompanyResponse,
  PatchProjectResponse,
  PlanTimelineResponse,
  RecentEventsResponse,
} from './http/harbor-routes.ts';
export type { StoredEvent } from './events/bus.ts';
export type { KnowledgeHit } from './company/knowledge.ts';

export interface DaemonOptions {
  /** 运行态目录，默认 ~/.xkeel（可用 XKEEL_DATA_DIR 覆盖） */
  readonly dataDir?: string;
  /** 默认 3737；传 0 由系统分配 */
  readonly port?: number;
  /** 公司目录（含 `.xkeel/` 配置）：参数 > XKEEL_COMPANY_DIR > 上次向导创建的目录 > ~/XKeel/company。不存在公司时进入向导模式 */
  readonly companyDir?: string;
  /** 控制台静态文件目录，默认 packages/web/dist；null 不托管 */
  readonly webDir?: string | null;
  /** 本机工具探测结果（向导里展示、判断能否当总控） */
  readonly tools?: readonly DetectedTool[];
  /** 已接入的适配器（按员工配置的 adapter 键索引）；命令行入口由 detectAdapters 探测，测试注入 StubAdapter */
  readonly adapters?: ReadonlyMap<string, AgentRuntimeAdapter>;
  readonly limits?: Partial<OrchestratorLimits>;
  /** 测试用：注入定时自动化的时钟（注入后不起计时器，由测试手动 tick） */
  readonly automationClock?: () => number;
  /** 监听 .xkeel/ 变化热加载配置，默认开启 */
  readonly watchConfig?: boolean;
  /** 原始事件日志（适配器写入；这里负责过期清理，并在轮次开始事件里给出文件路径） */
  readonly rawLog?: RawLog | null;
  /** M1.5 P0 本地审计环境变量配置（未传时默认关闭；若仅显式传入启用的 rawLog 则保留兼容开启） */
  readonly auditEnv?: AuditEnvConfig;
  /** 可注入构建锚点（测试非 Git 环境用） */
  readonly buildAnchor?: BuildAnchor;
  /** 本地 CLI Unix Socket（默认 true 按 resolveCliSocketPath(dataDir) 自动监听；传 false 关闭） */
  readonly cliSocket?: boolean | string;
}

/** 运行态目录：参数 > XKEEL_DATA_DIR > ~/.xkeel */
export function resolveDataDir(dataDir?: string): string {
  return path.resolve(dataDir ?? process.env.XKEEL_DATA_DIR ?? path.join(homedir(), '.xkeel'));
}

/** packages/web/dist（与本文件的相对位置固定） */
export const DEFAULT_WEB_DIR = fileURLToPath(new URL('../../web/dist', import.meta.url));

/** Web 控制台目录：XKEEL_WEB_DIR（桌面安装包把它指向包内产物，Phase 3c §6.1），否则仓库里的 packages/web/dist */
export function webDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.XKEEL_WEB_DIR?.trim();
  return v ? path.resolve(v) : DEFAULT_WEB_DIR;
}

/** 公司目录：参数 > XKEEL_COMPANY_DIR > <dataDir>/last-company-dir（失效自动作废回落） > ~/XKeel/company */
export function resolveCompanyDir(dataDir: string, companyDir?: string, opts?: { readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv }): string {
  return discoverCompanyDir({
    dataDir,
    ...(companyDir !== undefined ? { explicitCompanyDir: companyDir } : {}),
    ...(opts?.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    ...(opts?.env !== undefined ? { env: opts.env } : {}),
  }).companyDir;
}

const inside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** 运行态目录（含 daemon.token）与公司目录不能互相包含（公司模型修订 §3 约束） */
export function assertSeparateDirs(dataDir: string, companyDir: string): void {
  if (inside(dataDir, companyDir) || inside(companyDir, dataDir)) {
    throw new Error(`运行态目录 ${dataDir} 与公司目录 ${companyDir} 不能互相包含（运行态目录里有 Daemon 凭据，员工能读到公司目录）`);
  }
}

function envMs(name: string, unit: number): number | undefined {
  const v = process.env[name];
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`环境变量 ${name} 必须是正数`);
  return n * unit;
}

/** 读取 .env.example 中登记的护栏变量（未设置则用 RFC 默认值） */
export function limitsFromEnv(): Partial<OrchestratorLimits> {
  const out: { -readonly [K in keyof OrchestratorLimits]?: number } = {};
  const set = (k: keyof OrchestratorLimits, v: number | undefined): void => {
    if (v !== undefined) out[k] = v;
  };
  set('maxManagerWakes', envMs('XKEEL_MAX_MANAGER_WAKES', 1));
  set('turnTimeoutMs', envMs('XKEEL_TURN_TIMEOUT_SECONDS', 1000));
  set('verifyTimeoutMs', envMs('XKEEL_VERIFY_TIMEOUT_SECONDS', 1000));
  set('approvalWaitMs', envMs('XKEEL_APPROVAL_WAIT_SECONDS', 1000));
  return out;
}

export interface RunningDaemon {
  readonly port: number;
  readonly loginUrl: string;
  /** 再签发一个一次性登录链接（宿主模式下由桌面壳经私有 stdin 索取；规则同 loginUrl） */
  newLoginUrl(): string;
  readonly readKeyFile: string;
  /** 本地 0600 CLI Unix Socket 路径（关闭时为 null） */
  readonly cliSocketPath: string | null;
  /** setup：向导模式（还没有公司）；running：正常模式 */
  readonly mode: 'setup' | 'running';
  readonly companyDir: string;
  /** 向导模式下访问会抛错 */
  readonly orchestrator: Orchestrator;
  readonly config: ConfigStore;
  readonly chief: BotChatDesk;
  readonly automations: AutomationScheduler;
  /** 运行态存储（测试与诊断用的只读查询） */
  readonly store: Store;
  close(): Promise<void>;
}

interface Booted {
  readonly config: ConfigStore;
  readonly orchestrator: Orchestrator;
  readonly chief: BotChatDesk;
  readonly automations: AutomationScheduler;
}

/** 启动 Daemon：只监听 127.0.0.1（RFC §1.3-4），任何情况下不对外网开放 */
export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const dataDir = resolveDataDir(options.dataDir);
  let companyDir = resolveCompanyDir(dataDir, options.companyDir);
  assertSeparateDirs(dataDir, companyDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const bus = new EventBus();
  const store = new Store(path.join(dataDir, 'xkeel.db'), bus);
  // 原始事件日志与可选 events 保留期：启动时和之后每天清理一次过期记录
  // 缺省 auditEnv 时读取 process.env（RawLog 实例仅表示具备写盘能力，绝不自动抬升审计档位；N-1 / M-2）
  const rawLog = options.rawLog ?? null;
  const effectiveAuditEnv: AuditEnvConfig = options.auditEnv ?? auditEnvFromEnv(process.env);
  let running: Booted | null = null;
  const cleanRawLog = (): void => {
    const companyAudit = (running as Booted | null)?.config.snapshot.company.audit;
    const rawDays = effectiveAuditEnv.rawLogRetentionDays ?? companyAudit?.rawLogRetentionDays ?? rawLog?.retentionDays ?? 14;
    if (rawLog?.enabled) {
      try {
        rawLog.cleanup(new Date(), rawDays);
      } catch (e) {
        console.error('[xkeel] 原始事件日志清理失败：', e);
      }
    }
    const eventsDays = effectiveAuditEnv.eventsRetentionDays ?? companyAudit?.eventsRetentionDays ?? null;
    if (eventsDays !== null && eventsDays > 0) {
      try {
        store.pruneEventsOlderThan(eventsDays);
      } catch (e) {
        console.error('[xkeel] 历史事件清理失败：', e);
      }
    }
  };
  cleanRawLog();
  const rawLogTimer = setInterval(cleanRawLog, 24 * 3600_000);
  rawLogTimer.unref();
  // 上次异常退出时仍在进行的轮次：进程已不在，台账标为 interrupted（已花的 Token 保留）
  store.markInterruptedUsage();
  const sessions = new Sessions();
  const readKeyFile = sessions.writeReadKeyFile(dataDir);
  const workflow = new Workflow(store);
  let port = options.port ?? 3737;
  const webDir = options.webDir === undefined ? DEFAULT_WEB_DIR : options.webDir;

  /** 加载公司配置并启动编排器（启动时或向导完成后各调用一次） */
  const boot = (): Booted => {
    const config = new ConfigStore(companyDir, { dataDir });
    config.onChange((e) =>
      store.appendEvent(
        e.ok
          ? { entityType: 'system', entityId: 'config', type: 'config.reloaded', payload: {} }
          : { entityType: 'system', entityId: 'config', type: 'config.invalid', payload: { issues: e.error.issues } },
      ),
    );
    const orchestrator = new Orchestrator({
      store,
      workflow,
      config,
      adapters: options.adapters ?? new Map(),
      dataDir,
      mcpUrl: () => `http://127.0.0.1:${port}/mcp`,
      limits: { ...limitsFromEnv(), ...options.limits },
      rawLog: rawLog?.enabled ? rawLog : null,
      auditEnv: effectiveAuditEnv,
      ...(options.buildAnchor ? { buildAnchor: options.buildAnchor } : {}),
    });
    const proposals = new ProposalDesk({ store, config, orchestrator, dataDir });
    const chief = new BotChatDesk({ store, bus, config, orchestrator, proposals, mcpUrl: () => `http://127.0.0.1:${port}/mcp` });
    const automations = new AutomationScheduler({ store, bus, config, orchestrator, ...(options.automationClock ? { now: options.automationClock, autoTick: false } : {}) });
    running = { config, orchestrator, chief, automations };
    if (!options.buildAnchor && resolveEffectiveAudit(effectiveAuditEnv, config.snapshot.company.audit).level !== 'off') {
      warmupBuildAnchor();
    }
    if (options.watchConfig ?? true) config.watch();
    return running;
  };

  const buildApp = (): { fetch: (req: Request) => Response | Promise<Response> } =>
    running
      ? createApp({ store, bus, sessions, workflow, orchestrator: running.orchestrator, config: running.config, chief: running.chief, automations: running.automations, port, dataDir, webDir })
      : createSetupApp({
          port,
          webDir,
          sessions,
          defaultDir: companyDir,
          tools: options.tools ?? [],
          onCreate: async (input) => {
            const dir = path.resolve(input.dir);
            assertSeparateDirs(dataDir, dir);
            await createCompany({ dir, name: input.name, mission: input.mission, chief: { name: input.chief.name, adapter: input.chief.adapter, ...(input.chief.model ? { model: input.chief.model } : {}) } });
            persistCompanyPointer(dataDir, dir);
            companyDir = dir;
            const booted = boot();
            app = buildApp();
            await booted.orchestrator.recover();
            booted.automations.start();
            store.appendEvent({ entityType: 'system', entityId: 'company', type: 'company.created', payload: { name: input.name } });
          },
        });

  const hasCompany = existsSync(path.join(companyDir, '.xkeel', 'company.yaml'));
  try {
    // 有 company.yaml 但配置无效：仍然抛 ConfigError（不进向导，避免覆盖老板的配置）
    if (hasCompany) {
      boot();
      // boot 后再执行一次清理，确保 company.yaml 内的 audit.eventsRetentionDays / rawLogRetentionDays 立即生效
      cleanRawLog();
    }
  } catch (e) {
    store.close();
    throw e;
  }

  // 端口为 0 时先占位拿到实际端口，再构建依赖端口的 Host / Origin 白名单
  let app = buildApp();
  let server: Server;
  try {
    server = await serve((req) => app.fetch(req), { host: '127.0.0.1', port });
  } catch (e) {
    clearInterval(rawLogTimer);
    (running as Booted | null)?.config.close();
    store.close();
    throw e;
  }
  const addr = server.address();
  if (addr && typeof addr === 'object' && addr.port !== port) {
    port = addr.port;
    app = buildApp();
  }

  let cliServer: Server | null = null;
  let cliSocketPath: string | null = null;
  if (options.cliSocket !== false) {
    const resolvedSocket =
      typeof options.cliSocket === 'string'
        ? { socketPath: path.resolve(options.cliSocket), fallbackDir: null, isFallback: false }
        : resolveCliSocketPath(dataDir);
    const allowSkipOnBusy = options.cliSocket === undefined && options.port === 0;
    try {
      await prepareCliSocketPath(resolvedSocket);
      cliServer = await serveUnix(
        createCliSocketFetchHandler((req) => app.fetch(req)),
        { socketPath: resolvedSocket.socketPath },
      );
      cliSocketPath = resolvedSocket.socketPath;
    } catch (e) {
      if (allowSkipOnBusy && (e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        // 同 dataDir 下并行启动临时随机端口测试实例时，保留首个活跃实例的 cli.sock 不覆盖
        cliServer = null;
        cliSocketPath = null;
      } else {
        clearInterval(rawLogTimer);
        (running as Booted | null)?.config.close();
        await new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        });
        store.close();
        throw e;
      }
    }
  }

  // 重启对账在端口确定之后（派发的轮次需要正确的 MCP 地址）
  await (running as Booted | null)?.orchestrator.recover();
  // 定时自动化在重启对账之后开始检查（Daemon 停机期间错过的触发点按补跑规则处理）
  (running as Booted | null)?.automations.start();

  const newLoginUrl = (): string => `http://127.0.0.1:${port}/auth/login?nonce=${sessions.issueLoginNonce()}`;
  const loginUrl = newLoginUrl();
  store.appendEvent({ entityType: 'system', entityId: 'daemon', type: 'daemon.started', payload: { port, mode: running ? 'running' : 'setup', ...(cliSocketPath ? { cliSocketPath } : {}) } });

  const need = (): Booted => {
    if (!running) throw new Error('Daemon 处于向导模式：还没有公司');
    return running;
  };
  return {
    port,
    loginUrl,
    newLoginUrl,
    readKeyFile,
    cliSocketPath,
    get mode() {
      return running ? 'running' : 'setup';
    },
    get companyDir() {
      return companyDir;
    },
    get orchestrator() {
      return need().orchestrator;
    },
    get config() {
      return need().config;
    },
    get chief() {
      return need().chief;
    },
    get automations() {
      return need().automations;
    },
    store,
    close: async () => {
      clearInterval(rawLogTimer);
      const r = running as Booted | null;
      r?.config.close();
      await r?.automations.close();
      await r?.chief.close();
      await r?.orchestrator.close();
      if (cliServer) {
        const unixServer = cliServer;
        cliServer = null;
        await new Promise<void>((resolve) => {
          unixServer.closeAllConnections();
          unixServer.close(() => resolve());
        });
      }
      if (cliSocketPath) {
        cleanupCliSocketFile(cliSocketPath);
      }
      await new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => {
          store.close();
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
