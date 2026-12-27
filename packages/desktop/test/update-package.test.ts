/** 应用内更新的签名核对与更新清单。样本由官方 tauri-cli 2.13.0 用一次性密钥签出（私钥已丢弃）。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildManifest, MAX_PACKAGE_BYTES, updatePackages, verifySignature } from '../scripts/update-package.ts';

const DATA = Buffer.from('xkeel-update-fixture');
const PUB =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDg5RTA2QTczRDU2RkJDMjYKUldRbXZHL1ZjMnJnaWE3Mm01c2cvUTFVR2NaRHIxb3hHdTdpUWNoR3JhclNMaGdLR3ZoWm1MWmoK';
const SIG =
  'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRbXZHL1ZjMnJnaVZKektQREtiWXovS29ldkkraUtxWDdTSFJwRVBTYzhPQ00wRVV0RktqNjVRWnhlOFBXWFlyLzRIZUFlcjl5YmpYMmg4Tjh0SHk5UjJsQmhtTDJXTmdRPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MzU5NTY1CWZpbGU6YS5iaW4JdmVyc2lvbjowLjUuMAp2VndlcmtGRGNpTm9OT1RhSXN2UmJwZXhhaWx4TG9SQ1BRSWh5K1ZtenkweEdJdG45bmhrRnRadURrNVNkNzY2WGkwMEs0OTJDajBFQ296VHNMV0ZBQT09Cg==';

const b64 = (s: string): string => Buffer.from(s).toString('base64');

/** 按 minisign 格式自签，用来覆盖 4 个平台与各种异常 */
function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = Buffer.from('0102030405060708', 'hex');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    pubkey: b64(`untrusted comment: k\n${Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64')}\n`),
    sign(data: Buffer, comment: string): string {
      const s = sign(null, createHash('blake2b512').update(data).digest(), privateKey);
      const global = sign(null, Buffer.concat([s, Buffer.from(comment)]), privateKey);
      const line = Buffer.concat([Buffer.from('ED'), id, s]).toString('base64');
      return b64(`untrusted comment: s\n${line}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`);
    },
  };
}

describe('更新包签名核对', () => {
  it('接受官方工具的签名并读出绑定的版本号', () => {
    assert.equal(verifySignature(DATA, SIG, PUB), '0.5.0');
  });

  it('内容、附带信息、密钥任一不符都拒绝', () => {
    assert.throws(() => verifySignature(Buffer.from('xkeel-update-fixturE'), SIG, PUB), /文件内容与签名不符/);
    const forged = b64(Buffer.from(SIG, 'base64').toString('utf8').replace('version:0.5.0', 'version:9.9.9'));
    assert.throws(() => verifySignature(DATA, forged, PUB), /签名附带信息被改动/);
    assert.throws(() => verifySignature(DATA, SIG, signer().pubkey), /不是一对/);
    const s = signer();
    assert.throws(() => verifySignature(DATA, s.sign(DATA, 'timestamp:1\tfile:a'), s.pubkey), /没有绑定版本号/);
    assert.throws(() => verifySignature(DATA, 'eA==', PUB), /格式非法/);
    const extraLine = b64(`${Buffer.from(SIG, 'base64').toString('utf8').trimEnd()}\nextra\n`);
    assert.throws(() => verifySignature(DATA, extraLine, PUB), /格式非法/);
    const [head = '', keyLine = ''] = Buffer.from(PUB, 'base64').toString('utf8').split('\n');
    const wrongAlg = Buffer.from(keyLine, 'base64');
    wrongAlg.write('XX', 0, 'latin1');
    assert.throws(() => verifySignature(DATA, SIG, b64(`${head}\n${wrongAlg.toString('base64')}\n`)), /格式非法/);
  });
});

describe('更新清单', () => {
  const withDir = (fn: (dir: string, s: ReturnType<typeof signer>) => void): void => {
    const dir = mkdtempSync(path.join(tmpdir(), 'xkeel-manifest-'));
    const s = signer();
    try {
      for (const f of Object.values(updatePackages('0.5.0'))) {
        writeFileSync(path.join(dir, f), f);
        writeFileSync(path.join(dir, `${f}.sig`), s.sign(Buffer.from(f), `timestamp:1\tfile:${f}\tversion:0.5.0`));
      }
      fn(dir, s);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('4 个平台齐全，网址固定在对应版本的发布页', () => {
    withDir((dir, s) => {
      const m = buildManifest(dir, '0.5.0', s.pubkey, new Date('2026-12-27T00:00:00Z'));
      assert.equal(m.version, '0.5.0');
      assert.equal(m.pub_date, '2026-12-27T00:00:00.000Z');
      assert.deepEqual(Object.keys(m.platforms).sort(), ['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'windows-x86_64']);
      for (const [platform, file] of Object.entries(updatePackages('0.5.0'))) {
        assert.equal(m.platforms[platform]?.url, `https://github.com/tokgolich/XKeel/releases/download/v0.5.0/${file}`);
        assert.equal(m.platforms[platform]?.signature, readFileSync(path.join(dir, `${file}.sig`), 'utf8'));
      }
    });
  });

  it('缺包、缺签名、内容被改、签成别的版本都不产出清单', () => {
    const f = 'XKeel_0.5.0_x64-setup.exe';
    withDir((dir, s) => {
      rmSync(path.join(dir, `${f}.sig`));
      assert.throws(() => buildManifest(dir, '0.5.0', s.pubkey), /ENOENT/);
      rmSync(path.join(dir, f));
      assert.throws(() => buildManifest(dir, '0.5.0', s.pubkey), /ENOENT/);
    });
    withDir((dir, s) => {
      writeFileSync(path.join(dir, f), 'changed');
      assert.throws(() => buildManifest(dir, '0.5.0', s.pubkey), /x64-setup\.exe：文件内容与签名不符/);
      writeFileSync(path.join(dir, `${f}.sig`), s.sign(Buffer.from('changed'), 'timestamp:1\tversion:0.4.0'));
      assert.throws(() => buildManifest(dir, '0.5.0', s.pubkey), /绑定的版本是 0\.4\.0/);
    });
    withDir((dir, s) => {
      writeFileSync(path.join(dir, f), '');
      assert.throws(() => buildManifest(dir, '0.5.0', s.pubkey), /大小异常（0 字节）/);
      const script = fileURLToPath(new URL('../scripts/update-package.ts', import.meta.url));
      const r = spawnSync(process.execPath, [script, 'manifest', dir, '0.5.0'], { encoding: 'utf8' });
      assert.notEqual(r.status, 0);
      assert.equal(existsSync(path.join(dir, 'latest.json')), false, '校验失败时不留下清单');
    });
    assert.throws(() => updatePackages('0.5.0-rc.1'), /版本号格式非法/);
  });

  it('平台文件名、大小上限与桌面壳一致；内置公钥是合法的更新公钥且强制核对版本', () => {
    const src = new URL('../src-tauri/', import.meta.url);
    const rust = readFileSync(new URL('src/updater_install.rs', src), 'utf8');
    for (const f of Object.values(updatePackages('0.5.0'))) assert.ok(rust.includes(`"${f.slice('XKeel_0.5.0_'.length)}"`), f);
    assert.ok(rust.includes('MAX_PACKAGE_BYTES: u64 = 300 * 1024 * 1024') && MAX_PACKAGE_BYTES === 300 * 1024 * 1024);
    const { updater } = (JSON.parse(readFileSync(new URL('tauri.conf.json', src), 'utf8')) as {
      plugins: { updater: { endpoints: string[]; pubkey: string; requireSignedVersion: boolean } & Record<string, unknown> };
    }).plugins;
    assert.equal(updater.requireSignedVersion, true);
    assert.deepEqual(updater.endpoints, ['https://github.com/tokgolich/XKeel/releases/latest/download/latest.json']);
    assert.ok(!Object.keys(updater).some((k) => k.startsWith('dangerous')));
    assert.throws(() => verifySignature(DATA, SIG, updater.pubkey), /不是一对/);
  });
});
