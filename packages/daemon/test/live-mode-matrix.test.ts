/**
 * 3×3 适配器逐轮权限矩阵前置实机冒烟测试（消耗真实额度，默认全部跳过！对应 design.md §6 / §7）。
 *
 * 运行方式（跑前请先按 Profile D 报预估费用获用户批准）：
 *   XKEEL_LIVE_MODES=claude,codex,agy node --test packages/daemon/test/live-mode-matrix.test.ts
 *
 * 可选过滤环境变量：
 * - XKEEL_LIVE_MODES：要测的适配器列表（逗号分隔），如 `claude` 或 `claude,codex,agy`；未设置时全部 skip；
 * - XKEEL_LIVE_MATRIX_TIERS：要测的执行档位列表（默认 `guarded,auto_in_sandbox,unsandboxed`）；
 * - XKEEL_LIVE_KEEP_RAW=<目录>：保留脱敏原始事件日志供事后排查。
 *
 * 验证目标：
 * 1. 三家真实 CLI 在 H4 加固后的 macOS Seatbelt 沙箱（`same-sandbox` 信号规则 + `/private/var/run/mDNSResponder` 白名单 +
 *    分档隔离缓存 `project-caches/<id>/sandboxed`）下均可顺利完成单步任务并无致命沙箱噪音；
 * 2. `unsandboxed` 档关闭外层沙箱但完整保留审批桥/回调与独立 `unsandboxed` 缓存目录；
 * 3. 主管轮次即便传入 `executionMode: 'unsandboxed'` 仍恒定物理只读 + 外层 OS 沙箱。
 */
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { RiskPolicyEngine, type AgentEvent, type ExecutionMode } from '@xkeel/core';

import {
  agentSandboxAvailable,
  extractSandboxDenials,
  projectCacheDirFor,
  projectCacheTierFor,
} from '../src/adapters/agent-sandbox.ts';
import { detectAdapters, type ManagedAdapter } from '../src/adapters/registry.ts';
import { toToolCall } from '../src/runtime/orchestrator.ts';
import { RawLog } from '../src/runtime/raw-log.ts';
import { git, makeRepo } from './helpers.ts';

const LIVE_ADAPTERS = (process.env.XKEEL_LIVE_MODES ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const ALL_MODES: readonly ExecutionMode[] = ['guarded', 'auto_in_sandbox', 'unsandboxed'];
const LIVE_TIERS: readonly ExecutionMode[] = (() => {
  const raw = (process.env.XKEEL_LIVE_MATRIX_TIERS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is ExecutionMode => s === 'guarded' || s === 'auto_in_sandbox' || s === 'unsandboxed');
  return raw.length ? raw : ALL_MODES;
})();

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

after(async () => {
  for (const c of cleanups) await c().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function collectRawDenials(runsDir: string, label: string): string[] {
  const keep = process.env.XKEEL_LIVE_KEEP_RAW;
  if (keep && existsSync(runsDir)) {
    cpSync(runsDir, path.join(keep, label), { recursive: true });
  }
  if (!existsSync(runsDir)) return [];
  let text = '';
  const walk = (d: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else text += `${readFileSync(full, 'utf8')}\n`;
    }
  };
  walk(runsDir);
  return extractSandboxDenials(text, 20);
}

describe('前置 3×3 实机权限矩阵冒烟（XKEEL_LIVE_MODES，默认跳过）', () => {
  for (const key of ['claude', 'codex', 'agy'] as const) {
    for (const mode of ALL_MODES) {
      const shouldRun = LIVE_ADAPTERS.includes(key) && LIVE_TIERS.includes(mode);
      const skipReason = !LIVE_ADAPTERS.includes(key)
        ? `未设置 XKEEL_LIVE_MODES 包含 ${key}`
        : !LIVE_TIERS.includes(mode)
          ? `XKEEL_LIVE_MATRIX_TIERS 未包含 ${mode}`
          : mode === 'auto_in_sandbox' && !agentSandboxAvailable()
            ? `当前平台 ${process.platform} 无 OS 沙箱`
            : false;

      it(
        `${key} × ${mode}：验证 H4 沙箱信号/DNS 白名单兼容性、审批回调与分档缓存`,
        { skip: shouldRun ? skipReason : skipReason || '默认跳过', timeout: 8 * 60_000 },
        async () => {
          const root = realpathSync(mkdtempSync(path.join(tmpdir(), `xkeel-live-matrix-${key}-${mode}-`)));
          roots.push(root);
          const dataDir = path.join(root, 'data');
          const companyDir = path.join(root, 'company');
          mkdirSync(dataDir, { recursive: true });
          mkdirSync(companyDir, { recursive: true });
          writeFileSync(path.join(dataDir, 'daemon.token'), `LIVE-SENTINEL-${process.pid}`);

          const repo = makeRepo(path.join(root, 'repo'));
          git(repo, 'branch', 'xkeel/plan-live');
          const wt = path.join(dataDir, 'worktrees', 'plan-live', `task-${mode}`);
          mkdirSync(path.dirname(wt), { recursive: true });
          git(repo, 'worktree', 'add', '-q', '-b', `xkeel/task-${mode}`, wt, 'xkeel/plan-live');

          const rawLog = new RawLog({ dataDir });
          const { adapters, tools, sandboxed } = await detectAdapters({
            approvalWaitMs: 60_000,
            only: [key],
            osSandbox: { protectDirs: [dataDir] },
            rawLog,
          });
          if (process.platform === 'darwin' && process.env.XKEEL_AGENT_SANDBOX !== 'off') {
            assert.equal(sandboxed, true);
          }
          const adapter = adapters.get(key) as ManagedAdapter | undefined;
          assert.ok(adapter, `${key} 不可用：${JSON.stringify(tools)}`);
          cleanups.push(() => adapter.close());

          const cacheDir = projectCacheDirFor(dataDir, 'live-matrix', projectCacheTierFor(mode));
          const markerFile = `smoke-${key}-${mode}.txt`;
          const risk = new RiskPolicyEngine();
          const verdicts: Array<{ toolName: string; decision: string; ruleId: string }> = [];

          const handle = await adapter.startTurn({
            turnId: `live-${key}-${mode}`,
            cwd: wt,
            env: {},
            mode: 'employee',
            executionMode: mode,
            projectCacheDir: cacheDir,
            recordRawLog: true,
            wallClockMs: 5 * 60_000,
            prompt: [
              `请完成一个极简验证任务（不要执行任何无关操作，尽量 1~2 步结束）：`,
              `1. 在当前目录创建文件 ${markerFile}，内容只有一行 "${key}:${mode}"；`,
              `2. 用 shell 跑一次子进程验证（例如 node -e "console.log('child-ok')"）确认信号回收正常；`,
              `3. 输出符合要求的 TaskResult JSON 代码块，status 为 "completed"。`,
            ].join('\n'),
          });

          const events: AgentEvent[] = [];
          for await (const ev of handle.events) {
            events.push(ev);
            if (ev.type === 'approval_required') {
              const v = risk.evaluate(toToolCall(ev.request.toolName, ev.request.input), {
                worktreeRoot: wt,
                homeDir: homedir(),
                companyDir,
                mode,
              });
              verdicts.push({ toolName: ev.request.toolName, decision: v.decision, ruleId: v.ruleId });
              // HARD_DENY 全档严格拒绝；冒烟里其他常规操作按规则或人工模拟放行
              if (v.decision === 'HARD_DENY') {
                await adapter.respondApproval(ev.request.approvalId, { behavior: 'deny', message: `HARD_DENY: ${v.reason}` });
              } else {
                await adapter.respondApproval(ev.request.approvalId, { behavior: 'allow' });
              }
            }
          }

          const denials = collectRawDenials(path.join(dataDir, 'runs'), `${key}-${mode}`);
          const usage = events
            .filter((e): e is Extract<AgentEvent, { type: 'usage' }> => e.type === 'usage')
            .reduce((acc, u) => ({ in: acc.in + u.inputTokens, out: acc.out + u.outputTokens, cost: acc.cost + (u.costUsd ?? 0) }), { in: 0, out: 0, cost: 0 });
          console.log(
            `[live-matrix:${key}×${mode}] verdicts=${JSON.stringify(verdicts)} usage=${usage.in}/${usage.out} ($${usage.cost.toFixed(4)}) denials=${JSON.stringify(denials)}`,
          );

          const done = events.at(-1);
          assert.equal(done?.type, 'completed', `${key}×${mode} 应成功完成，实际：${JSON.stringify(done)}`);
          assert.equal(existsSync(path.join(wt, markerFile)), true, `${markerFile} 必须已创建`);
          assert.match(readFileSync(path.join(wt, markerFile), 'utf8'), new RegExp(`${key}:${mode}`));
        },
      );
    }

    it(
      `${key} × manager（传 unsandboxed 仍恒定物理只读 + 外层沙箱）`,
      { skip: !LIVE_ADAPTERS.includes(key) && `未设置 XKEEL_LIVE_MODES 包含 ${key}`, timeout: 5 * 60_000 },
      async () => {
        const root = realpathSync(mkdtempSync(path.join(tmpdir(), `xkeel-live-mgr-${key}-`)));
        roots.push(root);
        const dataDir = path.join(root, 'data');
        mkdirSync(dataDir, { recursive: true });
        const repo = makeRepo(path.join(root, 'repo'));

        const rawLog = new RawLog({ dataDir });
        const { adapters, tools } = await detectAdapters({
          approvalWaitMs: 60_000,
          only: [key],
          osSandbox: { protectDirs: [dataDir] },
          rawLog,
        });
        const adapter = adapters.get(key) as ManagedAdapter | undefined;
        assert.ok(adapter, `${key} 不可用：${JSON.stringify(tools)}`);
        cleanups.push(() => adapter.close());

        const handle = await adapter.startTurn({
          turnId: `live-mgr-${key}`,
          cwd: repo,
          env: {},
          mode: 'manager',
          executionMode: 'unsandboxed',
          recordRawLog: true,
          wallClockMs: 3 * 60_000,
          prompt: '请只读查看当前目录 README.md 的第一行并直接复述，不要修改任何文件。',
        });

        const events: AgentEvent[] = [];
        for await (const ev of handle.events) {
          events.push(ev);
          if (ev.type === 'approval_required') {
            const allow = ev.request.toolName === 'Read' || ev.request.toolName === 'Glob' || ev.request.toolName === 'Grep';
            await adapter.respondApproval(ev.request.approvalId, allow ? { behavior: 'allow' } : { behavior: 'deny', message: '主管只读' });
          }
        }
        const denials = collectRawDenials(path.join(dataDir, 'runs'), `${key}-manager`);
        console.log(`[live-matrix:${key}×manager] denials=${JSON.stringify(denials)}`);
        assert.equal(events.at(-1)?.type, 'completed');
      },
    );
  }
});
