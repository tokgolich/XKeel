import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  fileManagerName,
  formatVersionTag,
  getHostPlatform,
  downloadPercent,
  hasHostInstaller,
  hasHostUpdater,
  host,
  hostError,
  isHostPlatform,
  isHostUpdateState,
  revealInFileManagerLabel,
  sleepGuardName,
  type HostUpdateState,
} from '../src/lib/host.ts';

const ok = () => Promise.resolve();
const sampleState: HostUpdateState = {
  status: 'up_to_date',
  currentVersion: '0.1.0',
  latestVersion: null,
  releaseUrl: null,
  publishedDate: null,
  checkedAt: '2026-12-21T14:00:00Z',
  error: null,
};
const bridge = { kind: 'desktop', version: '0.1.0', ide: null, revealTask: ok, openTaskInIde: ok, openExternal: ok };
const fullBridge = {
  ...bridge,
  platform: 'macos' as const,
  arch: 'arm64',
  getUpdateState: () => Promise.resolve(sampleState),
  checkForUpdates: () => Promise.resolve(sampleState),
  openUpdatePage: ok,
};

describe('HostBridge 识别', () => {
  it('浏览器模式（没有注入）为 null', () => {
    assert.equal(host({}), null);
    assert.equal(host(globalThis), null);
    assert.equal(hasHostUpdater(null), false);
    assert.equal(getHostPlatform({}), null);
  });
  it('形状正确才认（兼容无更新方法与无 platform/arch 的旧假宿主）', () => {
    assert.equal(host({ __XKEEL_HOST__: bridge }), bridge);
    assert.equal(hasHostUpdater(host({ __XKEEL_HOST__: bridge })), false);
    assert.equal(host({ __XKEEL_HOST__: fullBridge }), fullBridge);
    assert.equal(hasHostUpdater(host({ __XKEEL_HOST__: fullBridge })), true);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, platform: 'linux', arch: 'x64' } })?.platform, 'linux');
    assert.equal(typeof host({ __XKEEL_HOST__: { ...bridge, pickDirectory: () => Promise.resolve(null) } })?.pickDirectory, 'function');
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, pickDirectory: '/tmp' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, platform: 'windows', arch: 'x64' } })?.arch, 'x64');
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, ide: 'VS Code' } })?.ide, 'VS Code');
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, kind: 'electron' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, platform: 'freebsd' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, platform: 123 } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, arch: '' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, arch: 64 } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, revealTask: 'x' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, ide: 1 } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, getUpdateState: 'x' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, checkForUpdates: 123 } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, openUpdatePage: {} } }), null);
    assert.equal(host({ __XKEEL_HOST__: 'desktop' }), null);
  });
  it('宿主平台解析与跨平台文案辅助函数', () => {
    assert.equal(isHostPlatform('macos'), true);
    assert.equal(isHostPlatform('linux'), true);
    assert.equal(isHostPlatform('windows'), true);
    assert.equal(isHostPlatform('darwin'), false);
    assert.equal(isHostPlatform(null), false);

    assert.equal(getHostPlatform({ __XKEEL_HOST__: { ...bridge, platform: 'windows', arch: 'x64' } }), 'windows');
    assert.equal(
      getHostPlatform({
        __XKEEL_HOST__: { ...bridge, platform: 'linux', arch: 'x64' },
        document: { documentElement: { dataset: { platform: 'macos' } } },
      }),
      'linux',
      '优先使用 __XKEEL_HOST__.platform',
    );
    assert.equal(
      getHostPlatform({
        document: { documentElement: { dataset: { platform: 'macos' } } },
      }),
      'macos',
      '缺省桥接字段时可回退 data-platform',
    );
    assert.equal(
      getHostPlatform({
        document: { documentElement: { dataset: { platform: 'invalid' } } },
      }),
      null,
    );

    assert.equal(fileManagerName('macos'), 'Finder');
    assert.equal(fileManagerName('linux'), '文件管理器');
    assert.equal(fileManagerName('windows'), '资源管理器');
    assert.equal(fileManagerName(null), '文件管理器');

    assert.equal(revealInFileManagerLabel('macos'), '在 Finder 显示');
    assert.equal(revealInFileManagerLabel('linux'), '在文件管理器显示');
    assert.equal(revealInFileManagerLabel('windows'), '在资源管理器显示');
    assert.equal(revealInFileManagerLabel(null), '在文件管理器显示');

    assert.equal(sleepGuardName('macos'), 'caffeinate');
    assert.equal(sleepGuardName('linux'), 'systemd-inhibit');
    assert.equal(sleepGuardName('windows'), 'Windows 电源防休眠');
    assert.equal(sleepGuardName(null), '系统防休眠守护');
  });
  it('更新状态结构校验与版本标签格式化', () => {
    assert.equal(isHostUpdateState(sampleState), true);
    assert.equal(
      isHostUpdateState({
        ...sampleState,
        status: 'available',
        latestVersion: '0.2.0',
        releaseUrl: 'https://github.com/tokgolich/XKeel/releases/tag/v0.2.0',
        publishedDate: '2026-12-21',
      }),
      true,
    );
    assert.equal(isHostUpdateState({ ...sampleState, status: 'bogus' }), false);
    assert.equal(isHostUpdateState({ ...sampleState, currentVersion: 123 }), false);
    assert.equal(isHostUpdateState(null), false);
    assert.equal(formatVersionTag('0.1.0'), 'v0.1.0');
    assert.equal(formatVersionTag('v0.2.0'), 'v0.2.0');
  });
  it('壳的错误转成一句话', () => {
    assert.equal(hostError('工作区目录已不存在'), '工作区目录已不存在');
    assert.equal(hostError(new Error('x')), 'x');
    assert.equal(hostError(undefined), '桌面壳没能完成这个操作');
  });
});

describe('应用内更新的宿主契约', () => {
  const install = { phase: 'downloading', downloaded: 5, total: 10, blocked: null, error: null } as const;

  it('旧桌面壳没有安装方法时仍可用；方法类型不对时整个宿主不可信', () => {
    const old = host({ __XKEEL_HOST__: fullBridge });
    assert.ok(hasHostUpdater(old));
    assert.equal(hasHostInstaller(old), false);
    const full = host({ __XKEEL_HOST__: { ...fullBridge, startUpdateDownload: ok, cancelUpdateDownload: ok, installUpdateAndRestart: ok } });
    assert.ok(hasHostUpdater(full));
    assert.equal(hasHostInstaller(full), true);
    assert.equal(host({ __XKEEL_HOST__: { ...fullBridge, installUpdateAndRestart: 1 } }), null);
  });

  it('安装状态可缺省，出现时必须符合约定', () => {
    assert.equal(isHostUpdateState({ ...sampleState, install }), true);
    for (const bad of [{ phase: 'x' }, { downloaded: '5' }, { blocked: 'other' }, { total: undefined }]) {
      assert.equal(isHostUpdateState({ ...sampleState, install: { ...install, ...bad } }), false, JSON.stringify(bad));
    }
  });

  it('下载百分比：大小未知为 null，始终在 0 到 100', () => {
    assert.equal(downloadPercent(install), 50);
    assert.equal(downloadPercent({ downloaded: 5, total: null }), null);
    assert.equal(downloadPercent({ downloaded: 5, total: 0 }), null);
    assert.equal(downloadPercent({ downloaded: 20, total: 10 }), 100);
  });
});
