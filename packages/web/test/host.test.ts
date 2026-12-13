import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { host, hostError } from '../src/lib/host.ts';

const ok = () => Promise.resolve();
const bridge = { kind: 'desktop', version: '0.1.0', ide: null, revealTask: ok, openTaskInIde: ok, openExternal: ok };

describe('HostBridge 识别', () => {
  it('浏览器模式（没有注入）为 null', () => {
    assert.equal(host({}), null);
    assert.equal(host(globalThis), null);
  });
  it('形状正确才认', () => {
    assert.equal(host({ __MINKGO_HOST__: bridge }), bridge);
    assert.equal(host({ __MINKGO_HOST__: { ...bridge, ide: 'VS Code' } })?.ide, 'VS Code');
    assert.equal(host({ __MINKGO_HOST__: { ...bridge, kind: 'electron' } }), null);
    assert.equal(host({ __MINKGO_HOST__: { ...bridge, revealTask: 'x' } }), null);
    assert.equal(host({ __MINKGO_HOST__: { ...bridge, ide: 1 } }), null);
    assert.equal(host({ __MINKGO_HOST__: 'desktop' }), null);
  });
  it('壳的错误转成一句话', () => {
    assert.equal(hostError('工作区目录已不存在'), '工作区目录已不存在');
    assert.equal(hostError(new Error('x')), 'x');
    assert.equal(hostError(undefined), '桌面壳没能完成这个操作');
  });
});
