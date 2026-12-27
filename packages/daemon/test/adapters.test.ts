/**
 * 真实适配器的协议层测试（零 Token）：用假 claude / 假 agy / 假 codex app-server 进程模拟 CLI 协议，
 * 覆盖参数构造、真实 Hook 脚本 + 审批桥、TaskResult 提取、拒绝后续跑、取消回收、凭据不进命令行。
 * 真实工具的全链路见 live-adapters.test.ts（默认跳过）。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { RiskPolicyEngine, type AgentEvent, type AgentRuntimeAdapter, type TurnSpec } from '@xkeel/core';

import { AgyAcpAdapter, classifyAgyError, isBillingFatalError, normalizeAcpToolCall, parseRetryAfterMs } from '../src/adapters/agy-acp-adapter.ts';
import { ClaudeAdapter } from '../src/adapters/claude-adapter.ts';
import { CodexAdapter, codexServerArgs, commandToolCalls, configuredMcpServers, unwrapShellCommand } from '../src/adapters/codex-adapter.ts';
import { HookBridge } from '../src/adapters/hook-bridge.ts';
import { extractTaskResult, parseTaskResult } from '../src/adapters/task-result.ts';
import { managerToolVerdict, toToolCall } from '../src/runtime/orchestrator.ts';
import { RawLog, REDACTED, redactLine } from '../src/runtime/raw-log.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of closers) await c().catch(() => {});
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function sandboxDir(): string {
  const d = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'xkeel-adapter-test-')));
  roots.push(d);
  return d;
}

/** 生成一个可执行的假 CLI（POSIX 用 sh 包装、Windows 用 .cmd Node shim 包装） */
function fakeBin(script: string): string {
  const dir = sandboxDir();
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

function readLog(file: string): any[] {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function spec(over: Partial<TurnSpec> & { cwd: string }): TurnSpec {
  return { turnId: `t-${Math.random().toString(36).slice(2)}`, env: {}, prompt: '做事', mode: 'employee', wallClockMs: 60_000, ...over };
}

/** 跑完一个轮次：approval_required 交给 decide 答复，返回全部事件 */
async function drive(adapter: AgentRuntimeAdapter, s: TurnSpec, decide: (toolName: string, input: unknown) => boolean): Promise<AgentEvent[]> {
  const h = await adapter.startTurn(s);
  const events: AgentEvent[] = [];
  for await (const ev of h.events) {
    events.push(ev);
    if (ev.type === 'approval_required') {
      const ok = decide(ev.request.toolName, ev.request.input);
      await adapter.respondApproval(ev.request.approvalId, ok ? { behavior: 'allow' } : { behavior: 'deny', message: `拒绝 ${ev.request.toolName}` });
    }
  }
  return events;
}

describe('ClaudeAdapter（假 claude 进程 + 真实 Hook 脚本）', () => {
  it('员工轮次：每次工具调用经 Hook 转交宿主判定，结构化交卷、用量与会话 id 正确', async () => {
    const dir = sandboxDir();
    const logFile = path.join(dir, 'log.jsonl');
    const adapter = new ClaudeAdapter({ bin: fakeBin('fake-claude.ts'), hookTimeoutSec: 30 });
    closers.push(() => adapter.close());
    const events = await drive(adapter, spec({ cwd: dir, env: { FAKE_LOG: logFile }, prompt: '--不是参数', model: 'sonnet' }), (tool) => tool === 'Bash');

    assert.deepEqual(events[0], { type: 'session_started', sessionId: 'sess-1' });
    assert.deepEqual(
      events.filter((e) => e.type === 'approval_required').map((e) => (e.type === 'approval_required' ? e.request.toolName : '')),
      ['Bash', 'Read'],
    );
    assert.equal(events.some((e) => e.type === 'rate_limited'), false, '额度正常的 rate_limit_event 不算限流');
    const usage = events.find((e) => e.type === 'usage');
    assert.deepEqual(usage, { type: 'usage', inputTokens: 15, outputTokens: 3, cacheReadTokens: 5, costUsd: 0.01 });
    const done = events.at(-1);
    assert.equal(done?.type, 'completed');
    assert.deepEqual(done?.type === 'completed' ? done.result?.changed_files : null, ['a.txt']);

    const log = readLog(logFile);
    const args: string[] = log[0].args;
    assert.deepEqual(args.slice(-2), ['--', '--不是参数'], 'prompt 前必须有 -- 分隔');
    assert.equal(args[args.indexOf('--setting-sources') + 1], '', '不加载用户 / 项目 settings');
    assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
    assert.ok(args.includes('--json-schema'));
    assert.equal(args.includes('--mcp-config'), false, '员工不挂 MCP');
    assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
    assert.deepEqual(
      log.filter((l) => l.tool_name).map((l) => [l.tool_name, l.decision]),
      [
        ['Bash', 'allow'],
        ['Read', 'deny'],
      ],
    );
    assert.match(log.find((l) => l.tool_name === 'Read').reason, /拒绝 Read/);
    // 关闭自动记忆：员工上下文由 XKeel 管，不让 Claude 往 ~/.claude/projects/*/memory 写东西（2026-12-03）
    assert.equal(log.find((l) => l.args)?.autoMemoryOff, '1');
    // 轮次结束后含凭据的临时目录被删除
    const settingsFile = args[args.indexOf('--settings') + 1] as string;
    assert.equal(existsSync(path.dirname(settingsFile)), false);
  });

  it('主管轮次：只给只读工具 + xkeel MCP，Bearer 只写在 0600 文件里、不出现在命令行', async () => {
    const dir = sandboxDir();
    const logFile = path.join(dir, 'log.jsonl');
    const adapter = new ClaudeAdapter({ bin: fakeBin('fake-claude.ts'), hookTimeoutSec: 30 });
    closers.push(() => adapter.close());
    const bearer = 'super-secret-bearer';
    const h = await adapter.startTurn(
      spec({ cwd: dir, env: { FAKE_LOG: logFile, FAKE_MODE: 'hang' }, mode: 'manager', mcpServers: [{ name: 'xkeel', url: 'http://127.0.0.1:1/mcp', bearer }] }),
    );
    const it = h.events[Symbol.asyncIterator]();
    assert.equal((await it.next()).value.type, 'session_started');
    const args: string[] = readLog(logFile)[0].args;
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.deepEqual(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--')), ['Read', 'Glob', 'Grep', 'mcp__xkeel__*']);
    assert.equal(args.includes('--json-schema'), false);
    assert.equal(args.join(' ').includes(bearer), false, 'Bearer 不得出现在进程参数中');
    const mcpFile = args[args.indexOf('--mcp-config') + 1] as string;
    assert.match(readFileSync(mcpFile, 'utf8'), new RegExp(bearer));
    if (process.platform !== 'win32') {
      assert.equal((await import('node:fs')).statSync(mcpFile).mode & 0o777, 0o600);
    }
    await adapter.cancel(h.turnId);
    const rest: AgentEvent[] = [];
    for (let r = await it.next(); !r.done; r = await it.next()) rest.push(r.value);
    assert.deepEqual(rest.at(-1), { type: 'failed', error: '轮次已取消' });
    assert.equal(existsSync(mcpFile), false, '取消后删除含凭据的文件');
  });

  it('进程异常退出 → failed（附 stderr 末尾）；被拒绝的额度事件 → rate_limited', async () => {
    const dir = sandboxDir();
    const adapter = new ClaudeAdapter({ bin: fakeBin('fake-claude.ts'), hookTimeoutSec: 30 });
    closers.push(() => adapter.close());
    const crashed = await drive(adapter, spec({ cwd: dir, env: { FAKE_MODE: 'crash' } }), () => true);
    const last = crashed.at(-1);
    assert.equal(last?.type, 'failed');
    assert.match(last?.type === 'failed' ? last.error : '', /code=3.*boom/s);

    const limited = await drive(adapter, spec({ cwd: dir, env: { FAKE_MODE: 'ratelimit' } }), () => true);
    const rl = limited.find((e) => e.type === 'rate_limited');
    assert.ok(rl && rl.type === 'rate_limited' && rl.retryAfterMs !== null && rl.retryAfterMs > 0);
  });

  it('probe 只取版本与登录态，不带出任何账号信息', async () => {
    const adapter = new ClaudeAdapter({ bin: fakeBin('fake-claude.ts'), hookTimeoutSec: 30 });
    closers.push(() => adapter.close());
    const p = await adapter.probe();
    assert.equal(p.installed, true);
    assert.equal(p.loggedIn, true);
    assert.equal(p.version, '9.9.9');
    assert.equal(JSON.stringify(p).includes('secret@'), false);
    const missing = await new ClaudeAdapter({ bin: '/nonexistent/claude', hookTimeoutSec: 30 }).probe();
    assert.equal(missing.installed, false);
  });

  describe('模型列表', () => {
    const withHome = async (settings: unknown, env: Record<string, string>, fn: (home: string) => Promise<void>): Promise<void> => {
      const home = sandboxDir();
      mkdirSync(path.join(home, '.claude'), { recursive: true });
      writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings));
      writeFileSync(path.join(home, '.claude', 'stats-cache.json'), JSON.stringify({ modelUsage: { 'claude-sonnet-4-5-20250929': {}, 'claude-opus-5-5': {} } }));
      const next: Record<string, string | undefined> = { HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: undefined, ...env };
      const saved = Object.keys(next).map((k) => [k, process.env[k]] as const);
      const put = (k: string, v: string | undefined): void => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      for (const [k, v] of Object.entries(next)) put(k, v);
      try {
        await fn(home);
      } finally {
        for (const [k, v] of saved) put(k, v);
      }
    };
    const make = (): ClaudeAdapter => {
      const adapter = new ClaudeAdapter({ bin: fakeBin('fake-claude.ts'), hookTimeoutSec: 30 });
      closers.push(() => adapter.close());
      return adapter;
    };

    it('用 Claude Code 自己的列表：名称带版本号，旧型号归入更多，不混入使用记录，不带出账号信息', async () => {
      const calls = path.join(sandboxDir(), 'models.jsonl');
      await withHome({ model: 'opus' }, { FAKE_MODELS: calls }, async () => {
        const adapter = make();
        const models = await adapter.listModels();
        assert.deepEqual(
          models.map((m) => [m.id, m.label, m.resolvedId ?? null, m.isDefault === true, m.more === true, m.efforts?.length ?? 0]),
          [
            ['opus', 'Opus 5.6', 'claude-opus-5-6', true, false, 5],
            ['fable', 'Fable 5.2', 'claude-fable-5-2', false, false, 5],
            ['claude-opus-5-5', 'Opus 5.5', null, false, true, 5],
            ['claude-haiku-4-5-20251001', 'Haiku 4.5', null, false, true, 0],
          ],
        );
        assert.equal(JSON.stringify(models).includes('secret@'), false);
        await adapter.listModels();
        assert.equal(readLog(calls).length, 1, '有缓存时不重复启动 Claude Code');
        await adapter.listModels(true);
        const log = readLog(calls);
        assert.equal(log.length, 2, '点刷新时重新读取');
        assert.equal(log[0].settings.disableAllHooks, true, '不触发用户自己的 Hook');
        assert.ok(log[0].args.includes('--no-session-persistence') && log[0].args.includes('--strict-mcp-config'));
      });
    });

    it('默认模型：没配置时取官方默认，配置了完整 ID 时对应到那一项，列表外的单独列出', async () => {
      const calls = path.join(sandboxDir(), 'models.jsonl');
      for (const [settings, id, label] of [
        [{}, 'opus', 'Opus 5.6'],
        [{ model: 'claude-fable-5-2' }, 'fable', 'Fable 5.2'],
        [{ model: 'claude-opus-4-1-20250805' }, 'claude-opus-4-1-20250805', 'Opus 4.1'],
      ] as const) {
        await withHome(settings, { FAKE_MODELS: calls }, async () => {
          const def = (await make().listModels()).filter((m) => m.isDefault);
          assert.deepEqual(def.map((m) => [m.id, m.label]), [[id, label]]);
        });
      }
    });

    it('自定义网关：保留官方列表，并补上用户配置的渠道模型', async () => {
      const calls = path.join(sandboxDir(), 'models.jsonl');
      const env = { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid', ANTHROPIC_MODEL: 'vendor/model-x' };
      await withHome({ env }, { FAKE_MODELS: calls }, async () => {
        const ids = (await make().listModels()).map((m) => m.id);
        assert.ok(ids.includes('opus') && ids.includes('vendor/model-x'), ids.join());
      });
    });

    it('读不到列表时退回本机推断，名称里不出现别名说明', async () => {
      await withHome({ model: 'opus' }, {}, async () => {
        const models = await make().listModels();
        assert.deepEqual(models.map((m) => m.label), ['Opus', 'Sonnet 4.5', 'Opus 5.5', 'Sonnet', 'Haiku']);
      });
    });
  });
});

describe('Hook 脚本与审批桥', () => {
  const hookScript = path.join(here, '..', 'src', 'adapters', 'claude-hook.ts');
  // 必须异步执行：桥在本进程内，同步子进程会阻塞事件循环导致死锁
  const runHook = (url: string, tokenFile: string): Promise<any> =>
    new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [hookScript, url, tokenFile], { encoding: 'utf8', timeout: 10_000 }, (err, stdout) => {
        if (err) return reject(err);
        resolve(JSON.parse(stdout).hookSpecificOutput);
      });
      child.stdin?.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }));
    });

  it('桥不可达、凭据错误 → 一律拒绝（fail closed）', async () => {
    const dir = sandboxDir();
    const tokenFile = path.join(dir, 'token');
    writeFileSync(tokenFile, 'wrong');
    assert.equal((await runHook('http://127.0.0.1:9/hook', tokenFile)).permissionDecision, 'deny');

    const bridge = new HookBridge();
    closers.push(() => bridge.close());
    const reg = await bridge.register(async () => ({ allow: true }));
    const bad = await runHook(reg.url, tokenFile);
    assert.equal(bad.permissionDecision, 'deny');
    assert.match(bad.permissionDecisionReason, /401/);
    writeFileSync(tokenFile, reg.token);
    assert.equal((await runHook(reg.url, tokenFile)).permissionDecision, 'allow');
    reg.unregister();
    assert.equal((await runHook(reg.url, tokenFile)).permissionDecision, 'deny', '轮次结束后凭据作废');
  });

  it('Host 头不是本桥回环地址 → 404（防 DNS 重绑定）', async () => {
    const bridge = new HookBridge();
    closers.push(() => bridge.close());
    const reg = await bridge.register(async () => ({ allow: true }));
    const port = new URL(reg.url).port;
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/hook', method: 'POST', headers: { host: `evil.example:${port}`, authorization: `Bearer ${reg.token}` } },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on('error', reject);
      req.end('{"tool_name":"Bash"}');
    });
    assert.equal(status, 404);
  });
});

describe('AgyAcpAdapter（假 ACP Server）', () => {
  it('MCP 工具名归一、拒绝后带原因续跑一次、从文本提取 TaskResult、用量取自 prompt 返回', async () => {
    const dir = sandboxDir();
    const logFile = path.join(dir, 'log.jsonl');
    const adapter = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
    closers.push(() => adapter.close());
    const asked: string[] = [];
    const events = await drive(
      adapter,
      spec({ cwd: dir, env: { FAKE_LOG: logFile }, model: 'm1', mcpServers: [{ name: 'xkeel', url: 'http://127.0.0.1:1/mcp', bearer: 'b' }] }),
      (tool) => {
        asked.push(tool);
        return tool.startsWith('mcp__xkeel__');
      },
    );
    assert.deepEqual(asked, ['mcp__xkeel__roster_list', 'Bash']);
    const done = events.at(-1);
    assert.equal(done?.type, 'completed');
    assert.equal(done?.type === 'completed' ? done.result?.summary : null, 'ok');
    assert.deepEqual(
      events.filter((e) => e.type === 'usage'),
      [
        { type: 'usage', inputTokens: 7, outputTokens: 2 },
        { type: 'usage', inputTokens: 7, outputTokens: 2, cacheReadTokens: 2, thoughtTokens: 1 },
      ],
    );

    const log = readLog(logFile);
    const newSession = log.find((l) => l.method === 'session/new');
    assert.deepEqual(newSession.params.mcpServers, [
      { type: 'http', name: 'xkeel', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer b' }] },
    ]);
    assert.deepEqual(log.find((l) => l.method === 'session/set_model').params, { sessionId: 'agy-sess', modelId: 'm1' });
    // 独立的应用数据目录：不碰老板自己 agy 的 ~/.gemini/antigravity-cli（2026-12-03）
    assert.deepEqual(log.find((l) => l.method === 'argv').params.slice(0, 4), ['acp', '--stdio', '--app-data-dir', 'xkeel-agent']);
    const prompts = log.filter((l) => l.method === 'session/prompt').map((l) => l.params.prompt[0].text as string);
    assert.equal(prompts.length, 2, '原始 prompt + 1 次续跑');
    assert.match(prompts[1] as string, /已被 XKeel 安全策略拒绝[\s\S]*拒绝 Bash/);
  });

  it('账号待验证（零用量 + 验证提示）→ failed 并带原因，不再追问、不算正常完成（计入熔断）', async () => {
    for (const mode of ['employee', 'manager'] as const) {
      const dir = sandboxDir();
      const logFile = path.join(dir, 'log.jsonl');
      const adapter = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
      closers.push(() => adapter.close());
      const events = await drive(adapter, spec({ cwd: dir, mode, env: { FAKE_LOG: logFile, FAKE_MODE: 'unverified' } }), () => true);
      const done = events.at(-1);
      assert.equal(done?.type, 'failed', mode);
      assert.match(done?.type === 'failed' ? done.error : '', /agy 账号不可用[\s\S]*Verification Required/, mode);
      const prompts = readLog(logFile).filter((l) => l.method === 'session/prompt');
      assert.equal(prompts.length, 1, `${mode}：不再续跑 / 追问`);
    }
  });

  it('上游拒绝请求（零用量 + ⚠ 报错）→ failed 并带原文，不算员工交卷（2026-12-03 实测曾被当成正常完成）', async () => {
    for (const mode of ['employee', 'manager'] as const) {
      const dir = sandboxDir();
      const logFile = path.join(dir, 'log.jsonl');
      const adapter = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
      closers.push(() => adapter.close());
      const events = await drive(adapter, spec({ cwd: dir, mode, env: { FAKE_LOG: logFile, FAKE_MODE: 'api_error' } }), () => true);
      const done = events.at(-1);
      assert.equal(done?.type, 'failed', mode);
      const error = done?.type === 'failed' ? done.error : '';
      assert.match(error, /agy 上游报错[\s\S]*INVALID_ARGUMENT/, mode);
      assert.doesNotMatch(error, /账号/, `${mode}：不误报成账号问题`);
      assert.equal(readLog(logFile).filter((l) => l.method === 'session/prompt').length, 1, `${mode}：不再续跑 / 追问`);
    }
  });

  it('续接用 session/resume；取消时发送 session/cancel 并回收进程', async () => {
    const dir = sandboxDir();
    const logFile = path.join(dir, 'log.jsonl');
    const adapter = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
    closers.push(() => adapter.close());
    const h = await adapter.startTurn(spec({ cwd: dir, env: { FAKE_LOG: logFile, FAKE_MODE: 'hang' }, sessionId: 'old-sess' }));
    const it = h.events[Symbol.asyncIterator]();
    assert.deepEqual((await it.next()).value, { type: 'session_started', sessionId: 'old-sess' });
    await adapter.cancel(h.turnId);
    const rest: AgentEvent[] = [];
    for (let r = await it.next(); !r.done; r = await it.next()) rest.push(r.value);
    assert.deepEqual(rest.at(-1), { type: 'failed', error: '轮次已取消' });
    const log = readLog(logFile);
    assert.ok(log.some((l) => l.method === 'session/resume' && l.params.sessionId === 'old-sess'));
    assert.ok(log.some((l) => l.method === 'session/cancel'));
  });

  it('ACP 工具调用归一：读 / 改 / 执行 / 未知', () => {
    assert.deepEqual(normalizeAcpToolCall({ kind: 'read', rawInput: { Path: '/a' } }).toolName, 'Read');
    assert.deepEqual(normalizeAcpToolCall({ kind: 'edit', locations: [{ path: '/b' }], rawInput: {} }).input.file_path, '/b');
    assert.deepEqual(normalizeAcpToolCall({ kind: 'execute', rawInput: { CommandLine: 'ls' } }).input.command, 'ls');
    assert.equal(normalizeAcpToolCall({ kind: 'execute', title: 'x', rawInput: {} }).toolName, 'agy:x', '没有命令文本 → 未分类，转老板');
    assert.equal(normalizeAcpToolCall({ name: 'mcp_other_x', kind: 'other', title: 't' }, ['xkeel']).toolName, 'agy:t', '只归一本轮注入的 MCP');
    // agy 1.6.4 实测：没有 mcp_ 前缀的 name，服务器和工具写在 rawInput 里
    const mcp = (ServerName: string, title = 'MCP Tool review_submit', more = {}) => normalizeAcpToolCall({ title, rawInput: { Arguments: { findings: [] }, ServerName, ToolName: 'review_submit', ...more } }, ['xkeel']);
    assert.deepEqual(mcp('xkeel'), { toolName: 'mcp__xkeel__review_submit', input: { findings: [] } });
    assert.equal(mcp('other').toolName, 'agy:MCP Tool review_submit', '别的服务器不算');
    assert.equal(mcp('xkeel', 'Run command').toolName, 'agy:Run command', '标题对不上不算');
    assert.equal(mcp('xkeel', undefined, { CommandLine: 'rm -rf /' }).toolName, 'agy:MCP Tool review_submit', '带命令或路径的不算');
  });

  it('限流与账单致命错误分类工具（AC-9.1 / B1 / L1）：精确时长边界、不误杀 Gemini 真实 429，强账单信号优先', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    assert.equal(parseRetryAfterMs('Try again in 2m 30s', undefined, now), 150_000);
    assert.equal(parseRetryAfterMs('Try again in 2m30s', undefined, now), 150_000);
    assert.equal(parseRetryAfterMs('Please retry after 45s', undefined, now), 45_000);
    assert.equal(parseRetryAfterMs('Quota resets in 1h 15m', undefined, now), 4_500_000);
    assert.equal(parseRetryAfterMs('HTTP 429; Retry-After: 120', undefined, now), 120_000);
    assert.equal(parseRetryAfterMs('Retry-After: 2026-12-16T12:05:00Z', undefined, now), 300_000);
    assert.equal(parseRetryAfterMs('Retry-After: Wed, 16 Dec 2026 12:10:00 GMT', undefined, now), 600_000);
    assert.equal(parseRetryAfterMs('RESOURCE_EXHAUSTED', { details: [{ retryDelay: '75s' }] }, now), 75_000);
    assert.equal(parseRetryAfterMs('rate_limit', { retryAfterMs: 65_000 }, now), 65_000);
    assert.equal(parseRetryAfterMs('429 Too Many Requests', undefined, now), null);
    // L1：英文单位必须带词边界，绝不把 "3 messages" / "3 steps" / "2 helpers" 误解析为分钟/秒/小时
    assert.equal(parseRetryAfterMs('try again in 3 messages', undefined, now), null);
    assert.equal(parseRetryAfterMs('try again in 3 steps', undefined, now), null);
    assert.equal(parseRetryAfterMs('retry in 2 helpers', undefined, now), null);

    // B1：真实 Gemini 429 报文（含 "check your plan and billing details" + RetryInfo.retryDelay）必须判 rate_limited，绝不误杀为 billing_fatal
    const geminiMsg = 'RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.';
    const geminiData = { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '300s' }] };
    assert.equal(isBillingFatalError(geminiMsg, 429, geminiData), false);
    const geminiCls = classifyAgyError(geminiMsg, { code: 429, data: geminiData, nowMs: now });
    assert.equal(geminiCls.kind, 'rate_limited');
    assert.equal(geminiCls.retryAfterMs, 300_000);
    assert.equal(classifyAgyError(geminiMsg, { code: 429, nowMs: now }).kind, 'rate_limited');
    assert.equal(classifyAgyError('HTTP 429 RESOURCE_EXHAUSTED: try again in 5m').kind, 'rate_limited');
    assert.equal(classifyAgyError('HTTP 429 RESOURCE_EXHAUSTED: try again in 5m').retryAfterMs, 300_000);
    assert.equal(classifyAgyError('Too many requests, rate_limit exceeded').kind, 'rate_limited');
    assert.equal(classifyAgyError('Quota exceeded for model').kind, 'rate_limited');
    assert.equal(classifyAgyError('RESOURCE_EXHAUSTED: insufficient_quota, retry after 60s').kind, 'rate_limited');

    // 强账单 / 消费上限致命信号
    for (const fatal of [
      'Payment Required: spending limit reached',
      'credit balance is too low',
      'billing_hard_limit reached',
      'billing account is disabled',
      'billing account is delinquent',
      'Account suspended: quota exceeded',
      'Account disabled by administrator',
      'Spending limit exceeded, quota exceeded, retry after 60s',
      'Error: insufficient_quota',
    ]) {
      assert.equal(classifyAgyError(fatal).kind, 'billing_fatal', `应判为 billing_fatal：${fatal}`);
    }
    assert.equal(isBillingFatalError('insufficient credits', 402), true);
  });

  it('限流识别（RPC 429 / Gemini 真实 429 / gRPC RetryInfo / 通知 / 零用量文本 / stderr）：发出 rate_limited 并解析 retryAfterMs', async () => {
    const cases: Array<{ fakeMode: string; expectedMs: number }> = [
      { fakeMode: 'rate_limit_rpc', expectedMs: 150_000 },
      { fakeMode: 'rate_limit_rpc_data', expectedMs: 75_000 },
      { fakeMode: 'gemini_real_429', expectedMs: 300_000 },
      { fakeMode: 'rate_limit_notify', expectedMs: 45_000 },
      { fakeMode: 'rate_limit_text', expectedMs: 90_000 },
      { fakeMode: 'rate_limit_stderr', expectedMs: 30_000 },
    ];
    for (const c of cases) {
      const dir = sandboxDir();
      const adapter = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
      closers.push(() => adapter.close());
      const events = await drive(adapter, spec({ cwd: dir, env: { FAKE_MODE: c.fakeMode } }), () => true);
      const rl = events.filter((e) => e.type === 'rate_limited');
      assert.equal(rl.length, 1, `${c.fakeMode} 必须发出一次 rate_limited，实际：${JSON.stringify(events)}`);
      assert.equal(rl[0]?.type === 'rate_limited' ? rl[0].retryAfterMs : null, c.expectedMs, c.fakeMode);
      const last = events.at(-1);
      assert.equal(last?.type, 'failed', `${c.fakeMode} 应以 failed 结束事件流`);
      assert.doesNotMatch(last?.type === 'failed' ? last.error : '', /\[billing_fatal\]/, `${c.fakeMode} 绝不能标为 [billing_fatal]`);
    }
  });

  it('账单/消费上限致命错误：绝不误判为 rate_limited，并在 failed 中明确标识 [billing_fatal]', async () => {
    for (const fakeMode of ['billing_fatal_rpc', 'billing_fatal_text']) {
      const dir = sandboxDir();
      const adapter = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
      closers.push(() => adapter.close());
      const events = await drive(adapter, spec({ cwd: dir, env: { FAKE_MODE: fakeMode } }), () => true);
      assert.equal(events.some((e) => e.type === 'rate_limited'), false, `${fakeMode} 不得发出 rate_limited`);
      const last = events.at(-1);
      assert.equal(last?.type, 'failed', fakeMode);
      assert.match(last?.type === 'failed' ? last.error : '', /\[billing_fatal\]/, fakeMode);
    }
  });

  it('B2 / L2 防误判：max_tokens 代码正文不触发限流/账单错；中途限流通知内部重试成功后正常交付；普通状态通知不误触', async () => {
    // 1. 正常有 token 回复提及 429/billing → 正常完成
    const d1 = sandboxDir();
    const a1 = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
    closers.push(() => a1.close());
    const ev1 = await drive(a1, spec({ cwd: d1, env: { FAKE_MODE: 'normal_mentions_429' } }), () => true);
    assert.equal(ev1.some((e) => e.type === 'rate_limited'), false);
    assert.equal(ev1.at(-1)?.type, 'completed');
    assert.equal(ev1.at(-1)?.type === 'completed' ? (ev1.at(-1) as Extract<AgentEvent, { type: 'completed' }>).result?.summary : null, 'handled 429 and billing');

    // 2. B2-①：max_tokens 截断且代码正文包含 billing_hard_limit / 429 / account suspended → 禁止扫描正文，绝不误判限流或账单致命错
    const d2 = sandboxDir();
    const a2 = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
    closers.push(() => a2.close());
    const ev2 = await drive(a2, spec({ cwd: d2, env: { FAKE_MODE: 'max_tokens_billing_code' } }), () => true);
    assert.equal(ev2.some((e) => e.type === 'rate_limited'), false, 'max_tokens 代码正文不得误判为 rate_limited');
    const last2 = ev2.at(-1);
    assert.equal(last2?.type, 'failed');
    assert.doesNotMatch(last2?.type === 'failed' ? last2.error : '', /\[billing_fatal\]/, 'max_tokens 代码正文不得误判为 [billing_fatal]');
    assert.match(last2?.type === 'failed' ? last2.error : '', /stopReason=max_tokens/);

    // 3. B2-②：中途收到 rate_limit 通知但随后内部重试成功产出正常结果与用量 → 正常完成，不发 rate_limited
    const d3 = sandboxDir();
    const a3 = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
    closers.push(() => a3.close());
    const ev3 = await drive(a3, spec({ cwd: d3, env: { FAKE_MODE: 'mid_turn_rate_limit_recovered' } }), () => true);
    assert.equal(ev3.some((e) => e.type === 'rate_limited'), false, '内部重试成功后不得发出 rate_limited 丢弃正常产出');
    const last3 = ev3.at(-1);
    assert.equal(last3?.type, 'completed');
    assert.equal(last3?.type === 'completed' ? last3.result?.summary : null, 'recovered after mid-turn rate limit');

    // 4. L2：非错误通知方法名（如 session/error_metrics）不误触限流或账单错
    const d4 = sandboxDir();
    const a4 = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts') });
    closers.push(() => a4.close());
    const ev4 = await drive(a4, spec({ cwd: d4, env: { FAKE_MODE: 'ignored_status_notification' } }), () => true);
    assert.equal(ev4.some((e) => e.type === 'rate_limited'), false);
    assert.equal(ev4.at(-1)?.type, 'completed');
  });
});

describe('CodexAdapter（假 app-server，按 Spike 实测协议回放）', () => {
  function codexHome(): string {
    const dir = sandboxDir();
    writeFileSync(path.join(dir, 'config.toml'), '[mcp_servers.gflow]\nurl = "http://x"\n[mcp_servers.gflow.env]\nA = "1"\n[mcp_servers."node_repl"]\ncommand = "x"\n[mcp_servers.xkeel]\nurl = "http://y"\n');
    return dir;
  }

  it('员工轮次：纯读取拆成 Read / Glob、其余按 Bash；多文件修改全放行才 accept；拒绝后带原因续跑；Bearer 只走 stdin', async () => {
    const dir = sandboxDir();
    const logFile = path.join(dir, 'log.jsonl');
    const adapter = new CodexAdapter({ bin: fakeBin('fake-codex.ts'), codexHome: codexHome() });
    closers.push(() => adapter.close());
    const asked: Array<[string, unknown]> = [];
    const events = await drive(
      adapter,
      spec({ cwd: dir, env: { FAKE_LOG: logFile }, model: 'm1', mcpServers: [{ name: 'xkeel', url: 'http://127.0.0.1:1/mcp', bearer: 'secret-b' }] }),
      (tool, input) => {
        const o = input as Record<string, unknown>;
        asked.push([tool, o.file_path ?? o.path ?? o.command]);
        return !(tool === 'Bash' || String(o.file_path ?? '').includes('.git'));
      },
    );
    assert.deepEqual(asked, [
      ['Read', path.join(dir, 'README.md')],
      ['Glob', path.join(dir, 'src')],
      ['Bash', 'git push origin main'],
      ['Edit', path.join(dir, 'a.txt')],
      ['Edit', path.join(dir, '.git', 'config')],
    ]);
    assert.deepEqual(events[0], { type: 'session_started', sessionId: 'thr-1' });
    const done = events.at(-1);
    assert.equal(done?.type, 'completed');
    assert.equal(done?.type === 'completed' ? done.result?.summary : null, 'ok');
    assert.deepEqual(events.filter((e) => e.type === 'usage'), [
      { type: 'usage', inputTokens: 10, outputTokens: 3 },
      { type: 'usage', inputTokens: 10, outputTokens: 3 },
    ]);
    assert.ok(events.some((e) => e.type === 'tool_call' && e.toolName === 'Bash'));

    const log = readLog(logFile);
    const replies = log.filter((l) => l.reply !== undefined).map((l) => l.result);
    assert.deepEqual(replies, [{ decision: 'accept' }, { decision: 'decline' }, { decision: 'decline' }, { permissions: {} }], '从不回答 acceptForSession；额外权限一律不给');
    const start = log.find((l) => l.method === 'thread/start').params;
    assert.equal(start.approvalPolicy, 'untrusted');
    assert.equal(start.sandbox, 'workspace-write', '未启用 OS 沙箱时用 Codex 原生沙箱');
    assert.equal(start.model, 'm1');
    assert.deepEqual(start.config.mcp_servers.xkeel, {
      url: 'http://127.0.0.1:1/mcp',
      http_headers: { Authorization: 'Bearer secret-b' },
      default_tools_approval_mode: 'approve',
    });
    const boot = log.find((l) => l.argv);
    assert.ok(!JSON.stringify(boot.argv).includes('secret-b'), 'Bearer 不进命令行');
    assert.deepEqual(boot.xkeelEnv, [], 'Bearer 不进环境变量');
    assert.ok(boot.argv.includes('mcp_servers.gflow.enabled=false') && boot.argv.includes('mcp_servers.node_repl.enabled=false'), '禁用老板自己的 MCP');
    assert.ok(!boot.argv.includes('mcp_servers.xkeel.enabled=false'), '本轮注入的同名服务器不禁用');
    assert.ok(boot.argv.join(' ').includes('--disable plugins'));
    const prompts = log.filter((l) => l.method === 'turn/start').map((l) => l.params.input[0].text as string);
    assert.equal(prompts.length, 2, '原始 prompt + 1 次续跑（第二个 turn 的完成通知先于响应到达）');
    assert.match(prompts[1] as string, /已被 XKeel 安全策略拒绝[\s\S]*git push[\s\S]*\.git[\s\S]*申请额外权限/);
  });

  it('续接用 thread/resume；取消时发 turn/interrupt 并回收进程', async () => {
    const dir = sandboxDir();
    const logFile = path.join(dir, 'log.jsonl');
    const adapter = new CodexAdapter({ bin: fakeBin('fake-codex.ts'), codexHome: codexHome() });
    closers.push(() => adapter.close());
    const h = await adapter.startTurn(spec({ cwd: dir, env: { FAKE_LOG: logFile, FAKE_MODE: 'hang' }, sessionId: 'old-thr', mode: 'manager' }));
    const it = h.events[Symbol.asyncIterator]();
    assert.deepEqual((await it.next()).value, { type: 'session_started', sessionId: 'old-thr' });
    for (let i = 0; i < 50 && !readLog(logFile).some((l) => l.method === 'turn/start'); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 50));
    await adapter.cancel(h.turnId);
    const rest: AgentEvent[] = [];
    for (let r = await it.next(); !r.done; r = await it.next()) rest.push(r.value);
    assert.deepEqual(rest.at(-1), { type: 'failed', error: '轮次已取消' });
    const log = readLog(logFile);
    const resume = log.find((l) => l.method === 'thread/resume');
    assert.equal(resume.params.threadId, 'old-thr');
    assert.equal(resume.params.sandbox, 'read-only', '主管轮次只读');
    assert.ok(log.some((l) => l.method === 'turn/interrupt' && l.params.turnId === 'turn-1'));
  });

  it('上游额度错误 → rate_limited + failed（交给 Daemon 熔断计数）', async () => {
    const dir = sandboxDir();
    const adapter = new CodexAdapter({ bin: fakeBin('fake-codex.ts'), codexHome: codexHome() });
    closers.push(() => adapter.close());
    const events = await drive(adapter, spec({ cwd: dir, env: { FAKE_MODE: 'fail' } }), () => true);
    assert.ok(events.some((e) => e.type === 'rate_limited'));
    const last = events.at(-1);
    assert.equal(last?.type, 'failed');
    assert.match(last?.type === 'failed' ? last.error : '', /额度用完/);
  });

  it('消费上限错误（apiKeySpendLimitExceeded）→ 不发 rate_limited，标 [billing_fatal] 失败', async () => {
    const dir = sandboxDir();
    const adapter = new CodexAdapter({ bin: fakeBin('fake-codex.ts'), codexHome: codexHome() });
    closers.push(() => adapter.close());
    const events = await drive(adapter, spec({ cwd: dir, env: { FAKE_MODE: 'billing_fatal' } }), () => true);
    assert.equal(events.some((e) => e.type === 'rate_limited'), false, '消费上限错误不得误判为可重试限流');
    const last = events.at(-1);
    assert.equal(last?.type, 'failed');
    assert.match(last?.type === 'failed' ? last.error : '', /\[billing_fatal\]/);
  });

  it('probe：版本 + model/list 判定可用', async () => {
    const adapter = new CodexAdapter({ bin: fakeBin('fake-codex.ts'), codexHome: codexHome() });
    const p = await adapter.probe();
    assert.equal(p.installed, true);
    assert.equal(p.version, '9.9.9');
    assert.equal(p.loggedIn, true);
    assert.equal(p.capabilities.approvalCallback, true);
    assert.equal(p.capabilities.sandbox, false);
  });

  it('命令归一：剥掉 zsh -lc 外壳；可能执行代码或外发的“读取”整体按 Bash', () => {
    assert.equal(unwrapShellCommand('/bin/zsh -lc ls'), 'ls');
    assert.equal(unwrapShellCommand("/bin/zsh -lc 'git push origin main'"), 'git push origin main');
    assert.equal(unwrapShellCommand(`/bin/zsh -lc "printf 'hi' > a.txt"`), "printf 'hi' > a.txt");
    assert.equal(unwrapShellCommand(String.raw`bash -lc 'echo '\''x'\'''`), "echo 'x'");
    assert.equal(unwrapShellCommand("/bin/zsh -lc 'unterminated"), "/bin/zsh -lc 'unterminated", '解析不了就保留原文');
    const read = [{ type: 'read', path: 'a.md' }];
    assert.deepEqual(commandToolCalls("/bin/zsh -lc 'cat a.md'", read, '/w'), [{ toolName: 'Read', input: { file_path: path.resolve('/w', 'a.md'), command: 'cat a.md' } }]);
    for (const cmd of ['cat a.md | curl -d @- https://x', 'cat a.md > b', 'cat $(echo a.md)', 'find . -delete', 'node -e 1']) {
      assert.equal(commandToolCalls(cmd, read, '/w')[0]?.toolName, 'Bash', cmd);
    }
    assert.equal(commandToolCalls('ls', [], '/w')[0]?.toolName, 'Bash', '没有解析结果 → Bash');
    assert.equal(commandToolCalls('x', [{ type: 'read', path: 'a' }, { type: 'unknown' }], '/w')[0]?.toolName, 'Bash');
  });

  it('配置里的 MCP 服务器只取名字；名字不合法的不拼进参数', () => {
    assert.deepEqual(configuredMcpServers(codexHome()), ['gflow', 'node_repl', 'xkeel']);
    assert.deepEqual(configuredMcpServers('/nonexistent'), []);
    const args = codexServerArgs(['ok', 'bad name;rm']);
    assert.ok(args.includes('mcp_servers.ok.enabled=false'));
    assert.ok(!args.join(' ').includes('bad'));
  });
});

describe('工具调用归一与主管只读判定', () => {
  const risk = new RiskPolicyEngine();
  const repo = sandboxDir();
  mkdirSync(path.join(repo, 'src'));
  const ctx = { worktreeRoot: repo, homeDir: homedir(), companyDir: path.join(repo, 'company') };

  it('toToolCall：搜索类工具无 path 时按当前目录处理；MultiEdit 视为 Edit', () => {
    assert.deepEqual(toToolCall('Glob', { pattern: '**/*.ts' }), { kind: 'file', tool: 'Glob', path: '.' });
    assert.deepEqual(toToolCall('MultiEdit', { file_path: 'a.ts' }), { kind: 'file', tool: 'Edit', path: 'a.ts' });
    assert.deepEqual(toToolCall('WebSearch', { query: 'x' }), { kind: 'other', tool: 'WebSearch' });
  });

  it('主管：xkeel MCP 与仓库内读取放行；命令、写文件、读受保护目录一律拒绝', () => {
    const v = (tool: string, input: unknown) => managerToolVerdict(risk, tool, input, ctx, ['xkeel']).allow;
    assert.equal(v('mcp__xkeel__plan_propose', {}), true);
    assert.equal(v('mcp__evil__x', {}), false);
    assert.equal(v('Read', { file_path: path.join(repo, 'src') }), true);
    assert.equal(v('Grep', { pattern: 'x' }), true);
    assert.equal(v('Bash', { command: 'npm install' }), false);
    assert.equal(v('Write', { file_path: path.join(repo, 'a.txt') }), false);
    assert.equal(v('Read', { file_path: path.join(homedir(), '.xkeel', 'daemon.token') }), false);
  });

  it('主管只读命令（判定 25）：白名单内、仓库内的只读命令放行；能写、能执行代码、能联网、越出仓库的一律拒绝', () => {
    const v = (command: string) => managerToolVerdict(risk, 'Bash', { command }, ctx, ['xkeel']);
    for (const ok of [
      'ls',
      'ls -la src',
      'pwd && ls',
      "sed -n '1,200p' src/a.ts",
      'cat README.md | head -n 20',
      'nl -ba README.md',
      'rg --files',
      'rg -n "TODO" src',
      'grep -rn foo src | wc -l',
      'find . -name "*.ts" -not -path "./node_modules/*"',
      'git status --short',
      'git log --oneline -5',
      'git diff HEAD~1 --stat',
      'git show HEAD:README.md',
      'git ls-files',
      'git branch',
      `cd ${repo} && git log -3`,
      'tree -L 2',
      'wc -l src/a.ts',
      'git log --oneline -5 2>/dev/null',
      'ls src 2>&1 | head',
      'cat README.md >/dev/null 2>&1',
    ]) {
      assert.equal(v(ok).allow, true, `${ok}：${v(ok).reason}`);
    }
    for (const bad of [
      'npm test',
      'node -e 1',
      'echo x > a.txt',
      'cat a | tee b',
      'sed -i s/a/b/ README.md',
      "sed -n 'w out' README.md",
      'find . -delete',
      'find . -exec rm {} ;',
      'rg --pre cat x',
      'sort -o out a',
      'git checkout main',
      'git branch evil',
      'git -c core.pager=sh log',
      'git push',
      'curl https://x',
      'cat $(echo a)',
      'cat `echo a`',
      'cat $HOME/.ssh/id_rsa',
      'cat ~/.ssh/id_rsa',
      'cat ~/Documents/x.txt',
      'cat /etc/hosts',
      'cat ../outside.txt',
      'cd .. && ls',
      'cat .env',
      'ls & ls',
      'ls; rm -rf src',
      "cat 'unterminated",
      '/bin/ls',
      'ls > /dev/nullx',
      'ls 2>/dev/null.txt',
      'cat README.md 2> err.txt',
      'ls 2>&1x',
    ]) {
      assert.equal(v(bad).allow, false, `${bad} 应被拒绝`);
    }
  });
});

describe('TaskResult 提取', () => {
  it('只接受严格符合 Schema 的对象；取最后一个合法块', () => {
    const ok = { status: 'completed', summary: 's', changed_files: [], verification_notes: '', open_questions: [] };
    assert.deepEqual(parseTaskResult(ok), ok);
    assert.equal(parseTaskResult({ ...ok, status: 'done' }), null);
    assert.equal(parseTaskResult({ ...ok, extra: 1 }), null, '多余字段拒绝');
    const text = `先给个旧的\n\`\`\`json\n${JSON.stringify({ ...ok, summary: 'old' })}\n\`\`\`\n最终：\n\`\`\`json\n${JSON.stringify({ ...ok, summary: 'new' })}\n\`\`\``;
    assert.equal(extractTaskResult(text)?.summary, 'new');
    assert.equal(extractTaskResult(`结论 ${JSON.stringify(ok)}`)?.status, 'completed', '裸 JSON 也能提取');
    assert.equal(extractTaskResult('没有 JSON'), null);
  });
});


describe('原始事件日志（第 7 批）', () => {
  const BEARER = 'bearer-SECRET-7f3a9c1d2e4b';
  const rawFiles = (root: string): string[] => {
    const runs = path.join(root, 'runs');
    if (!existsSync(runs)) return [];
    return readdirSync(runs).flatMap((d) => readdirSync(path.join(runs, d)).map((f) => path.join(runs, d, f)));
  };
  /** 进程退出后才关闭文件：轮询到出现期望的方向为止 */
  async function rawLines(file: string, dirs: string[]): Promise<Array<{ ts: string; dir: string; line: string }>> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const lines = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
      if (dirs.every((d) => lines.some((l: { dir: string }) => l.dir === d)) || Date.now() > deadline) return lines;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const assertSafe = (file: string): void => {
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(BEARER), false, '日志里不得出现 Bearer 原文');
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
    }
  };
  const mcp = [{ name: 'xkeel', url: 'http://127.0.0.1:1/mcp', bearer: BEARER }];

  it('脱敏：凭据字段整体替换、Bearer 头与本轮凭据按值兜底；普通字段不动', () => {
    const frame = JSON.stringify({ method: 'thread/start', params: { config: { mcp_servers: { xkeel: { url: 'u', http_headers: { Authorization: `Bearer ${BEARER}` } } } }, inputTokens: 3 } });
    const out = JSON.parse(redactLine(frame, [BEARER]));
    assert.equal(out.params.config.mcp_servers.xkeel.http_headers, REDACTED);
    assert.equal(out.params.config.mcp_servers.xkeel.url, 'u');
    assert.equal(out.params.inputTokens, 3);
    const acp = JSON.parse(redactLine(JSON.stringify({ params: { mcpServers: [{ headers: [{ name: 'Authorization', value: `Bearer ${BEARER}` }] }] } }), []));
    assert.equal(acp.params.mcpServers[0].headers, REDACTED);
    assert.equal(redactLine(`curl -H "Authorization: Bearer ${BEARER}"`, []), `curl -H "Authorization: Bearer ${REDACTED}"`);
    assert.equal(redactLine(`echo ${BEARER} done`, [BEARER]), `echo ${REDACTED} done`);
    assert.equal(redactLine('{"text":"不是完整 JSON', [BEARER]), '{"text":"不是完整 JSON');
  });

  it('截断超长行、达到文件上限后停写并留一行说明、非法 turnId 不建文件、开关与保留天数', () => {
    const root = sandboxDir();
    const log = new RawLog({ dataDir: root, maxLineChars: 10, maxFileBytes: 300 });
    assert.equal(log.open('../evil'), null);
    const w = log.open('turn-1');
    assert.ok(w);
    w.write('in', 'x'.repeat(50));
    for (let i = 0; i < 20; i++) w.write('out', `line-${i}`);
    w.close();
    w.write('in', 'after close');
    const lines = readFileSync(w.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.match(lines[0].line, /^x{10}…\[已截断，原长 50 字符\]$/);
    assert.equal(lines.at(-1).dir, 'note');
    assert.ok(lines.length < 21, '达到上限后不再记录');
    assert.equal(lines.filter((l) => l.dir === 'note').length, 1);

    assert.equal(RawLog.fromEnv(root, { XKEEL_RAW_LOG: 'off' }).open('t'), null);
    assert.equal(RawLog.fromEnv(root, { XKEEL_RAW_LOG: 'off' }).pathFor('t'), null);
    assert.equal(RawLog.fromEnv(root, {}).retentionDays, 14);
    assert.equal(RawLog.fromEnv(root, { XKEEL_RAW_LOG_DAYS: '3' }).retentionDays, 3);
    assert.throws(() => RawLog.fromEnv(root, { XKEEL_RAW_LOG_DAYS: '0' }), /正整数/);
  });

  it('过期清理：只删超过保留天数的日期目录', () => {
    const root = sandboxDir();
    const log = new RawLog({ dataDir: root, retentionDays: 2 });
    for (const d of ['20261128', '20261130', '20261201', '20261202', 'notes']) mkdirSync(path.join(root, 'runs', d), { recursive: true });
    assert.equal(log.cleanup(new Date(2026, 11, 2, 9)), 2);
    assert.deepEqual(readdirSync(path.join(root, 'runs')).sort(), ['20261201', '20261202', 'notes']);
  });

  it('Codex：收发帧都记、MCP 凭据不落盘', async () => {
    const root = sandboxDir();
    const dir = sandboxDir();
    const adapter = new CodexAdapter({ bin: fakeBin('fake-codex.ts'), codexHome: sandboxDir(), rawLog: new RawLog({ dataDir: root }) });
    closers.push(() => adapter.close());
    const s = spec({ cwd: dir, mcpServers: mcp, recordRawLog: true });
    await drive(adapter, s, () => true);
    const [file] = rawFiles(root);
    assert.ok(file && file.endsWith(`${s.turnId}.jsonl`));
    const lines = await rawLines(file, ['in', 'out']);
    assert.ok(lines.some((l) => l.dir === 'out' && l.line.includes('"thread/start"') && l.line.includes(REDACTED)), 'thread/start 已记录且凭据已脱敏');
    assert.ok(lines.some((l) => l.dir === 'in' && l.line.includes('turn/completed')));
    assertSafe(file);
  });

  it('agy：session/new 的 headers 脱敏', async () => {
    const root = sandboxDir();
    const dir = sandboxDir();
    const adapter = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts'), rawLog: new RawLog({ dataDir: root }) });
    closers.push(() => adapter.close());
    await drive(adapter, spec({ cwd: dir, mcpServers: mcp, recordRawLog: true }), () => true);
    const [file] = rawFiles(root);
    assert.ok(file);
    const lines = await rawLines(file, ['in', 'out']);
    assert.ok(lines.some((l) => l.dir === 'out' && l.line.includes('session/new')));
    assertSafe(file);
  });

  it('Claude：记 stdout 与 stderr', async () => {
    const root = sandboxDir();
    const dir = sandboxDir();
    const adapter = new ClaudeAdapter({ bin: fakeBin('fake-claude.ts'), hookTimeoutSec: 30, rawLog: new RawLog({ dataDir: root }) });
    closers.push(() => adapter.close());
    await drive(adapter, spec({ cwd: dir, env: { FAKE_MODE: 'crash' }, mcpServers: mcp, mode: 'manager', recordRawLog: true }), () => true);
    const [file] = rawFiles(root);
    assert.ok(file);
    const lines = await rawLines(file, ['in', 'stderr']);
    assert.ok(lines.some((l) => l.dir === 'stderr' && l.line === 'boom'));
    assert.ok(lines.some((l) => l.dir === 'in'));
    assertSafe(file);
  });

  it('M1.5 P0：Claude / agy 透传缓存与思考链 Token 细分且缺省 recordRawLog 为 fail-closed 不创建日志；Codex 缺失子字段保持 undefined', async () => {
    const root = sandboxDir();
    const dir = sandboxDir();
    const rawLog = new RawLog({ dataDir: root });

    // 故意省略 recordRawLog，验证 fail-closed（缺省 false）绝不创建 runs/
    const claude = new ClaudeAdapter({ bin: fakeBin('fake-claude.ts'), hookTimeoutSec: 30, rawLog });
    closers.push(() => claude.close());
    const cEvents = await drive(claude, spec({ cwd: dir }), () => true);
    const cUsage = cEvents.find((e) => e.type === 'usage');
    assert.ok(cUsage && cUsage.type === 'usage');
    assert.equal(cUsage.inputTokens, 15, '总 inputTokens 保持 10 + 5');
    assert.equal(cUsage.cacheReadTokens, 5);
    assert.equal(cUsage.cacheWriteTokens, undefined);

    const agy = new AgyAcpAdapter({ bin: fakeBin('fake-agy.ts'), rawLog });
    closers.push(() => agy.close());
    const aEvents = await drive(agy, spec({ cwd: dir }), () => true);
    const aUsage = aEvents.find((e) => e.type === 'usage');
    assert.ok(aUsage && aUsage.type === 'usage');
    assert.equal(aUsage.inputTokens, 7, '总 inputTokens 保持 5 + 2');
    assert.equal(aUsage.outputTokens, 2, '总 outputTokens 保持 1 + 1');
    assert.equal(aUsage.cacheReadTokens, 2);
    assert.equal(aUsage.thoughtTokens, 1);

    const codex = new CodexAdapter({ bin: fakeBin('fake-codex.ts'), codexHome: sandboxDir(), rawLog });
    closers.push(() => codex.close());
    const xEvents = await drive(codex, spec({ cwd: dir }), () => true);
    const xUsage = xEvents.find((e) => e.type === 'usage');
    assert.ok(xUsage && xUsage.type === 'usage');
    assert.equal(xUsage.inputTokens, 10);
    assert.equal(xUsage.cacheReadTokens, undefined);
    assert.equal(xUsage.thoughtTokens, undefined);

    assert.equal(existsSync(path.join(root, 'runs')), false, '缺省 recordRawLog 时三家适配器均不得创建 runs/ 目录（fail-closed）');
  });
});
