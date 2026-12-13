/**
 * 宿主模式（Phase 3 桌面壳设计 §5）：MINKGO_HOST=desktop 时，Daemon 由桌面壳作为子进程拉起，
 * 双方只通过子进程私有的 stdin / stdout 交换控制信息——员工进程拿不到这两条管道。
 *
 * - stdout：`MINKGO_READY {json}` / `MINKGO_LOGIN {json}`（成功含 loginUrl，限流时含 error）/ `MINKGO_FATAL {json}`，每条单独一行；
 * - stdin：逐行指令，只认 `login`、`shutdown`；其余忽略并记一行警告（不回显内容）；
 * - stdin 关闭（壳退出或崩溃）→ 优雅关闭，不留孤儿进程。
 */
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export const HOST_PROTOCOL = 1;
export type HostLineKind = 'READY' | 'LOGIN' | 'FATAL';

/** 只认 desktop；其他非空值视为配置错误，由调用方提示 */
export function hostModeOf(env: NodeJS.ProcessEnv): 'desktop' | null | 'invalid' {
  const v = env.MINKGO_HOST;
  if (v === undefined || v === '') return null;
  return v === 'desktop' ? 'desktop' : 'invalid';
}

export function hostLine(kind: HostLineKind, data: Record<string, unknown>): string {
  return `MINKGO_${kind} ${JSON.stringify(kind === 'READY' ? { v: HOST_PROTOCOL, ...data } : data)}`;
}

/** 每分钟最多签发的登录链接数：防止壳异常时无限索取，堆积未使用的 nonce */
export const LOGIN_PER_MINUTE = 10;

export interface HostControlOptions {
  readonly input: Readable;
  readonly write: (line: string) => void;
  readonly login: () => string;
  readonly shutdown: (reason: 'host' | 'stdin-eof') => void;
  readonly warn: (message: string) => void;
  readonly now?: () => number;
}

/** 挂上 stdin 控制通道；返回解除函数（测试用） */
export function attachHostControl(o: HostControlOptions): () => void {
  const now = o.now ?? Date.now;
  const issued: number[] = [];
  let done = false;
  const rl = createInterface({ input: o.input, crlfDelay: Infinity });
  rl.on('line', (raw) => {
    if (done) return;
    const cmd = raw.trim();
    if (cmd === 'login') {
      const t = now();
      while (issued.length && (issued[0] as number) <= t - 60_000) issued.shift();
      if (issued.length >= LOGIN_PER_MINUTE) {
        o.write(hostLine('LOGIN', { error: 'rate_limited', retryAfterMs: 60_000 - (t - (issued[0] as number)) }));
        return;
      }
      issued.push(t);
      o.write(hostLine('LOGIN', { loginUrl: o.login() }));
      return;
    }
    if (cmd === 'shutdown') {
      done = true;
      o.shutdown('host');
      return;
    }
    if (cmd) o.warn('[minkgo] 收到未知的宿主指令，已忽略');
  });
  rl.on('close', () => {
    if (done) return;
    done = true;
    o.shutdown('stdin-eof');
  });
  return () => {
    done = true;
    rl.close();
  };
}
