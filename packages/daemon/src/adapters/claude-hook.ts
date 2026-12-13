/**
 * Claude Code PreToolUse Hook（由 ClaudeAdapter 写入轮次 settings，独立进程运行）。
 * 用法：node claude-hook.ts <桥 URL> <凭据文件>
 *
 * 把工具调用转交 Daemon 判定；任何异常一律拒绝（fail closed）。
 * 本文件只依赖 Node 内置模块，不能引用项目内其他代码。
 */
import { readFileSync } from 'node:fs';

function emit(allow: boolean, reason: string): void {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: allow ? 'allow' : 'deny', permissionDecisionReason: reason },
    }),
  );
}

async function main(): Promise<void> {
  const [url, tokenFile] = process.argv.slice(2);
  if (!url || !tokenFile) return emit(false, 'MinkGo Hook 参数缺失');
  const chunks: Buffer[] = [];
  for await (const c of process.stdin as AsyncIterable<Buffer>) chunks.push(c);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tool_name?: string; tool_input?: unknown };
  const token = readFileSync(tokenFile, 'utf8').trim();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ tool_name: input.tool_name, tool_input: input.tool_input }),
  });
  if (!res.ok) return emit(false, `MinkGo 审批桥返回 ${res.status}`);
  const verdict = (await res.json()) as { allow?: boolean; reason?: string };
  if (verdict.allow === true) return emit(true, 'MinkGo 已放行');
  emit(false, typeof verdict.reason === 'string' ? verdict.reason : 'MinkGo 拒绝');
}

main().catch((e: unknown) => emit(false, `MinkGo Hook 异常：${String(e)}`));
