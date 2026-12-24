/**
 * 用词（规格 20261223-bot-first-workspace AC-15）：用户能看到的字符串里不再出现旧词。
 * 用语法解析取字符串，注释不算；给模型看的提示词、工具说明和岗位模板不在本次范围，逐个列明。
 */
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseSync } from 'vite';

import { adapterLabel, CLI_ADAPTER_OPTIONS } from '../src/lib/adapters.ts';

const PACKAGES = fileURLToPath(new URL('../..', import.meta.url));
const OLD = /公司|员工|总控|主管|老板|招募|招聘|创始人/;
/** 工具不按地区分类，也不再提供 IDE / 桌面端接入入口（McpBridgeModal 已无入口，保留待恢复） */
const RETIRED = /国产|国际|IDE \/ 桌面端|桌面客户端/;

/** 整个文件都是给模型看的 */
const MODEL_FILES = new Set([
  'daemon/src/runtime/prompts.ts',
  'daemon/src/config/templates.ts',
  'daemon/src/config/persona-presets.ts',
  'daemon/src/mcp/company-mcp.ts',
  'daemon/src/mcp/manager-mcp.ts',
  'daemon/src/mcp/employee-chat-mcp.ts',
  'daemon/src/mcp/external-client-mcp.ts',
  'daemon/src/company/questions.ts',
]);
/** 混在其他代码里的提示词片段：每处写明旧词字符串的数量，多一处就失败 */
const MODEL_FRAGMENTS: Readonly<Record<string, number>> = {
  'daemon/src/company/bot-chat.ts': 17,
  'daemon/src/company/profile.ts': 3,
  'daemon/src/company/proposals.ts': 1,
  'daemon/src/runtime/orchestrator.ts': 22,
  'daemon/src/runtime/readonly-shell.ts': 1,
};

function strings(file: string, re = OLD): Array<{ line: number; text: string }> {
  const code = readFileSync(file, 'utf8');
  const out: Array<{ line: number; text: string }> = [];
  const walk = (n: any): void => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    const text = n.type === 'TemplateElement' ? n.value.raw : (n.type === 'Literal' || n.type === 'JSXText') && typeof n.value === 'string' ? n.value : null;
    if (text !== null && re.test(text)) out.push({ line: code.slice(0, n.start).split('\n').length, text: text.trim() });
    for (const k of Object.keys(n)) if (k !== 'type') walk(n[k]);
  };
  const parsed = parseSync(file, code, { lang: file.endsWith('x') ? 'tsx' : 'ts' });
  assert.deepEqual(parsed.errors, [], file);
  walk(parsed.program);
  return out;
}
const scan = (glob: string, re = OLD) =>
  globSync(glob, { cwd: PACKAGES }).map((f) => ({ file: f.split(path.sep).join('/'), found: strings(path.join(PACKAGES, f), re) }));

describe('界面用词', () => {
  it('网页里没有旧词', () => {
    const files = scan('web/src/**/*.{ts,tsx}');
    assert.ok(files.length > 50);
    assert.deepEqual(files.flatMap((f) => f.found.map((x) => `${f.file}:${x.line} ${x.text}`)), []);
  });

  it('网页只提供三款工具，不按地区分类，没有 IDE 接入入口', () => {
    assert.deepEqual(CLI_ADAPTER_OPTIONS.map((o) => o.id), ['claude', 'codex', 'agy']);
    assert.equal(adapterLabel('qwen'), '通义 Qwen Code', '老数据仍显示原来的名称');
    const files = scan('web/src/**/*.{ts,tsx}', RETIRED).filter((f) => !f.file.endsWith('/McpBridgeModal.tsx'));
    assert.deepEqual(files.flatMap((f) => f.found.map((x) => `${f.file}:${x.line} ${x.text}`)), []);
  });

  it('Daemon 与命令行返回给用户的文字没有旧词；提示词片段数量不增加', () => {
    const files = scan('daemon/src/**/*.ts').filter((f) => !MODEL_FILES.has(f.file) && f.found.length);
    assert.deepEqual(Object.fromEntries(files.map((f) => [f.file, f.found.length])), MODEL_FRAGMENTS, JSON.stringify(files, null, 1));
  });

  it('桌面壳的字符串没有旧词', () => {
    for (const f of globSync('desktop/{src-tauri,win-sandbox}/src/**/*.rs', { cwd: PACKAGES })) {
      const lines = readFileSync(path.join(PACKAGES, f), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l) && OLD.test(l.replace(/\/\/.*$/, '')) && l.includes('"'));
      assert.deepEqual(lines, [], f);
    }
  });
});
