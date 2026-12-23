/**
 * 换目录页：工作区平时自动准备好，只有默认目录被别的文件占用或不可写时才会看到这里。
 */
import '../styles/harbor-base.css';

import { useContext, useState } from 'react';

import { apiPost } from '../lib/api.ts';
import { suggestDir } from '../lib/bots.ts';
import type { SetupInfo } from '../lib/types.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { useAction, useCache } from './hooks.tsx';
import { IconHarborLogo } from './Icons.tsx';

export function Setup(props: { info: SetupInfo }) {
  const { info } = props;
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const [dir, setDir] = useState(info.reason === 'dir_unwritable' ? '' : suggestDir(info.defaultDir ?? ''));
  const { run, pending, error } = useAction();

  const submit = async () => {
    const r = await run(() => apiPost('/api/setup', { dir: dir.trim() }));
    if (r !== undefined) {
      cache.invalidate('setup');
      window.location.hash = '#/chat';
    }
  };

  return (
    <div className="setup xkharbor xkharbor-setup">
      <div className="hb-setup-wrap">
        <div className="hb-setup-header">
          <span className="hb-logo" style={{ width: 38, height: 38, borderRadius: 11 }} aria-hidden="true">
            <IconHarborLogo size={24} />
          </span>
          <div className="hb-fill">
            <h1 style={{ fontSize: 22, letterSpacing: '-0.02em' }}>换一个目录存放工作区</h1>
            <div className="hb-fine">XKeel 会把 Bot 和项目的配置放在这个目录里。</div>
          </div>
        </div>
        <form
          className="hb-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <section className="hb-setup-card" data-testid="setup-dir-conflict">
            <p>{info.message ?? `目录 ${info.defaultDir ?? ''} 不能用作工作区。`}</p>
            <label className="hb-setup-field">
              新目录（绝对路径，不存在会自动创建）
              <input value={dir} onChange={(e) => setDir(e.target.value)} required />
            </label>
          </section>
          {error ? <ErrorBox message={error} /> : null}
          <div className="hb-row" style={{ justifyContent: 'flex-end' }}>
            <button type="submit" className="primary hb-btn hb-btn-primary" disabled={!canWrite || pending || !dir.trim()}>
              {pending ? '正在准备…' : '使用这个目录'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
