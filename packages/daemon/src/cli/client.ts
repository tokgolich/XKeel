/**
 * 本地 IPC HTTP 客户端（供 xkeel CLI 与测试使用，跨平台支持 Unix 0600 `cli.sock` 与 Windows Named Pipe）。
 * 全程仅通过本机 IPC 端点通信，不走 TCP、不附带任何浏览器 Origin 或 Cookie。
 */
import http from 'node:http';

import { isWindowsNamedPipePath } from '../http/cli-socket.ts';

export interface UnixHttpResponse<T = unknown> {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly bodyText: string;
  readonly json: T;
}

export class CliHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body: unknown) {
    super(message);
    this.name = 'CliHttpError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export interface UnixRequestOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
}

/** 经 Unix Socket 或 Windows Named Pipe 发起 HTTP/1.1 请求并返回原始响应与解析后的 JSON */
export function requestUnixSocket<T = unknown>(
  socketPath: string,
  reqPath: string,
  opts: UnixRequestOptions = {},
): Promise<UnixHttpResponse<T>> {
  if (!socketPath || !socketPath.trim()) {
    return Promise.reject(new Error('本地 CLI IPC 路径不能为空'));
  }
  const normalizedReqPath = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;
  const isNamedPipe = isWindowsNamedPipePath(socketPath);
  const method = (opts.method ?? (opts.body !== undefined ? 'POST' : 'GET')).toUpperCase();
  const payload = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), 'utf8') : null;
  const headers: Record<string, string> = {
    host: 'xkeel.sock',
    accept: 'application/json',
    connection: 'close',
    ...opts.headers,
  };
  if (payload) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    headers['content-length'] = String(payload.length);
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: normalizedReqPath,
        method,
        headers,
        // 禁用连接池复用，避免 Windows Named Pipe 空闲 keep-alive 句柄阻止退出或触发 ECONNRESET
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = null;
          try {
            parsed = bodyText ? JSON.parse(bodyText) : null;
          } catch {
            parsed = bodyText;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText,
            json: parsed as T,
          });
        });
      },
    );
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const channelLabel = isNamedPipe ? 'CLI Named Pipe' : 'cli.sock';
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求 ${channelLabel} 超时（${timeoutMs}ms）：${method} ${normalizedReqPath}`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 跨平台别名：经本地 IPC（Unix Socket / Windows Named Pipe）发起 HTTP 请求 */
export const requestCliIpc = requestUnixSocket;

export class CliSocketClient {
  readonly socketPath: string;
  readonly isNamedPipe: boolean;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
    this.isNamedPipe = isWindowsNamedPipePath(socketPath);
  }

  async get<T = any>(reqPath: string, timeoutMs?: number): Promise<T> {
    const res = await requestUnixSocket<T>(this.socketPath, reqPath, { method: 'GET', ...(timeoutMs ? { timeoutMs } : {}) });
    if (res.status < 200 || res.status >= 300) {
      throw toCliHttpError(res);
    }
    return res.json;
  }

  async post<T = any>(reqPath: string, body: unknown, timeoutMs?: number): Promise<T> {
    const res = await requestUnixSocket<T>(this.socketPath, reqPath, { method: 'POST', body, ...(timeoutMs ? { timeoutMs } : {}) });
    if (res.status < 200 || res.status >= 300) {
      throw toCliHttpError(res);
    }
    return res.json;
  }
}

function toCliHttpError(res: UnixHttpResponse<unknown>): CliHttpError {
  const obj = res.json && typeof res.json === 'object' ? (res.json as Record<string, unknown>) : null;
  const code = typeof obj?.error === 'string' ? obj.error : `http_${res.status}`;
  const message =
    typeof obj?.message === 'string'
      ? obj.message
      : typeof res.bodyText === 'string' && res.bodyText.trim()
        ? res.bodyText.trim()
        : `Daemon 返回 HTTP ${res.status}`;
  return new CliHttpError(res.status, code, message, res.json);
}
