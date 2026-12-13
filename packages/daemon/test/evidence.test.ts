/**
 * Daemon 疑点核对（公司模型修订 §7.2）的边界：任务合并后 Worktree 已清理，不能把所有文件依据误报为“不存在”。
 * （2026-12-02 真实 Claude + 浏览器验收发现的误报）
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { evidenceSuspicions } from '../src/company/evidence.ts';

const root = mkdtempSync(path.join(tmpdir(), 'minkgo-evidence-'));
after(() => rmSync(root, { recursive: true, force: true }));
const result = (source: string) => ({ status: 'completed', summary: 's', changed_files: [], verification_notes: '', open_questions: [], evidence: [{ claim: 'c', source }] });

describe('疑点核对', () => {
  it('Worktree 还在：文件不存在要报疑点，存在的不报', () => {
    writeFileSync(path.join(root, 'hello.mjs'), 'x\n');
    assert.deepEqual(evidenceSuspicions({ result: result('hello.mjs:1'), worktreePath: root, verify: null }), []);
    assert.match(evidenceSuspicions({ result: result('missing.mjs:1'), worktreePath: root, verify: null }).join(), /不存在/);
  });

  it('Worktree 已清理（任务合并后）：不再核对文件是否存在，但越界引用照报', () => {
    const gone = path.join(root, 'cleaned');
    assert.deepEqual(evidenceSuspicions({ result: result('hello.mjs:1'), worktreePath: gone, verify: null }), []);
    assert.match(evidenceSuspicions({ result: result('../../etc/passwd'), worktreePath: gone, verify: null }).join(), /之外/);
  });
});
