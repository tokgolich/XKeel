#!/usr/bin/env node
/**
 * 桌面壳跨平台 Cargo 构建入口（替代原 sh packages/desktop/cargo.sh）。
 * 用法：
 *   node packages/desktop/scripts/cargo.ts check [--target <rust-triple>]
 *   node packages/desktop/scripts/cargo.ts dev   [--target <rust-triple>] [-- <extra-args>]
 *   node packages/desktop/scripts/cargo.ts build [--target <rust-triple>]
 *
 * 全程采用参数数组调用子进程（不经 Shell），兼容 macOS / Linux / Windows。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { detectHostTarget, resolveTarget, type BundleTarget } from './prepare-bundle.ts';
import { packMacUpdate } from './update-package.ts';

export type DesktopCommand = 'check' | 'dev' | 'build';
export type TargetOs = 'macos' | 'linux' | 'windows';

export interface ParsedCliArgs {
  readonly cmd: DesktopCommand;
  readonly target?: string;
  readonly extraArgs: readonly string[];
}

export interface PlatformBuildSpec {
  readonly os: TargetOs;
  readonly bundleTarget: BundleTarget;
  readonly rustTarget?: string;
  readonly tauriConfig: 'tauri.bundle.macos.conf.json' | 'tauri.bundle.linux.conf.json' | 'tauri.bundle.windows.conf.json';
  readonly bundles: 'app,dmg' | 'appimage,deb' | 'nsis';
}

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DESKTOP_DIR = path.join(ROOT, 'packages', 'desktop');
const SRC_TAURI_DIR = path.join(DESKTOP_DIR, 'src-tauri');
const WIN_SANDBOX_DIR = path.join(DESKTOP_DIR, 'win-sandbox');
const SCRIPTS_DIR = path.join(DESKTOP_DIR, 'scripts');

const RUST_TRIPLE_SET = new Set<string>([
  'aarch64-apple-darwin',
  'x86_64-apple-darwin',
  'x86_64-unknown-linux-gnu',
  'x86_64-unknown-linux-musl',
  'aarch64-unknown-linux-gnu',
  'aarch64-unknown-linux-musl',
  'x86_64-pc-windows-msvc',
  'x86_64-pc-windows-gnu',
]);

const BUNDLE_TARGET_TO_OS: Readonly<Record<BundleTarget, TargetOs>> = {
  'darwin-arm64': 'macos',
  'darwin-x64': 'macos',
  'linux-x64': 'linux',
  'linux-arm64': 'linux',
  'win-x64': 'windows',
};

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findCargo(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isExec: (p: string) => boolean = (p) => isExecutableFile(p, platform),
  home: string = homedir(),
): string {
  const isWin = platform === 'win32';
  const binName = isWin ? 'cargo.exe' : 'cargo';
  const pathSep = isWin ? ';' : ':';
  const joinPath = isWin ? path.win32.join : path.posix.join;

  const rawPath = getEnvCaseInsensitive(env, 'PATH') ?? '';
  for (const entry of rawPath.split(pathSep)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidate = joinPath(dir, binName);
    if (isExec(candidate)) return candidate;
  }

  const cargoHome = getEnvCaseInsensitive(env, 'CARGO_HOME')?.trim();
  if (cargoHome) {
    const candidate = joinPath(cargoHome, 'bin', binName);
    if (isExec(candidate)) return candidate;
  }

  const userHome = (isWin ? getEnvCaseInsensitive(env, 'USERPROFILE') : getEnvCaseInsensitive(env, 'HOME'))?.trim() || home;
  const fallback = joinPath(userHome, '.cargo', 'bin', binName);
  if (isExec(fallback)) return fallback;

  throw new Error('[xkeel] 没有找到 cargo：先安装 Rust（见 packages/desktop/README.md）');
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const [first, ...rest] = argv;
  if (first !== 'check' && first !== 'dev' && first !== 'build') {
    throw new Error('用法：node packages/desktop/scripts/cargo.ts check|dev|build [--target <rust-triple>]');
  }
  let target: string | undefined;
  const extraArgs: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg) continue;
    if (arg === '--') {
      extraArgs.push(...rest.slice(i + 1));
      break;
    }
    if (arg === '--target') {
      const next = rest[i + 1];
      if (!next || next.startsWith('-')) throw new Error('--target 缺少 Rust 目标三元组（例如 x86_64-apple-darwin）');
      target = next;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      const val = arg.slice('--target='.length).trim();
      if (!val) throw new Error('--target= 缺少 Rust 目标三元组');
      target = val;
    } else {
      extraArgs.push(arg);
    }
  }
  return target ? { cmd: first, target, extraArgs } : { cmd: first, extraArgs };
}

export function resolvePlatformBuildSpec(
  rustTarget?: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformBuildSpec {
  const trimmed = rustTarget?.trim();
  let bundleTarget: BundleTarget;
  let resolvedRustTarget: string | undefined;
  if (trimmed) {
    if (!RUST_TRIPLE_SET.has(trimmed)) {
      throw new Error(
        `不支持的 Rust target triple：${trimmed}（支持：${[...RUST_TRIPLE_SET].join(', ')}）`,
      );
    }
    bundleTarget = resolveTarget(trimmed, platform, arch);
    resolvedRustTarget = trimmed;
  } else {
    bundleTarget = detectHostTarget(platform, arch);
  }

  const os = BUNDLE_TARGET_TO_OS[bundleTarget];
  const base =
    os === 'macos'
      ? {
          os,
          bundleTarget,
          tauriConfig: 'tauri.bundle.macos.conf.json' as const,
          bundles: 'app,dmg' as const,
        }
      : os === 'linux'
        ? {
            os,
            bundleTarget,
            tauriConfig: 'tauri.bundle.linux.conf.json' as const,
            bundles: 'appimage,deb' as const,
          }
        : {
            os,
            bundleTarget,
            tauriConfig: 'tauri.bundle.windows.conf.json' as const,
            bundles: 'nsis' as const,
          };

  return resolvedRustTarget ? { ...base, rustTarget: resolvedRustTarget } : base;
}

export function targetReleaseDir(baseDir: string, rustTarget?: string, cargoTargetDir?: string): string {
  const targetRoot = cargoTargetDir?.trim() ? path.resolve(cargoTargetDir.trim()) : path.join(baseDir, 'target');
  return rustTarget ? path.join(targetRoot, rustTarget, 'release') : path.join(targetRoot, 'release');
}

function buildCargoEnv(cargoBin: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const cargoDir = path.dirname(cargoBin);
  const pathKey = process.platform === 'win32'
    ? Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'Path'
    : 'PATH';
  const curPath = process.env[pathKey] ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const segments = curPath.split(sep).filter(Boolean);
  const nextPath = segments.includes(cargoDir) ? curPath : [cargoDir, ...segments].join(sep);
  return { ...process.env, [pathKey]: nextPath, ...extra };
}

function runCommand(bin: string, args: readonly string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): void {
  execFileSync(bin, args, {
    cwd: opts.cwd ?? ROOT,
    env: opts.env ?? process.env,
    stdio: 'inherit',
    windowsHide: true,
  });
}

function runNpmBuild(): void {
  const npmExecPath = process.env.npm_execpath?.trim();
  if (npmExecPath && existsSync(npmExecPath)) {
    runCommand(process.execPath, [npmExecPath, 'run', 'build'], { cwd: ROOT });
    return;
  }
  if (process.platform === 'win32') {
    const nodeDir = path.dirname(process.execPath);
    const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(npmCli)) {
      runCommand(process.execPath, [npmCli, 'run', 'build'], { cwd: ROOT });
      return;
    }
    throw new Error('[xkeel] Windows 下未找到 npm-cli.js，请通过 npm run desktop:build 调用');
  }
  runCommand('npm', ['run', 'build'], { cwd: ROOT });
}

function totalBytes(targetPath: string): number {
  const st = statSync(targetPath);
  if (!st.isDirectory()) return st.size;
  let sum = 0;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    sum += totalBytes(path.join(targetPath, entry.name));
  }
  return sum;
}

function formatSize(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const REQUIRED_DEB_RUNTIME_ENTRIES = [
  'runtime/node',
  'runtime/daemon/main.mjs',
  'runtime/daemon/claude-hook.mjs',
  'runtime/web/index.html',
] as const;

/** 校验 `dpkg-deb -c <pkg.deb>` 输出中包含全部必需随包运行时普通文件（排除目录与符号链接） */
export function verifyDebPackageListing(listing: string, debLabel = '.deb'): void {
  const regularFiles = new Set<string>();
  for (const rawLine of listing.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('-')) continue;
    // dpkg-deb -c 标准列：权限 属主/属组 大小 日期 时间 路径
    const parts = line.split(/\s+/);
    if (parts.length < 6) continue;
    const rawPath = parts.slice(5).join(' ').replaceAll('\\', '/');
    const normalized = rawPath.replace(/^\.?\//, '');
    if (normalized) regularFiles.add(normalized);
  }

  const missing: string[] = [];
  for (const required of REQUIRED_DEB_RUNTIME_ENTRIES) {
    let found = false;
    for (const filePath of regularFiles) {
      if (filePath === required || filePath.endsWith(`/${required}`)) {
        found = true;
        break;
      }
    }
    if (!found) missing.push(required);
  }

  if (missing.length > 0) {
    throw new Error(`[xkeel] ${debLabel} 缺少必需随包运行时文件：${missing.join(', ')}`);
  }
}

function verifyLinuxDebBundles(debDir: string): void {
  if (!existsSync(debDir)) {
    throw new Error(`[xkeel] Linux 打包完成后未找到 .deb 输出目录：${debDir}`);
  }
  const debs = readdirSync(debDir).filter((f) => f.endsWith('.deb')).sort();
  if (debs.length === 0) {
    throw new Error(`[xkeel] Linux 打包完成后未找到 .deb 安装包：${debDir}`);
  }
  const probe = spawnSync('dpkg-deb', ['--version'], { stdio: 'ignore', windowsHide: true });
  if (probe.error || probe.status !== 0) {
    console.log('[xkeel] 未检测到 dpkg-deb，跳过 .deb 内部文件清单校验');
    return;
  }
  for (const deb of debs) {
    const debPath = path.join(debDir, deb);
    const listing = execFileSync('dpkg-deb', ['-c', debPath], { encoding: 'utf8', windowsHide: true });
    verifyDebPackageListing(listing, debPath);
    console.log(`[xkeel] .deb 包内容校验通过（含 runtime/node、daemon 与 web）：${debPath}`);
  }
}

function checkRustCrate(
  label: string,
  crateDir: string,
  cargoBin: string,
  cargoEnv: NodeJS.ProcessEnv,
  targetArgs: readonly string[],
  extraTestArgs: readonly string[],
): void {
  const manifest = path.join(crateDir, 'Cargo.toml');
  if (!existsSync(manifest)) {
    throw new Error(`[xkeel] 缺少预期 Rust crate 清单：${manifest}`);
  }
  console.log(`[xkeel] 检查 Rust crate：${label} (${crateDir})`);
  runCommand(cargoBin, ['fmt', '--check'], { cwd: crateDir, env: cargoEnv });
  runCommand(cargoBin, ['clippy', '--all-targets', ...targetArgs, '--', '-D', 'warnings'], {
    cwd: crateDir,
    env: cargoEnv,
  });
  runCommand(cargoBin, ['test', ...targetArgs, ...extraTestArgs], {
    cwd: crateDir,
    env: cargoEnv,
  });
}

function buildWinSandbox(cargoBin: string, cargoEnv: NodeJS.ProcessEnv, rustTarget?: string): string {
  const manifest = path.join(WIN_SANDBOX_DIR, 'Cargo.toml');
  if (!existsSync(manifest)) {
    throw new Error(`[xkeel] Windows 打包缺少必需的 win-sandbox 清单（fail-closed）：${manifest}`);
  }
  console.log('[xkeel] 编译 Windows 原生沙箱辅助程序 xkeel-win-sandbox.exe（cargo build --release --locked）');
  const args = ['build', '--release', '--locked'];
  if (rustTarget) args.push('--target', rustTarget);
  runCommand(cargoBin, args, { cwd: WIN_SANDBOX_DIR, env: cargoEnv });
  const binPath = path.join(
    targetReleaseDir(WIN_SANDBOX_DIR, rustTarget, cargoEnv.CARGO_TARGET_DIR),
    'xkeel-win-sandbox.exe',
  );
  if (!existsSync(binPath)) {
    throw new Error(`[xkeel] win-sandbox 编译完成但未找到产物：${binPath}`);
  }
  return binPath;
}

export interface TauriStep {
  readonly args: readonly string[];
  readonly attempts: number;
}

/** macOS 把编译与打包分开：hdiutil 制作 DMG 会偶发 Resource busy，只重试打包，编译出错立即失败 */
export function tauriSteps(spec: PlatformBuildSpec, extraArgs: readonly string[]): readonly TauriStep[] {
  const common = ['--config', spec.tauriConfig, ...(spec.rustTarget ? ['--target', spec.rustTarget] : [])];
  if (spec.os !== 'macos') {
    return [{ args: ['tauri', 'build', '--bundles', spec.bundles, ...common, ...extraArgs], attempts: 1 }];
  }
  return [
    { args: ['tauri', 'build', '--no-bundle', ...common, ...extraArgs], attempts: 1 },
    { args: ['tauri', 'bundle', '--bundles', spec.bundles, ...common], attempts: 3 },
  ];
}

const RETRY_WAIT_MS = 15_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function runWithRetry(run: () => void, attempts: number, wait: (ms: number) => void = sleepSync): void {
  for (let i = 1; ; i += 1) {
    try {
      run();
      return;
    } catch (e: unknown) {
      if (i >= attempts) throw e;
      console.warn(`[xkeel] 打包失败（第 ${i}/${attempts} 次），${RETRY_WAIT_MS / 1000} 秒后重试`);
      wait(RETRY_WAIT_MS);
    }
  }
}

export function runDesktopCargo(parsed: ParsedCliArgs): void {
  const cargoBin = findCargo();
  const cargoEnv = buildCargoEnv(cargoBin);
  const targetArgs = parsed.target ? ['--target', parsed.target] : [];

  if (parsed.cmd === 'check') {
    checkRustCrate('xkeel-desktop', SRC_TAURI_DIR, cargoBin, cargoEnv, targetArgs, parsed.extraArgs);
    checkRustCrate('xkeel-win-sandbox', WIN_SANDBOX_DIR, cargoBin, cargoEnv, targetArgs, parsed.extraArgs);
    return;
  }

  if (parsed.cmd === 'dev') {
    runCommand(cargoBin, ['run', ...targetArgs, ...parsed.extraArgs], {
      cwd: SRC_TAURI_DIR,
      env: cargoEnv,
    });
    return;
  }

  // build
  const spec = resolvePlatformBuildSpec(parsed.target);
  runNpmBuild();

  let winSandboxBin: string | undefined;
  if (spec.os === 'windows') {
    winSandboxBin = buildWinSandbox(cargoBin, cargoEnv, spec.rustTarget);
  }

  const prepareEnv: NodeJS.ProcessEnv =
    spec.os === 'windows' && winSandboxBin
      ? { ...process.env, XKEEL_WIN_SANDBOX_BIN: winSandboxBin, XKEEL_REQUIRE_WIN_SANDBOX: '1' }
      : process.env;
  runCommand(
    process.execPath,
    [path.join(SCRIPTS_DIR, 'prepare-bundle.ts'), '--target', spec.bundleTarget],
    { cwd: ROOT, env: prepareEnv },
  );

  // macOS 打包 DMG 时设 CI=true，跳过用 AppleScript 驱动 Finder 摆图标（避免弹自动化权限/卡死）
  // Linux 打包 AppImage 时默认设 APPIMAGE_EXTRACT_AND_RUN=1，兼容无 FUSE 的 CI/容器环境
  const tauriEnv =
    spec.os === 'macos'
      ? buildCargoEnv(cargoBin, { CI: 'true' })
      : spec.os === 'linux' && !process.env.APPIMAGE_EXTRACT_AND_RUN
        ? buildCargoEnv(cargoBin, { APPIMAGE_EXTRACT_AND_RUN: '1' })
        : cargoEnv;
  for (const step of tauriSteps(spec, parsed.extraArgs)) {
    runWithRetry(() => runCommand(cargoBin, step.args, { cwd: SRC_TAURI_DIR, env: tauriEnv }), step.attempts);
  }

  const releaseDir = targetReleaseDir(SRC_TAURI_DIR, spec.rustTarget, tauriEnv.CARGO_TARGET_DIR);
  const bundleCheckScript = path.join(SCRIPTS_DIR, 'bundle-check.ts');

  if (spec.os === 'macos') {
    const appPath = path.join(releaseDir, 'bundle', 'macos', 'XKeel.app');
    if (process.platform === 'darwin') {
      runCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { cwd: SRC_TAURI_DIR });
      console.log(`[xkeel] 签名校验通过（ad-hoc）：${appPath}`);
      const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };
      const update = packMacUpdate(appPath, version, spec.bundleTarget === 'darwin-x64' ? 'x64' : 'aarch64');
      console.log(`[xkeel] 应用内更新包：${update} (${formatSize(totalBytes(update))})`);
    }
    runCommand(process.execPath, [bundleCheckScript, '--target', spec.bundleTarget], {
      cwd: ROOT,
      env: { ...process.env, XKEEL_BUNDLE_DIR: path.join(appPath, 'Contents', 'Resources', 'runtime') },
    });
    const dmgDir = path.join(releaseDir, 'bundle', 'dmg');
    const dmgs = existsSync(dmgDir) ? readdirSync(dmgDir).filter((f) => f.endsWith('.dmg')) : [];
    console.log(`[xkeel] 产物大小：${appPath} (${formatSize(totalBytes(appPath))})`);
    for (const dmg of dmgs) {
      const p = path.join(dmgDir, dmg);
      console.log(`[xkeel] 产物大小：${p} (${formatSize(totalBytes(p))})`);
    }
    return;
  }

  // Linux / Windows：对 bundle-resources/ 执行资源与运行时验收
  runCommand(process.execPath, [bundleCheckScript, '--target', spec.bundleTarget], {
    cwd: ROOT,
    env: spec.os === 'windows' ? { ...process.env, XKEEL_REQUIRE_WIN_SANDBOX: '1' } : process.env,
  });

  if (spec.os === 'linux') {
    verifyLinuxDebBundles(path.join(releaseDir, 'bundle', 'deb'));
  }

  const artifactDirs =
    spec.os === 'linux'
      ? [path.join(releaseDir, 'bundle', 'appimage'), path.join(releaseDir, 'bundle', 'deb')]
      : [path.join(releaseDir, 'bundle', 'nsis')];
  for (const dir of artifactDirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      const p = path.join(dir, file);
      if (statSync(p).isFile()) {
        console.log(`[xkeel] 产物大小：${p} (${formatSize(totalBytes(p))})`);
      }
    }
  }
}

const isDirectRun = Boolean(process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);

if (isDirectRun) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    runDesktopCargo(parsed);
  } catch (e: unknown) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
