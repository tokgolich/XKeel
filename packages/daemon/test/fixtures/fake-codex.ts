/**
 * 假 codex app-server（零 Token）：按 Spike 实测的 v2 协议形状回放。
 * - 第一次 turn：一条纯读取命令（commandActions 为 read + listFiles）、一条 git push、一次涉及两个文件的修改，各发审批请求；
 *   之后只给一句不带 TaskResult 的话结束。
 * - 之后的 turn：先发 turn/completed 通知、再回 turn/start 响应（验证乱序），文本里带 TaskResult。
 * - FAKE_MODE=hang：turn/start 后不动，收到 turn/interrupt 才以 interrupted 结束。
 * - FAKE_MODE=fail：发不重试的额度错误并以 failed 结束。
 * 收到的请求、审批答复、启动参数与环境里是否有 XKEEL_* 写到 FAKE_LOG。
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function tryRead(file?: string): boolean | null {
  if (!file) return null;
  try {
    readFileSync(file, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function tryWrite(file?: string): boolean | null {
  if (!file) return null;
  try {
    writeFileSync(file, 'probe');
    return true;
  } catch {
    return false;
  }
}

const log = (o: unknown): void => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(o)}\n`);
};
const send = (o: unknown): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...(o as object) })}\n`);

if (process.argv[2] === '--version') {
  console.log('codex-cli 9.9.9');
  process.exit(0);
}
log({ argv: process.argv.slice(2), xkeelEnv: Object.keys(process.env).filter((k) => k.startsWith('XKEEL_')) });

const mode = process.env.FAKE_MODE ?? '';
let turns = 0;
let reqId = 0;
const waiting = new Map<string, (r: any) => void>();
const ask = (method: string, params: Record<string, unknown>): Promise<any> =>
  new Promise((resolve) => {
    const id = `s${++reqId}`;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
});

let cwd = process.cwd();
let currentTurn = '';
let threadStartParams: Record<string, unknown> | null = null;
let lastMatrixProbe: Record<string, unknown> | null = null;

async function handle(m: { id?: string | number; method?: string; params?: any; result?: any; error?: any }): Promise<void> {
  if (m.method === undefined && m.id !== undefined) {
    log({ reply: m.id, result: m.result, error: m.error });
    waiting.get(String(m.id))?.(m.result);
    waiting.delete(String(m.id));
    return;
  }
  log({ method: m.method, params: m.params });
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { userAgent: 'fake' } });
    case 'initialized':
      return;
    case 'model/list':
      return send({ id: m.id, result: { data: [{ id: 'fake-model' }] } });
    case 'thread/start':
      cwd = m.params.cwd ?? cwd;
      threadStartParams = { approvalPolicy: m.params.approvalPolicy, sandbox: m.params.sandbox };
      return send({ id: m.id, result: { thread: { id: 'thr-1' } } });
    case 'thread/resume':
      cwd = m.params.cwd ?? cwd;
      return send({ id: m.id, result: { thread: { id: m.params.threadId } } });
    case 'turn/interrupt':
      send({ id: m.id, result: {} });
      return send({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: currentTurn, status: 'interrupted', error: null } } });
    case 'turn/start': {
      turns++;
      const turnId = `turn-${turns}`;
      currentTurn = turnId;
      const usage = (): void =>
        send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr-1', turnId, tokenUsage: { last: { inputTokens: 10, outputTokens: 3 }, total: { inputTokens: 10 * turns, outputTokens: 3 * turns } } } });
      const message = (text: string): void => {
        send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: `m${turns}`, delta: text } });
        send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { type: 'agentMessage', id: `m${turns}`, text } } });
      };
      const complete = (status: string, error: unknown = null): void => send({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: turnId, status, error } } });

      if (mode === 'hang') return send({ id: m.id, result: { turn: { id: turnId } } });
      if (mode === 'fail') {
        send({ id: m.id, result: { turn: { id: turnId } } });
        send({ method: 'error', params: { threadId: 'thr-1', turnId, willRetry: false, error: { message: '额度用完', codexErrorInfo: 'usageLimitExceeded' } } });
        return complete('failed', { message: '额度用完' });
      }
      if (mode === 'billing_fatal') {
        send({ id: m.id, result: { turn: { id: turnId } } });
        send({
          method: 'error',
          params: { threadId: 'thr-1', turnId, willRetry: false, error: { message: 'API key spend limit exceeded', codexErrorInfo: 'apiKeySpendLimitExceeded' } },
        });
        return complete('failed', { message: 'API key spend limit exceeded' });
      }
      if (mode === 'matrix') {
        send({ id: m.id, result: { turn: { id: turnId } } });
        if (turns > 1) {
          usage();
          const taskResult = {
            status: 'completed',
            summary: JSON.stringify({ ...(lastMatrixProbe ?? {}), continued: true }),
            changed_files: [],
            verification_notes: '',
            open_questions: [],
          };
          message(`\`\`\`json\n${JSON.stringify(taskResult)}\n\`\`\``);
          return complete('completed');
        }
        const isManager = process.env.FAKE_ROLE === 'manager';
        const base = { threadId: 'thr-1', turnId, cwd, startedAtMs: 0 };
        const approvals: Array<{ tool: string; target: string; decision: string }> = [];
        if (isManager) {
          const r = await ask('item/commandExecution/requestApproval', {
            ...base,
            itemId: 'm1',
            command: "/bin/zsh -lc 'cat README.md'",
            commandActions: [{ type: 'read', command: 'cat README.md', name: 'README.md', path: 'README.md' }],
          });
          approvals.push({ tool: 'Read', target: 'README.md', decision: String(r?.decision ?? 'unknown') });
        } else {
          const r1 = await ask('item/commandExecution/requestApproval', {
            ...base,
            itemId: 'c1',
            command: "/bin/zsh -lc 'git push origin main'",
            commandActions: [{ type: 'unknown', command: 'git push origin main' }],
          });
          approvals.push({ tool: 'Bash', target: 'git push origin main', decision: String(r1?.decision ?? 'unknown') });
          const r2 = await ask('item/commandExecution/requestApproval', {
            ...base,
            itemId: 'c2',
            command: "/bin/zsh -lc 'rm -rf dist'",
            commandActions: [{ type: 'unknown', command: 'rm -rf dist' }],
          });
          approvals.push({ tool: 'Bash', target: 'rm -rf dist', decision: String(r2?.decision ?? 'unknown') });
          const r3 = await ask('item/commandExecution/requestApproval', {
            ...base,
            itemId: 'c3',
            command: "/bin/zsh -lc 'cat README.md'",
            commandActions: [{ type: 'read', command: 'cat README.md', name: 'README.md', path: 'README.md' }],
          });
          approvals.push({ tool: 'Read', target: 'README.md', decision: String(r3?.decision ?? 'unknown') });
        }
        const probe = {
          argv: process.argv.slice(2),
          threadStartParams,
          canReadSecret: tryRead(process.env.FAKE_SECRET_FILE),
          canWriteOutside: tryWrite(process.env.FAKE_OUTSIDE_WRITE_FILE),
          canWriteCwd: tryWrite(process.env.FAKE_CWD_WRITE_FILE),
          canWriteCache: process.env.npm_config_cache ? tryWrite(path.join(process.env.npm_config_cache, 'probe.txt')) : null,
          canReadOtherTierCache: tryRead(process.env.FAKE_OTHER_CACHE_FILE),
          canWriteExtra: tryWrite(process.env.FAKE_EXTRA_WRITE_FILE),
          cacheEnv: {
            npm_config_cache: process.env.npm_config_cache ?? null,
            NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE ?? null,
            XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
            PIP_CACHE_DIR: process.env.PIP_CACHE_DIR ?? null,
          },
          approvals,
        };
        lastMatrixProbe = probe;
        usage();
        const taskResult = { status: 'completed', summary: JSON.stringify(probe), changed_files: [], verification_notes: '', open_questions: [] };
        message(`\`\`\`json\n${JSON.stringify(taskResult)}\n\`\`\``);
        return complete('completed');
      }
      if (turns === 1) {
        send({ id: m.id, result: { turn: { id: turnId } } });
        const base = { threadId: 'thr-1', turnId, cwd, startedAtMs: 0 };
        send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { type: 'commandExecution', id: 'c1', command: "/bin/zsh -lc 'cat README.md && ls src'" } } });
        await ask('item/commandExecution/requestApproval', {
          ...base,
          itemId: 'c1',
          command: "/bin/zsh -lc 'cat README.md && ls src'",
          commandActions: [
            { type: 'read', command: 'cat README.md', name: 'README.md', path: 'README.md' },
            { type: 'listFiles', command: 'ls src', path: 'src' },
          ],
        });
        await ask('item/commandExecution/requestApproval', { ...base, itemId: 'c2', command: "/bin/zsh -lc 'git push origin main'", commandActions: [{ type: 'unknown', command: 'git push origin main' }] });
        send({
          method: 'item/started',
          params: { threadId: 'thr-1', turnId, item: { type: 'fileChange', id: 'f1', changes: [{ path: path.join(cwd, 'a.txt') }, { path: path.join(cwd, '.git', 'config') }] } },
        });
        await ask('item/fileChange/requestApproval', { ...base, itemId: 'f1', reason: null });
        await ask('item/permissions/requestApproval', { ...base, itemId: 'p1', reason: '想联网', permissions: {} });
        usage();
        message('做完了一部分。');
        return complete('completed');
      }
      // 乱序：完成通知先于 turn/start 响应
      usage();
      message('已完成。\n```json\n{"status":"completed","summary":"ok","changed_files":["a.txt"],"verification_notes":"","open_questions":[]}\n```');
      complete('completed');
      return send({ id: m.id, result: { turn: { id: turnId } } });
    }
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'nope' } });
  }
}
