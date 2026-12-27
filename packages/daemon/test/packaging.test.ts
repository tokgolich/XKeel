/**
 * 安装包相关的 Daemon 增量契约（Phase 3c 独立安装包设计 §6）：
 * XKEEL_WEB_DIR、Hook 脚本按入口扩展名定位且缺失即不可用、迁移前备份、版本号。零 Token。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CLAUDE_HOOK_SCRIPT, ClaudeAdapter, hookScriptFor } from '../src/adapters/claude-adapter.ts';
import { MIGRATIONS, migrate } from '../src/db/migrations.ts';
import { chatEligible } from '../src/adapters/tool-catalog.ts';
import { DEFAULT_WEB_DIR, startDaemon, webDirFromEnv } from '../src/index.ts';
import { XKEEL_VERSION } from '../src/version.ts';
import {
  buildConsoleEnv,
  checkWhitelist,
  expectedTopLevelEntries,
  findDisallowedBundleEntries,
  normalizeRelPath,
  parseWinSandboxPowerStatus,
  verifyWinSandboxVersion,
} from '../../desktop/scripts/bundle-check.ts';
import {
  findCargo,
  parseCliArgs,
  resolvePlatformBuildSpec,
  targetReleaseDir,
  verifyDebPackageListing,
} from '../../desktop/scripts/cargo.ts';
import {
  buildRustLicenseNotices,
  detectHostTarget,
  extractNodeModulePkgDir,
  NODE_DIST,
  NODE_DIST_BY_TARGET,
  NODE_VERSION,
  parseTargetArg,
  resolveNodeDist,
  resolveTarget,
  resolveWinSandboxBin,
} from '../../desktop/scripts/prepare-bundle.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'xkeel-pkg-'));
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

describe('XKEEL_WEB_DIR', () => {
  it('未设置或空白 → 仓库产物；设置 → 解析为绝对路径', () => {
    assert.equal(webDirFromEnv({}), DEFAULT_WEB_DIR);
    assert.equal(webDirFromEnv({ XKEEL_WEB_DIR: '  ' }), DEFAULT_WEB_DIR);
    const absWeb = path.resolve('/Applications/XKeel.app/Contents/Resources/web');
    assert.equal(webDirFromEnv({ XKEEL_WEB_DIR: absWeb }), absWeb);
    assert.equal(webDirFromEnv({ XKEEL_WEB_DIR: 'rel/web' }), path.resolve('rel/web'));
  });
});

describe('Claude Hook 脚本定位', () => {
  it('与入口同目录、同扩展名：源码 .ts，打包后 .mjs', () => {
    const srcEntry = path.resolve('/repo/packages/daemon/src/adapters/claude-adapter.ts');
    const srcHook = path.resolve('/repo/packages/daemon/src/adapters/claude-hook.ts');
    const bundleEntry = path.resolve('/Applications/XKeel.app/Contents/Resources/daemon/main.mjs');
    const bundleHook = path.resolve('/Applications/XKeel.app/Contents/Resources/daemon/claude-hook.mjs');
    assert.equal(hookScriptFor(pathToFileURL(srcEntry).href), srcHook);
    assert.equal(hookScriptFor(pathToFileURL(bundleEntry).href), bundleHook);
    assert.ok(existsSync(CLAUDE_HOOK_SCRIPT), '源码运行时默认路径存在');
    assert.equal(new ClaudeAdapter({ hookTimeoutSec: 30 }).unusableReason(), null);
  });

  it('Hook 脚本缺失 → 适配器不可用、拒绝开轮次、不能当 Bot 的工具（绝不在没有 Hook 的情况下运行 claude）', async () => {
    const adapter = new ClaudeAdapter({ bin: '/nonexistent/claude', hookTimeoutSec: 30, hookScript: path.join(tmp(), 'claude-hook.mjs') });
    assert.match(adapter.unusableReason() ?? '', /审批 Hook 脚本缺失（claude-hook\.mjs）/);
    await assert.rejects(
      adapter.startTurn({ turnId: 't1', cwd: tmp(), env: {}, prompt: 'x', mode: 'employee', wallClockMs: 1000 }),
      /审批 Hook 脚本缺失/,
    );
    const probe = { installed: true, loggedIn: true, version: '1', capabilities: { mcp: true } } as never;
    assert.equal(chatEligible({ key: 'claude', probe }), true);
    assert.equal(chatEligible({ key: 'claude', probe, unusable: '缺件' }), false);
  });
});

describe('迁移前备份', () => {
  /** 建一个停在 v3 的真实库，带一行数据 */
  const oldDb = (): { dir: string; file: string } => {
    const dir = tmp();
    const file = path.join(dir, 'xkeel.db');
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
    const backup = path.join(dir, 'backups', 'xkeel-v3-20261203T150501123Z.db');
    assert.ok(existsSync(backup));
    if (process.platform !== 'win32') {
      assert.equal(statSync(backup).mode & 0o777, 0o600);
      assert.equal(statSync(path.join(dir, 'backups')).mode & 0o777, 0o700);
    }
    assert.equal(version(backup), 3, '备份是迁移前的样子');
    const b = new DatabaseSync(backup);
    assert.deepEqual({ ...(b.prepare('SELECT v FROM keepme').get() as object) }, { v: '老板的数据' });
    b.close();
    assert.equal(version(file), LATEST);
  });

  it('全新库、已是最新 → 不备份', () => {
    const dir = tmp();
    const bdir = path.join(dir, 'backups');
    const db = new DatabaseSync(path.join(dir, 'xkeel.db'));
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
    for (const n of ['xkeel-v10-20261101T000000000Z.db', 'xkeel-v2-20261201T000000000Z.db', 'xkeel-v9-20261202T000000000Z.db', 'xkeel-v1-20261001T000000000Z.db', '老板手动备份.db']) {
      writeFileSync(path.join(bdir, n), 'x');
    }
    const db = new DatabaseSync(file);
    migrate(db, MIGRATIONS, { dir: bdir, now: at('2026-12-03T00:00:00.000Z') });
    db.close();
    assert.deepEqual(readdirSync(bdir).sort(), ['xkeel-v2-20261201T000000000Z.db', 'xkeel-v3-20261203T000000000Z.db', 'xkeel-v9-20261202T000000000Z.db', '老板手动备份.db'].sort());
  });

  it('Store 打开旧库时自动备份到 <dataDir>/backups', async () => {
    const { dir } = oldDb();
    const d = await startDaemon({ dataDir: dir, port: 0, companyDir: path.join(tmp(), 'company'), watchConfig: false, adapters: new Map(), webDir: null });
    try {
      assert.equal(readdirSync(path.join(dir, 'backups')).filter((n) => n.startsWith('xkeel-v3-')).length, 1);
      // 版本号：/api/health 不需登录
      const health = (await (await fetch(`http://127.0.0.1:${d.port}/api/health`)).json()) as { version: string };
      assert.equal(health.version, XKEEL_VERSION);
    } finally {
      await d.close();
    }
  });
});

describe('版本号单一来源与 Windows 图标资产（Phase 3c E8 / T029）', () => {
  it('根 package.json = 7 处版本号（3 个子包 package.json + version.ts + tauri.conf.json + 2 个 Cargo.toml）', async () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const read = async (p: string) => (await import('node:fs/promises')).readFile(path.join(root, p), 'utf8');
    const want = (JSON.parse(await read('package.json')) as { version?: string }).version;
    assert.match(want ?? '', /^\d+\.\d+\.\d+$/, '根 package.json 必须有 version');
    const found: Record<string, string | undefined> = { 'version.ts': XKEEL_VERSION };
    for (const p of ['core', 'daemon', 'web']) found[`packages/${p}/package.json`] = (JSON.parse(await read(`packages/${p}/package.json`)) as { version: string }).version;
    found['tauri.conf.json'] = (JSON.parse(await read('packages/desktop/src-tauri/tauri.conf.json')) as { version: string }).version;
    found['src-tauri/Cargo.toml'] = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m.exec(await read('packages/desktop/src-tauri/Cargo.toml'))?.[1];
    found['win-sandbox/Cargo.toml'] = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m.exec(await read('packages/desktop/win-sandbox/Cargo.toml'))?.[1];
    assert.equal(Object.keys(found).length, 7, '版本号一致性校验必须覆盖全部 7 处');
    for (const [where, v] of Object.entries(found)) assert.equal(v, want, `${where} 的版本号与根 package.json 不一致`);
  });

  it('Windows icon.ico 存在、魔数 00 00 01 00 与 6 档分辨率帧合法，且 tauri.conf.json 已登记 icons/icon.ico', async () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const fsPromises = await import('node:fs/promises');
    const tauriConf = JSON.parse(await fsPromises.readFile(path.join(root, 'packages/desktop/src-tauri/tauri.conf.json'), 'utf8')) as {
      bundle?: { icon?: string[] };
    };
    assert.ok(tauriConf.bundle?.icon?.includes('icons/icon.ico'), 'tauri.conf.json 的 bundle.icon 必须包含 icons/icon.ico');

    const icoPath = path.join(root, 'packages/desktop/src-tauri/icons/icon.ico');
    assert.ok(existsSync(icoPath), 'packages/desktop/src-tauri/icons/icon.ico 必须存在');
    const buf = await fsPromises.readFile(icoPath);
    assert.ok(buf.length >= 22, 'icon.ico 文件过小');
    assert.equal(buf.readUInt16LE(0), 0, 'ICO reserved 必须为 0');
    assert.equal(buf.readUInt16LE(2), 1, 'ICO type 必须为 1（魔数 00 00 01 00）');
    const count = buf.readUInt16LE(4);
    assert.ok(count >= 6, `icon.ico 至少应包含 6 个分辨率帧，实际：${count}`);

    const dims: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const entryOffset = 6 + i * 16;
      const w = buf[entryOffset] === 0 ? 256 : (buf[entryOffset] ?? 0);
      const h = buf[entryOffset + 1] === 0 ? 256 : (buf[entryOffset + 1] ?? 0);
      const bytesInRes = buf.readUInt32LE(entryOffset + 8);
      const imageOffset = buf.readUInt32LE(entryOffset + 12);
      assert.equal(w, h, `icon.ico 第 ${i} 帧宽高应一致：${w}x${h}`);
      assert.ok(bytesInRes > 0 && imageOffset + bytesInRes <= buf.length, `icon.ico 第 ${i} 帧偏移或长度越界`);
      const magic = buf.subarray(imageOffset, imageOffset + 8);
      const isPng = magic.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const isBmpDib = buf.readUInt32LE(imageOffset) === 40;
      assert.ok(isPng || isBmpDib, `icon.ico 第 ${i} 帧既不是合法 PNG 也不是合法 BMP DIB`);
      if (isBmpDib) {
        const biWidth = buf.readInt32LE(imageOffset + 4);
        const biHeight = buf.readInt32LE(imageOffset + 8);
        const biPlanes = buf.readUInt16LE(imageOffset + 12);
        const biBitCount = buf.readUInt16LE(imageOffset + 14);
        const biCompression = buf.readUInt32LE(imageOffset + 16);
        const biSizeImage = buf.readUInt32LE(imageOffset + 20);
        const expectedBytesInRes = 40 + w * w * 4 + Math.ceil(w / 32) * 4 * w;
        assert.equal(biWidth, w, `icon.ico ${w}x${w} BMP biWidth 异常`);
        assert.equal(biHeight, w * 2, `icon.ico ${w}x${w} BMP biHeight 应为 2*H`);
        assert.equal(biPlanes, 1, `icon.ico ${w}x${w} BMP biPlanes 应为 1`);
        assert.equal(biBitCount, 32, `icon.ico ${w}x${w} BMP biBitCount 应为 32`);
        assert.equal(biCompression, 0, `icon.ico ${w}x${w} BMP biCompression 应为 0 (BI_RGB)`);
        assert.ok(biSizeImage === 0 || biSizeImage === expectedBytesInRes - 40, `icon.ico ${w}x${w} BMP biSizeImage 异常：${biSizeImage}`);
        assert.equal(bytesInRes, expectedBytesInRes, `icon.ico ${w}x${w} BMP-DIB 字节长度必须严格等于 Windows ICO 规范值`);
      } else {
        assert.equal(w, 256, `仅 256x256 帧预期为 PNG 载荷，实际：${w}x${w}`);
      }
      dims.push(w);
    }
    for (const requiredDim of [16, 32, 48, 64, 128, 256]) {
      assert.ok(dims.includes(requiredDim), `icon.ico 缺少 ${requiredDim}x${requiredDim} 分辨率帧（实际：${dims.join(', ')}）`);
    }
  });
});

describe('跨平台打包脚手架与官方 Node v26.13.0 哈希表（AC-7）', () => {
  it('NODE_DIST_BY_TARGET 覆盖全部 5 目标且 SHA256 与官方表完全一致', () => {
    const expected: Record<string, { sha256: string; archiveExt: string; nodeBin: string }> = {
      'darwin-arm64': {
        sha256: '6f5b3187d9df9fc007e881167905bc7d69ad26450ddc377c83d63256a2495b6e',
        archiveExt: 'tar.xz',
        nodeBin: 'node',
      },
      'darwin-x64': {
        sha256: '8bd636bc981a92e1ab930c02340eece2076eb1aaf94d14e421cdeeddc1292298',
        archiveExt: 'tar.xz',
        nodeBin: 'node',
      },
      'linux-x64': {
        sha256: 'd28a96af6c38596f6d9d97c0ee531c13d238d757742387d1928de822d959e997',
        archiveExt: 'tar.xz',
        nodeBin: 'node',
      },
      'linux-arm64': {
        sha256: '406fe3fbde1c054adff8b297c16fdb5af6659db327c1ac8acd46b56ef1af9a92',
        archiveExt: 'tar.xz',
        nodeBin: 'node',
      },
      'win-x64': {
        sha256: 'dcc60d59a0746999f99064a01c020445d54d84228c691cdbf25b49ac3b59150a',
        archiveExt: 'zip',
        nodeBin: 'node.exe',
      },
    };
    assert.deepEqual(Object.keys(NODE_DIST_BY_TARGET).sort(), Object.keys(expected).sort());
    assert.equal(NODE_VERSION, '26.13.0');
    assert.equal(NODE_DIST.target, 'darwin-arm64');
    assert.equal(NODE_DIST.sha256, expected['darwin-arm64']?.sha256);

    for (const [target, want] of Object.entries(expected)) {
      const dist = resolveNodeDist(target);
      assert.equal(dist.version, '26.13.0');
      assert.equal(dist.target, target);
      assert.equal(dist.sha256, want.sha256);
      assert.equal(dist.archiveExt, want.archiveExt);
      assert.equal(dist.nodeBin, want.nodeBin);
      assert.match(dist.sha256, /^[0-9a-f]{64}$/);
    }
  });

  it('目标推导与参数解析支持 5 平台、Rust triple 及异常拦截', () => {
    assert.equal(detectHostTarget('darwin', 'arm64'), 'darwin-arm64');
    assert.equal(detectHostTarget('darwin', 'x64'), 'darwin-x64');
    assert.equal(detectHostTarget('linux', 'x64'), 'linux-x64');
    assert.equal(detectHostTarget('linux', 'arm64'), 'linux-arm64');
    assert.equal(detectHostTarget('win32', 'x64'), 'win-x64');
    assert.throws(() => detectHostTarget('win32', 'arm64'), /不支持的宿主机平台与架构/);
    assert.throws(() => detectHostTarget('freebsd', 'x64'), /不支持的宿主机平台与架构/);

    assert.equal(resolveTarget('x86_64-apple-darwin'), 'darwin-x64');
    assert.equal(resolveTarget('aarch64-apple-darwin'), 'darwin-arm64');
    assert.equal(resolveTarget('x86_64-unknown-linux-gnu'), 'linux-x64');
    assert.equal(resolveTarget('aarch64-unknown-linux-gnu'), 'linux-arm64');
    assert.equal(resolveTarget('x86_64-pc-windows-msvc'), 'win-x64');
    assert.equal(resolveTarget(undefined, 'linux', 'x64'), 'linux-x64');
    assert.throws(() => resolveTarget('solaris-sparc'), /不支持的打包目标/);

    assert.equal(parseTargetArg([]), undefined);
    assert.equal(parseTargetArg(['--target', 'darwin-x64']), 'darwin-x64');
    assert.equal(parseTargetArg(['--target=win-x64']), 'win-x64');
    assert.throws(() => parseTargetArg(['--target']), /缺少目标值/);
    assert.throws(() => parseTargetArg(['--unknown']), /不支持的参数/);
  });

  it('跨平台许可证扫描正则兼容 POSIX 与 Windows 反斜杠及 scoped 包', () => {
    assert.equal(extractNodeModulePkgDir('/repo/node_modules/hono/dist/index.js'), '/repo/node_modules/hono');
    assert.equal(
      extractNodeModulePkgDir('/repo/node_modules/@hono/node-server/dist/index.mjs'),
      '/repo/node_modules/@hono/node-server',
    );
    assert.equal(
      extractNodeModulePkgDir('C:\\work\\XKeel\\node_modules\\zod\\lib\\index.js'),
      'C:\\work\\XKeel\\node_modules\\zod',
    );
    assert.equal(
      extractNodeModulePkgDir('C:\\work\\XKeel\\node_modules\\@scope\\pkg\\dist\\index.mjs'),
      'C:\\work\\XKeel\\node_modules\\@scope\\pkg',
    );
    assert.equal(
      extractNodeModulePkgDir('C:\\repo\\node_modules\\a\\node_modules\\@s\\b\\index.js'),
      'C:\\repo\\node_modules\\a\\node_modules\\@s\\b',
    );
    assert.equal(extractNodeModulePkgDir('/repo/packages/daemon/src/main.ts'), null);
    assert.equal(extractNodeModulePkgDir('C:\\repo\\packages\\daemon\\src\\main.ts'), null);
  });

  it('resolveWinSandboxBin 按环境变量优先、自动探测 release 目录并对缺失显式路径报错', () => {
    const fakeDesktop = tmp();
    assert.equal(resolveWinSandboxBin({}, fakeDesktop), null);
    assert.throws(
      () => resolveWinSandboxBin({ XKEEL_WIN_SANDBOX_BIN: path.join(fakeDesktop, 'missing.exe') }, fakeDesktop),
      /XKEEL_WIN_SANDBOX_BIN 指向的文件不存在/,
    );

    const releaseDir = path.join(fakeDesktop, 'win-sandbox', 'target', 'release');
    mkdirSync(releaseDir, { recursive: true });
    const helperBin = path.join(releaseDir, 'xkeel-win-sandbox.exe');
    writeFileSync(helperBin, 'stub');
    assert.equal(resolveWinSandboxBin({}, fakeDesktop), helperBin);

    const explicitBin = path.join(fakeDesktop, 'custom-helper.exe');
    writeFileSync(explicitBin, 'custom');
    assert.equal(resolveWinSandboxBin({ XKEEL_WIN_SANDBOX_BIN: explicitBin }, fakeDesktop), explicitBin);
  });

  it('bundle-check 跨平台路径归一化、白名单与控制台环境不硬编码 /usr/bin:/bin', () => {
    assert.equal(normalizeRelPath('web\\assets\\app.js.map'), 'web/assets/app.js.map');
    const bad = findDisallowedBundleEntries([
      'node.exe',
      'xkeel-win-sandbox.exe',
      'daemon\\main.mjs',
      'web\\assets\\index.js.map',
      'daemon\\.env',
      'data\\secret.token',
      'daemon\\node_modules\\pkg\\index.js',
      'data\\xkeel.db',
      'certs\\dev.pem',
      'certs\\dev.key',
    ]);
    assert.deepEqual(bad, [
      'web/assets/index.js.map',
      'daemon/.env',
      'data/secret.token',
      'daemon/node_modules/pkg/index.js',
      'data/xkeel.db',
      'certs/dev.pem',
      'certs/dev.key',
    ]);

    assert.deepEqual(expectedTopLevelEntries(false), ['THIRD_PARTY_LICENSES.txt', 'daemon', 'node', 'web']);
    assert.deepEqual(expectedTopLevelEntries(true), [
      'THIRD_PARTY_LICENSES.txt',
      'daemon',
      'node.exe',
      'web',
      'xkeel-win-sandbox.exe',
    ]);

    // Windows bundle-resources 缺少 xkeel-win-sandbox.exe 必须 fail-closed
    const winDirMissingHelper = tmp();
    mkdirSync(path.join(winDirMissingHelper, 'daemon'), { recursive: true });
    mkdirSync(path.join(winDirMissingHelper, 'web'), { recursive: true });
    writeFileSync(path.join(winDirMissingHelper, 'node.exe'), 'stub');
    writeFileSync(path.join(winDirMissingHelper, 'THIRD_PARTY_LICENSES.txt'), 'MIT');
    writeFileSync(path.join(winDirMissingHelper, 'daemon', 'main.mjs'), '');
    writeFileSync(path.join(winDirMissingHelper, 'daemon', 'claude-hook.mjs'), '');
    writeFileSync(path.join(winDirMissingHelper, 'web', 'index.html'), '<html></html>');
    assert.throws(
      () => checkWhitelist(winDirMissingHelper, path.join(winDirMissingHelper, 'web'), NODE_DIST_BY_TARGET['win-x64']),
      /Windows 安装包必须包含 xkeel-win-sandbox\.exe/,
    );
    writeFileSync(path.join(winDirMissingHelper, 'xkeel-win-sandbox.exe'), 'stub');
    assert.doesNotThrow(() =>
      checkWhitelist(winDirMissingHelper, path.join(winDirMissingHelper, 'web'), NODE_DIST_BY_TARGET['win-x64']),
    );

    // Windows 沙箱辅助程序 --version 与 --power-status 输出校验
    assert.equal(verifyWinSandboxVersion('xkeel-win-sandbox 0.1.1\r\n', '0.1.1'), 'xkeel-win-sandbox 0.1.1');
    assert.throws(() => verifyWinSandboxVersion('xkeel-win-sandbox 0.1.0', '0.1.1'), /不一致/);
    assert.throws(() => verifyWinSandboxVersion('unexpected output'), /输出格式非法/);
    assert.deepEqual(parseWinSandboxPowerStatus('{"acOnline":true}\r\n'), { acOnline: true });
    assert.deepEqual(parseWinSandboxPowerStatus('{"acOnline":false}'), { acOnline: false });
    assert.deepEqual(parseWinSandboxPowerStatus('{"acOnline":null}'), { acOnline: null });
    assert.throws(() => parseWinSandboxPowerStatus('not-json'), /不是合法 JSON/);
    assert.throws(() => parseWinSandboxPowerStatus('{"acOnline":"yes"}'), /boolean 或 null/);
    assert.throws(() => parseWinSandboxPowerStatus('{"acOnline":true,"extra":1}'), /仅允许 acOnline/);

    // 随包 Rust 依赖开源声明覆盖桌面壳与 Windows Helper
    const macNotices = buildRustLicenseNotices('darwin-arm64');
    assert.match(macNotices, /tauri-plugin-dialog/);
    assert.match(macNotices, /tauri-plugin-updater/);
    assert.match(macNotices, /serde_json/);
    assert.ok(!macNotices.includes('windows-sys'), '非 Windows 目标不含 windows-sys 声明');
    const winNotices = buildRustLicenseNotices('win-x64');
    assert.match(winNotices, /tauri-plugin-dialog/);
    assert.match(winNotices, /windows-sys/);
    assert.match(winNotices, /serde_json/);

    const winEnv = buildConsoleEnv('C:\\tmp\\run', 'C:\\app\\web', 'win32', {
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    });
    assert.equal(winEnv.SystemRoot, 'C:\\Windows');
    assert.equal(winEnv.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(winEnv.PATHEXT, '.COM;.EXE;.BAT;.CMD');
    assert.ok(!String(winEnv.PATH).includes('/usr/bin:/bin'));

    const linuxEnv = buildConsoleEnv('/tmp/run', '/app/web', 'linux', { PATH: '/custom/bin:/usr/bin' });
    assert.equal(linuxEnv.PATH, '/custom/bin:/usr/bin');
    assert.equal(linuxEnv.HOME, '/tmp/run');
  });

  it('cargo.ts 支持全参数 --target、跨平台 cargo 查找与三端打包配置映射', async () => {
    assert.deepEqual(parseCliArgs(['check']), { cmd: 'check', extraArgs: [] });
    assert.deepEqual(parseCliArgs(['build', '--target', 'x86_64-apple-darwin']), {
      cmd: 'build',
      target: 'x86_64-apple-darwin',
      extraArgs: [],
    });
    assert.deepEqual(parseCliArgs(['dev', '--target=x86_64-pc-windows-msvc', '--', '--verbose']), {
      cmd: 'dev',
      target: 'x86_64-pc-windows-msvc',
      extraArgs: ['--verbose'],
    });
    assert.throws(() => parseCliArgs(['unknown']), /用法/);
    assert.throws(() => parseCliArgs(['build', '--target']), /缺少 Rust 目标三元组/);

    assert.deepEqual(resolvePlatformBuildSpec('x86_64-apple-darwin', 'darwin', 'arm64'), {
      os: 'macos',
      bundleTarget: 'darwin-x64',
      rustTarget: 'x86_64-apple-darwin',
      tauriConfig: 'tauri.bundle.macos.conf.json',
      bundles: 'app,dmg',
    });
    assert.deepEqual(resolvePlatformBuildSpec(undefined, 'linux', 'x64'), {
      os: 'linux',
      bundleTarget: 'linux-x64',
      tauriConfig: 'tauri.bundle.linux.conf.json',
      bundles: 'appimage,deb',
    });
    assert.deepEqual(resolvePlatformBuildSpec('x86_64-pc-windows-msvc', 'win32', 'x64'), {
      os: 'windows',
      bundleTarget: 'win-x64',
      rustTarget: 'x86_64-pc-windows-msvc',
      tauriConfig: 'tauri.bundle.windows.conf.json',
      bundles: 'nsis',
    });
    assert.equal(targetReleaseDir('/app/src-tauri'), path.join('/app/src-tauri', 'target', 'release'));
    assert.equal(
      targetReleaseDir('/app/src-tauri', 'x86_64-apple-darwin'),
      path.join('/app/src-tauri', 'target', 'x86_64-apple-darwin', 'release'),
    );

    assert.equal(
      findCargo(
        'win32',
        { Path: 'C:\\Tools;C:\\Rust\\bin', USERPROFILE: 'C:\\Users\\dev' },
        (p) => p === 'C:\\Rust\\bin\\cargo.exe',
      ),
      'C:\\Rust\\bin\\cargo.exe',
    );
    assert.equal(
      findCargo(
        'win32',
        { Path: 'C:\\Tools', USERPROFILE: 'C:\\Users\\dev' },
        (p) => p === 'C:\\Users\\dev\\.cargo\\bin\\cargo.exe',
      ),
      'C:\\Users\\dev\\.cargo\\bin\\cargo.exe',
    );
    assert.equal(
      findCargo(
        'linux',
        { PATH: '/usr/bin', HOME: '/home/dev' },
        (p) => p === '/home/dev/.cargo/bin/cargo',
      ),
      '/home/dev/.cargo/bin/cargo',
    );
    assert.throws(
      () => findCargo('darwin', { PATH: '/usr/bin', HOME: '/Users/dev' }, () => false),
      /没有找到 cargo/,
    );

    // Linux .deb 文件清单校验：普通文件齐全通过，缺失或为符号链接拒绝
    const validDebListing = [
      'drwxr-xr-x root/root 0 2026-12-22 00:00 ./usr/lib/XKeel/runtime/',
      '-rwxr-xr-x root/root 100 2026-12-22 00:00 ./usr/lib/XKeel/runtime/node',
      '-rw-r--r-- root/root 100 2026-12-22 00:00 ./usr/lib/XKeel/runtime/daemon/main.mjs',
      '-rw-r--r-- root/root 100 2026-12-22 00:00 ./usr/lib/XKeel/runtime/daemon/claude-hook.mjs',
      '-rw-r--r-- root/root 100 2026-12-22 00:00 ./usr/lib/XKeel/runtime/web/index.html',
    ].join('\n');
    assert.doesNotThrow(() => verifyDebPackageListing(validDebListing, 'XKeel_0.1.1_amd64.deb'));
    assert.throws(
      () => verifyDebPackageListing(validDebListing.replace('runtime/daemon/claude-hook.mjs', 'runtime/daemon/other.mjs')),
      /runtime\/daemon\/claude-hook\.mjs/,
    );
    assert.throws(
      () => verifyDebPackageListing(validDebListing.replace('-rwxr-xr-x root/root 100', 'lrwxrwxrwx root/root 0')),
      /runtime\/node/,
    );

    // 校验三端 Tauri 打包增量配置与兼容别名均合法且包含预期字段
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const readJson = async (rel: string) =>
      JSON.parse(await (await import('node:fs/promises')).readFile(path.join(root, rel), 'utf8')) as {
        bundle: {
          targets: string[];
          resources: Record<string, string>;
          macOS?: { signingIdentity?: string };
          linux?: { deb?: { recommends?: string[] } };
          windows?: { nsis?: { installMode?: string; installerIcon?: string; uninstallerIcon?: string } };
        };
      };
    const mac = await readJson('packages/desktop/src-tauri/tauri.bundle.macos.conf.json');
    const alias = await readJson('packages/desktop/src-tauri/tauri.bundle.conf.json');
    const linux = await readJson('packages/desktop/src-tauri/tauri.bundle.linux.conf.json');
    const win = await readJson('packages/desktop/src-tauri/tauri.bundle.windows.conf.json');
    assert.deepEqual(mac.bundle.targets, ['app', 'dmg']);
    assert.equal(mac.bundle.macOS?.signingIdentity, '-');
    assert.deepEqual(mac.bundle.resources, { 'bundle-resources/': 'runtime/' });
    assert.deepEqual(alias, mac);
    assert.deepEqual(linux.bundle.targets, ['appimage', 'deb']);
    assert.deepEqual(linux.bundle.resources, { 'bundle-resources/': 'runtime/' });
    assert.deepEqual(linux.bundle.linux?.deb?.recommends, ['bubblewrap']);
    assert.deepEqual(win.bundle.targets, ['nsis']);
    assert.deepEqual(win.bundle.resources, { 'bundle-resources/': 'runtime/' });
    assert.equal(win.bundle.windows?.nsis?.installMode, 'currentUser');
    assert.equal(win.bundle.windows?.nsis?.installerIcon, 'icons/icon.ico');
    assert.equal(win.bundle.windows?.nsis?.uninstallerIcon, 'icons/icon.ico');
  });
});
