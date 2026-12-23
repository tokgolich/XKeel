/**
 * 鉴权（RFC §6.2-1，零信任同用户模型）：
 * - 老板会话：Daemon 启动时生成一次性登录链接（只打印到终端），浏览器访问后换取 HttpOnly 会话 Cookie；
 *   登录 nonce 与会话全部只存在内存中，永不落盘。高危写操作只认这种会话。
 * - 只读密钥（daemon key）：写入 `<dataDir>/daemon.token`（0600），只能用于只读查询；
 *   同用户员工即便读到它也无法批准任何东西。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const SESSION_COOKIE = 'xkeel_sid';

const LOGIN_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 12 * 60 * 60_000;

function random(): string {
  return randomBytes(32).toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * 鉴权级别（RFC §6.2-1 + M1 AC-12）：
 * - none：未鉴权
 * - read：daemon.token Bearer 只读查询
 * - cli：仅限本机 0600 Unix Socket（cli.sock）通道，仅允许只读查询与普通沙箱派活，绝不拥有高危审批/解冻/无沙箱授权权限
 * - boss：仅限浏览器内存 HttpOnly Cookie 会话，唯一允许高危审批、Plan Gate 批准、最终合并、无沙箱授权与计划解冻
 */
export type AuthLevel = 'none' | 'read' | 'cli' | 'boss';

export class Sessions {
  private readonly loginNonces = new Map<string, number>();
  private readonly sessions = new Map<string, number>();
  private readonly readKey: string;
  private externalMcpToken: string;
  private readonly now: () => number;

  constructor(options: { readKey?: string; now?: () => number } = {}) {
    this.readKey = options.readKey ?? random();
    this.externalMcpToken = random();
    this.now = options.now ?? Date.now;
  }

  /** 外部桌面客户端（WorkBuddy / Cursor / Trae / 码道 IDE 等）接入 `/mcp/client` 的纯内存凭据，永不落盘 */
  getExternalMcpToken(): string {
    return this.externalMcpToken;
  }

  /** 轮换外部 MCP 凭据，旧凭据立即失效 */
  rotateExternalMcpToken(): string {
    this.externalMcpToken = random();
    return this.externalMcpToken;
  }

  /** 常量时间校验外部 MCP Bearer 凭据 */
  verifyExternalMcpToken(token: string | null | undefined): boolean {
    return Boolean(token) && safeEqual(token!, this.externalMcpToken);
  }

  /** 把只读密钥写到数据目录（0600）；返回文件路径 */
  writeReadKeyFile(dataDir: string): string {
    const file = path.join(dataDir, 'daemon.token');
    writeFileSync(file, `${this.readKey}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    return file;
  }

  /** 生成一次性登录 nonce（10 分钟有效，用后即废） */
  issueLoginNonce(): string {
    for (const [old, expires] of this.loginNonces) if (expires < this.now()) this.loginNonces.delete(old);
    const nonce = random();
    this.loginNonces.set(nonce, this.now() + LOGIN_TTL_MS);
    return nonce;
  }

  /** 消费登录 nonce，成功返回新会话 id */
  consumeLoginNonce(nonce: string): string | null {
    const expires = this.loginNonces.get(nonce);
    this.loginNonces.delete(nonce);
    if (expires === undefined || expires < this.now()) return null;
    const sid = random();
    this.sessions.set(sid, this.now() + SESSION_TTL_MS);
    return sid;
  }

  revokeSession(sid: string): void {
    this.sessions.delete(sid);
  }

  /** 判定请求的鉴权级别：有效会话 Cookie → boss；只读密钥 Bearer → read；否则 none */
  levelOf(cookieSid: string | undefined, bearer: string | undefined): AuthLevel {
    if (cookieSid) {
      const expires = this.sessions.get(cookieSid);
      if (expires !== undefined && expires >= this.now()) return 'boss';
      if (expires !== undefined) this.sessions.delete(cookieSid);
    }
    if (bearer && safeEqual(bearer, this.readKey)) return 'read';
    return 'none';
  }
}
