/**
 * 还没有 Bot 时的对话页：列出本机工具的安装 / 登录方法，装好后点「重新检测」即可开始，无需重启。
 */
import { useContext, useState } from 'react';

import { apiGet, apiPost } from '../lib/api.ts';
import type { ToolStatus } from '../lib/types.ts';
import { CanWrite, ErrorBox, Loadable } from './common.tsx';
import { useAction, useCache, useQuery } from './hooks.tsx';
import { IconRefresh, IconSend } from './Icons.tsx';
import { CopyButton } from './RichText.tsx';
import { useOptionalHarborShell } from './harbor/shell-context.tsx';

const stateText = (t: ToolStatus): string => (t.available ? '可用' : !t.installed ? '未安装' : !t.loggedIn ? '未登录' : (t.unusable ?? '暂不支持'));

export function RedetectButton(props: { primary?: boolean; onDone?: (added: readonly string[]) => void }) {
  const canWrite = useContext(CanWrite);
  const { run, pending, error } = useAction();
  return (
    <>
      <button
        type="button"
        className={`hb-btn ${props.primary ? 'hb-btn-primary' : 'hb-btn-outline'}`}
        data-testid="tools-redetect"
        disabled={!canWrite || pending}
        onClick={() =>
          void run(() => apiPost<{ added: string[] }>('/api/tools/redetect', {}), ['tools', 'overview']).then((r) => {
            if (r) props.onDone?.(r.added);
          })
        }
      >
        <IconRefresh size={14} />
        {pending ? '正在检测…' : '重新检测'}
      </button>
      {error ? <ErrorBox message={error} /> : null}
    </>
  );
}

export function ToolSetup() {
  const cache = useCache();
  const shell = useOptionalHarborShell();
  const tools = useQuery<{ tools: readonly ToolStatus[] }>('tools', () => apiGet('/api/tools'));
  const [checked, setChecked] = useState(false);
  const anyAvailable = tools.status === 'ok' && tools.data.tools.some((t) => t.available);
  const reason = anyAvailable ? '先添加一个 Bot，才能发送消息' : '还没有可用的工具，装好并登录后才能发送消息';
  return (
    <div className="hb-tool-setup" data-testid="tool-setup">
      <div className="hb-tool-setup-body hb-stack">
        <div>
          <h2>{anyAvailable ? '添加一个 Bot 开始对话' : '先准备一个 AI 工具'}</h2>
          <p className="hb-dim">
            {anyAvailable ? '本机已有可用的工具，选一个来创建 Bot。' : 'Bot 靠你本机的 AI 命令行工具工作。在终端装好并登录下面任意一个，再点「重新检测」。'}
          </p>
        </div>
        <Loadable entry={tools} label="工具状态" retry={() => cache.invalidate('tools')}>
          {(d) => (
            <ul className="hb-card hb-tool-list">
              {d.tools.map((t) => {
                const cmd = t.available ? null : !t.installed ? t.hint?.install : !t.loggedIn ? t.hint?.login : null;
                return (
                  <li key={t.key} data-testid={`tool-${t.key}`}>
                    <div className="hb-spread">
                      <strong>{t.label ?? t.key}</strong>
                      <span className={`hb-badge ${t.available ? 'tone-green' : 'tone-dim'}`}>{stateText(t)}</span>
                    </div>
                    {cmd ? (
                      <div className="hb-tool-cmd">
                        <code>{cmd}</code>
                        <CopyButton text={cmd} />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </Loadable>
        <div className="hb-row" style={{ gap: 8 }}>
          <RedetectButton primary={!anyAvailable} onDone={(added) => setChecked(added.length === 0)} />
          {anyAvailable && shell ? (
            <button type="button" className="hb-btn hb-btn-primary" onClick={() => shell.openCreate('hire')}>
              添加 Bot
            </button>
          ) : null}
        </div>
        {checked && !anyAvailable ? (
          <p className="hb-fine" role="status">
            还是没有找到可用的工具。确认安装后在终端运行一次并完成登录，再试。
          </p>
        ) : null}
      </div>
      <div className="hb-tool-setup-composer">
        <textarea aria-label="发送消息" rows={2} disabled placeholder={reason} />
        <button type="button" className="hb-btn hb-btn-primary" disabled title={reason}>
          <IconSend size={14} />
          发送
        </button>
      </div>
    </div>
  );
}
