/**
 * 极简 `xkeel` CLI 命令实现（AC-11 / AC-12 / design.md §3.4）：
 * - 零新增第三方依赖，严格使用 Node v26 原生 `util.parseArgs`；
 * - 4 个命令：`run`、`status`、`diff`、`approve`（严格只读，绝不输出登录链接/nonce，绝不执行审批写入）；
 * - 严禁 `--mode unsandboxed` 与 `--auto-approve-plan`（立即报错拒绝并指引前往 Web 控制台）；
 * - 不传 `--mode` 时继承项目已有控制台无沙箱租期（且绝不刷新 `last_used_at`）。
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { probeUnixSocketAlive, resolveCliSocketPath } from '../http/cli-socket.ts';
import { XKEEL_VERSION } from '../version.ts';
import { CliHttpError, CliSocketClient } from './client.ts';
import { assertNoCompanyConflict, CompanyDiscoveryError, discoverCompanyDir, locateCompany } from './company-discovery.ts';
import { DAEMON_LOG_FILE, spawnBackgroundSupervisor } from './supervisor.ts';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ALLOWED_ADAPTERS = new Set(['claude', 'codex', 'agy']);

export interface CliRuntimeContext {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly spawnSupervisor?: typeof spawnBackgroundSupervisor;
  readonly startupTimeoutMs?: number;
}

interface SetupInfo {
  readonly mode: 'setup' | 'running';
  readonly companyDir: string;
  readonly defaultDir?: string;
  readonly port: number;
  /** 正常模式：这次启动是否刚创建了工作区 */
  readonly initialized?: boolean;
  /** 目录冲突模式：不能使用该目录的原因 */
  readonly message?: string;
}

/** 工作区目录不能用时，报出原因和换目录的方法 */
const setupError = (s: SetupInfo): Error =>
  new CompanyDiscoveryError(
    'non_empty_non_company_dir',
    `${s.message ?? `目录 ${s.companyDir} 不能用作工作区。`}\n请在 Web 控制台换一个目录，或停止 Daemon 后用 XKEEL_COMPANY_DIR 指定目录重试。`,
  );

const HELP_TEXT = [
  `XKeel CLI ${XKEEL_VERSION} — 极简本机多 Agent 派活与验收工具`,
  '',
  '用法：',
  '  xkeel run "<任务简述>" [--project <path>] [--mode guarded|auto] [--adapter claude|codex|agy] [--overnight] [--skip-verify-probe] [--json]',
  '  xkeel status [planId] [--json]',
  '  xkeel diff <taskId> [--stat] [--json]',
  '  xkeel approve [id] [--json]',
  '',
  '安全边界：',
  '  - CLI 仅开放只读查询与普通沙箱派活（经本机 0600 cli.sock 通信）；',
  '  - 禁止 --mode unsandboxed 与 --auto-approve-plan；高危审批、无沙箱授权与计划解冻仅可在 Web 控制台完成。',
].join('\n');

function resolveCliDataDir(explicitDataDir: string | undefined, env: NodeJS.ProcessEnv, home: string): string {
  const chosen = explicitDataDir?.trim() || env.XKEEL_DATA_DIR?.trim();
  return chosen ? path.resolve(chosen) : path.join(home, '.xkeel');
}

function findForbiddenRunFlags(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') break;
    if (token === '--auto-approve-plan' || token.startsWith('--auto-approve-plan=')) {
      return '出于安全红线（AC-12），CLI 禁止使用 --auto-approve-plan。请在 Web 控制台人工审阅并批准计划（Plan Gate）。';
    }
    if (token === '--mode') {
      const next = (args[i + 1] ?? '').trim().toLowerCase();
      if (next === 'unsandboxed') {
        return '出于安全红线（AC-12），CLI 禁止直接指定 --mode unsandboxed。如需无沙箱模式，请前往 Web 控制台在对应项目开启项目级无沙箱授权。';
      }
    } else if (token.startsWith('--mode=')) {
      const val = token.slice('--mode='.length).trim().toLowerCase();
      if (val === 'unsandboxed') {
        return '出于安全红线（AC-12），CLI 禁止直接指定 --mode unsandboxed。如需无沙箱模式，请前往 Web 控制台在对应项目开启项目级无沙箱授权。';
      }
    }
  }
  return null;
}

async function waitForDaemonSocket(socketPath: string, timeoutMs: number): Promise<SetupInfo> {
  const deadline = Date.now() + timeoutMs;
  const client = new CliSocketClient(socketPath);
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    if (await probeUnixSocketAlive(socketPath, 200)) {
      try {
        const info = await client.get<SetupInfo>('/api/setup', 2_000);
        if (info && typeof info.port === 'number') return info;
      } catch (err) {
        lastErr = err;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const detail = lastErr instanceof Error ? `（${lastErr.message}）` : '';
  throw new Error(`等待后台 XKeel Daemon 启动超时（${timeoutMs}ms）${detail}`);
}

async function connectRunningDaemon(opts: {
  readonly dataDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly autoStart: boolean;
  readonly spawnSupervisor: typeof spawnBackgroundSupervisor;
  readonly startupTimeoutMs: number;
}): Promise<{ readonly client: CliSocketClient; readonly setup: SetupInfo; readonly startedDaemon: boolean; readonly initializedCompany: boolean }> {
  const resolvedSocket = resolveCliSocketPath(opts.dataDir);
  const alive = await probeUnixSocketAlive(resolvedSocket.socketPath, 300);

  if (alive) {
    const client = new CliSocketClient(resolvedSocket.socketPath);
    const setup = await client.get<SetupInfo>('/api/setup');
    const target = discoverCompanyDir({
      dataDir: opts.dataDir,
      env: opts.env,
      homeDir: opts.homeDir,
    });
    assertNoCompanyConflict(setup.companyDir, target.companyDir);
    if (setup.mode !== 'running') throw setupError(setup);
    return { client, setup, startedDaemon: false, initializedCompany: false };
  }

  if (!opts.autoStart) {
    throw new Error(`本机 XKeel Daemon 未运行（未发现活跃 ${resolvedSocket.socketPath}）。请先运行 "xkeel run" 或 "npm run daemon"。`);
  }

  const target = locateCompany({ dataDir: opts.dataDir, env: opts.env, homeDir: opts.homeDir });

  const envPort = opts.env.XKEEL_PORT?.trim();
  const parsedPort = envPort !== undefined && envPort !== '' && Number.isFinite(Number(envPort)) ? Number(envPort) : undefined;
  opts.spawnSupervisor({
    dataDir: opts.dataDir,
    companyDir: target.companyDir,
    ...(parsedPort !== undefined ? { port: parsedPort } : {}),
    env: opts.env,
  });

  let setup: SetupInfo;
  try {
    setup = await waitForDaemonSocket(resolvedSocket.socketPath, opts.startupTimeoutMs);
    assertNoCompanyConflict(setup.companyDir, target.companyDir);
  } catch (err) {
    const logPath = path.join(opts.dataDir, DAEMON_LOG_FILE);
    throw new Error(`${err instanceof Error ? err.message : String(err)}；请检查日志：${logPath}`);
  }
  if (setup.mode !== 'running') throw setupError(setup);
  return {
    client: new CliSocketClient(resolvedSocket.socketPath),
    setup,
    startedDaemon: true,
    initializedCompany: setup.initialized === true,
  };
}

async function cmdRun(args: readonly string[], ctx: Required<CliRuntimeContext>): Promise<number> {
  const forbidden = findForbiddenRunFlags(args);
  if (forbidden) {
    ctx.stderr(`[xkeel] 错误：${forbidden}`);
    return 2;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        project: { type: 'string' },
        mode: { type: 'string' },
        adapter: { type: 'string' },
        title: { type: 'string' },
        'data-dir': { type: 'string' },
        overnight: { type: 'boolean', default: false },
        'skip-verify-probe': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    ctx.stderr(`[xkeel] 参数错误：${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  if (parsed.values.help) {
    ctx.stdout(HELP_TEXT);
    return 0;
  }

  const brief = parsed.positionals.join(' ').trim();
  if (!brief) {
    ctx.stderr('[xkeel] 用法错误：请提供任务简述，例如 xkeel run "实现某功能"');
    return 2;
  }

  let requestedMode: 'guarded' | 'auto_in_sandbox' | undefined;
  if (parsed.values.mode !== undefined) {
    const m = parsed.values.mode.trim().toLowerCase();
    if (m === 'guarded') {
      requestedMode = 'guarded';
    } else if (m === 'auto' || m === 'auto_in_sandbox') {
      requestedMode = 'auto_in_sandbox';
    } else {
      ctx.stderr(`[xkeel] 不支持的 --mode 值「${parsed.values.mode}」（仅支持 guarded 或 auto；无沙箱模式请在 Web 控制台开启）`);
      return 2;
    }
  }

  const adapter = parsed.values.adapter?.trim();
  if (adapter !== undefined && !ALLOWED_ADAPTERS.has(adapter)) {
    ctx.stderr(`[xkeel] 不支持的 --adapter 值「${adapter}」（可选：claude | codex | agy）`);
    return 2;
  }

  const dataDir = resolveCliDataDir(parsed.values['data-dir'], ctx.env, ctx.homeDir);
  const { client, setup, startedDaemon, initializedCompany } = await connectRunningDaemon({
    dataDir,
    env: ctx.env,
    homeDir: ctx.homeDir,
    autoStart: true,
    spawnSupervisor: ctx.spawnSupervisor,
    startupTimeoutMs: ctx.startupTimeoutMs,
  });

  const projectPath = path.resolve(ctx.cwd, parsed.values.project ?? '.');
  const bootstrapped = await client.post<{
    project: { id: string; name: string; repo: string; targetBranch: string; executionMode: string };
    employee: { id: string; name: string; role: string; adapter: string };
    createdProject: boolean;
    createdEmployee: boolean;
  }>('/api/cli/bootstrap-project', {
    repo: projectPath,
    ...(adapter ? { adapter } : {}),
  });

  const trust = await client.get<{
    projectId: string;
    yamlMode: string;
    effectiveMode: string;
    grantStatus: string;
    downgradedReason: string | null;
    effectiveExpiresAt?: string | null;
  }>(`/api/projects/${bootstrapped.project.id}/trust`);

  const inheritedUnsandboxed = requestedMode === undefined && trust.effectiveMode === 'unsandboxed';

  // AC-8.1 派发前阻断（M1）：开启过夜模式且将继承项目无沙箱租期时，先验剩余租期能否覆盖 12h 过夜截止，不足则在派发前直接拦截
  if (parsed.values.overnight && inheritedUnsandboxed && trust.effectiveExpiresAt) {
    const plannedDeadlineMs = Date.now() + 12 * 3600_000;
    const effectiveExpiresMs = Date.parse(trust.effectiveExpiresAt);
    if (Number.isFinite(effectiveExpiresMs) && effectiveExpiresMs < plannedDeadlineMs) {
      const preDispatch = {
        ok: false,
        stage: 'pre_dispatch' as const,
        blockers: [
          {
            code: 'lease_insufficient_for_overnight',
            message: `无沙箱剩余租期（至 ${trust.effectiveExpiresAt}）无法覆盖过夜截止时间（${new Date(plannedDeadlineMs).toISOString()}），已中止派发`,
            hint: '请先前往 Web 控制台续期无沙箱授权，或显式使用 --mode guarded 派发',
          },
        ],
        warnings: [] as Array<{ code: string; message: string; hint?: string }>,
        checks: {
          effectiveExpiresAt: trust.effectiveExpiresAt,
          plannedDeadlineAt: new Date(plannedDeadlineMs).toISOString(),
        },
      };
      if (parsed.values.json) {
        ctx.stdout(
          JSON.stringify(
            {
              ok: false,
              dispatched: false,
              companyDir: setup.companyDir,
              initializedCompany,
              startedDaemon,
              project: bootstrapped.project,
              employee: bootstrapped.employee,
              trust,
              inheritedUnsandboxed,
              readiness: { preDispatch },
            },
            null,
            2,
          ),
        );
      } else {
        ctx.stderr('[xkeel] 过夜派发前就绪检查未通过，已中止派发：');
        for (const b of preDispatch.blockers) {
          ctx.stderr(`  [阻断] ${b.message}`);
          if (b.hint) ctx.stderr(`    建议：${b.hint}`);
        }
      }
      return 3;
    }
  }

  const title = parsed.values.title?.trim() || (brief.split(/\r?\n/)[0] ?? brief).trim().slice(0, 80);
  // M1：--overnight 通过 direct-dispatch 原子写入过夜配置，避免任务刚启动时缺少过夜续跑与防休眠保护
  const dispatched = await client.post<{
    plan: { id: string; projectId: string; title: string; state: string; overnightEnabled?: boolean; overnightDeadlineAt?: string | null };
    task: { id: string; title: string; state: string; effectiveMode?: string; requestedMode?: string | null };
  }>('/api/direct-dispatch', {
    projectId: bootstrapped.project.id,
    title,
    brief,
    employeeId: bootstrapped.employee.id,
    ...(requestedMode ? { requestedMode } : {}),
    ...(parsed.values.overnight ? { overnight: { enabled: true } } : {}),
  });

  const plan = dispatched.plan;
  interface ReadinessItem {
    code: string;
    message: string;
    hint?: string;
  }
  interface ReadinessResult {
    ok: boolean;
    stage: 'pre_dispatch' | 'pre_execute';
    blockers: ReadinessItem[];
    warnings: ReadinessItem[];
    checks: Record<string, unknown>;
  }
  let preDispatchReadiness: ReadinessResult | null = null;
  let preExecuteReadiness: ReadinessResult | null = null;
  let allBlockers: ReadinessItem[] = [];
  let allWarnings: ReadinessItem[] = [];
  let readinessOk = true;

  if (parsed.values.overnight) {
    preDispatchReadiness = await client.post<ReadinessResult>(`/api/plans/${plan.id}/readiness`, { stage: 'pre_dispatch' });
    preExecuteReadiness = await client.post<ReadinessResult>(`/api/plans/${plan.id}/readiness`, {
      stage: 'pre_execute',
      ...(parsed.values['skip-verify-probe'] ? { skipVerifyProbe: true } : {}),
    });
    allBlockers = [...(preDispatchReadiness.blockers ?? []), ...(preExecuteReadiness.blockers ?? [])];
    allWarnings = [...(preDispatchReadiness.warnings ?? []), ...(preExecuteReadiness.warnings ?? [])];
    readinessOk = Boolean(preDispatchReadiness.ok && preExecuteReadiness.ok && allBlockers.length === 0);
  }

  const consoleUrl = `http://127.0.0.1:${setup.port}/#/plans/${plan.id}`;

  const output = {
    ok: readinessOk,
    dispatched: true,
    companyDir: setup.companyDir,
    initializedCompany,
    startedDaemon,
    project: bootstrapped.project,
    employee: bootstrapped.employee,
    plan,
    task: dispatched.task,
    trust,
    inheritedUnsandboxed,
    ...(parsed.values.overnight ? { readiness: { preDispatch: preDispatchReadiness, preExecute: preExecuteReadiness } } : {}),
    consoleUrl,
  };

  if (parsed.values.json) {
    ctx.stdout(JSON.stringify(output, null, 2));
    return readinessOk ? 0 : 3;
  }

  if (initializedCompany) ctx.stdout(`[xkeel] 已准备好工作区：${setup.companyDir}`);
  if (startedDaemon) ctx.stdout(`[xkeel] 已通过监督守护启动后台 Daemon（端口 ${setup.port}）`);
  if (bootstrapped.createdProject) ctx.stdout(`[xkeel] 已登记项目：${bootstrapped.project.id}（${bootstrapped.project.repo}）`);
  ctx.stdout(`[xkeel] 已派发任务：${dispatched.task.id}`);
  ctx.stdout(`  计划 ID：${plan.id}（状态：${plan.state}）`);
  ctx.stdout(`  项目 / Bot：${bootstrapped.project.id} / ${bootstrapped.employee.id}（${bootstrapped.employee.adapter}）`);
  ctx.stdout(
    `  执行模式：${requestedMode ?? trust.effectiveMode}${inheritedUnsandboxed ? '（继承项目控制台无沙箱授权，CLI 派活不刷新租期）' : ''}`,
  );
  if (parsed.values.overnight) {
    ctx.stdout(`  过夜模式：已开启（截止：${plan.overnightDeadlineAt ?? '默认 12h'}）`);
    for (const b of allBlockers) {
      ctx.stderr(`  [阻断] ${b.message}`);
      if (b.hint) ctx.stderr(`    建议：${b.hint}`);
    }
    for (const w of allWarnings) ctx.stdout(`  [告警] ${w.message}`);
  }
  ctx.stdout(`  控制台视图：${consoleUrl}`);
  if (!readinessOk) {
    ctx.stderr('[xkeel] 过夜就绪检查存在阻断项，请按上述建议处理后再过夜运行（退出码 3）');
    return 3;
  }
  return 0;
}

async function cmdStatus(args: readonly string[], ctx: Required<CliRuntimeContext>): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean', default: false },
        'data-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    ctx.stderr(`[xkeel] 参数错误：${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (parsed.values.help) {
    ctx.stdout(HELP_TEXT);
    return 0;
  }

  const dataDir = resolveCliDataDir(parsed.values['data-dir'], ctx.env, ctx.homeDir);
  const { client, setup } = await connectRunningDaemon({
    dataDir,
    env: ctx.env,
    homeDir: ctx.homeDir,
    autoStart: false,
    spawnSupervisor: ctx.spawnSupervisor,
    startupTimeoutMs: ctx.startupTimeoutMs,
  });

  const planId = parsed.positionals[0]?.trim();
  if (planId) {
    if (!UUID_RE.test(planId)) {
      ctx.stderr(`[xkeel] 无效的 planId（需为 UUID）：${planId}`);
      return 2;
    }
    const detail = await client.get<{
      plan: { id: string; projectId: string; title: string; state: string; overnightEnabled: boolean; overnightDeadlineAt: string | null; frozenReason: string | null };
      tasks: Array<{ id: string; title: string; state: string; effectiveMode: string; diffStat: string | null }>;
    }>(`/api/plans/${planId}`);
    const trust = await client.get(`/api/projects/${detail.plan.projectId}/trust`).catch(() => null);
    if (parsed.values.json) {
      ctx.stdout(JSON.stringify({ ...detail, trust, port: setup.port }, null, 2));
      return 0;
    }
    ctx.stdout(`计划 ${detail.plan.id}：${detail.plan.title}`);
    ctx.stdout(`  状态：${detail.plan.state} | 项目：${detail.plan.projectId} | 过夜：${detail.plan.overnightEnabled ? `开（至 ${detail.plan.overnightDeadlineAt ?? '-'}）` : '关'}`);
    if (detail.plan.frozenReason) ctx.stdout(`  [安全冻结] ${detail.plan.frozenReason}`);
    for (const t of detail.tasks) {
      ctx.stdout(`  - ${t.id} [${t.state}] (${t.effectiveMode}) ${t.title}${t.diffStat ? ` | ${t.diffStat.split('\n')[0]}` : ''}`);
    }
    return 0;
  }

  const [overview, inbox] = await Promise.all([
    client.get<{
      company: { name: string; dir: string };
      plans: Array<{ id: string; projectId: string; title: string; state: string; overnightEnabled?: boolean; frozenReason?: string | null }>;
      inboxCount: { approvals: number; total: number };
      frozenPlansCount?: number;
    }>('/api/overview'),
    client.get<{ frozenPlans?: Array<{ planId: string; frozenReason: string }>; items?: unknown[] }>('/api/inbox'),
  ]);

  if (parsed.values.json) {
    ctx.stdout(JSON.stringify({ port: setup.port, companyDir: setup.companyDir, overview, inbox }, null, 2));
    return 0;
  }

  ctx.stdout(`工作区：${overview.company.name}（${overview.company.dir}）`);
  ctx.stdout(`Daemon：http://127.0.0.1:${setup.port} | 待办总数：${overview.inboxCount.total}（高危审批 ${overview.inboxCount.approvals}，安全冻结 ${inbox.frozenPlans?.length ?? 0}）`);
  if (!overview.plans.length) {
    ctx.stdout('暂无计划。');
    return 0;
  }
  for (const p of overview.plans.slice(0, 20)) {
    const flags = [p.overnightEnabled ? '过夜' : '', p.frozenReason ? '已冻结' : ''].filter(Boolean).join(',');
    ctx.stdout(`  - ${p.id} [${p.state}]${flags ? ` (${flags})` : ''} ${p.projectId}: ${p.title}`);
  }
  return 0;
}

async function cmdDiff(args: readonly string[], ctx: Required<CliRuntimeContext>): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        stat: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        'data-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    ctx.stderr(`[xkeel] 参数错误：${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (parsed.values.help) {
    ctx.stdout(HELP_TEXT);
    return 0;
  }

  const taskId = parsed.positionals[0]?.trim();
  if (!taskId || !UUID_RE.test(taskId)) {
    ctx.stderr('[xkeel] 用法错误：请提供有效的任务 UUID，例如 xkeel diff <taskId> [--stat]');
    return 2;
  }

  const dataDir = resolveCliDataDir(parsed.values['data-dir'], ctx.env, ctx.homeDir);
  const { client } = await connectRunningDaemon({
    dataDir,
    env: ctx.env,
    homeDir: ctx.homeDir,
    autoStart: false,
    spawnSupervisor: ctx.spawnSupervisor,
    startupTimeoutMs: ctx.startupTimeoutMs,
  });

  const [taskInfo, diff] = await Promise.all([
    client.get<{ task: { id: string; title: string; state: string; diffStat: string | null } }>(`/api/tasks/${taskId}`),
    client.get<{
      base: string | null;
      head: string | null;
      files: Array<{ path: string; status?: string; added: number | null; deleted: number | null }>;
    }>(`/api/tasks/${taskId}/diff`),
  ]);

  const filePatches: Array<{ path: string; hunks: unknown }> = [];
  if (!parsed.values.stat && diff.files.length) {
    for (const f of diff.files) {
      const detail = await client.get<{ hunks?: unknown }>(`/api/tasks/${taskId}/diff?path=${encodeURIComponent(f.path)}`);
      filePatches.push({ path: f.path, hunks: detail.hunks ?? null });
    }
  }

  if (parsed.values.json) {
    ctx.stdout(JSON.stringify({ task: taskInfo.task, diff, ...(parsed.values.stat ? {} : { patches: filePatches }) }, null, 2));
    return 0;
  }

  ctx.stdout(`任务 ${taskInfo.task.id}（${taskInfo.task.state}）：${taskInfo.task.title}`);
  if (!diff.files.length) {
    ctx.stdout('暂无代码改动。');
    return 0;
  }
  for (const f of diff.files) {
    const stat = f.added === null && f.deleted === null ? 'binary' : `+${f.added ?? 0} -${f.deleted ?? 0}`;
    ctx.stdout(`  ${f.path}  (${stat})`);
  }
  if (parsed.values.stat) {
    if (taskInfo.task.diffStat) ctx.stdout(taskInfo.task.diffStat.trim());
    return 0;
  }

  for (const patch of filePatches) {
    ctx.stdout(`\n--- ${patch.path}`);
    const hunks = Array.isArray(patch.hunks) ? (patch.hunks as Array<{ header?: string; lines?: Array<{ kind?: string; text?: string }> }>) : null;
    if (!hunks) {
      ctx.stdout('(二进制或无可展示文本差异)');
      continue;
    }
    for (const h of hunks) {
      if (h.header) ctx.stdout(h.header);
      for (const l of h.lines ?? []) {
        const prefix = l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' ';
        ctx.stdout(`${prefix}${l.text ?? ''}`);
      }
    }
  }
  return 0;
}

/**
 * 严格只读待审摘要与控制台纯锚点输出（AC-12 / Q2）：
 * 绝不执行任何审批写请求，绝不返回或打印登录链接 / nonce！
 */
async function cmdApprove(args: readonly string[], ctx: Required<CliRuntimeContext>): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean', default: false },
        'data-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    ctx.stderr(`[xkeel] 参数错误：${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (parsed.values.help) {
    ctx.stdout(HELP_TEXT);
    return 0;
  }

  const dataDir = resolveCliDataDir(parsed.values['data-dir'], ctx.env, ctx.homeDir);
  const { client, setup } = await connectRunningDaemon({
    dataDir,
    env: ctx.env,
    homeDir: ctx.homeDir,
    autoStart: false,
    spawnSupervisor: ctx.spawnSupervisor,
    startupTimeoutMs: ctx.startupTimeoutMs,
  });

  const base = `http://127.0.0.1:${setup.port}`;
  const taskAnchor = (taskId: string): string => `${base}/#/inbox?task=${encodeURIComponent(taskId)}`;
  const planAnchor = (planId: string): string => `${base}/#/inbox?plan=${encodeURIComponent(planId)}`;

  const inbox = await client.get<{
    plans: Array<{ id: string; title: string; state: string; frozenReason?: string | null }>;
    tasks: Array<{ id: string; planId: string; title: string; state: string }>;
    frozenPlans: Array<{ planId: string; planTitle: string; planState: string; frozenReason: string; hint: string }>;
    items: Array<{ key: string; kind: string; title: string; planId?: string; taskId?: string; frozenReason?: string; hint?: string }>;
  }>('/api/inbox');

  const targetId = parsed.positionals[0]?.trim();
  if (targetId) {
    const matchedTask = inbox.tasks.find((t) => t.id === targetId || t.id.startsWith(targetId));
    if (matchedTask) {
      const detail = await client.get<{
        task: { id: string; title: string; state: string; planId: string };
        pendingApproval: { id: string; toolName: string; riskRule: string; reason: string; input: unknown } | null;
      }>(`/api/tasks/${matchedTask.id}`);
      const url = taskAnchor(matchedTask.id);
      const out = {
        readOnly: true,
        kind: 'task',
        task: detail.task,
        pendingApproval: detail.pendingApproval,
        url,
        notice: '高危审批仅可在 Web 控制台通过浏览器会话完成，CLI 不执行审批写入且不提供登录链接。',
      };
      if (parsed.values.json) {
        ctx.stdout(JSON.stringify(out, null, 2));
        return 0;
      }
      ctx.stdout(`待审任务：${detail.task.id}（${detail.task.state}）— ${detail.task.title}`);
      if (detail.pendingApproval) {
        ctx.stdout(`  工具：${detail.pendingApproval.toolName} | 规则：${detail.pendingApproval.riskRule}`);
        ctx.stdout(`  原因：${detail.pendingApproval.reason}`);
      }
      ctx.stdout(`  请前往控制台审阅并操作：${url}`);
      ctx.stdout('  （说明：CLI 严格只读，高危审批与无沙箱授权仅可在 Web 控制台完成，不输出登录链接）');
      return 0;
    }

    const matchedFrozen = inbox.frozenPlans.find((f) => f.planId === targetId || f.planId.startsWith(targetId));
    const matchedPlan = inbox.plans.find((p) => p.id === targetId || p.id.startsWith(targetId));
    if (matchedFrozen || matchedPlan) {
      const planId = matchedFrozen?.planId ?? matchedPlan!.id;
      const url = planAnchor(planId);
      const out = {
        readOnly: true,
        kind: matchedFrozen ? 'plan_frozen' : 'plan',
        planId,
        title: matchedFrozen?.planTitle ?? matchedPlan!.title,
        state: matchedFrozen?.planState ?? matchedPlan!.state,
        frozenReason: matchedFrozen?.frozenReason ?? matchedPlan?.frozenReason ?? null,
        url,
        notice: 'Plan Gate 批准、最终合并与安全冻结解冻仅可在 Web 控制台完成。',
      };
      if (parsed.values.json) {
        ctx.stdout(JSON.stringify(out, null, 2));
        return 0;
      }
      ctx.stdout(`${matchedFrozen ? '安全冻结计划' : '待审计划'}：${planId}（${out.state}）— ${out.title}`);
      if (out.frozenReason) ctx.stdout(`  冻结原因：${out.frozenReason}`);
      ctx.stdout(`  请前往控制台核查并操作：${url}`);
      return 0;
    }

    if (UUID_RE.test(targetId)) {
      try {
        const detail = await client.get<{ task: { id: string; title: string; state: string }; pendingApproval: unknown }>(`/api/tasks/${targetId}`);
        const url = taskAnchor(detail.task.id);
        if (parsed.values.json) {
          ctx.stdout(JSON.stringify({ readOnly: true, kind: 'task', task: detail.task, pendingApproval: detail.pendingApproval, url }, null, 2));
          return 0;
        }
        ctx.stdout(`任务 ${detail.task.id}（${detail.task.state}）：${detail.task.title}`);
        ctx.stdout(`  控制台链接：${url}`);
        return 0;
      } catch {
        // 继续尝试作为 planId 查询
      }
      const detail = await client.get<{ plan: { id: string; title: string; state: string; frozenReason: string | null } }>(`/api/plans/${targetId}`);
      const url = planAnchor(detail.plan.id);
      if (parsed.values.json) {
        ctx.stdout(JSON.stringify({ readOnly: true, kind: 'plan', plan: detail.plan, url }, null, 2));
        return 0;
      }
      ctx.stdout(`计划 ${detail.plan.id}（${detail.plan.state}）：${detail.plan.title}`);
      ctx.stdout(`  控制台链接：${url}`);
      return 0;
    }

    ctx.stderr(`[xkeel] 未在待审收件箱中找到匹配「${targetId}」的任务或计划`);
    return 1;
  }

  const entries = inbox.items.map((item) => ({
    kind: item.kind,
    title: item.title,
    ...(item.taskId ? { taskId: item.taskId } : {}),
    ...(item.planId ? { planId: item.planId } : {}),
    ...(item.frozenReason ? { frozenReason: item.frozenReason } : {}),
    url: item.taskId ? taskAnchor(item.taskId) : item.planId ? planAnchor(item.planId) : `${base}/#/inbox`,
  }));

  if (parsed.values.json) {
    ctx.stdout(
      JSON.stringify(
        {
          readOnly: true,
          count: entries.length,
          items: entries,
          notice: '高危审批、Plan Gate 批准、无沙箱授权与计划解冻仅可在 Web 控制台完成（CLI 不输出登录链接）。',
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (!entries.length) {
    ctx.stdout('当前没有待你审批或处理的项目。');
    ctx.stdout(`控制台收件箱：${base}/#/inbox`);
    return 0;
  }

  ctx.stdout(`当前共有 ${entries.length} 项待审条目（严格只读，请前往 Web 控制台操作）：`);
  for (const e of entries) {
    ctx.stdout(`  - [${e.kind}] ${e.title}`);
    if (e.frozenReason) ctx.stdout(`    冻结原因：${e.frozenReason}`);
    ctx.stdout(`    控制台：${e.url}`);
  }
  return 0;
}

export async function runCli(argv: readonly string[], runtime: CliRuntimeContext = {}): Promise<number> {
  const ctx: Required<CliRuntimeContext> = {
    cwd: runtime.cwd ?? process.cwd(),
    env: runtime.env ?? process.env,
    homeDir: runtime.homeDir ?? runtime.env?.HOME ?? homedir(),
    stdout: runtime.stdout ?? ((line) => console.log(line)),
    stderr: runtime.stderr ?? ((line) => console.error(line)),
    spawnSupervisor: runtime.spawnSupervisor ?? spawnBackgroundSupervisor,
    startupTimeoutMs: runtime.startupTimeoutMs ?? 15_000,
  };

  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    ctx.stdout(HELP_TEXT);
    return 0;
  }
  if (cmd === '--version' || cmd === '-v') {
    ctx.stdout(XKEEL_VERSION);
    return 0;
  }

  try {
    switch (cmd) {
      case 'run':
        return await cmdRun(rest, ctx);
      case 'status':
        return await cmdStatus(rest, ctx);
      case 'diff':
        return await cmdDiff(rest, ctx);
      case 'approve':
        return await cmdApprove(rest, ctx);
      default:
        ctx.stderr(`[xkeel] 未知子命令「${cmd}」（支持：run | status | diff | approve）`);
        return 2;
    }
  } catch (err) {
    if (err instanceof CompanyDiscoveryError) {
      ctx.stderr(`[xkeel] ${err.message}`);
      return 1;
    }
    if (err instanceof CliHttpError) {
      ctx.stderr(`[xkeel] 请求失败（HTTP ${err.status} ${err.code}）：${err.message}`);
      return 1;
    }
    ctx.stderr(`[xkeel] 执行失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
