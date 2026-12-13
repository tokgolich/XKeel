/**
 * 最小 Node http ↔ Web Fetch 适配层（替代 @hono/node-server，避免引入低 Star 依赖）。
 * 支持流式响应体（SSE），客户端断开时中止请求的 AbortSignal。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

export type FetchHandler = (req: Request) => Response | Promise<Response>;

/** 请求体上限：防止超大请求拖垮 Daemon */
const MAX_BODY_BYTES = 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('payload_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function toRequest(req: IncomingMessage, body: Buffer | null, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else if (v !== undefined) headers.set(k, v);
  }
  // URL 的 host 部分只用于路由，不参与安全判断（Host 校验读取的是原始 Host 头）
  const url = new URL(req.url ?? '/', 'http://daemon.local');
  return new Request(url, { method: req.method ?? 'GET', headers, body: body && body.length ? new Uint8Array(body) : null, signal });
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    if (key === 'set-cookie') return;
    headers[key] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
  res.on('close', () => stream.destroy());
  await new Promise<void>((resolve) => {
    stream.on('error', () => resolve());
    stream.pipe(res).on('finish', resolve).on('close', resolve);
  });
}

export function serve(handler: FetchHandler, options: { host: string; port: number }): Promise<Server> {
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const body = await readBody(req);
      const response = await handler(toRequest(req, body, controller.signal));
      await writeResponse(res, response);
    } catch (err) {
      const tooLarge = err instanceof Error && err.message === 'payload_too_large';
      if (!res.headersSent) res.writeHead(tooLarge ? 413 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: tooLarge ? 'payload_too_large' : 'internal_error' }));
      if (!tooLarge) console.error('[minkgo] HTTP 适配层异常：', err);
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve(server));
  });
}
