/**
 * 同源 API 客户端：Cookie 由浏览器自动携带；写请求浏览器会带同源 Origin（Daemon 据此防 CSRF）。
 * 错误一律抛出带服务端 message 的 ApiError，不吞异常。
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** 合并没有进行时的原因代码与相关文件 */
  readonly block: { readonly code: string; readonly files: readonly string[] } | null;
  constructor(status: number, code: string, message: string, block: ApiError['block'] = null) {
    super(message);
    this.block = block;
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const MESSAGES: Record<string, string> = {
  unauthenticated: '未登录：请用 Daemon 终端里的登录链接打开控制台',
  boss_session_required: '只读访问：需要登录后的浏览器才能操作',
  forbidden_origin: '请求来源不被信任',
  conflict: '状态已变化，请刷新后重试',
  setup_required: '还没有可用的工作区，请先选择一个目录',
};

async function parse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const b = (body ?? {}) as { error?: string; message?: string; code?: string; files?: string[]; issues?: Array<{ path?: unknown[]; message?: string }> };
    const code = b.error ?? `http_${res.status}`;
    const detail = b.message ?? (b.issues?.length ? b.issues.map((i) => `${(i.path ?? []).join('.')} ${i.message ?? ''}`.trim()).join('；') : undefined);
    throw new ApiError(res.status, code, detail ?? MESSAGES[code] ?? `请求失败（HTTP ${res.status}）`, code === 'merge_blocked' ? { code: b.code ?? '', files: b.files ?? [] } : null);
  }
  return body as T;
}

export async function apiGet<T>(path: string): Promise<T> {
  return parse<T>(await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' } }));
}

export async function apiPost<T>(path: string, body: unknown): Promise<T> {
  return parse<T>(
    await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }),
  );
}

export async function apiPatch<T>(path: string, body: unknown): Promise<T> {
  return parse<T>(
    await fetch(path, { method: 'PATCH', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }),
  );
}

export async function apiPut<T>(path: string, body: unknown): Promise<T> {
  return parse<T>(
    await fetch(path, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }),
  );
}

export async function apiDelete<T>(path: string): Promise<T> {
  return parse<T>(await fetch(path, { method: 'DELETE', credentials: 'same-origin', headers: { accept: 'application/json' } }));
}
