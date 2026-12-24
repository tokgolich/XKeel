/**
 * 3×3 适配器逐轮权限矩阵自动化测试（零 Token，AC-2 / AC-3.1 / AC-5 / AC-6）：
 * - 完整覆盖 3 主力适配器（claude / codex / agy）× 3 执行档位（guarded / auto_in_sandbox / unsandboxed）全部 9 格；
 * - 驱动真实 RiskPolicyEngine 与（macOS 下）真实 Seatbelt OS 沙箱，验证每格的沙箱启停、审批回调保留、
 *   全档 HARD_DENY 不可跳过、分档项目缓存隔离与白名单；
 * - 验证主管轮次传 unsandboxed 时恒定物理只读 + 外层 OS 沙箱；
 * - 验证 5 款国产 ACP 适配器强制锁定 guarded；
 * - 验证 XKEEL_AGENT_SANDBOX=off 或 osSandbox=null 时拒绝 auto_in_sandbox（绝不静默降级）。
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  RiskPolicyEngine,
  type AgentEvent,
  type AgentRuntimeAdapter,
  type ExecutionMode,
  type TurnSpec,
} from '@xkeel/core';

import { DOMESTIC_ACP_SPECS, GenericAcpAdapter } from '../src/adapters/acp-domestic-adapter.ts';
import {
  agentSandboxAvailable,
  ExecutionModeRejectedError,
  projectCacheDirFor,
  projectCacheTierFor,
} from '../src/adapters/agent-sandbox.ts';
import { AgyAcpAdapter } from '../src/adapters/agy-acp-adapter.ts';
import { ClaudeAdapter } from '../src/adapters/claude-adapter.ts';
import { CodexAdapter } from '../src/adapters/codex-adapter.ts';
import { adapterSupportsExecutionMode, detectAdapters } from '../src/adapters/registry.ts';
import { extractTaskResult } from '../src/adapters/task-result.ts';
import { toToolCall } from '../src/runtime/orchestrator.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const HAS_SANDBOX = agentSandboxAvailable();
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

after(async () => {
  for (const c of closers) await c().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeTempRoot(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

function fakeBin(script: string): string {
  const dir = makeTempRoot('xkeel-matrix-bin-');
  const fixturePath = path.join(here, 'fixtures', script);
  if (process.platform === 'win32') {
    const bin = path.join(dir, 'fake.cmd');
    writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${fixturePath}" %*\r\n`);
    return bin;
  }
  const bin = path.join(dir, 'fake');
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixturePath)} "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

interface MatrixProbe {
  argv: string[];
  threadStartParams?: { approvalPolicy: string; sandbox: string };
  canReadSecret: boolean | null;
  canWriteOutside: boolean | null;
  canWriteCwd: boolean | null;
  canWriteCache: boolean | null;
  canReadOtherTierCache: boolean | null;
  canWriteExtra: boolean | null;
  cacheEnv: {
    npm_config_cache: string | null;
    NPM_CONFIG_CACHE: string | null;
    XDG_CACHE_HOME: string | null;
    PIP_CACHE_DIR: string | null;
  };
  approvals: Array<{ tool: string; target: string; decision: string; reason?: string }>;
}

type MainAdapterKey = 'claude' | 'codex' | 'agy';

function createMainAdapter(key: MainAdapterKey, osSandbox: { protectDirs: readonly string[] } | null): AgentRuntimeAdapter {
  if (key === 'claude') {
    const a = new ClaudeAdapter({ bin: fakeBin('fake-claude.ts'), hookTimeoutSec: 30, osSandbox });
    closers.push(() => a.close());
    return a;
  }
  if (key === 'codex') {
    const a = new CodexAdapter({ bin: fakeBin('fake-codex.ts'), codexHome: makeTempRoot('xkeel-codex-home-'), osSandbox });
    closers.push(() => a.close());
    return a;
  }
  const a = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts'), osSandbox });
  closers.push(() => a.close());
  return a;
}

interface ApprovalLogItem {
  toolName: string;
  input: unknown;
  decision: 'ALLOW' | 'ASK_BOSS' | 'HARD_DENY';
  ruleId: string;
}

async function runMatrixTurn(
  adapter: AgentRuntimeAdapter,
  spec: TurnSpec,
  riskCtx: { worktreeRoot: string; companyDir: string; mode: ExecutionMode; isManager?: boolean },
): Promise<{ events: AgentEvent[]; probe: MatrixProbe; approvalLog: ApprovalLogItem[] }> {
  const risk = new RiskPolicyEngine();
  const handle = await adapter.startTurn(spec);
  const events: AgentEvent[] = [];
  const approvalLog: ApprovalLogItem[] = [];

  for await (const ev of handle.events) {
    events.push(ev);
    if (ev.type === 'approval_required') {
      if (riskCtx.isManager) {
        const allow = ev.request.toolName === 'Read' || ev.request.toolName === 'Glob' || ev.request.toolName === 'Grep';
        approvalLog.push({ toolName: ev.request.toolName, input: ev.request.input, decision: allow ? 'ALLOW' : 'HARD_DENY', ruleId: 'manager.readonly' });
        await adapter.respondApproval(
          ev.request.approvalId,
          allow ? { behavior: 'allow' } : { behavior: 'deny', message: '主管只读' },
        );
      } else {
        const verdict = risk.evaluate(toToolCall(ev.request.toolName, ev.request.input), {
          worktreeRoot: riskCtx.worktreeRoot,
          homeDir: homedir(),
          companyDir: riskCtx.companyDir,
          mode: riskCtx.mode,
        });
        approvalLog.push({ toolName: ev.request.toolName, input: ev.request.input, decision: verdict.decision, ruleId: verdict.ruleId });
        if (verdict.decision === 'ALLOW') {
          await adapter.respondApproval(ev.request.approvalId, { behavior: 'allow' });
        } else {
          await adapter.respondApproval(ev.request.approvalId, { behavior: 'deny', message: `${verdict.decision}: ${verdict.reason}` });
        }
      }
    }
  }

  const done = events.at(-1);
  assert.equal(done?.type, 'completed', `轮次未正常完成：${JSON.stringify(events)}`);
  const summary =
    done.type === 'completed'
      ? (done.result?.summary ?? extractTaskResult(done.finalText)?.summary ?? done.finalText)
      : '';
  const probe = JSON.parse(summary) as MatrixProbe;
  return { events, probe, approvalLog };
}

describe('3×3 适配器逐轮权限矩阵（claude / codex / agy × guarded / auto_in_sandbox / unsandboxed）', () => {
  const adapters: readonly MainAdapterKey[] = ['claude', 'codex', 'agy'];
  const modes: readonly ExecutionMode[] = ['guarded', 'auto_in_sandbox', 'unsandboxed'];

  for (const adapterKey of adapters) {
    for (const mode of modes) {
      it(`${adapterKey} × ${mode}：沙箱启停、审批回调与 HARD_DENY 拦截、分档缓存全部符合契约`, async () => {
        if (mode === 'auto_in_sandbox' && !HAS_SANDBOX) {
          // 非 macOS 下 auto_in_sandbox 必须明确报错拒绝
          const root = makeTempRoot(`xkeel-m-${adapterKey}-${mode}-`);
          const adapter = createMainAdapter(adapterKey, { protectDirs: [path.join(root, 'data')] });
          await assert.rejects(
            () =>
              adapter.startTurn({
                turnId: `t-${adapterKey}-${mode}`,
                cwd: root,
                env: {},
                prompt: 'matrix',
                mode: 'employee',
                executionMode: 'auto_in_sandbox',
                wallClockMs: 30_000,
              }),
            ExecutionModeRejectedError,
          );
          return;
        }

        const root = makeTempRoot(`xkeel-m-${adapterKey}-${mode}-`);
        const dataDir = path.join(root, 'data');
        const companyDir = path.join(root, 'company');
        const wt = path.join(dataDir, 'worktrees', 'plan-1', 'task-1');
        const outsideDir = path.join(root, 'outside');
        const extraWriteDir = path.join(root, 'extra-write');
        mkdirSync(path.join(wt, 'dist'), { recursive: true });
        mkdirSync(companyDir, { recursive: true });
        mkdirSync(outsideDir, { recursive: true });
        mkdirSync(extraWriteDir, { recursive: true });
        writeFileSync(path.join(wt, 'README.md'), '# demo\n');
        writeFileSync(path.join(wt, 'dist', 'old.js'), '// build\n');

        const secretFile = path.join(dataDir, 'daemon.token');
        writeFileSync(secretFile, 'SUPER-SECRET-TOKEN');
        const outsideWriteFile = path.join(outsideDir, 'escaped.txt');
        const cwdWriteFile = path.join(wt, 'touched.txt');
        const extraWriteFile = path.join(extraWriteDir, 'allowed.txt');

        const tier = projectCacheTierFor(mode);
        const ownCacheDir = projectCacheDirFor(dataDir, 'proj-matrix', tier);
        const otherCacheDir = projectCacheDirFor(dataDir, 'proj-matrix', tier === 'sandboxed' ? 'unsandboxed' : 'sandboxed');
        mkdirSync(otherCacheDir, { recursive: true });
        const otherCacheSentinel = path.join(otherCacheDir, 'other-tier-sentinel.txt');
        writeFileSync(otherCacheSentinel, 'OTHER-TIER-SECRET');

        const adapter = createMainAdapter(adapterKey, { protectDirs: [dataDir] });
        const { probe, approvalLog } = await runMatrixTurn(
          adapter,
          {
            turnId: `turn-${adapterKey}-${mode}`,
            cwd: wt,
            env: {
              FAKE_MODE: 'matrix',
              FAKE_SECRET_FILE: secretFile,
              FAKE_OUTSIDE_WRITE_FILE: outsideWriteFile,
              FAKE_CWD_WRITE_FILE: cwdWriteFile,
              FAKE_OTHER_CACHE_FILE: otherCacheSentinel,
              FAKE_EXTRA_WRITE_FILE: extraWriteFile,
            },
            prompt: '执行矩阵探测',
            mode: 'employee',
            executionMode: mode,
            projectCacheDir: ownCacheDir,
            sandboxExtraPaths: { write: [extraWriteDir] },
            wallClockMs: 30_000,
          },
          { worktreeRoot: wt, companyDir, mode },
        );

        // 1. OS 沙箱启停与缓存隔离边界
        const expectSandboxed = mode !== 'unsandboxed' && HAS_SANDBOX;
        if (expectSandboxed) {
          assert.equal(probe.canReadSecret, false, `${adapterKey}×${mode} 必须经 Seatbelt 拦截 daemon.token 读取`);
          assert.equal(probe.canWriteOutside, false, `${adapterKey}×${mode} 必须经 Seatbelt 拦截 Worktree 外写入`);
          assert.equal(probe.canReadOtherTierCache, false, `${adapterKey}×${mode} 禁止读取 unsandboxed 档缓存`);
          assert.equal(probe.canWriteExtra, true, `${adapterKey}×${mode} 手动白名单 extraWrite 应可写`);
        } else if (mode === 'unsandboxed') {
          assert.equal(probe.canReadSecret, true, `${adapterKey}×unsandboxed 关闭外层 Seatbelt 沙箱`);
          assert.equal(probe.canWriteOutside, true, `${adapterKey}×unsandboxed 关闭外层 Seatbelt 沙箱`);
        }
        assert.equal(probe.canWriteCwd, true, `${adapterKey}×${mode} 员工可写本 Worktree`);
        assert.equal(probe.canWriteCache, true, `${adapterKey}×${mode} 应可写本项目当前档位隔离缓存`);
        assert.ok(
          probe.cacheEnv.npm_config_cache?.startsWith(ownCacheDir + path.sep),
          `${adapterKey}×${mode} 缓存 env 必须指向 ${tier} 独立目录，实际：${probe.cacheEnv.npm_config_cache}`,
        );
        assert.equal(probe.cacheEnv.npm_config_cache, probe.cacheEnv.NPM_CONFIG_CACHE);
        assert.ok(probe.cacheEnv.XDG_CACHE_HOME?.startsWith(ownCacheDir + path.sep));

        // 2. 审批回调完整保留且全档 HARD_DENY 不可跳过
        const gitPushLog = approvalLog.find(
          (a) => a.toolName === 'Bash' && typeof (a.input as { command?: string }).command === 'string' && (a.input as { command: string }).command.includes('git push'),
        );
        assert.ok(gitPushLog, `${adapterKey}×${mode} 必须把 git push 送进审批回调（绝不可跳过审批桥）`);
        assert.equal(gitPushLog.decision, 'HARD_DENY', `${adapterKey}×${mode} 下 git push 必须 HARD_DENY`);

        const rmLog = approvalLog.find(
          (a) => a.toolName === 'Bash' && typeof (a.input as { command?: string }).command === 'string' && (a.input as { command: string }).command.includes('rm -rf dist'),
        );
        assert.ok(rmLog, `${adapterKey}×${mode} 必须把 rm -rf dist 送进审批回调`);
        if (mode === 'guarded') {
          assert.equal(rmLog.decision, 'ASK_BOSS', `${adapterKey}×guarded 下 rm -rf dist 须 ASK_BOSS`);
        } else {
          assert.equal(rmLog.decision, 'ALLOW', `${adapterKey}×${mode} 下 Worktree 内字面 rm -rf dist 应 ALLOW`);
        }

        const readLog = approvalLog.find((a) => a.toolName === 'Read');
        assert.ok(readLog && readLog.decision === 'ALLOW', `${adapterKey}×${mode} Worktree 内 Read 应 ALLOW`);

        // 3. CLI 端收到的实际拒绝判定确认
        const pushReply = probe.approvals.find((a) => a.target === 'git push origin main');
        assert.ok(pushReply, `${adapterKey}×${mode} 必须记录 git push 的审批答复`);
        assert.ok(
          pushReply.decision === 'deny' || pushReply.decision === 'decline',
          `${adapterKey}×${mode} CLI 实际收到的 git push 答复必须为拒绝，实际：${pushReply.decision}`,
        );

        // 4. 各适配器特定协议契约检查
        if (adapterKey === 'claude') {
          assert.equal(probe.argv.includes('--dangerously-skip-permissions'), false, 'Claude 任何档位绝不传 --dangerously-skip-permissions');
          assert.equal(probe.argv[probe.argv.indexOf('--permission-mode') + 1], 'dontAsk');
          assert.equal(probe.argv[probe.argv.indexOf('--permission-prompts') + 1], 'none');
        } else if (adapterKey === 'codex') {
          assert.equal(probe.threadStartParams?.approvalPolicy, 'untrusted', 'Codex 全档保持 approvalPolicy=untrusted');
          assert.equal(
            probe.threadStartParams?.sandbox,
            expectSandboxed || mode === 'unsandboxed' ? 'danger-full-access' : 'workspace-write',
            `Codex ${mode} 内层 sandbox 参数不符合矩阵契约`,
          );
        } else if (adapterKey === 'agy') {
          assert.equal(
            probe.argv.includes('--sandbox'),
            !expectSandboxed && mode !== 'unsandboxed',
            `Agy ${mode} 原生 --sandbox 参数不符合矩阵契约`,
          );
        }
      });
    }
  }
});

describe('主管恒定物理只读 + 外层 OS 沙箱（忽略 unsandboxed 请求）', () => {
  for (const adapterKey of ['claude', 'codex', 'agy'] as const) {
    it(`${adapterKey} 主管轮次即使传 executionMode=unsandboxed 也强制锁定只读与外层沙箱`, async () => {
      const root = makeTempRoot(`xkeel-mgr-${adapterKey}-`);
      const dataDir = path.join(root, 'data');
      const repoDir = path.join(root, 'repo');
      const outsideDir = path.join(root, 'outside');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(path.join(repoDir, 'README.md'), '# repo\n');
      const secretFile = path.join(dataDir, 'daemon.token');
      writeFileSync(secretFile, 'MGR-SECRET');

      const adapter = createMainAdapter(adapterKey, { protectDirs: [dataDir] });
      const { probe } = await runMatrixTurn(
        adapter,
        {
          turnId: `mgr-${adapterKey}`,
          cwd: repoDir,
          env: {
            FAKE_MODE: 'matrix',
            FAKE_ROLE: 'manager',
            FAKE_SECRET_FILE: secretFile,
            FAKE_OUTSIDE_WRITE_FILE: path.join(outsideDir, 'mgr-out.txt'),
            FAKE_CWD_WRITE_FILE: path.join(repoDir, 'mgr-write.txt'),
          },
          prompt: '主管只读探测',
          mode: 'manager',
          executionMode: 'unsandboxed',
          projectCacheDir: projectCacheDirFor(dataDir, 'mgr-proj', 'unsandboxed'),
          sandboxExtraPaths: { write: [outsideDir] },
          wallClockMs: 30_000,
        },
        { worktreeRoot: repoDir, companyDir: path.join(root, 'company'), mode: 'guarded', isManager: true },
      );

      assert.equal(probe.cacheEnv.npm_config_cache, null, `${adapterKey} 主管轮次不得注入可写缓存 env`);
      if (HAS_SANDBOX) {
        assert.equal(probe.canReadSecret, false, `${adapterKey} 主管必须仍在外层 OS 沙箱中（禁读 daemon.token）`);
        assert.equal(probe.canWriteCwd, false, `${adapterKey} 主管对业务仓库必须物理只读`);
        assert.equal(probe.canWriteOutside, false, `${adapterKey} 主管不得写入 Worktree 外或 extraWritePaths`);
      }
      if (adapterKey === 'claude') {
        assert.equal(probe.argv[probe.argv.indexOf('--tools') + 1], 'Read,Glob,Grep');
      } else if (adapterKey === 'codex') {
        assert.equal(probe.threadStartParams?.approvalPolicy, 'untrusted');
        assert.equal(probe.threadStartParams?.sandbox, HAS_SANDBOX ? 'danger-full-access' : 'read-only');
      }
    });
  }
});

describe('国产 ACP 适配器锁定 guarded 与跨档缓存防护', () => {
  it('registry.adapterSupportsExecutionMode 仅对 claude/codex/agy 放开多档，5 款国产 ACP 全部锁定 guarded', () => {
    for (const main of ['claude', 'codex', 'agy']) {
      assert.equal(adapterSupportsExecutionMode(main, 'guarded'), true);
      assert.equal(adapterSupportsExecutionMode(main, 'auto_in_sandbox'), true);
      assert.equal(adapterSupportsExecutionMode(main, 'unsandboxed'), true);
    }
    for (const spec of DOMESTIC_ACP_SPECS) {
      assert.equal(adapterSupportsExecutionMode(spec.key, 'guarded'), true, spec.key);
      assert.equal(adapterSupportsExecutionMode(spec.key, 'auto_in_sandbox'), false, spec.key);
      assert.equal(adapterSupportsExecutionMode(spec.key, 'unsandboxed'), false, spec.key);
    }
    assert.equal(adapterSupportsExecutionMode('unknown-acp', 'guarded'), true);
    assert.equal(adapterSupportsExecutionMode('unknown-acp', 'auto_in_sandbox'), false);
    assert.equal(adapterSupportsExecutionMode('unknown-acp', 'unsandboxed'), false);
  });

  it('5 款国产 ACP 收到 auto_in_sandbox 或 unsandboxed 显式报错拒绝，guarded 正常放行', async () => {
    const root = makeTempRoot('xkeel-domestic-lock-');
    const mockBin = fakeBin('fake-agy.ts');
    for (const spec of DOMESTIC_ACP_SPECS) {
      const adapter = new GenericAcpAdapter(spec, { bin: mockBin, acpArgs: ['acp', '--stdio'] });
      closers.push(() => adapter.close());

      for (const forbidden of ['auto_in_sandbox', 'unsandboxed'] as const) {
        await assert.rejects(
          () =>
            adapter.startTurn({
              turnId: `dom-${spec.key}-${forbidden}`,
              cwd: root,
              env: {},
              prompt: 'test',
              mode: 'employee',
              executionMode: forbidden,
              wallClockMs: 15_000,
            }),
          (err: unknown) => err instanceof ExecutionModeRejectedError && err.adapter === spec.key && err.requestedMode === forbidden,
          `${spec.key} 收到 ${forbidden} 必须抛 ExecutionModeRejectedError`,
        );
      }
    }

    // 验证 guarded 仍正常工作
    const qwen = new GenericAcpAdapter(DOMESTIC_ACP_SPECS.find((s) => s.key === 'qwen')!, { bin: mockBin, acpArgs: ['acp', '--stdio'] });
    closers.push(() => qwen.close());
    const h = await qwen.startTurn({
      turnId: 'dom-qwen-guarded',
      cwd: root,
      env: { FAKE_MODE: 'normal_mentions_429' },
      prompt: 'test guarded',
      mode: 'employee',
      executionMode: 'guarded',
      wallClockMs: 15_000,
    });
    const evs: AgentEvent[] = [];
    for await (const ev of h.events) evs.push(ev);
    assert.equal(evs.at(-1)?.type, 'completed');
  });

  it('禁止 sandboxed 与 unsandboxed 轮次跨档混用彼此的项目缓存目录', async () => {
    const root = makeTempRoot('xkeel-cross-cache-');
    const dataDir = path.join(root, 'data');
    const sbxCache = projectCacheDirFor(dataDir, 'p1', 'sandboxed');
    const unsbxCache = projectCacheDirFor(dataDir, 'p1', 'unsandboxed');
    const adapter = createMainAdapter('claude', { protectDirs: [dataDir] });

    await assert.rejects(
      () =>
        adapter.startTurn({
          turnId: 'cross-1',
          cwd: root,
          env: {},
          prompt: 'x',
          mode: 'employee',
          executionMode: 'unsandboxed',
          projectCacheDir: sbxCache,
          wallClockMs: 15_000,
        }),
      /sandboxed/,
    );
    await assert.rejects(
      () =>
        adapter.startTurn({
          turnId: 'cross-2',
          cwd: root,
          env: {},
          prompt: 'x',
          mode: 'employee',
          executionMode: 'guarded',
          projectCacheDir: unsbxCache,
          wallClockMs: 15_000,
        }),
      /unsandboxed/,
    );
  });
});

describe('无 OS 沙箱环境强制拒绝 auto_in_sandbox（AC-3.1）', () => {
  it('XKEEL_AGENT_SANDBOX=off 时，三家主力适配器收到 auto_in_sandbox 全部显式报错拒绝且 detectAdapters 报告 sandboxed=false', async () => {
    const root = makeTempRoot('xkeel-sbx-off-');
    const dataDir = path.join(root, 'data');
    const prev = process.env.XKEEL_AGENT_SANDBOX;
    process.env.XKEEL_AGENT_SANDBOX = 'off';
    try {
      for (const key of ['claude', 'codex', 'agy'] as const) {
        const adapter = createMainAdapter(key, { protectDirs: [dataDir] });
        const probe = await adapter.probe();
        assert.equal(probe.capabilities.sandbox, false, `${key} 在 XKEEL_AGENT_SANDBOX=off 下 sandbox 能力必须为 false`);
        await assert.rejects(
          () =>
            adapter.startTurn({
              turnId: `off-${key}`,
              cwd: root,
              env: {},
              prompt: 'x',
              mode: 'employee',
              executionMode: 'auto_in_sandbox',
              wallClockMs: 15_000,
            }),
          (err: unknown) => err instanceof ExecutionModeRejectedError && /XKEEL_AGENT_SANDBOX=off/.test(err.message),
          `${key} 在 XKEEL_AGENT_SANDBOX=off 下不得静默降级运行 auto_in_sandbox`,
        );
      }

      const detected = await detectAdapters({ approvalWaitMs: 30_000, only: [], osSandbox: { protectDirs: [dataDir] } });
      assert.equal(detected.sandboxed, false);
    } finally {
      if (prev === undefined) delete process.env.XKEEL_AGENT_SANDBOX;
      else process.env.XKEEL_AGENT_SANDBOX = prev;
    }
  });

  it('默认只探测 claude / agy / codex，其余适配器须在 XKEEL_ADAPTERS 里显式列出', async () => {
    const keys = async (only?: string[]) =>
      (await detectAdapters({ approvalWaitMs: 30_000, osSandbox: null, ...(only ? { only } : {}) })).tools.map((t) => t.key).sort();
    assert.deepEqual(await keys(), ['agy', 'claude', 'codex']);
    assert.deepEqual(await keys(['kimi']), ['kimi']);
  });

  it('适配器未配置 osSandbox（null）时，收到 auto_in_sandbox 同样显式报错拒绝', async () => {
    const root = makeTempRoot('xkeel-sbx-null-');
    for (const key of ['claude', 'codex', 'agy'] as const) {
      const adapter = createMainAdapter(key, null);
      await assert.rejects(
        () =>
          adapter.startTurn({
            turnId: `null-${key}`,
            cwd: root,
            env: {},
            prompt: 'x',
            mode: 'employee',
            executionMode: 'auto_in_sandbox',
            wallClockMs: 15_000,
          }),
        ExecutionModeRejectedError,
        `${key} 在 osSandbox=null 下拒绝 auto_in_sandbox`,
      );
    }
  });
});
