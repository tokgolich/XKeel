/**
 * 创建向导（公司模型设计 §3 + Harbor 清爽卡片质感）：
 * 保留全部 8 款工具探测、生态/协议标签、自定义公司目录与模型选择，以及全部既有表单标签与 data-testid。
 */
import '../styles/harbor-base.css';

import { useContext, useState } from 'react';

import { apiPost } from '../lib/api.ts';
import type { SetupInfo } from '../lib/types.ts';
import { CanWrite, ErrorBox } from './common.tsx';
import { useAction, useCache } from './hooks.tsx';
import { IconCpu, IconHarborLogo, IconShieldCheck } from './Icons.tsx';

export function Setup(props: { info: SetupInfo }) {
  const cache = useCache();
  const canWrite = useContext(CanWrite);
  const tools = props.info.tools ?? [];
  const eligible = tools.filter((t) => t.canBeChief);
  const installedCount = tools.filter((t) => t.installed).length;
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
    <div className="setup xkharbor xkharbor-setup">
      <div className="hb-setup-wrap">
        <div className="hb-setup-header">
          <span className="hb-logo" style={{ width: 38, height: 38, borderRadius: 11 }} aria-hidden="true">
            <IconHarborLogo size={24} />
          </span>
          <div className="hb-fill">
            <h1 style={{ fontSize: 22, letterSpacing: '-0.02em' }}>创建你的一人公司</h1>
            <div className="hb-fine">
              兼容国产（华为云码道 / CodeBuddy / Qoder / Qwen / Kimi）与国际主流 AI Agent，默认零信任沙箱隔离
            </div>
          </div>
          {tools.length > 0 ? (
            <span className="hb-badge tone-green hb-tabular">
              已就绪 {eligible.length} / {tools.length} 款工具
            </span>
          ) : null}
        </div>

        <form
          className="hb-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <section className="hb-setup-card">
            <h2>① 公司信息</h2>
            <label className="hb-setup-field">
              公司名
              <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} placeholder="例如：屿光工作室" />
            </label>
            <label className="hb-setup-field">
              使命（一句话，总控会据此提议工作）
              <textarea
                value={mission}
                onChange={(e) => setMission(e.target.value)}
                required
                maxLength={500}
                rows={2}
                placeholder="例如：围绕核心产品持续交付高质量功能与文档"
              />
            </label>
            <label className="hb-setup-field">
              公司目录（绝对路径，会建成一个 Git 仓库）
              <input value={dir} onChange={(e) => setDir(e.target.value)} />
            </label>
          </section>

          <section className="hb-setup-card">
            <div className="hb-spread" style={{ marginBottom: 12 }}>
              <h2 style={{ margin: 0 }}>
                <IconCpu size={16} />② 本机工具（国产 + 国际多引擎自动探测）
              </h2>
              <span className="hb-fine hb-tabular">已安装 {installedCount} 款</span>
            </div>
            {tools.length === 0 ? (
              <div className="hb-empty">没有检测到任何工具</div>
            ) : (
              <div className="hb-setup-table-wrap">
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
                          {t.label ? <div className="hb-fine hb-tabular">{t.key}</div> : null}
                        </td>
                        <td>
                          <span className="hb-wrap" style={{ gap: 5 }}>
                            {t.region === 'domestic' ? (
                              <span className="hb-badge tone-green">国产</span>
                            ) : t.region === 'global' ? (
                              <span className="hb-badge tone-dim">国际</span>
                            ) : null}
                            {t.protocol ? <span className="hb-badge tone-cold">{t.protocol}</span> : null}
                          </span>
                        </td>
                        <td className="hb-tabular">{t.installed ? (t.version ?? '已安装') : '未安装'}</td>
                        <td>{t.loggedIn ? <span className="hb-badge tone-green">是</span> : <span className="hb-dim">否</span>}</td>
                        <td>{t.canBeChief ? <span className="hb-badge tone-green">✓</span> : '—'}</td>
                        <td className="hb-fine">
                          {!t.installed && t.hint ? <code>{t.hint.install}</code> : null}
                          {t.installed && !t.loggedIn && t.hint ? <code>{t.hint.login}</code> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="hb-fine hb-row" style={{ marginTop: 10, gap: 6 }}>
              <IconShieldCheck size={14} />
              <span>
                安装或登录后需重启 Daemon，再
                <button type="button" className="link hb-btn hb-btn-link" onClick={() => cache.invalidate('setup')}>
                  重新检测
                </button>
                。XKeel 不经手任何第三方账号凭据。
              </span>
            </p>
          </section>

          <section className="hb-setup-card">
            <h2>③ 任命总控</h2>
            {eligible.length === 0 ? (
              <ErrorBox message="没有可以担任总控的工具（需要已安装、已登录且支持 MCP）" />
            ) : (
              <>
                <div className="hb-chief-radios">
                  {eligible.map((t) => (
                    <label key={t.key} className={`radio hb-chief-radio ${adapter === t.key ? 'is-selected' : ''}`}>
                      <input type="radio" name="chief" value={t.key} checked={adapter === t.key} onChange={() => setAdapter(t.key)} />
                      <span>{t.label ? `${t.label} (${t.key})` : t.key}</span>
                    </label>
                  ))}
                </div>
                <label className="hb-setup-field">
                  总控名字
                  <input value={chiefName} onChange={(e) => setChiefName(e.target.value)} maxLength={100} />
                </label>
                <label className="hb-setup-field">
                  模型（可选）
                  <input value={model} onChange={(e) => setModel(e.target.value)} maxLength={100} placeholder="留空用工具默认模型" />
                </label>
              </>
            )}
          </section>

          {error ? <ErrorBox message={error} /> : null}

          <div className="hb-row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="submit"
              className="primary hb-btn hb-btn-primary"
              disabled={!canWrite || pending || !adapter || !name.trim() || !mission.trim()}
            >
              {pending ? '正在创建…' : '创建公司'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
