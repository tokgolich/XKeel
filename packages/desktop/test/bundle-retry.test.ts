import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolvePlatformBuildSpec, runWithRetry, tauriSteps } from '../scripts/cargo.ts';

describe('桌面打包重试', () => {
  it('macOS 只重试打包，编译只跑一次；其他平台仍是一条命令、不重试', () => {
    const mac = tauriSteps(resolvePlatformBuildSpec('x86_64-apple-darwin'), ['--verbose']);
    assert.deepEqual(mac, [
      { args: ['tauri', 'build', '--no-bundle', '--config', 'tauri.bundle.macos.conf.json', '--target', 'x86_64-apple-darwin', '--verbose'], attempts: 1 },
      { args: ['tauri', 'bundle', '--bundles', 'app,dmg', '--config', 'tauri.bundle.macos.conf.json', '--target', 'x86_64-apple-darwin'], attempts: 3 },
    ]);
    assert.deepEqual(tauriSteps(resolvePlatformBuildSpec(undefined, 'win32', 'x64'), []), [
      { args: ['tauri', 'build', '--bundles', 'nsis', '--config', 'tauri.bundle.windows.conf.json'], attempts: 1 },
    ]);
  });

  it('偶发失败会等待后重试，成功即停', () => {
    let calls = 0;
    const waits: number[] = [];
    runWithRetry(() => {
      calls += 1;
      if (calls < 3) throw new Error('Resource busy');
    }, 3, (ms) => waits.push(ms));
    assert.equal(calls, 3);
    assert.equal(waits.length, 2);
    assert.ok(waits.every((ms) => ms > 0));
  });

  it('一直失败时按上限停止并抛出最后的错误，不会当成成功', () => {
    let calls = 0;
    const fail = (attempts: number): void =>
      runWithRetry(() => {
        calls += 1;
        throw new Error(`第 ${calls} 次失败`);
      }, attempts, () => undefined);
    assert.throws(() => fail(3), /第 3 次失败/);
    calls = 0;
    assert.throws(() => fail(1), /第 1 次失败/);
    assert.equal(calls, 1);
  });
});
