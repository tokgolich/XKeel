/**
 * Claude PreToolUse Hook ↔ Daemon 的审批桥：只监听 127.0.0.1 的随机端口。
 *
 * Hook 脚本把每次工具调用 POST 过来（Bearer 为轮次级随机凭据），桥把它转成适配器的
 * `approval_required` 事件，等 Daemon 的 RiskPolicyEngine / 老板给出答复后再回给 Hook。
 * 凭据只能“提出审批请求”，拿到它也无法替自己批准任何东西。
 */
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface HookCall {
  readonly toolName: string;
  readonly input: unknown;
}

export type HookVerdict = { readonly allow: true } | { readonly allow: false; readonly reason: string };

export type HookHandler = (call: HookCall) => Promise<HookVerdict>;

const MAX_BODY = 256 * 1024;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) throw new Error('too_large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export class HookBridge {
  private server: Server | null = null;
  private port = 0;
  private starting: Promise<void> | null = null;
  private readonly handlers = new Map<string, HookHandler>();

  async register(handler: HookHandler): Promise<{ url: string; token: string; unregister: () => void }> {
    await this.ensureStarted();
    const token = randomBytes(32).toString('base64url');
    this.handlers.set(token, handler);
    return { url: `http://127.0.0.1:${this.port}/hook`, token, unregister: () => void this.handlers.delete(token) };
  }

  async close(): Promise<void> {
    this.handlers.clear();
    const s = this.server;
    this.server = null;
    this.starting = null;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private ensureStarted(): Promise<void> {
    this.starting ??= new Promise<void>((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res));
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
        server.unref();
        resolve();
      });
    });
    return this.starting;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (code: number, body: unknown): void => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    // 防 DNS 重绑定：Host 必须是本桥的回环地址
    if (req.headers.host !== `127.0.0.1:${this.port}` || req.method !== 'POST' || req.url !== '/hook') return reply(404, { error: 'not_found' });
    const auth = req.headers.authorization ?? '';
    const handler = auth.startsWith('Bearer ') ? this.handlers.get(auth.slice(7)) : undefined;
    if (!handler) return reply(401, { error: 'unauthorized' });
    let body: { tool_name?: unknown; tool_input?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      return reply(400, { error: 'bad_request' });
    }
    if (typeof body.tool_name !== 'string') return reply(400, { error: 'bad_request' });
    try {
      const verdict = await handler({ toolName: body.tool_name, input: body.tool_input ?? {} });
      reply(200, verdict);
    } catch (e) {
      reply(200, { allow: false, reason: `MinkGo 审批异常：${String(e)}` });
    }
  }
}
