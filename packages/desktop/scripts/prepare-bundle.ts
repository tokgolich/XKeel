#!/usr/bin/env node
/**
 * 桌面安装包资源准备（Phase 3c 独立安装包设计 §5、§7.4）。由 `npm run desktop:build` 在 cargo tauri build 之前调用。
 *
 * 产物（白名单，整目录重建）：packages/desktop/src-tauri/bundle-resources/
 *   node                      官方 Node（SHA256 写死，保留 Node.js Foundation 原签名）
 *   daemon/main.mjs           rolldown 把 Daemon 及全部依赖打成一个文件（不出 sourcemap）
 *   daemon/claude-hook.mjs    审批 Hook（必须与 main.mjs 同目录，见 claude-adapter.ts hookScriptFor）
 *   web/                      packages/web/dist（先 npm run build；去掉 *.map）
 *   THIRD_PARTY_LICENSES.txt  Node 与打包进来的 npm 依赖的许可证
 *
 * 安全：Node 压缩包 SHA256 不符即中止、删掉缓存，不换镜像重试；tar 与 codesign 都用参数数组调用，不经 Shell。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { rolldown } from 'rolldown';

/** 升级 Node：改这三项（哈希取自 https://nodejs.org/dist/v<版本>/SHASUMS256.txt），并与开发用 Node 保持一致 */
export const NODE_DIST = {
  version: '26.13.0',
  target: 'darwin-arm64',
  sha256: '6f5b3187d9df9fc007e881167905bc7d69ad26450ddc377c83d63256a2495b6e',
} as const;

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DESKTOP = path.join(ROOT, 'packages/desktop');
const CACHE = path.join(DESKTOP, '.cache');
export const OUT = path.join(DESKTOP, 'src-tauri/bundle-resources');
const WEB_DIST = path.join(ROOT, 'packages/web/dist');
const log = (m: string) => console.log(`[prepare-bundle] ${m}`);

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 下载（或复用缓存）并校验官方 Node 压缩包，返回解出的 node 与 LICENSE 路径 */
async function fetchNode(): Promise<{ node: string; license: string }> {
  const base = `node-v${NODE_DIST.version}-${NODE_DIST.target}`;
  const tarball = path.join(CACHE, `${base}.tar.xz`);
  mkdirSync(CACHE, { recursive: true });
  if (existsSync(tarball) && sha256(tarball) !== NODE_DIST.sha256) {
    rmSync(tarball);
    throw new Error(`缓存的 ${base}.tar.xz 校验不符，已删除；请重新运行（若反复出现，说明下载源被篡改，不要继续）`);
  }
  if (!existsSync(tarball)) {
    const url = `https://nodejs.org/dist/v${NODE_DIST.version}/${base}.tar.xz`;
    log(`下载 ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`下载 Node 失败：HTTP ${res.status}`);
    const part = `${tarball}.part`;
    writeFileSync(part, Buffer.from(await res.arrayBuffer()));
    const got = sha256(part);
    if (got !== NODE_DIST.sha256) {
      rmSync(part);
      throw new Error(`Node 压缩包 SHA256 不符（期望 ${NODE_DIST.sha256}，实际 ${got}），已中止`);
    }
    renameSync(part, tarball);
  }
  const dir = path.join(CACHE, base);
  if (!existsSync(path.join(dir, 'bin/node'))) {
    execFileSync('/usr/bin/tar', ['-xJf', tarball, '-C', CACHE, `${base}/bin/node`, `${base}/LICENSE`]);
  }
  return { node: path.join(dir, 'bin/node'), license: path.join(dir, 'LICENSE') };
}

/** 打包 Daemon；返回被打进去的 npm 包目录（用于收集许可证） */
async function bundleDaemon(outDir: string): Promise<string[]> {
  const bundle = await rolldown({
    cwd: ROOT,
    platform: 'node',
    input: { main: 'packages/daemon/src/main.ts', 'claude-hook': 'packages/daemon/src/adapters/claude-hook.ts' },
  });
  const { output } = await bundle.write({ dir: outDir, format: 'esm', entryFileNames: '[name].mjs', chunkFileNames: '[name]-[hash].mjs', sourcemap: false });
  await bundle.close();
  const files = output.map((o) => o.fileName).sort();
  // Hook 必须是独立文件、不依赖共享 chunk：它会被 claude 以 `node <hook>` 单独执行
  if (files.join(',') !== 'claude-hook.mjs,main.mjs') throw new Error(`打包产物不符合预期（${files.join(', ')}），应只有 main.mjs 与 claude-hook.mjs`);
  const pkgs = new Set<string>();
  for (const o of output) {
    if (o.type !== 'chunk') continue;
    for (const id of o.moduleIds) {
      const m = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id);
      if (m?.[1]) pkgs.add(m[1]);
    }
  }
  return [...pkgs].sort();
}

function licenseText(pkgDir: string): { name: string; text: string } {
  const pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { name: string; version: string; license?: string };
  const file = readdirSync(pkgDir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
  const body = file ? readFileSync(path.join(pkgDir, file), 'utf8').trim() : `（包内没有许可证文件；package.json 声明：${pkg.license ?? '未声明'}）`;
  return { name: `${pkg.name}@${pkg.version}`, text: `${pkg.name}@${pkg.version}（${pkg.license ?? '未声明'}）\n\n${body}` };
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

export async function prepare(): Promise<void> {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('3c-1 只出 macOS arm64 安装包（设计 E4）');
  if (!existsSync(path.join(WEB_DIST, 'index.html'))) throw new Error('Web 控制台还没构建：先运行 npm run build');

  const { node, license: nodeLicense } = await fetchNode();
  // 整目录重建：防止上次的残留混进白名单之外的文件
  if (path.basename(OUT) !== 'bundle-resources') throw new Error('输出目录异常');
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  copyFileSync(node, path.join(OUT, 'node'));
  chmodSync(path.join(OUT, 'node'), 0o755);
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', path.join(OUT, 'node')]);

  const pkgs = await bundleDaemon(path.join(OUT, 'daemon'));
  // Web 构建为了浏览器调试保留 sourcemap；安装包里不带（设计 §5）
  cpSync(WEB_DIST, path.join(OUT, 'web'), { recursive: true, filter: (src) => !src.endsWith('.map') });

  const licenses = pkgs.map(licenseText);
  writeFileSync(
    path.join(OUT, 'THIRD_PARTY_LICENSES.txt'),
    [
      `MinkGo 安装包内的第三方软件许可证（自动生成）`,
      `Node.js v${NODE_DIST.version}\n\n${readFileSync(nodeLicense, 'utf8').trim()}`,
      ...licenses.map((l) => l.text),
    ].join(`\n\n${'='.repeat(78)}\n\n`) + '\n',
  );

  const size = (p: string) => (statSync(p).size / 1024 / 1024).toFixed(1);
  log(`Node v${NODE_DIST.version}（${size(path.join(OUT, 'node'))} MB，SHA256 已校验，原签名完好）`);
  log(`Daemon main.mjs ${size(path.join(OUT, 'daemon/main.mjs'))} MB，含 ${licenses.length} 个 npm 包：${licenses.map((l) => l.name).join(', ')}`);
  log(`Web 控制台 ${walk(path.join(OUT, 'web')).length} 个文件`);
  log(`完成：${OUT}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  prepare().catch((e: unknown) => {
    console.error(`[prepare-bundle] 失败：${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
