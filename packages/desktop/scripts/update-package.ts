#!/usr/bin/env node
/**
 * 应用内更新的发布产物（规格 20261227-desktop-auto-update）：
 *   - `packMacUpdate()`：把 XKeel.app 打成 macOS 更新包，由 `desktop:build` 调用；
 *   - `node update-package.ts manifest <产物目录> <版本>`：读取更新包及其 `.sig`，
 *     用应用内置公钥逐个核对后写出 `latest.json`。任何一项缺失或不符都报错，不产出清单。
 *
 * 只用 Node 内置模块：发布流程的签名任务不安装任何依赖。
 */
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DOWNLOAD_PREFIX = 'https://github.com/tokgolich/XKeel/releases/download/';
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** 桌面壳拒绝更大的包（updater_install.rs 的 MAX_PACKAGE_BYTES） */
export const MAX_PACKAGE_BYTES = 300 * 1024 * 1024;

/** 更新组件的平台标识 → 文件名；须与 updater_install.rs 的 package_name 一致 */
export function updatePackages(version: string): Readonly<Record<string, string>> {
  if (!VERSION_RE.test(version)) throw new Error(`版本号格式非法：${version}`);
  return {
    'darwin-aarch64': `XKeel_${version}_aarch64.app.tar.gz`,
    'darwin-x86_64': `XKeel_${version}_x64.app.tar.gz`,
    'linux-x86_64': `XKeel_${version}_amd64.AppImage`,
    'windows-x86_64': `XKeel_${version}_x64-setup.exe`,
  };
}

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');

/** 核对 Tauri（minisign，预哈希）签名，返回签名里绑定的版本号；不可信时抛错 */
export function verifySignature(data: Buffer, sig: string, pubkey: string): string {
  const keyLine = Buffer.from(pubkey, 'base64').toString('utf8').trim().split(/\r?\n/).at(-1) ?? '';
  const key = Buffer.from(keyLine, 'base64');
  const [, sigLine = '', trusted = '', globalLine = '', ...extra] = Buffer.from(sig, 'base64').toString('utf8').trimEnd().split(/\r?\n/);
  const signature = Buffer.from(sigLine, 'base64');
  const comment = trusted.replace(/^trusted comment: /, '');
  if (key.length !== 42 || key.toString('latin1', 0, 2) !== 'Ed' || signature.length !== 74 || comment === trusted || extra.length > 0) throw new Error('签名或公钥格式非法');
  if (signature.toString('latin1', 0, 2) !== 'ED') throw new Error('签名算法不受支持');
  if (!signature.subarray(2, 10).equals(key.subarray(2, 10))) throw new Error('签名密钥与应用内置公钥不是一对');
  const publicKey = createPublicKey({ key: Buffer.concat([ED25519_SPKI, key.subarray(10)]), format: 'der', type: 'spki' });
  const raw = signature.subarray(10);
  const digest = createHash('blake2b512').update(data).digest();
  if (!verify(null, digest, publicKey, raw)) throw new Error('文件内容与签名不符');
  if (!verify(null, Buffer.concat([raw, Buffer.from(comment)]), publicKey, Buffer.from(globalLine, 'base64'))) {
    throw new Error('签名附带信息被改动');
  }
  const version = comment.split('\t').find((s) => s.startsWith('version:'))?.slice('version:'.length);
  if (!version) throw new Error('签名没有绑定版本号');
  return version;
}

export interface UpdateManifest {
  readonly version: string;
  readonly pub_date: string;
  readonly platforms: Readonly<Record<string, { readonly url: string; readonly signature: string }>>;
}

export function buildManifest(dir: string, version: string, pubkey: string, now = new Date()): UpdateManifest {
  const platforms: Record<string, { url: string; signature: string }> = {};
  for (const [platform, file] of Object.entries(updatePackages(version))) {
    const p = path.join(dir, file);
    const st = lstatSync(p);
    if (!st.isFile()) throw new Error(`${file}：不是普通文件`);
    const { size } = st;
    if (size === 0 || size > MAX_PACKAGE_BYTES) throw new Error(`${file}：大小异常（${size} 字节）`);
    const signature = readFileSync(`${p}.sig`, 'utf8').trim();
    let signedVersion: string;
    try {
      signedVersion = verifySignature(readFileSync(p), signature, pubkey);
    } catch (e: unknown) {
      throw new Error(`${file}：${e instanceof Error ? e.message : String(e)}`);
    }
    if (signedVersion !== version) throw new Error(`${file}：签名绑定的版本是 ${signedVersion}，不是 ${version}`);
    platforms[platform] = { url: `${DOWNLOAD_PREFIX}v${version}/${file}`, signature };
  }
  return { version, pub_date: now.toISOString(), platforms };
}

/** 打包后解开复核签名，确保用户拿到的应用完整 */
export function packMacUpdate(appPath: string, version: string, arch: 'aarch64' | 'x64'): string {
  const file = updatePackages(version)[arch === 'x64' ? 'darwin-x86_64' : 'darwin-aarch64'] ?? '';
  const out = path.join(path.dirname(appPath), file);
  // COPYFILE_DISABLE：不夹带 macOS 的 ._ 附属文件
  execFileSync('/usr/bin/tar', ['-czf', out, '-C', path.dirname(appPath), path.basename(appPath)], {
    stdio: 'inherit',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const tmp = mkdtempSync(path.join(tmpdir(), 'xkeel-update-'));
  try {
    execFileSync('/usr/bin/tar', ['-xzf', out, '-C', tmp], { stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', path.join(tmp, path.basename(appPath))], { stdio: 'inherit' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [cmd, dir, version] = process.argv.slice(2);
  if (cmd !== 'manifest' || !dir || !version) {
    console.error('用法：node update-package.ts manifest <产物目录> <版本>');
    process.exit(1);
  }
  const conf = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8')) as {
    plugins: { updater: { pubkey: string } };
  };
  const manifest = buildManifest(dir, version, conf.plugins.updater.pubkey);
  writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[xkeel] 4 个更新包签名核对通过，已写出 latest.json（v${version}）`);
}
