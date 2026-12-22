/**
 * 国产通用 ACP 适配器协议级测试（零 Token、真实子进程 JSON-RPC 2.0 握手与拦截）：
 * 1. DOMESTIC_ACP_SPECS 注册完整性与 OS 沙箱规则校验；
 * 2. normalizeDomesticAcpTool 兼容单/双下划线 MCP 命名与标准工具归一；
 * 3. probe() 未安装 / 握手就绪判定；
 * 4. startTurn() 全链路：initialize → session/new（含 Bearer HTTP MCP）→ 流式事件 → session/request_permission 高危拒绝并自动续跑 → TaskResult 抽取；
 * 5. session/resume 跨进程续接。
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import type { AgentEvent } from '@xkeel/core';

import {
  DOMESTIC_ACP_SPECS,
  GenericAcpAdapter,
  normalizeDomesticAcpTool,
} from '../src/adapters/acp-domestic-adapter.ts';
import { wrapInSandbox } from '../src/adapters/agent-sandbox.ts';

const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'xkeel-domestic-acp-')));
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/** 写入一个可执行的模拟国产 ACP CLI（POSIX 直接执行 Node 脚本；Windows 通过 .cmd Node shim 包装），完整支持 --version 与 JSON-RPC stdio */
function makeMockAcpCli(name: string): string {
  const scriptFile = process.platform === 'win32' ? path.join(tmp, `${name}.cjs`) : path.join(tmp, name);
  const script = `#!/usr/bin/env node
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  console.log('${name} 2.4.0');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
let promptCount = 0;
let lastMcpBearer = '';
let resumed = false;
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { protocolVersion: 1, serverInfo: { name: '${name}' } } });
  }
  if (msg.method === 'session/new') {
    const s = (msg.params.mcpServers || [])[0];
    lastMcpBearer = s?.headers?.[0]?.value || '';
    return send({ id: msg.id, result: { sessionId: 'sess-dom-1' } });
  }
  if (msg.method === 'session/resume') {
    resumed = true;
    return send({ id: msg.id, result: { sessionId: msg.params.sessionId } });
  }
  if (msg.method === 'session/set_model') {
    return send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
  if (msg.method === 'session/prompt') {
    promptCount++;
    if (resumed) {
      send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '续接成功' } } } });
      return send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 20 } } });
    }
    if (promptCount === 1) {
      send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '准备清理缓存' } } } });
      send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', kind: 'read', rawInput: { path: 'README.md' } } } });
      // 发起高危权限请求，等待 XKeel 拦截答复
      const reqId = 9001;
      const onPerm = (replyLine) => {
        const r = JSON.parse(replyLine);
        if (r.id !== reqId) return;
        rl.off('line', onPerm);
        const chosen = r.result?.outcome?.optionId || 'cancelled';
        send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '高危动作结果:' + chosen + ';bearer:' + (lastMcpBearer ? 'ok' : 'missing') } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 60 } } });
      };
      rl.on('line', onPerm);
      send({
        id: reqId,
        method: 'session/request_permission',
        params: {
          toolCall: { toolCallId: 'tc-1', kind: 'execute', title: 'Run shell', rawInput: { command: 'rm -rf ./dist' } },
          options: [{ optionId: 'opt-allow', kind: 'allow_once' }, { optionId: 'opt-deny', kind: 'reject_once' }],
        },
      });
      return;
    }
    // 续跑第 2 轮：输出合法 TaskResult
    const text = '已改用安全方式完成。\\n\\n\`\`\`json\\n{"status":"completed","summary":"已安全完成任务","changed_files":["src/index.ts"],"verification_notes":"ok","open_questions":[]}\\n\`\`\`';
    send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 80 } } });
  }
});
`;
  writeFileSync(scriptFile, script, 'utf8');
  if (process.platform === 'win32') {
    const cmdFile = path.join(tmp, `${name}.cmd`);
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  chmodSync(scriptFile, 0o755);
  return scriptFile;
}

describe('国产通用 ACP 适配器（GenericAcpAdapter）', () => {
  it('注册清单覆盖 5 款国产工具，且全部具备零信任 OS 沙箱规则', () => {
    const keys = DOMESTIC_ACP_SPECS.map((s) => s.key);
    assert.deepEqual(keys, ['madao', 'codebuddy', 'qoder', 'qwen', 'kimi']);
    const workDir = path.join(tmp, 'wt');
    const fakeHome = path.join(tmp, 'home');
    const daemonDataDir = path.join(fakeHome, 'daemon-data');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(daemonDataDir, { recursive: true });
    for (const spec of DOMESTIC_ACP_SPECS) {
      const binForSandbox = process.platform === 'win32' ? process.execPath : spec.bin;
      const sbx = wrapInSandbox(binForSandbox, spec.acpArgs, {
        tool: spec.key,
        cwd: workDir,
        readOnly: false,
        protectDirs: [daemonDataDir],
        homeDir: fakeHome,
      });
      try {
        if (process.platform === 'darwin') {
          const profile = sbx.args[1] ?? '';
          assert.match(profile, /\(deny file-write\*/);
          assert.match(profile, /daemon-data/);
        } else if (process.platform === 'linux') {
          assert.ok(sbx.args.includes('--ro-bind'), `${spec.key} Linux bwrap 必须启用只读根绑定`);
          assert.ok(sbx.args.includes('--unshare-pid'), `${spec.key} Linux bwrap 必须启用 PID 隔离`);
          assert.ok(sbx.args.includes('--tmpfs'), `${spec.key} Linux bwrap 必须遮蔽敏感目录`);
          assert.match(sbx.profile, /daemon-data/, `${spec.key} Linux bwrap 必须遮蔽 daemon-data`);
        } else if (process.platform === 'win32') {
          const policy = JSON.parse(sbx.profile) as {
            writableDirs: string[];
            deniedReadDirs: string[];
            deniedWritePaths: string[];
          };
          assert.ok(
            policy.writableDirs.some((d) => d.toLowerCase() === workDir.toLowerCase()),
            `${spec.key} Windows 沙箱 writableDirs 必须包含当前工作目录`,
          );
          assert.ok(
            policy.deniedReadDirs.some((d) => d.toLowerCase() === daemonDataDir.toLowerCase()),
            `${spec.key} Windows 沙箱 deniedReadDirs 必须包含 daemon-data`,
          );
          assert.ok(policy.deniedWritePaths.length > 0, `${spec.key} Windows 沙箱必须锁定工具全局配置禁写`);
        }
      } finally {
        sbx.dispose();
      }
    }
  });

  it('normalizeDomesticAcpTool 兼容单/双下划线 MCP 工具名与标准工具归一', () => {
    assert.equal(
      normalizeDomesticAcpTool({ name: 'mcp__xkeel__kb_search', rawInput: { query: 'test' } }, ['xkeel'], 'codebuddy').toolName,
      'mcp__xkeel__kb_search',
    );
    assert.equal(
      normalizeDomesticAcpTool({ name: 'mcp_xkeel_roster_list', rawInput: {} }, ['xkeel'], 'qoder').toolName,
      'mcp__xkeel__roster_list',
    );
    assert.deepEqual(
      normalizeDomesticAcpTool({ kind: 'execute', rawInput: { command: 'rm -rf ./dist' } }, [], 'qwen'),
      { toolName: 'Bash', input: { command: 'rm -rf ./dist', raw: { command: 'rm -rf ./dist' } } },
    );
    assert.equal(
      normalizeDomesticAcpTool({ kind: 'other', title: 'CustomTool' }, [], 'kimi').toolName,
      'kimi:CustomTool',
    );
  });

  it('probe() 准确区分未安装工具与支持 ACP 握手的国产工具', async () => {
    const spec = DOMESTIC_ACP_SPECS.find((s) => s.key === 'codebuddy')!;
    const missing = new GenericAcpAdapter(spec, { bin: path.join(tmp, 'nonexistent-cli-xyz') });
    const p1 = await missing.probe();
    assert.equal(p1.installed, false);
    assert.equal(p1.loggedIn, false);

    const mockBin = makeMockAcpCli('mock-codebuddy');
    const ready = new GenericAcpAdapter(spec, { bin: mockBin, acpArgs: ['--acp'] });
    const p2 = await ready.probe();
    assert.equal(p2.installed, true);
    assert.equal(p2.version, '2.4.0');
    assert.equal(p2.loggedIn, true);
    assert.equal(p2.capabilities.mcp, true);
    assert.equal(p2.capabilities.approvalCallback, true);
  });

  it('startTurn() 跑通 MCP Bearer 注入、高危审批拦截续跑、TaskResult 抽取与 session/resume', async () => {
    const spec = DOMESTIC_ACP_SPECS.find((s) => s.key === 'qoder')!;
    const mockBin = makeMockAcpCli('mock-qoder');
    const adapter = new GenericAcpAdapter(spec, { bin: mockBin, acpArgs: ['--acp'], rpcTimeoutMs: 5_000 });

    const handle = await adapter.startTurn({
      turnId: 'turn-dom-1',
      mode: 'employee',
      cwd: tmp,
      prompt: '请清理缓存并交付结果',
      model: 'qoder-pro',
      env: {},
      wallClockMs: 15_000,
      mcpServers: [{ name: 'xkeel', url: 'http://127.0.0.1:9999/mcp', bearer: 'secret-token-123' }],
    });

    const events: AgentEvent[] = [];
    let sawApproval = false;
    for await (const ev of handle.events) {
      events.push(ev);
      if (ev.type === 'approval_required') {
        sawApproval = true;
        assert.equal(ev.request.toolName, 'Bash');
        assert.equal((ev.request.input as { command?: string }).command, 'rm -rf ./dist');
        await adapter.respondApproval(ev.request.approvalId, { behavior: 'deny', message: '禁止执行 rm -rf' });
      }
    }

    assert.equal(sawApproval, true, '必须触发同步高危审批拦截');
    assert.ok(events.some((e) => e.type === 'session_started' && e.sessionId === 'sess-dom-1'));
    assert.ok(events.some((e) => e.type === 'thinking'));
    assert.ok(events.some((e) => e.type === 'tool_call' && e.toolName === 'Read'));
    const done = events.find((e) => e.type === 'completed');
    assert.ok(done && done.type === 'completed');
    assert.match(done.finalText, /高危动作结果:opt-deny/);
    assert.match(done.finalText, /bearer:ok/);
    assert.equal(done.result?.status, 'completed');
    assert.equal(done.result?.summary, '已安全完成任务');

    // 验证跨进程 session/resume
    const h2 = await adapter.startTurn({
      turnId: 'turn-dom-2',
      mode: 'manager',
      cwd: tmp,
      sessionId: 'sess-dom-1',
      prompt: '继续汇报',
      env: {},
      wallClockMs: 15_000,
    });
    const ev2: AgentEvent[] = [];
    for await (const ev of h2.events) ev2.push(ev);
    const done2 = ev2.find((e) => e.type === 'completed');
    assert.ok(done2 && done2.type === 'completed');
    assert.match(done2.finalText, /续接成功/);
    await adapter.close();
  });

  it('子进程已退出或 stdin 已关闭后再调用 cancel() / close() 不抛 EPIPE', async () => {
    const spec = DOMESTIC_ACP_SPECS.find((s) => s.key === 'qoder')!;
    const scriptFile = process.platform === 'win32' ? path.join(tmp, 'mock-epipe.cjs') : path.join(tmp, 'mock-epipe');
    const script = `#!/usr/bin/env node
const fs = require('node:fs');
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, serverInfo: { name: 'mock-epipe' } } });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'sess-epipe-1' } });
    } else if (msg.method === 'session/prompt') {
      // 关闭 stdin 读端（POSIX 显式 close(0) + destroy；Windows destroy），同时短暂保持进程与 stdout 存活，
      // 复现 cancel() 向对端已关闭管道写入 session/cancel 时触发内核 EPIPE 的竞态
      process.stdin.pause();
      if (process.platform !== 'win32') {
        try { fs.closeSync(0); } catch {}
      }
      process.stdin.destroy();
      send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STDIN_CLOSED' } } } });
      setTimeout(() => process.exit(0), 500);
    }
  }
});
`;
    writeFileSync(scriptFile, script, 'utf8');
    let mockBin = scriptFile;
    if (process.platform === 'win32') {
      const cmdFile = path.join(tmp, 'mock-epipe.cmd');
      writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`, 'utf8');
      mockBin = cmdFile;
    } else {
      chmodSync(scriptFile, 0o755);
    }

    const adapter = new GenericAcpAdapter(spec, { bin: mockBin, acpArgs: ['--acp'], rpcTimeoutMs: 5_000 });
    const handle = await adapter.startTurn({
      turnId: 'turn-epipe-1',
      mode: 'manager',
      cwd: tmp,
      prompt: '触发子进程 stdin 提前关闭后 cancel 写断管竞态',
      env: {},
      wallClockMs: 15_000,
    });

    const events: AgentEvent[] = [];
    let cancelled = false;
    for await (const ev of handle.events) {
      events.push(ev);
      if (ev.type === 'text_delta' && ev.text.includes('STDIN_CLOSED') && !cancelled) {
        cancelled = true;
        await new Promise((r) => setTimeout(r, 50));
        await assert.doesNotReject(() => adapter.cancel('turn-epipe-1'));
      }
    }

    assert.equal(cancelled, true, '必须命中 stdin 关闭后的 cancel() 路径');
    assert.ok(events.some((e) => e.type === 'failed' && e.error === '轮次已取消'));
    // 子进程彻底退出后再次 cancel() 与 close() 亦保持幂等且不抛异常
    await assert.doesNotReject(() => adapter.cancel('turn-epipe-1'));
    await assert.doesNotReject(() => adapter.close());
  });
});
