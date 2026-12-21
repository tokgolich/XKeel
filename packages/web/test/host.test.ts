import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  formatVersionTag,
  hasHostUpdater,
  host,
  hostError,
  isHostUpdateState,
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
  getUpdateState: () => Promise.resolve(sampleState),
  checkForUpdates: () => Promise.resolve(sampleState),
  openUpdatePage: ok,
};

describe('HostBridge 识别', () => {
  it('浏览器模式（没有注入）为 null', () => {
    assert.equal(host({}), null);
    assert.equal(host(globalThis), null);
    assert.equal(hasHostUpdater(null), false);
  });
  it('形状正确才认（兼容无更新方法的旧假宿主）', () => {
    assert.equal(host({ __XKEEL_HOST__: bridge }), bridge);
    assert.equal(hasHostUpdater(host({ __XKEEL_HOST__: bridge })), false);
    assert.equal(host({ __XKEEL_HOST__: fullBridge }), fullBridge);
    assert.equal(hasHostUpdater(host({ __XKEEL_HOST__: fullBridge })), true);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, ide: 'VS Code' } })?.ide, 'VS Code');
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, kind: 'electron' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, revealTask: 'x' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, ide: 1 } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, getUpdateState: 'x' } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, checkForUpdates: 123 } }), null);
    assert.equal(host({ __XKEEL_HOST__: { ...bridge, openUpdatePage: {} } }), null);
    assert.equal(host({ __XKEEL_HOST__: 'desktop' }), null);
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
