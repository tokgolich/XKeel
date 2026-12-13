/**
 * 安装包相关的 Daemon 增量契约（Phase 3c 独立安装包设计 §6）：
 * MINKGO_WEB_DIR、Hook 脚本按入口扩展名定位且缺失即不可用、迁移前备份、版本号。零 Token。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CLAUDE_HOOK_SCRIPT, ClaudeAdapter, hookScriptFor } from '../src/adapters/claude-adapter.ts';
import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { chiefEligible } from '../src/http/setup-app.ts';
import { DEFAULT_WEB_DIR, startDaemon, webDirFromEnv } from '../src/index.ts';
import { MINKGO_VERSION } from '../src/version.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'minkgo-pkg-'));
  roots.push(d);
  return d;
};
const LATEST = Math.max(...MIGRATIONS.map((m) => m.version));
const version = (file: string): number => {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
};

describe('MINKGO_WEB_DIR', () => {
  it('未设置或空白 → 仓库产物；设置 → 解析为绝对路径', () => {
    assert.equal(webDirFromEnv({}), DEFAULT_WEB_DIR);
    assert.equal(webDirFromEnv({ MINKGO_WEB_DIR: '  ' }), DEFAULT_WEB_DIR);
    assert.equal(webDirFromEnv({ MINKGO_WEB_DIR: '/Applications/MinkGo.app/Contents/Resources/web' }), '/Applications/MinkGo.app/Contents/Resources/web');
    assert.equal(webDirFromEnv({ MINKGO_WEB_DIR: 'rel/web' }), path.resolve('rel/web'));
  });
});

describe('Claude Hook 脚本定位', () => {
  it('与入口同目录、同扩展名：源码 .ts，打包后 .mjs', () => {
    assert.equal(hookScriptFor('file:///repo/packages/daemon/src/adapters/claude-adapter.ts'), '/repo/packages/daemon/src/adapters/claude-hook.ts');
    assert.equal(hookScriptFor('file:///Applications/MinkGo.app/Contents/Resources/daemon/main.mjs'), '/Applications/MinkGo.app/Contents/Resources/daemon/claude-hook.mjs');
    assert.ok(existsSync(CLAUDE_HOOK_SCRIPT), '源码运行时默认路径存在');
    assert.equal(new ClaudeAdapter({ hookTimeoutSec: 30 }).unusableReason(), null);
  });

  it('Hook 脚本缺失 → 适配器不可用、拒绝开轮次、不能当总控（绝不在没有 Hook 的情况下运行 claude）', async () => {
    const adapter = new ClaudeAdapter({ bin: '/nonexistent/claude', hookTimeoutSec: 30, hookScript: path.join(tmp(), 'claude-hook.mjs') });
    assert.match(adapter.unusableReason() ?? '', /审批 Hook 脚本缺失（claude-hook\.mjs）/);
    await assert.rejects(
      adapter.startTurn({ turnId: 't1', cwd: tmp(), env: {}, prompt: 'x', mode: 'employee', wallClockMs: 1000 }),
      /审批 Hook 脚本缺失/,
    );
    const probe = { installed: true, loggedIn: true, version: '1', capabilities: { mcp: true } } as never;
    assert.equal(chiefEligible({ key: 'claude', probe }), true);
    assert.equal(chiefEligible({ key: 'claude', probe, unusable: '缺件' }), false);
  });
});

describe('迁移前备份', () => {
  /** 建一个停在 v3 的真实库，带一行数据 */
  const oldDb = (): { dir: string; file: string } => {
    const dir = tmp();
    const file = path.join(dir, 'minkgo.db');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    migrate(db, MIGRATIONS.filter((m) => m.version <= 3));
    db.exec("CREATE TABLE keepme (v TEXT); INSERT INTO keepme VALUES ('老板的数据')");
    db.close();
    return { dir, file };
  };
  const at = (iso: string) => () => new Date(iso);

  it('有待执行的迁移 → 先备份（旧版本、0600、数据完整），再迁移', () => {
    const { dir, file } = oldDb();
    const db = new DatabaseSync(file);
    assert.equal(migrate(db, MIGRATIONS, { dir: path.join(dir, 'backups'), now: at('2026-12-03T15:05:01.123Z') }), LATEST);
    db.close();
    const backup = path.join(dir, 'backups', 'minkgo-v3-20261203T150501123Z.db');
    assert.ok(existsSync(backup));
    assert.equal(statSync(backup).mode & 0o777, 0o600);
    assert.equal(statSync(path.join(dir, 'backups')).mode & 0o777, 0o700);
    assert.equal(version(backup), 3, '备份是迁移前的样子');
    const b = new DatabaseSync(backup);
    assert.deepEqual({ ...(b.prepare('SELECT v FROM keepme').get() as object) }, { v: '老板的数据' });
    b.close();
    assert.equal(version(file), LATEST);
  });

  it('全新库、已是最新 → 不备份', () => {
    const dir = tmp();
    const bdir = path.join(dir, 'backups');
    const db = new DatabaseSync(path.join(dir, 'minkgo.db'));
    migrate(db, MIGRATIONS, { dir: bdir });
    migrate(db, MIGRATIONS, { dir: bdir });
    db.close();
    assert.equal(existsSync(bdir), false);
  });

  it('备份失败 → 中止迁移、数据不动', () => {
    const { dir, file } = oldDb();
    const blocker = path.join(dir, 'backups');
    writeFileSync(blocker, '这里是个文件，建不了目录');
    const db = new DatabaseSync(file);
    assert.throws(() => migrate(db, MIGRATIONS, { dir: blocker }), /迁移前备份失败，已中止升级（数据未改动）/);
    db.close();
    assert.equal(version(file), 3);
  });

  it('只保留最近 3 份（按时间，不按版本号字面排序），不碰别的文件', () => {
    const { dir, file } = oldDb();
    const bdir = path.join(dir, 'backups');
    mkdirSync(bdir);
    for (const n of ['minkgo-v10-20261101T000000000Z.db', 'minkgo-v2-20261201T000000000Z.db', 'minkgo-v9-20261202T000000000Z.db', 'minkgo-v1-20261001T000000000Z.db', '老板手动备份.db']) {
      writeFileSync(path.join(bdir, n), 'x');
    }
    const db = new DatabaseSync(file);
    migrate(db, MIGRATIONS, { dir: bdir, now: at('2026-12-03T00:00:00.000Z') });
    db.close();
    assert.deepEqual(readdirSync(bdir).sort(), ['minkgo-v2-20261201T000000000Z.db', 'minkgo-v3-20261203T000000000Z.db', 'minkgo-v9-20261202T000000000Z.db', '老板手动备份.db'].sort());
  });

  it('Store 打开旧库时自动备份到 <dataDir>/backups', async () => {
    const { dir } = oldDb();
    const d = await startDaemon({ dataDir: dir, port: 0, companyDir: path.join(tmp(), 'company'), watchConfig: false, adapters: new Map(), webDir: null });
    try {
      assert.equal(readdirSync(path.join(dir, 'backups')).filter((n) => n.startsWith('minkgo-v3-')).length, 1);
      // 版本号：/api/health 不需登录
      const health = (await (await fetch(`http://127.0.0.1:${d.port}/api/health`)).json()) as { version: string };
      assert.equal(health.version, MINKGO_VERSION);
    } finally {
      await d.close();
    }
  });
});

describe('版本号单一来源（Phase 3c E8）', () => {
  it('根 package.json = 各工作区 package.json = version.ts = Cargo.toml = tauri.conf.json', async () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const read = async (p: string) => (await import('node:fs/promises')).readFile(path.join(root, p), 'utf8');
    const want = (JSON.parse(await read('package.json')) as { version?: string }).version;
    assert.match(want ?? '', /^\d+\.\d+\.\d+$/, '根 package.json 必须有 version');
    const found: Record<string, string | undefined> = { 'version.ts': MINKGO_VERSION };
    for (const p of ['core', 'daemon', 'web']) found[`packages/${p}/package.json`] = (JSON.parse(await read(`packages/${p}/package.json`)) as { version: string }).version;
    found['tauri.conf.json'] = (JSON.parse(await read('packages/desktop/src-tauri/tauri.conf.json')) as { version: string }).version;
    found['Cargo.toml'] = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m.exec(await read('packages/desktop/src-tauri/Cargo.toml'))?.[1];
    for (const [where, v] of Object.entries(found)) assert.equal(v, want, `${where} 的版本号与根 package.json 不一致`);
  });
});
