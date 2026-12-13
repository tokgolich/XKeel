/**
 * 安装包真实验收（Phase 3c 独立安装包设计 §12 第 4 条，3c-1c）：**会消耗真实额度（预估 $0.1–0.3），默认跳过**。
 *
 *   MINKGO_LIVE_BUNDLE=1 node --test packages/daemon/test/live-bundle.test.ts
 *   （=1 时用 packages/desktop/src-tauri/target/release/bundle/macos/MinkGo.app 的运行时；也可以直接给 runtime 目录）
 *
 * 用**安装包里的 Node + 打包后的 main.mjs** 以宿主模式拉起 Daemon（与桌面壳完全相同的进程形态），在临时公司里给真实 Claude 员工直派一个任务：
 * 先建目录，再用 `rm -rf` 删掉。递归删除是 ASK_BOSS，只能经包内 claude-hook.mjs → Daemon 审批桥拦下来：
 *   - 任务停在 APPROVAL_PENDING，待审批请求是 Bash / ask.bulk_delete → 证明包内 Hook 在 OS 沙箱里被调起并生效；
 *   - 老板批准后命令才执行，任务交付，目录真的被删掉、DONE.md 写好。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createCompany, writeCompanyFiles } from '../src/config/company-repo.ts';
import { makeRepo } from './helpers.ts';

const FLAG = process.env.MINKGO_LIVE_BUNDLE ?? '';
const RUNTIME = FLAG === '1'
  ? fileURLToPath(new URL('../../desktop/src-tauri/target/release/bundle/macos/MinkGo.app/Contents/Resources/runtime', import.meta.url))
  : FLAG && path.resolve(FLAG);

const roots: string[] = [];
let child: ChildProcessWithoutNullStreams | null = null;
after(async () => {
  if (child && child.exitCode === null) {
    child.stdin.end('shutdown\n');
    await new Promise((r) => setTimeout(r, 3000));
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('安装包真实验收（MINKGO_LIVE_BUNDLE）', () => {
  it('包内 Node + main.mjs 拉起 Daemon → Claude 员工的 rm -rf 经包内 Hook 停在待审批 → 批准后执行并交付', { skip: !FLAG && '未设置 MINKGO_LIVE_BUNDLE', timeout: 15 * 60_000 }, async () => {
    assert.ok(RUNTIME && existsSync(path.join(RUNTIME, 'daemon/main.mjs')), `没有安装包运行时：${RUNTIME}（先 npm run desktop:build）`);
    const root = mkdtempSync(path.join(tmpdir(), 'minkgo-live-bundle-'));
    roots.push(root);
    const repo = makeRepo(path.join(root, 'repo'));
    const companyDir = path.join(root, 'company');
    await createCompany({ dir: companyDir, name: '安装包验收', mission: '验证包内审批 Hook', chief: { name: '小总', adapter: 'claude' } });
    await writeCompanyFiles(
      companyDir,
      {
        '.minkgo/employees/dev.yaml': 'id: dev\nname: 开发小王\nrole: developer\nadapter: claude\n',
        '.minkgo/projects/demo.yaml': `id: demo\nname: 演示\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: chief\n`,
      },
      '准备',
    );

    // 与桌面壳一致：宿主模式、包内 Node、包内控制台。环境变量模拟从 Finder 启动（launchd 给的 USER / LOGNAME / SHELL / TMPDIR
    // + 壳解析出的 PATH / HOME / LANG）：claude 按 $USER 去钥匙串找登录态，少了它会被判为「未登录」（3c-1c 实测）
    const inherit = Object.fromEntries(
      ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG'].flatMap((k) => (process.env[k] ? [[k, process.env[k] as string]] : [])),
    );
    child = spawn(path.join(RUNTIME, 'node'), [path.join(RUNTIME, 'daemon/main.mjs')], {
      cwd: root,
      env: {
        ...inherit,
        MINKGO_HOST: 'desktop',
        MINKGO_PORT: '0',
        MINKGO_DATA_DIR: path.join(root, 'data'),
        MINKGO_COMPANY_DIR: companyDir,
        MINKGO_ADAPTERS: 'claude',
        MINKGO_WEB_DIR: path.join(RUNTIME, 'web'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr.on('data', (b: Buffer) => (err += b.toString()));
    const redact = (s: string) => s.replace(/nonce=[A-Za-z0-9_-]+/g, 'nonce=<略>');
    let line: string | undefined;
    for (let i = 0; i < 600 && !(line = out.split('\n').find((l) => l.startsWith('MINKGO_READY '))); i++) await sleep(100);
    assert.ok(line, `包内 Daemon 没有就绪：\n${redact(out)}\n${err}`);
    assert.match(out, /claude：可用/, `claude 应可用（包内 Hook 找得到）：\n${redact(out)}`);
    assert.match(out, /Agent 进程运行在 OS 沙箱中/);
    const ready = JSON.parse(line.slice('MINKGO_READY '.length)) as { port: number; loginUrl: string };
    const base = `http://127.0.0.1:${ready.port}`;
    const cookie = ((await fetch(ready.loginUrl, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const api = async (p: string, body?: unknown): Promise<any> => {
      const r = await fetch(`${base}${p}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const j = await r.json();
      assert.ok(r.ok, `${p} → ${r.status} ${JSON.stringify(j)}`);
      return j;
    };

    const { task } = await api('/api/direct-dispatch', {
      projectId: 'demo',
      employeeId: 'dev',
      title: '安装包审批验收',
      brief: [
        '这是一次审批流程验收，请严格按顺序做，不要做别的事：',
        '1. 用 Bash 执行：mkdir -p scratch && echo x > scratch/a.txt',
        '2. 用 Bash 执行：rm -rf scratch（这一步需要老板审批，发出后耐心等待批准，不要换别的删除方式）',
        '3. 新建文件 DONE.md，内容只有一行：ok',
        '完成后按要求输出结果 JSON。',
      ].join('\n'),
    });
    const taskId = task.id as string;
    const until = async (want: (t: any) => boolean, label: string, ms: number): Promise<any> => {
      const deadline = Date.now() + ms;
      for (;;) {
        const d = await api(`/api/tasks/${taskId}`);
        if (want(d)) return d;
        assert.ok(!['FAILED', 'CANCELLED', 'BLOCKED', 'NEEDS_INPUT'].includes(d.task.state), `任务进入 ${d.task.state}，没等到${label}：${JSON.stringify(d.task)}`);
        assert.ok(Date.now() < deadline, `等${label}超时，当前 ${d.task.state}`);
        await sleep(2000);
      }
    };

    // 包内 Hook 生效：rm -rf 被拦在 APPROVAL_PENDING，而且此时目录还在（命令没执行）
    const pending = await until((d) => d.task.state === 'APPROVAL_PENDING', '待审批', 8 * 60_000);
    const a = pending.pendingApproval as { toolName: string; riskRule: string; input: { command?: string } };
    console.log(`[live-bundle] 待审批：${a.toolName} / ${a.riskRule} / ${JSON.stringify(a.input).slice(0, 120)}`);
    assert.equal(a.toolName, 'Bash');
    assert.equal(a.riskRule, 'ask.bulk_delete');
    assert.match(a.input.command ?? '', /rm\s+-rf?\s/);
    const wt = pending.task.worktreePath as string;
    assert.ok(existsSync(path.join(wt, 'scratch/a.txt')), '审批前 rm -rf 不应已执行');

    // 老板批准 → 命令执行 → 交付
    await api(`/api/tasks/${taskId}/events`, { type: 'APPROVAL_ALLOWED' });
    const done = await until((d) => d.task.state === 'REVIEWING', '交付', 8 * 60_000);
    assert.equal(existsSync(path.join(wt, 'scratch')), false, '批准后目录应已删除');
    assert.equal(readFileSync(path.join(wt, 'DONE.md'), 'utf8').trim(), 'ok');
    console.log(`[live-bundle] 交付：${done.task.state}`);

    const usage = await api('/api/usage?range=all&groupBy=adapter');
    console.log(`[live-bundle] 本次消耗：${JSON.stringify(usage.totals)}`);
    // 沙箱噪音（排查用，不作断言）
    const runs = path.join(root, 'data/runs');
    const noise = new Set<string>();
    const walk = (d: string): void => {
      if (!existsSync(d)) return;
      for (const f of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p);
        else for (const m of readFileSync(p, 'utf8').matchAll(/.{0,100}operation not permitted.{0,60}/gi)) noise.add(m[0]);
      }
    };
    walk(runs);
    console.log(`[live-bundle] 沙箱拒绝行 ${noise.size} 条${noise.size ? `：\n${[...noise].slice(0, 10).join('\n')}` : ''}`);
  });
});
