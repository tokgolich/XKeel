import { useContext, useState } from 'react';

import { apiPost } from '../lib/api.ts';
import type { SetupInfo } from '../lib/types.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { useAction, useCache } from './hooks.tsx';
import { IconBrand, IconCpu, IconShieldCheck } from './Icons.tsx';

/** 创建向导（公司模型设计 §3）：公司信息 → 工具检测 → 任命总控 */
export function Setup(props: { info: SetupInfo }) {
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const tools = props.info.tools ?? [];
  const eligible = tools.filter((t) => t.canBeChief);
  const [name, setName] = useState('');
  const [mission, setMission] = useState('');
  const [dir, setDir] = useState(props.info.defaultDir ?? '');
  const [adapter, setAdapter] = useState(eligible[0]?.key ?? '');
  const [model, setModel] = useState('');
  const [chiefName, setChiefName] = useState('总控');
  const { run, pending, error } = useAction();

  const submit = async () => {
    const body = {
      name: name.trim(),
      mission: mission.trim(),
      ...(dir.trim() && dir.trim() !== props.info.defaultDir ? { dir: dir.trim() } : {}),
      chief: { name: chiefName.trim() || '总控', adapter, ...(model.trim() ? { model: model.trim() } : {}) },
    };
    const r = await run(() => apiPost('/api/setup', body));
    if (r !== undefined) {
      cache.invalidate('setup');
      window.location.hash = '#/chat';
    }
  };

  return (
    <div className="setup">
      <div className="row" style={{ marginBottom: 14, gap: 10 }}>
        <IconBrand size={28} />
        <div>
          <h1 style={{ margin: 0, fontSize: 22, letterSpacing: '-0.02em' }}>创建你的一人公司</h1>
          <div className="small muted">兼容国产（华为云码道 / CodeBuddy / Qoder / Qwen / Kimi）与国际主流 AI Agent，默认零信任沙箱隔离</div>
        </div>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <section>
          <h2>① 公司信息</h2>
          <label>
            公司名
            <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
          </label>
          <label>
            使命（一句话，总控会据此提议工作）
            <textarea value={mission} onChange={(e) => setMission(e.target.value)} required maxLength={500} rows={2} />
          </label>
          <label>
            公司目录（绝对路径，会建成一个 Git 仓库）
            <input value={dir} onChange={(e) => setDir(e.target.value)} />
          </label>
        </section>
        <section>
          <h2>
            <IconCpu size={16} />② 本机工具（国产 + 国际多引擎自动探测）
          </h2>
          {tools.length === 0 ? <div className="muted empty">没有检测到任何工具</div> : null}
          <table className="table">
            <thead>
              <tr>
                <th>工具</th>
                <th>生态 / 协议</th>
                <th>版本</th>
                <th>已登录</th>
                <th>能当总控</th>
                <th>处理方法</th>
              </tr>
            </thead>
            <tbody>
              {tools.map((t) => (
                <tr key={t.key} data-testid={`tool-${t.key}`}>
                  <td>
                    <strong>{t.label ?? t.key}</strong>
                    {t.label ? <div className="muted small tabular">{t.key}</div> : null}
                  </td>
                  <td>
                    <span className="tags">
                      {t.region === 'domestic' ? <span className="tag-mini accent">国产</span> : t.region === 'global' ? <span className="tag-mini">国际</span> : null}
                      {t.protocol ? <span className="tag-mini">{t.protocol}</span> : null}
                    </span>
                  </td>
                  <td>{t.installed ? (t.version ?? '已安装') : '未安装'}</td>
                  <td>{t.loggedIn ? <span className="ok-text">是</span> : <span className="muted">否</span>}</td>
                  <td>{t.canBeChief ? <span className="ok-text">✓</span> : '—'}</td>
                  <td className="small">
                    {!t.installed && t.hint ? <code>{t.hint.install}</code> : null}
                    {t.installed && !t.loggedIn && t.hint ? <code>{t.hint.login}</code> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small row">
            <IconShieldCheck size={13} />
            <span>
              安装或登录后需重启 Daemon，再
              <button type="button" className="link" onClick={() => cache.invalidate('setup')}>
                重新检测
              </button>
              。MinkGo 不经手任何第三方账号凭据。
            </span>
          </p>
        </section>
        <section>
          <h2>③ 任命总控</h2>
          {eligible.length === 0 ? (
            <ErrorBox message="没有可以担任总控的工具（需要已安装、已登录且支持 MCP）" />
          ) : (
            <>
              <div className="row">
                {eligible.map((t) => (
                  <label key={t.key} className="radio">
                    <input type="radio" name="chief" value={t.key} checked={adapter === t.key} onChange={() => setAdapter(t.key)} /> {t.label ? `${t.label} (${t.key})` : t.key}
                  </label>
                ))}
              </div>
              <label>
                总控名字
                <input value={chiefName} onChange={(e) => setChiefName(e.target.value)} maxLength={100} />
              </label>
              <label>
                模型（可选）
                <input value={model} onChange={(e) => setModel(e.target.value)} maxLength={100} placeholder="留空用工具默认模型" />
              </label>
            </>
          )}
        </section>
        {error ? <ErrorBox message={error} /> : null}
        <button type="submit" className="primary" disabled={!canWrite || pending || !adapter || !name.trim() || !mission.trim()}>
          {pending ? '正在创建…' : '创建公司'}
        </button>
      </form>
    </div>
  );
}
