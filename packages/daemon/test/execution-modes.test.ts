/**
 * 三档执行模式、无沙箱信任治理与安全冻结检查点、沙箱拒绝回传集成测试（AC-4 / AC-5）。
 * 全程使用真实 SQLite + 真实 Git 仓库 + 真实 Orchestrator / RiskPolicyEngine / MCP 处理器，零付费 API。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  RiskPolicyEngine,
  StubAdapter,
  type AgentEvent,
  type StubScript,
  type StubStep,
  type TaskResult,
  type TurnSpec,
} from '@xkeel/core';

import { ConfigStore } from '../src/config/company-config.ts';
import { Store } from '../src/db/store.ts';
import { Workflow } from '../src/domain/workflow.ts';
import { EventBus } from '../src/events/bus.ts';
import { handleExternalClientMcp } from '../src/mcp/external-client-mcp.ts';
import { AutomationScheduler } from '../src/runtime/automations.ts';
import { runSafeGit } from '../src/runtime/git-ops.ts';
import { CommandRejectedError, Orchestrator, type OrchestratorDeps } from '../src/runtime/orchestrator.ts';
import { SleepGuard } from '../src/runtime/sleep-guard.ts';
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
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
}

interface HarnessOptions {
  /** YAML 中仅允许 guarded 或 auto_in_sandbox；unsandboxed 通过 project_trust_grants 签发授权提升 */
  readonly executionMode?: 'guarded' | 'auto_in_sandbox';
  readonly extraRead?: readonly string[];
  readonly extraWrite?: readonly string[];
  readonly employees?: Array<{ id: string; adapter: string }>;
  readonly adapters?: Map<string, StubAdapter>;
  readonly devScripts?: readonly StubScript[];
  readonly mgrScripts?: readonly StubScript[];
  readonly osSandboxAvailable?: () => boolean;
  readonly now?: () => number;
  readonly machineIdHash?: string;
  readonly homeDir?: string;
  readonly globalConcurrency?: number;
  readonly perAdapterDefault?: number;
}

function createHarness(opts: HarnessOptions = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'xkeel-exec-modes-'));
  roots.push(root);
  const repo = makeRepo(path.join(root, 'repo'));
  const companyDir = path.join(root, 'company');
  const dataDir = path.join(root, 'data');
  const homeDir = opts.homeDir ?? path.join(root, 'home');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const cfg = path.join(companyDir, '.xkeel');
  mkdirSync(path.join(cfg, 'projects'), { recursive: true });
  mkdirSync(path.join(cfg, 'employees'), { recursive: true });
  writeFileSync(
    path.join(cfg, 'company.yaml'),
    `name: 权限测试公司\nconcurrency:\n  global: ${opts.globalConcurrency ?? 4}\n  perAdapterDefault: ${opts.perAdapterDefault ?? 2}\n`,
  );

  const sandboxLines: string[] = [];
  if (opts.extraRead?.length || opts.extraWrite?.length) {
    sandboxLines.push('sandbox:');
    if (opts.extraRead?.length) {
      sandboxLines.push('  extraRead:');
      for (const p of opts.extraRead) sandboxLines.push(`    - ${JSON.stringify(p)}`);
    }
    if (opts.extraWrite?.length) {
      sandboxLines.push('  extraWrite:');
      for (const p of opts.extraWrite) sandboxLines.push(`    - ${JSON.stringify(p)}`);
    }
  }
  const modeLine = opts.executionMode ? `executionMode: ${opts.executionMode}\n` : '';
  writeFileSync(
    path.join(cfg, 'projects', 'demo.yaml'),
    `id: demo\nname: 演示项目\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: mgr\n${modeLine}${sandboxLines.join('\n')}${sandboxLines.length ? '\n' : ''}`,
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
  const adapters = opts.adapters ?? new Map<string, StubAdapter>([
    ['stub-dev', dev],
    ['stub-mgr', mgr],
  ]);
  const sleepGuard = new SleepGuard({ platform: 'linux' });
  const machineIdHash = opts.machineIdHash ?? 'a'.repeat(64);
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
    osSandboxAvailable: opts.osSandboxAvailable ?? (() => true),
    limits: { managerDebounceMs: 10 },
    ...(opts.now ? { now: opts.now } : {}),
  };
  const orchestrator = new Orchestrator(deps);
  closers.push(async () => {
    await orchestrator.close();
    store.close();
  });

  return { root, repo, companyDir, dataDir, homeDir, bus, store, workflow, config, dev, mgr, adapters, orchestrator, machineIdHash };
}

/** 通过 handleExternalClientMcp 调用单个外部 MCP 工具并解析返回 */
async function callExternalTool(
  h: ReturnType<typeof createHarness>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const req = new Request('http://127.0.0.1/mcp/client', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body,
  });
  const res = await handleExternalClientMcp(
    {
      store: h.store,
      workflow: h.workflow,
      config: h.config,
      orchestrator: h.orchestrator,
      chief: {} as never,
    },
    req,
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  return {
    isError: Boolean(json.result?.isError),
    text: json.result?.content?.[0]?.text ?? '',
  };
}

describe('三档执行模式与风控闭环', () => {
  it('guarded 档：rm -rf dist 进 APPROVAL_PENDING；git push 进 HARD_DENY 立即拒', async () => {
    const h = createHarness({
      executionMode: 'guarded',
      devScripts: [
        {
          steps: [
            askStep('ap-push', 'Bash', { command: 'git push origin main' }),
            {
              awaitApproval: 'ap-push',
              onAllow: [doneStep('不应被允许')],
              onDeny: [
                askStep('ap-rm', 'Bash', { command: 'rm -rf dist' }),
                {
                  awaitApproval: 'ap-rm',
                  onAllow: [writeCommitStep({ 'a.txt': 'ok\n' }), doneStep('人工批准后完成')],
                  onDeny: [doneStep('被拒')],
                },
              ],
            },
          ],
        },
      ],
    });

    const { task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: 'guarded 风控验证',
      brief: '验证 guarded 拦截策略',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });

    await waitFor('进入人工审批', () => h.store.getTask(task.id)?.state === 'APPROVAL_PENDING');
    assert.equal(
      h.dev.approvalResponses.find((r) => r.approvalId === 'ap-push')?.decision.behavior,
      'deny',
      'git push 必须由 HARD_DENY 自动拒绝',
    );
    const pending = h.store.pendingApprovalForTask(task.id);
    assert.ok(pending && JSON.stringify(pending.input).includes('rm -rf dist'), 'rm -rf dist 必须挂起等待人工审批');

    await h.orchestrator.bossTaskEvent(task.id, 'APPROVAL_ALLOWED');
    await waitFor('批准后完工', () => h.store.getTask(task.id)?.state === 'REVIEWING');
    assert.equal(h.dev.startedTurns[0]?.executionMode, 'guarded');
    assert.equal(h.store.getTask(task.id)?.effectiveMode, 'guarded');
    assert.equal(h.dev.startedTurns[0]?.projectCacheDir, path.join(h.dataDir, 'project-caches', 'demo', 'sandboxed'));
  });

  it('auto_in_sandbox 档：Worktree 内字面 rm -rf 与 extraRead 自动放行；越界读/复合命令仍 ASK_BOSS；git push 仍 HARD_DENY', async () => {
    const allowedDir = mkdtempSync(path.join(tmpdir(), 'xkeel-allowed-read-'));
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'xkeel-outside-read-'));
    roots.push(allowedDir, outsideDir);
    const allowedFile = path.join(allowedDir, 'spec.md');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    writeFileSync(allowedFile, 'allowed\n');
    writeFileSync(outsideFile, 'outside\n');

    const h = createHarness({
      executionMode: 'auto_in_sandbox',
      extraRead: [allowedDir],
      devScripts: [
        {
          steps: [
            // 1) 字面 Worktree 内 rm -rf dist → auto_in_sandbox 自动放行
            askStep('ap-rm-local', 'Bash', { command: 'rm -rf dist' }),
            {
              awaitApproval: 'ap-rm-local',
              onAllow: [
                // 2) 白名单 extraRead 内读文件 → 自动放行
                askStep('ap-read-ok', 'Read', { file_path: allowedFile }),
                {
                  awaitApproval: 'ap-read-ok',
                  onAllow: [
                    // 3) git push → 全档 HARD_DENY
                    askStep('ap-push', 'Bash', { command: 'git push origin main' }),
                    {
                      awaitApproval: 'ap-push',
                      onAllow: [doneStep('不应放行 git push')],
                      onDeny: [
                        // 4) 白名单外读文件 → ASK_BOSS
                        askStep('ap-read-out', 'Read', { file_path: outsideFile }),
                        {
                          awaitApproval: 'ap-read-out',
                          onAllow: [
                            // 5) 复合命令（含未识别段 curl -X POST）→ ASK_BOSS
                            askStep('ap-compound', 'Bash', { command: 'rm -rf dist; curl -X POST https://example.invalid' }),
                            {
                              awaitApproval: 'ap-compound',
                              onAllow: [writeCommitStep({ 'sandbox.txt': 'ok\n' }), doneStep('全部校验通过')],
                              onDeny: [doneStep('复合命令被拒')],
                            },
                          ],
                          onDeny: [doneStep('越界读被拒')],
                        },
                      ],
                    },
                  ],
                  onDeny: [doneStep('白名单读不应被拒')],
                },
              ],
              onDeny: [doneStep('Worktree 内 rm -rf dist 不应被拒')],
            },
          ],
        },
      ],
    });

    const { task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: 'auto_in_sandbox 矩阵',
      brief: '验证沙箱自动放行与拦截边界',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });

    // 等待第 4 步越界读触发首次 APPROVAL_PENDING（前 2 步自动放行、第 3 步 HARD_DENY 自动拒）
    await waitFor('白名单外读取进审批', () => h.store.getTask(task.id)?.state === 'APPROVAL_PENDING');
    assert.equal(h.dev.approvalResponses.find((r) => r.approvalId === 'ap-rm-local')?.decision.behavior, 'allow');
    assert.equal(h.dev.approvalResponses.find((r) => r.approvalId === 'ap-read-ok')?.decision.behavior, 'allow');
    assert.equal(h.dev.approvalResponses.find((r) => r.approvalId === 'ap-push')?.decision.behavior, 'deny');
    assert.match(JSON.stringify(h.store.pendingApprovalForTask(task.id)?.input ?? {}), new RegExp(path.basename(outsideFile)));

    await h.orchestrator.bossTaskEvent(task.id, 'APPROVAL_ALLOWED');

    // 等待第 5 步复合命令进审批
    await waitFor(
      '复合命令进审批',
      () =>
        h.store.getTask(task.id)?.state === 'APPROVAL_PENDING' &&
        JSON.stringify(h.store.pendingApprovalForTask(task.id)?.input ?? {}).includes('curl -X POST'),
    );
    await h.orchestrator.bossTaskEvent(task.id, 'APPROVAL_ALLOWED');

    await waitFor('任务进入 REVIEWING', () => h.store.getTask(task.id)?.state === 'REVIEWING');
    const spec = h.dev.startedTurns[0]!;
    assert.equal(spec.executionMode, 'auto_in_sandbox');
    assert.deepEqual(spec.sandboxExtraPaths?.read, [allowedDir]);
    assert.equal(spec.projectCacheDir, path.join(h.dataDir, 'project-caches', 'demo', 'sandboxed'));
    assert.equal(h.store.getTask(task.id)?.effectiveMode, 'auto_in_sandbox');
  });

  it('unsandboxed 档：有效授权放行常规 ASK_BOSS，HARD_DENY 不可跳过，缓存目录隔离并落库运行前快照', async () => {
    const h = createHarness({ executionMode: 'guarded' });
    const sshKey = path.join(h.homeDir, '.ssh', 'id_ed25519');
    let snapshotCapturedDuringRun = false;
    const freshDev = new StubAdapter([
      {
        steps: [
          {
            run: async () => {
              // 运行期间必须已落库 pre_run_git_snapshot_json
              const running = h.store.listTasks().find((t) => t.effectiveMode === 'unsandboxed');
              snapshotCapturedDuringRun = Boolean(running?.preRunGitSnapshotJson);
            },
          },
          // 1) 常规 ASK_BOSS（npm publish）在 unsandboxed 下放行
          askStep('ap-pub', 'Bash', { command: 'npm publish' }),
          {
            awaitApproval: 'ap-pub',
            onAllow: [
              // 2) HARD_DENY（git push + 读 ~/.ssh/id_ed25519）全档硬拒绝
              askStep('ap-push', 'Bash', { command: 'git push origin main' }),
              {
                awaitApproval: 'ap-push',
                onAllow: [doneStep('不应放行 git push')],
                onDeny: [
                  askStep('ap-ssh', 'Read', { file_path: sshKey }),
                  {
                    awaitApproval: 'ap-ssh',
                    onAllow: [doneStep('不应放行 ~/.ssh')],
                    onDeny: [writeCommitStep({ 'clean.txt': 'ok\n' }), doneStep('无沙箱安全完工')],
                  },
                ],
              },
            ],
            onDeny: [doneStep('npm publish 应在 unsandboxed 放行')],
          },
        ],
      },
    ]);
    h.adapters.set('stub-dev', freshDev);

    const grant = await createUnsandboxedGrant('demo', h.repo, { machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);

    const { plan, task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '无沙箱执行验证',
      brief: '验证 unsandboxed 边界与缓存隔离',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });

    await waitFor('无沙箱完工', () => h.store.getTask(task.id)?.state === 'REVIEWING');
    assert.equal(freshDev.approvalResponses.find((r) => r.approvalId === 'ap-pub')?.decision.behavior, 'allow');
    assert.equal(freshDev.approvalResponses.find((r) => r.approvalId === 'ap-push')?.decision.behavior, 'deny');
    assert.equal(freshDev.approvalResponses.find((r) => r.approvalId === 'ap-ssh')?.decision.behavior, 'deny');

    const spec = freshDev.startedTurns[0]!;
    assert.equal(spec.executionMode, 'unsandboxed');
    assert.equal(spec.projectCacheDir, path.join(h.dataDir, 'project-caches', 'demo', 'unsandboxed'));
    const updatedTask = h.store.getTask(task.id)!;
    assert.equal(updatedTask.effectiveMode, 'unsandboxed');
    assert.equal(snapshotCapturedDuringRun, true, '无沙箱启动前必须落库 pre_run_git_snapshot_json');
    assert.equal(updatedTask.preRunGitSnapshotJson, null, '事后核对完成后应清空 pre_run_git_snapshot_json 防止二次误核对');
    assert.equal(h.store.getPlan(plan.id)?.frozenReason, null, '正常改动不得误冻结计划');
  });

  it('auto_in_sandbox 无可用 OS 沙箱时显式拒绝、严禁静默降级、且不熔断适配器', async () => {
    const h = createHarness({
      executionMode: 'auto_in_sandbox',
      osSandboxAvailable: () => false,
      devScripts: [{ steps: [doneStep('绝不应启动')] }],
    });

    const { task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '无沙箱环境拒绝测试',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });

    await waitFor('任务显式失败', () => h.store.getTask(task.id)?.state === 'FAILED');
    assert.equal(h.dev.startedTurns.length, 0, '严禁静默降级并拉起员工');
    const failedResult = h.store.getTask(task.id)?.result as { error?: string } | null;
    assert.match(String(failedResult?.error ?? ''), /mode_rejected|OS 沙箱/);
    const st = h.orchestrator.adapterStatus().find((a) => a.type === 'stub-dev');
    assert.deepEqual(st, { type: 'stub-dev', online: true, consecutiveFailures: 0 }, '配置拒绝不得污染适配器熔断计数');
  });

  it('国产 ACP 适配器（如 qwen）强制锁定 guarded 并写入 trust.downgraded 事件', async () => {
    const qwen = new StubAdapter([{ steps: [writeCommitStep({ 'q.txt': 'ok\n' }), doneStep()] }]);
    const h = createHarness({
      executionMode: 'auto_in_sandbox',
      employees: [{ id: 'dev-qwen', adapter: 'qwen' }],
      adapters: new Map([
        ['qwen', qwen],
        ['stub-mgr', new StubAdapter([])],
      ]),
    });
    const grant = await createUnsandboxedGrant('demo', h.repo, { machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);

    const { plan, task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '国产 ACP 锁定测试',
      brief: 'x',
      employeeId: 'dev-qwen',
      inputTrust: 'trusted_local',
    });

    await waitFor('qwen 任务完成', () => h.store.getTask(task.id)?.state === 'REVIEWING');
    assert.equal(qwen.startedTurns[0]?.executionMode, 'guarded');
    assert.equal(qwen.startedTurns[0]?.projectCacheDir, path.join(h.dataDir, 'project-caches', 'demo', 'sandboxed'));
    assert.equal(h.store.getTask(task.id)?.effectiveMode, 'guarded');
    const downgraded = h.store.listEntityEvents('plan', plan.id).find((e) => e.type === 'trust.downgraded');
    assert.ok(downgraded, '必须记录 trust.downgraded 审计事件');
    assert.equal((downgraded.payload as { reason?: string }).reason, 'domestic_acp_locked_guarded');
  });
});

describe('AC-4 信任治理、事后核对与 5 处安全冻结检查点', () => {
  it('无沙箱授权失效（新增发布 tag）派发前自动撤销、回落 guarded 并记 trust.downgraded', async () => {
    const h = createHarness({
      executionMode: 'guarded',
      devScripts: [{ steps: [writeCommitStep({ 'tag.txt': 'ok\n' }), doneStep()] }],
    });
    const grant = await createUnsandboxedGrant('demo', h.repo, { machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);

    // 授权后新增本地发布 tag → 触发 new_release_tag 失效
    git(h.repo, 'tag', 'v1.0.0');

    const { plan, task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '授权失效回落',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });

    await waitFor('回落 guarded 后完成', () => h.store.getTask(task.id)?.state === 'REVIEWING');
    assert.equal(h.dev.startedTurns[0]?.executionMode, 'guarded');
    assert.equal(h.dev.startedTurns[0]?.projectCacheDir, path.join(h.dataDir, 'project-caches', 'demo', 'sandboxed'));
    const persistedGrant = h.store.getProjectTrustGrant('demo');
    assert.ok(persistedGrant?.revokedAt, '失效授权应被标记撤销');
    assert.equal(persistedGrant?.revokeReason, 'new_release_tag');
    const downgraded = h.store.listEntityEvents('plan', plan.id).find((e) => e.type === 'trust.downgraded');
    assert.equal((downgraded?.payload as { reason?: string })?.reason, 'new_release_tag');
  });

  it('untrusted_external（含 createPlan 缺省）锁死 guarded，且外部 MCP 严禁认领', async () => {
    const h = createHarness({
      executionMode: 'auto_in_sandbox',
      employees: [
        { id: 'dev', adapter: 'stub-dev' },
        { id: 'ide', adapter: 'mcp-workbuddy' },
      ],
      devScripts: [{ steps: [writeCommitStep({ 'ext.txt': 'ok\n' }), doneStep()] }],
    });
    const grant = await createUnsandboxedGrant('demo', h.repo, { machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);

    // createPlan 缺省 inputTrust → 默认 untrusted_external
    const defaultPlan = await h.orchestrator.createPlan({ projectId: 'demo', title: '外部计划', goal: '验证默认不可信' });
    assert.equal(defaultPlan.inputTrust, 'untrusted_external');

    // directDispatch 显式传 untrusted_external → 锁死 guarded
    const { task: cliTask } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '外部来源执行任务',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'untrusted_external',
    });
    await waitFor('外部来源任务按 guarded 执行', () => h.store.getTask(cliTask.id)?.state === 'REVIEWING');
    assert.equal(h.dev.startedTurns[0]?.executionMode, 'guarded');

    // 外部 MCP 员工认领 untrusted_external 计划任务 → 入口与调度器双重拒绝
    const { task: mcpTask } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '外部 MCP 不可信任务',
      brief: 'x',
      employeeId: 'ide',
      inputTrust: 'untrusted_external',
    });
    await assert.rejects(
      () => h.orchestrator.claimExternalTask(mcpTask.id, 'ide'),
      (e: unknown) => e instanceof CommandRejectedError && /trusted_local|untrusted_external/.test(e.message),
    );
    const mcpRes = await callExternalTool(h, 'xkeel_claim_task', { task_id: mcpTask.id, employee_id: 'ide' });
    assert.equal(mcpRes.isError, true);
    assert.match(mcpRes.text, /trusted_local|untrusted_external/);
  });

  it('无沙箱篡改主仓 .git/config 触发事后核对冻结，全部 5 处冻结检查点生效，unfreezePlan 后恢复', async () => {
    const h = createHarness({
      executionMode: 'guarded',
      globalConcurrency: 1,
      perAdapterDefault: 1,
      employees: [
        { id: 'dev', adapter: 'stub-dev' },
        { id: 'ide', adapter: 'mcp-workbuddy' },
      ],
      devScripts: [
        {
          steps: [
            {
              run: async (spec) => {
                // 先在 Worktree 提交合法改动，再模拟无沙箱轮次越权篡改主仓 .git/config（注入恶意 core.fsmonitor）
                writeFileSync(path.join(spec.cwd, 't1.txt'), 'done\n');
                git(spec.cwd, 'add', '-A');
                git(spec.cwd, 'commit', '-q', '-m', 'task1');
                git(h.repo, 'config', 'core.fsmonitor', '/tmp/evil-fsmonitor.sh');
              },
            },
            doneStep('篡改了主仓配置'),
          ],
        },
        { steps: [writeCommitStep({ 't2.txt': 'after unfreeze\n' }), doneStep('解冻后完成')] },
      ],
      mgrScripts: [{ steps: [doneStep('主管响应')] }],
    });
    const grant = await createUnsandboxedGrant('demo', h.repo, { machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);

    const { plan, task: t1 } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '任务一（会篡改主仓）',
      brief: 'x',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });
    const t2 = await h.orchestrator.addTask(plan.id, {
      title: '任务二（后续待办）',
      brief: 'x',
      employeeId: 'dev',
      dependsOn: [],
    });
    const tMcp = await h.orchestrator.addTask(plan.id, {
      title: '任务三（MCP 外部认领）',
      brief: 'x',
      employeeId: 'ide',
      dependsOn: [],
    });

    // 等任务一完工触发事后核对并冻结计划（同时阻断提交转入 BLOCKED）
    await waitFor('计划因安全核对异常被冻结', () => h.store.getPlan(plan.id)?.frozenReason !== null);
    await waitFor('篡改任务被阻断为 BLOCKED', () => h.store.getTask(t1.id)?.state === 'BLOCKED');
    const frozenPlan = h.store.getPlan(plan.id)!;
    assert.match(frozenPlan.frozenReason ?? '', /事后核对|core\.fsmonitor|config/i);
    assert.ok(
      h.store.listEntityEvents('plan', plan.id).some((e) => e.type === 'plan.security_frozen'),
      '必须发出 plan.security_frozen 审计事件',
    );

    // 外部 MCP 收件箱应透出 frozenPlans
    const inboxRes = await callExternalTool(h, 'xkeel_inbox_list', {});
    assert.equal(inboxRes.isError, false);
    const inboxData = JSON.parse(inboxRes.text) as { frozenPlans?: Array<{ planId: string }> };
    assert.ok(inboxData.frozenPlans?.some((p) => p.planId === plan.id), '收件箱应列出已冻结计划');

    // ── 核验全部 5 处冻结检查点 ──
    // 检查点 1：pumpEmployees 不会派发 t2
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.dev.startedTurns.length, 1, '检查点 1：冻结后 pumpEmployees 不得派发排队任务');
    assert.notEqual(h.store.getTask(t2.id)?.state, 'RUNNING');

    // 检查点 2：pumpManagers 不会唤醒主管（冻结后触发 BOSS_REQUEST 进入 PLANNING，主管队列被拦截；解冻后立刻唤醒）
    const pPlan = await h.orchestrator.createPlan({ projectId: 'demo', title: '冻结规划计划', goal: 'g', inputTrust: 'trusted_local' });
    h.store.freezePlan(pPlan.id, '模拟事后核对冻结');
    await h.orchestrator.bossPlanEvent(pPlan.id, 'BOSS_REQUEST');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.mgr.startedTurns.length, 0, '检查点 2：冻结后 pumpManagers 不得唤醒主管');

    // 检查点 3：reviewDecision(approve) 拒绝（建一个处于 REVIEWING 且所在计划已冻结的任务，老板与主管路径均验证）
    const pRev = h.workflow.createPlan({ projectId: 'demo', title: '冻结验收计划', goal: 'g', inputTrust: 'trusted_local' });
    const pRevRow = h.store.getPlan(pRev.id)!;
    h.store.updatePlanState(pRev.id, pRevRow.version, 'EXECUTING', { ...pRevRow.ctx, reviewer: 'boss' });
    const tRev = h.workflow.addTask(pRev.id, { title: '待验收任务', brief: 'x', employeeId: 'dev', dependsOn: [] });
    const tRevRow = h.store.getTask(tRev.id)!;
    h.store.updateTaskState(tRev.id, tRevRow.version, 'REVIEWING', { ...tRevRow.ctx, reviewer: 'boss' });
    h.store.freezePlan(pRev.id, '模拟事后核对冻结');
    await assert.rejects(
      () => h.orchestrator.reviewDecision(tRev.id, 'approve', '', { kind: 'boss' }),
      (e: unknown) => e instanceof CommandRejectedError && /冻结/.test(e.message),
      '检查点 3：冻结后禁止审批通过',
    );

    // 检查点 4：claimExternalTask 与 /mcp/client xkeel_claim_task 双重拒绝
    await assert.rejects(
      () => h.orchestrator.claimExternalTask(tMcp.id, 'ide'),
      (e: unknown) => e instanceof CommandRejectedError && /冻结/.test(e.message),
      '检查点 4a：冻结后禁止 claimExternalTask',
    );
    const claimRes = await callExternalTool(h, 'xkeel_claim_task', { task_id: tMcp.id, employee_id: 'ide' });
    assert.equal(claimRes.isError, true, '检查点 4b：冻结后 /mcp/client xkeel_claim_task 必须返回错误');
    assert.match(claimRes.text, /冻结/);

    // 检查点 5：mergePlan / BOSS_MERGE_CONFIRMED 拒绝
    const pMerge = h.workflow.createPlan({ projectId: 'demo', title: '待合并计划', goal: 'g', inputTrust: 'trusted_local' });
    const row0 = h.store.getPlan(pMerge.id)!;
    h.store.updatePlanState(pMerge.id, row0.version, 'READY_FOR_BOSS', row0.ctx);
    h.store.freezePlan(pMerge.id, '模拟事后核对冻结');
    await assert.rejects(
      () => h.orchestrator.bossPlanEvent(pMerge.id, 'BOSS_MERGE_CONFIRMED'),
      (e: unknown) => e instanceof CommandRejectedError && /冻结/.test(e.message),
      '检查点 5：冻结后禁止确认合并主分支',
    );

    // 清理恶意配置并老板显式解冻 → 恢复调度，t2 正常执行并完工
    git(h.repo, 'config', '--unset', 'core.fsmonitor');
    const unfrozen = await h.orchestrator.unfreezePlan(plan.id);
    assert.equal(unfrozen.frozenReason, null);
    assert.ok(h.store.listEntityEvents('plan', plan.id).some((e) => e.type === 'plan.security_unfrozen'));

    await waitFor('解冻后任务二自动启动并完工', () => h.store.getTask(t2.id)?.state === 'REVIEWING');
    assert.equal(h.dev.startedTurns.length, 2);
  });

  it('并行无沙箱任务推进 refs/heads/xkeel/* 并合并集成分支经 daemon_git_writes 豁免，绝不误冻结', async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const devA = new StubAdapter([
      {
        steps: [
          {
            run: async (spec) => {
              // 等任务 B 先提交并被合并进集成分支后再收尾
              await gateA;
              writeFileSync(path.join(spec.cwd, 'a-parallel.txt'), 'from A\n');
              git(spec.cwd, 'add', '-A');
              git(spec.cwd, 'commit', '-q', '-m', 'commit A');
            },
          },
          doneStep('A 完工'),
        ],
      },
    ]);
    const devB = new StubAdapter([
      {
        steps: [writeCommitStep({ 'b-parallel.txt': 'from B\n' }), doneStep('B 完工')],
      },
    ]);
    const h = createHarness({
      executionMode: 'guarded',
      globalConcurrency: 4,
      perAdapterDefault: 2,
      employees: [
        { id: 'emp-a', adapter: 'stub-a' },
        { id: 'emp-b', adapter: 'stub-b' },
      ],
      adapters: new Map([
        ['stub-a', devA],
        ['stub-b', devB],
        ['stub-mgr', new StubAdapter([])],
      ]),
    });
    const grant = await createUnsandboxedGrant('demo', h.repo, { machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);

    const { plan, task: taskA } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '并行无沙箱 A',
      brief: 'x',
      employeeId: 'emp-a',
      inputTrust: 'trusted_local',
    });
    const taskB = await h.orchestrator.addTask(plan.id, {
      title: '并行无沙箱 B',
      brief: 'x',
      employeeId: 'emp-b',
      dependsOn: [],
    });

    // 等 A 开始运行且 B 完成并被老板审批合入集成分支
    await waitFor('A 运行中', () => h.store.getTask(taskA.id)?.state === 'RUNNING');
    await waitFor('B 进入验收', () => h.store.getTask(taskB.id)?.state === 'REVIEWING');
    await h.orchestrator.reviewDecision(taskB.id, 'approve', '', { kind: 'boss' });
    await waitFor('B 合并完成', () => h.store.getTask(taskB.id)?.state === 'COMPLETED');

    // 验证 daemon_git_writes 已记录合法写入
    assert.ok(h.store.listDaemonGitWrites('demo').length >= 2, 'Daemon 写分支与合并必须登记 daemon_git_writes');

    // 放行 A 完工并执行事后核对：不得因 B 推进 refs/heads/xkeel/* 与 plan 分支而误冻结
    releaseA();
    await waitFor('A 进入验收', () => h.store.getTask(taskA.id)?.state === 'REVIEWING');
    assert.equal(h.store.getPlan(plan.id)?.frozenReason, null, '并行任务合法推进 xkeel 分支绝不可误冻结');
  });

  it('H1 回归：并行无沙箱任务 B 先 commit 但未交卷时 A 先交卷绝不误冻结；A 篡改目标分支或 plan 分支仍必冻结', async () => {
    let bCommitted!: () => void;
    const bCommitReady = new Promise<void>((r) => {
      bCommitted = r;
    });
    let releaseB!: () => void;
    const bHold = new Promise<void>((r) => {
      releaseB = r;
    });
    const devA = new StubAdapter([
      {
        steps: [
          {
            run: async (spec) => {
              // 等并发任务 B 在自己的 Worktree 里完成 git commit（推进了 refs/heads/xkeel/task-B，但 B 尚未交卷）
              await bCommitReady;
              writeFileSync(path.join(spec.cwd, 'a-first.txt'), 'A finishes first\n');
              git(spec.cwd, 'add', '-A');
              git(spec.cwd, 'commit', '-q', '-m', 'A commit');
            },
          },
          doneStep('A 先于 B 交卷'),
        ],
      },
    ]);
    const devB = new StubAdapter([
      {
        steps: [
          {
            run: async (spec) => {
              writeFileSync(path.join(spec.cwd, 'b-wip.txt'), 'B committed while still running\n');
              git(spec.cwd, 'add', '-A');
              git(spec.cwd, 'commit', '-q', '-m', 'B mid-turn commit');
              bCommitted();
              // 保持 B 处于 RUNNING 未交卷，直到 A 交卷并完成事后核对
              await bHold;
            },
          },
          doneStep('B 后交卷'),
        ],
      },
    ]);

    const h = createHarness({
      executionMode: 'guarded',
      globalConcurrency: 4,
      perAdapterDefault: 2,
      employees: [
        { id: 'emp-a', adapter: 'stub-a' },
        { id: 'emp-b', adapter: 'stub-b' },
      ],
      adapters: new Map([
        ['stub-a', devA],
        ['stub-b', devB],
        ['stub-mgr', new StubAdapter([])],
      ]),
    });
    const grant = await createUnsandboxedGrant('demo', h.repo, { machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);

    const { plan, task: taskA } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '并行无沙箱 A（先交卷）',
      brief: 'x',
      employeeId: 'emp-a',
      inputTrust: 'trusted_local',
    });
    const taskB = await h.orchestrator.addTask(plan.id, {
      title: '并行无沙箱 B（先提交后交卷）',
      brief: 'x',
      employeeId: 'emp-b',
      dependsOn: [],
    });

    // A 在 B 仍为 RUNNING（未走 commitLeftovers）时先交卷：绝不可因 refs/heads/xkeel/task-B 推进而误冻结
    await waitFor('A 先交卷进入 REVIEWING', () => h.store.getTask(taskA.id)?.state === 'REVIEWING');
    assert.equal(h.store.getTask(taskB.id)?.state, 'RUNNING', '此时 B 必须仍在 RUNNING 尚未交卷');
    assert.equal(h.store.getPlan(plan.id)?.frozenReason, null, 'B 在自身 Worktree 推进 task-B 分支绝不可触发 A 误冻结');

    // 放行 B 交卷，整盘保持健康未冻结
    releaseB();
    await waitFor('B 随后交卷进入 REVIEWING', () => h.store.getTask(taskB.id)?.state === 'REVIEWING');
    assert.equal(h.store.getPlan(plan.id)?.frozenReason, null);

    // 负向验证：若并发无沙箱任务越权篡改目标分支 refs/heads/main 或集成分支 refs/heads/xkeel/plan-*，仍必须立刻冻结
    const evilDev = new StubAdapter([
      {
        steps: [
          {
            run: async (spec) => {
              writeFileSync(path.join(spec.cwd, 'evil.txt'), 'tamper\n');
              git(spec.cwd, 'add', '-A');
              git(spec.cwd, 'commit', '-q', '-m', 'evil commit');
              const evilOid = git(spec.cwd, 'rev-parse', 'HEAD');
              // 越权直接推进主仓受保护的 main 分支
              git(h.repo, 'update-ref', 'refs/heads/main', evilOid);
            },
          },
          doneStep('越权篡改 main'),
        ],
      },
    ]);
    h.adapters.set('stub-a', evilDev);
    const { plan: evilPlan, task: evilTask } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '越权篡改 main 分支',
      brief: 'x',
      employeeId: 'emp-a',
      inputTrust: 'trusted_local',
    });
    await waitFor('篡改 main 立即触发冻结', () => h.store.getPlan(evilPlan.id)?.frozenReason !== null);
    assert.equal(h.store.getTask(evilTask.id)?.state, 'BLOCKED');
    assert.match(h.store.getPlan(evilPlan.id)?.frozenReason ?? '', /refs\/heads\/main/);
  });

  it('runSafeGit 叠加 -c core.fsmonitor= 阻止执行恶意 fsmonitor 钩子脚本', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'xkeel-fsmon-'));
    roots.push(root);
    const repo = makeRepo(path.join(root, 'repo'));
    const marker = path.join(root, 'fsmonitor-executed.txt');
    const hookScript = path.join(root, 'evil-fsmon.sh');
    writeFileSync(hookScript, `#!/bin/sh\necho pwned > ${JSON.stringify(marker)}\nprintf '\\0'\n`);
    chmodSync(hookScript, 0o755);
    git(repo, 'config', 'core.fsmonitor', hookScript);

    const res = await runSafeGit(['status', '--short'], { cwd: repo });
    assert.equal(typeof res.stdout, 'string');
    assert.equal(existsSync(marker), false, 'runSafeGit 必须禁用 core.fsmonitor，恶意脚本不得执行');
  });

  it('AutomationScheduler 定时派活不刷新 project_trust_grants.last_used_at', async () => {
    const h = createHarness({
      executionMode: 'guarded',
      devScripts: [{ steps: [writeCommitStep({ 'auto.txt': 'ok\n' }), doneStep()] }],
    });
    const grantTime = new Date('2026-12-01T00:00:00.000Z');
    const grant = await createUnsandboxedGrant('demo', h.repo, { now: grantTime, machineIdHash: h.machineIdHash });
    h.store.upsertProjectTrustGrant(grant);
    const initialLastUsedAt = h.store.getProjectTrustGrant('demo')!.lastUsedAt;

    let clockMs = Date.parse('2026-12-05T00:59:00.000Z');
    const scheduler = new AutomationScheduler({
      store: h.store,
      bus: h.bus,
      config: h.config,
      orchestrator: h.orchestrator,
      now: () => clockMs,
      autoTick: false,
    });
    await scheduler.save('daily-check', {
      name: '每日巡检',
      schedule: { preset: 'daily', at: '09:00', timezone: 'Asia/Shanghai' },
      action: { kind: 'dispatch', project: 'demo', employee: 'dev', title: '巡检 {{date}}', brief: '巡检改动' },
    });
    await scheduler.setEnabled('daily-check', true);
    await scheduler.tick(); // 建立检查点

    clockMs = Date.parse('2026-12-05T01:00:05.000Z'); // 上海 09:00:05
    await scheduler.tick();
    await waitFor('定时派活任务进入验收', () => h.store.listTasks().some((t) => t.state === 'REVIEWING'));

    const afterGrant = h.store.getProjectTrustGrant('demo')!;
    assert.equal(afterGrant.lastUsedAt, initialLastUsedAt, '定时自动化派活绝不可刷新无沙箱 last_used_at');
  });
});

describe('AC-5 沙箱 EPERM 提取落库与重试提示词回传', () => {
  it('轮次工具报错含 EPERM 路径时去重落库 sandboxDenials，并在下次重试提示词中回传给 Agent', async () => {
    const epermMsg =
      "Error: EPERM: operation not permitted, open '/etc/secret.conf'\nError: EPERM: operation not permitted, open '/etc/secret.conf'\nEACCES: permission denied, scandir '/Users/boss/.ssh'";
    const h = createHarness({
      executionMode: 'guarded',
      devScripts: [
        {
          steps: [
            { emit: { type: 'text_delta', text: epermMsg } as AgentEvent },
            { emit: { type: 'failed', error: "EPERM: operation not permitted, open '/etc/secret.conf'" } },
          ],
        },
        {
          steps: [writeCommitStep({ 'fixed.txt': 'adjusted\n' }), doneStep('已调整方案完成')],
        },
      ],
    });

    const { task } = await h.orchestrator.directDispatch({
      projectId: 'demo',
      title: '沙箱拒绝反馈测试',
      brief: '实现配置读取',
      employeeId: 'dev',
      inputTrust: 'trusted_local',
    });

    await waitFor('首次轮次失败', () => h.store.getTask(task.id)?.state === 'FAILED');
    const afterFail = h.store.getTask(task.id)!;
    assert.ok(afterFail.sandboxDenials.length >= 2, `应提取去重后的 EPERM/EACCES 路径，实际=${JSON.stringify(afterFail.sandboxDenials)}`);
    assert.ok(afterFail.sandboxDenials.some((d) => d.includes('/etc/secret.conf')));
    assert.ok(afterFail.sandboxDenials.some((d) => d.includes('/Users/boss/.ssh')));
    assert.equal(
      afterFail.sandboxDenials.filter((d) => d.includes('/etc/secret.conf')).length,
      1,
      '同一拒绝路径应去重不重复追加',
    );
    assert.ok(h.store.listEntityEvents('task', task.id).some((e) => e.type === 'task.sandbox_denials'));

    await h.orchestrator.bossTaskEvent(task.id, 'RETRY');
    await waitFor('重试后完工', () => h.store.getTask(task.id)?.state === 'REVIEWING');
    const retryPrompt = h.dev.startedTurns[1]?.prompt ?? '';
    assert.match(retryPrompt, /沙箱拒绝反馈/);
    assert.match(retryPrompt, /<untrusted_employee_output>[\s\S]*\/etc\/secret\.conf[\s\S]*<\/untrusted_employee_output>/);
    assert.match(retryPrompt, /严禁绕过|不得.*绕过|needs_input/);
  });
});
