#!/usr/bin/env node
/**
 * 桌面安装包资源准备（跨平台全 5 目标：darwin-arm64 / darwin-x64 / linux-x64 / linux-arm64 / win-x64）。
 * 由 `npm run desktop:build`（经 `scripts/cargo.ts`）在 `cargo tauri build` 之前调用。
 *
 * 产物（白名单，整目录重建）：packages/desktop/src-tauri/bundle-resources/
 *   node / node.exe           官方 Node（SHA256 写死；macOS 保留 Node.js Foundation 原签名）
 *   xkeel-win-sandbox.exe     win-x64 必需随包沙箱辅助程序
 *   daemon/main.mjs           rolldown 把 Daemon 及全部依赖打成一个文件（不出 sourcemap）
 *   daemon/claude-hook.mjs    审批 Hook（必须与 main.mjs 同目录，见 claude-adapter.ts hookScriptFor）
 *   web/                      packages/web/dist（先 npm run build；去掉 *.map）
 *   THIRD_PARTY_LICENSES.txt  Node、npm 依赖与桌面壳/Windows Helper 随包 Rust 依赖开源声明
 *
 * 安全：Node 压缩包 SHA256 不符即中止、删掉缓存，不换镜像重试；外部工具一律参数数组调用，不经 Shell。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { rolldown } from 'rolldown';

export type BundleTarget = 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'linux-arm64' | 'win-x64';

export interface NodeDistEntry {
  readonly version: string;
  readonly target: BundleTarget;
  readonly archiveExt: 'tar.xz' | 'zip';
  readonly nodeBin: 'node' | 'node.exe';
  readonly archiveNodePath: string;
  readonly sha256: string;
}

/** 升级 Node：统一更新版本号与以下 5 目标官方 SHA256（取自 https://nodejs.org/dist/v<版本>/SHASUMS256.txt） */
export const NODE_VERSION = '26.13.0';

export const NODE_DIST_BY_TARGET: Readonly<Record<BundleTarget, NodeDistEntry>> = {
  'darwin-arm64': {
    version: NODE_VERSION,
    target: 'darwin-arm64',
    archiveExt: 'tar.xz',
    nodeBin: 'node',
    archiveNodePath: 'bin/node',
    sha256: '6f5b3187d9df9fc007e881167905bc7d69ad26450ddc377c83d63256a2495b6e',
  },
  'darwin-x64': {
    version: NODE_VERSION,
    target: 'darwin-x64',
    archiveExt: 'tar.xz',
    nodeBin: 'node',
    archiveNodePath: 'bin/node',
    sha256: '8bd636bc981a92e1ab930c02340eece2076eb1aaf94d14e421cdeeddc1292298',
  },
  'linux-x64': {
    version: NODE_VERSION,
    target: 'linux-x64',
    archiveExt: 'tar.xz',
    nodeBin: 'node',
    archiveNodePath: 'bin/node',
    sha256: 'd28a96af6c38596f6d9d97c0ee531c13d238d757742387d1928de822d959e997',
  },
  'linux-arm64': {
    version: NODE_VERSION,
    target: 'linux-arm64',
    archiveExt: 'tar.xz',
    nodeBin: 'node',
    archiveNodePath: 'bin/node',
    sha256: '406fe3fbde1c054adff8b297c16fdb5af6659db327c1ac8acd46b56ef1af9a92',
  },
  'win-x64': {
    version: NODE_VERSION,
    target: 'win-x64',
    archiveExt: 'zip',
    nodeBin: 'node.exe',
    archiveNodePath: 'node.exe',
    sha256: 'dcc60d59a0746999f99064a01c020445d54d84228c691cdbf25b49ac3b59150a',
  },
} as const;

/** 向后兼容导出（默认指向 darwin-arm64；跨平台代码优先使用 resolveNodeDist / NODE_DIST_BY_TARGET） */
export const NODE_DIST = NODE_DIST_BY_TARGET['darwin-arm64'];

const RUST_TRIPLE_TO_TARGET: Readonly<Record<string, BundleTarget>> = {
  'aarch64-apple-darwin': 'darwin-arm64',
  'x86_64-apple-darwin': 'darwin-x64',
  'x86_64-unknown-linux-gnu': 'linux-x64',
  'x86_64-unknown-linux-musl': 'linux-x64',
  'aarch64-unknown-linux-gnu': 'linux-arm64',
  'aarch64-unknown-linux-musl': 'linux-arm64',
  'x86_64-pc-windows-msvc': 'win-x64',
  'x86_64-pc-windows-gnu': 'win-x64',
};

/** 跨平台匹配 rolldown 模块 ID 中的 node_modules 包根目录（兼容 / 与 \ 及 @scope/pkg） */
export const NODE_MODULE_PKG_DIR_RE = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/;

export function extractNodeModulePkgDir(moduleId: string): string | null {
  return NODE_MODULE_PKG_DIR_RE.exec(moduleId)?.[1] ?? null;
}

export function detectHostTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): BundleTarget {
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64';
  if (platform === 'win32' && arch === 'x64') return 'win-x64';
  throw new Error(`不支持的宿主机平台与架构：${platform}/${arch}（仅支持 darwin-arm64、darwin-x64、linux-x64、linux-arm64、win-x64）`);
}

export function resolveTarget(
  raw?: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): BundleTarget {
  const trimmed = raw?.trim();
  if (!trimmed) return detectHostTarget(platform, arch);
  if (Object.hasOwn(NODE_DIST_BY_TARGET, trimmed)) return trimmed as BundleTarget;
  const fromTriple = RUST_TRIPLE_TO_TARGET[trimmed];
  if (fromTriple) return fromTriple;
  const supported = Object.keys(NODE_DIST_BY_TARGET).join(', ');
  throw new Error(`不支持的打包目标：${trimmed}（可选：${supported}）`);
}

export function resolveNodeDist(
  target?: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): NodeDistEntry {
  return NODE_DIST_BY_TARGET[resolveTarget(target, platform, arch)];
}

export function parseTargetArg(argv: readonly string[]): string | undefined {
  let target: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--target') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) throw new Error('--target 缺少目标值');
      target = next;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      const val = arg.slice('--target='.length).trim();
      if (!val) throw new Error('--target= 缺少目标值');
      target = val;
    } else {
      throw new Error(`不支持的参数：${arg}（仅支持 --target <darwin-arm64|darwin-x64|linux-x64|linux-arm64|win-x64>）`);
    }
  }
  return target;
}

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DESKTOP = path.join(ROOT, 'packages/desktop');
const CACHE = path.join(DESKTOP, '.cache');
export const OUT = path.join(DESKTOP, 'src-tauri/bundle-resources');
const WEB_DIST = path.join(ROOT, 'packages/web/dist');
const log = (m: string) => console.log(`[prepare-bundle] ${m}`);

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function resolveWinSandboxBin(
  env: NodeJS.ProcessEnv = process.env,
  desktopDir: string = DESKTOP,
): string | null {
  const explicit = env.XKEEL_WIN_SANDBOX_BIN?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!existsSync(resolved)) {
      throw new Error(`XKEEL_WIN_SANDBOX_BIN 指向的文件不存在：${resolved}`);
    }
    return resolved;
  }
  const candidates = [
    path.join(desktopDir, 'win-sandbox', 'target', 'release', 'xkeel-win-sandbox.exe'),
    path.join(desktopDir, 'win-sandbox', 'target', 'x86_64-pc-windows-msvc', 'release', 'xkeel-win-sandbox.exe'),
    path.join(desktopDir, 'src-tauri', 'target', 'release', 'xkeel-win-sandbox.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function extractNodeArchive(dist: NodeDistEntry, archivePath: string, cacheDir: string, base: string): void {
  const nodeMember = `${base}/${dist.archiveNodePath}`;
  const licenseMember = `${base}/LICENSE`;

  if (dist.archiveExt === 'tar.xz') {
    execFileSync('tar', ['-xJf', archivePath, '-C', cacheDir, nodeMember, licenseMember], { windowsHide: true });
    return;
  }

  // .zip 归档（win-x64）
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot?.trim() || 'C:\\Windows';
    const sysTar = path.join(sysRoot, 'System32', 'tar.exe');
    const tarBin = existsSync(sysTar) ? sysTar : 'tar.exe';
    try {
      execFileSync(tarBin, ['-xf', archivePath, '-C', cacheDir, nodeMember, licenseMember], { windowsHide: true });
      return;
    } catch {
      // 回退 Windows 内置 PowerShell Expand-Archive（路径经环境变量传递，零字符串拼接注入）
      const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const psBin = existsSync(psExe) ? psExe : 'powershell.exe';
      execFileSync(
        psBin,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Expand-Archive -LiteralPath $env:XKEEL_ZIP -DestinationPath $env:XKEEL_DEST -Force',
        ],
        {
          env: { ...process.env, XKEEL_ZIP: archivePath, XKEEL_DEST: cacheDir },
          windowsHide: true,
        },
      );
      return;
    }
  }

  if (process.platform === 'darwin') {
    // macOS 内置 bsdtar 原生支持按成员解压 .zip
    execFileSync('tar', ['-xf', archivePath, '-C', cacheDir, nodeMember, licenseMember], { windowsHide: true });
    return;
  }

  // Linux 等其他 Unix 宿主机解压 .zip（GNU tar 不支持 zip）
  execFileSync('unzip', ['-o', archivePath, nodeMember, licenseMember, '-d', cacheDir], { windowsHide: true });
}

/** 下载（或复用缓存）并校验官方 Node 压缩包，返回解出的 node 与 LICENSE 路径 */
async function fetchNode(dist: NodeDistEntry): Promise<{ node: string; license: string }> {
  const base = `node-v${dist.version}-${dist.target}`;
  const archiveName = `${base}.${dist.archiveExt}`;
  const archivePath = path.join(CACHE, archiveName);
  mkdirSync(CACHE, { recursive: true });
  if (existsSync(archivePath) && sha256(archivePath) !== dist.sha256) {
    rmSync(archivePath, { force: true });
    throw new Error(`缓存的 ${archiveName} 校验不符，已删除；请重新运行（若反复出现，说明下载源被篡改，不要继续）`);
  }
  if (!existsSync(archivePath)) {
    const url = `https://nodejs.org/dist/v${dist.version}/${archiveName}`;
    log(`下载 ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`下载 Node 失败：HTTP ${res.status}`);
    const part = `${archivePath}.part`;
    writeFileSync(part, Buffer.from(await res.arrayBuffer()));
    const got = sha256(part);
    if (got !== dist.sha256) {
      rmSync(part, { force: true });
      throw new Error(`Node 压缩包 SHA256 不符（期望 ${dist.sha256}，实际 ${got}），已中止`);
    }
    renameSync(part, archivePath);
  }
  const dir = path.join(CACHE, base);
  const extractedNode = path.join(dir, ...dist.archiveNodePath.split('/'));
  const extractedLicense = path.join(dir, 'LICENSE');
  if (!existsSync(extractedNode) || !existsSync(extractedLicense)) {
    extractNodeArchive(dist, archivePath, CACHE, base);
  }
  if (!existsSync(extractedNode) || !existsSync(extractedLicense)) {
    throw new Error(`解压 ${archiveName} 后缺少预期文件：${extractedNode} 或 ${extractedLicense}`);
  }
  return { node: extractedNode, license: extractedLicense };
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
      const pkgDir = extractNodeModulePkgDir(id);
      if (pkgDir) pkgs.add(pkgDir);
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

/** 生成桌面壳与 Windows 沙箱辅助程序随包 Rust 依赖的精炼开源声明 */
export function buildRustLicenseNotices(target: BundleTarget): string {
  const lines = [
    '桌面壳随包 Rust 依赖开源声明（packages/desktop/src-tauri）',
    '',
    '- tauri (2.13) — Apache-2.0 OR MIT (https://github.com/tauri-apps/tauri)',
    '- tauri-plugin-dialog (2) — Apache-2.0 OR MIT (https://github.com/tauri-apps/plugins-workspace)',
    '- tauri-plugin-notification (2.8) — Apache-2.0 OR MIT (https://github.com/tauri-apps/plugins-workspace)',
    '- tauri-plugin-single-instance (2) — Apache-2.0 OR MIT (https://github.com/tauri-apps/plugins-workspace)',
    '- tauri-plugin-updater (2.14) — Apache-2.0 OR MIT (https://github.com/tauri-apps/plugins-workspace)',
    '- tauri-plugin-window-state (2) — Apache-2.0 OR MIT (https://github.com/tauri-apps/plugins-workspace)',
    '- serde (1) / serde_json (1) — Apache-2.0 OR MIT (https://github.com/serde-rs/serde)',
  ];
  if (target === 'win-x64') {
    lines.push(
      '',
      'Windows 原生沙箱辅助程序随包 Rust 依赖开源声明（packages/desktop/win-sandbox / xkeel-win-sandbox.exe）',
      '',
      '- windows-sys (0.59, microsoft/windows-rs) — MIT OR Apache-2.0 (https://github.com/microsoft/windows-rs)',
      '- serde (1) / serde_json (1) — Apache-2.0 OR MIT (https://github.com/serde-rs/serde)',
    );
  }
  return lines.join('\n');
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

export async function prepare(opts: { readonly target?: string } = {}): Promise<void> {
  const dist = resolveNodeDist(opts.target);
  if (!existsSync(path.join(WEB_DIST, 'index.html'))) throw new Error('Web 控制台还没构建：先运行 npm run build');

  const { node, license: nodeLicense } = await fetchNode(dist);
  // 整目录重建：防止上次的残留混进白名单之外的文件
  if (path.basename(OUT) !== 'bundle-resources') throw new Error('输出目录异常');
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  const nodeOut = path.join(OUT, dist.nodeBin);
  copyFileSync(node, nodeOut);
  if (dist.target !== 'win-x64' && process.platform !== 'win32') {
    chmodSync(nodeOut, 0o755);
  }
  if (process.platform === 'darwin' && dist.target.startsWith('darwin-')) {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', nodeOut]);
  }

  let bundledWinSandbox: string | null = null;
  if (dist.target === 'win-x64') {
    const helper = resolveWinSandboxBin();
    if (!helper) {
      if (process.platform === 'win32' || process.env.XKEEL_REQUIRE_WIN_SANDBOX === '1') {
        throw new Error(
          'Windows 打包缺少必需的 xkeel-win-sandbox.exe：请先在 packages/desktop/win-sandbox 执行 cargo build --release --locked 或设置 XKEEL_WIN_SANDBOX_BIN',
        );
      }
    } else {
      const helperOut = path.join(OUT, 'xkeel-win-sandbox.exe');
      copyFileSync(helper, helperOut);
      bundledWinSandbox = helperOut;
    }
  }

  const pkgs = await bundleDaemon(path.join(OUT, 'daemon'));
  // Web 构建为了浏览器调试保留 sourcemap；安装包里不带（设计 §5）
  cpSync(WEB_DIST, path.join(OUT, 'web'), { recursive: true, filter: (src) => !src.endsWith('.map') });

  const licenses = pkgs.map(licenseText);
  writeFileSync(
    path.join(OUT, 'THIRD_PARTY_LICENSES.txt'),
    [
      `XKeel 安装包内的第三方软件许可证（自动生成）`,
      `Node.js v${dist.version} (${dist.target})\n\n${readFileSync(nodeLicense, 'utf8').trim()}`,
      buildRustLicenseNotices(dist.target),
      ...licenses.map((l) => l.text),
    ].join(`\n\n${'='.repeat(78)}\n\n`) + '\n',
  );

  const size = (p: string) => (statSync(p).size / 1024 / 1024).toFixed(1);
  const sigNote = process.platform === 'darwin' && dist.target.startsWith('darwin-') ? '，原签名完好' : '';
  log(`目标 ${dist.target}：Node v${dist.version}（${size(nodeOut)} MB，SHA256 已校验${sigNote}）`);
  if (bundledWinSandbox) {
    log(`Windows 沙箱辅助程序 xkeel-win-sandbox.exe（${size(bundledWinSandbox)} MB）已拷入`);
  }
  log(`Daemon main.mjs ${size(path.join(OUT, 'daemon/main.mjs'))} MB，含 ${licenses.length} 个 npm 包：${licenses.map((l) => l.name).join(', ')}`);
  log(`Web 控制台 ${walk(path.join(OUT, 'web')).length} 个文件`);
  log(`完成：${OUT}`);
}

const isDirectRun = Boolean(process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);

if (isDirectRun) {
  Promise.resolve()
    .then(() => {
      const cliTarget = parseTargetArg(process.argv.slice(2));
      return prepare(cliTarget ? { target: cliTarget } : {});
    })
    .catch((e: unknown) => {
      console.error(`[prepare-bundle] 失败：${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    });
}
