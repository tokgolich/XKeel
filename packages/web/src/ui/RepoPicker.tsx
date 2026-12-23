/**
 * 选择本机仓库：桌面端用系统目录框，浏览器和旧版桌面壳手填路径。
 * 名称、ID、目标分支由 Daemon 补齐，已登记的仓库直接复用；目录能不能用也由 Daemon 判断并说明原因。
 */
import { useState, type ReactNode } from 'react';

import { apiPost } from '../lib/api.ts';
import { host, hostError } from '../lib/host.ts';
import { ErrorBox } from './common.tsx';
import { useAction } from './hooks.tsx';

export interface PickedProject {
  readonly id: string;
  readonly name: string;
}

const PICK = '__pick_repo__';

/** 项目下拉的公共选项。刚登记的项目在概览刷新前也要能显示出来 */
export function ProjectOptions(props: { projects: readonly PickedProject[]; picked: PickedProject | null }) {
  const { picked } = props;
  const list = picked && !props.projects.some((p) => p.id === picked.id) ? [...props.projects, picked] : props.projects;
  return (
    <>
      {list.map((p) => (
        <option key={p.id} value={p.id}>{p.name}</option>
      ))}
      <option value={PICK}>＋ 选择本机仓库…</option>
    </>
  );
}

export function useRepoPicker(onPicked: (p: PickedProject) => void): {
  readonly picked: PickedProject | null;
  /** 直接打开选择 */
  open(): void;
  /** 选中的是「选择本机仓库」时打开选择并返回 true */
  intercept(value: string): boolean;
  /** 填路径的一行和错误提示，由调用方决定放哪 */
  readonly row: ReactNode;
} {
  const { run, pending, error, clearError } = useAction();
  const [picked, setPicked] = useState<PickedProject | null>(null);
  const [typing, setTyping] = useState(false);
  const [dir, setDir] = useState('');
  const [hostFailed, setHostFailed] = useState<string | null>(null);

  const register = async (repo: string) => {
    if (!repo.trim() || pending) return;
    const r = await run(() => apiPost<{ project: PickedProject }>('/api/projects/from-repo', { repo: repo.trim() }), ['overview', 'project-trust']);
    if (!r) return;
    setPicked(r.project);
    setTyping(false);
    setDir('');
    onPicked(r.project);
  };

  const open = async () => {
    clearError();
    setHostFailed(null);
    const h = host();
    if (!h?.pickDirectory) return setTyping(true);
    try {
      const chosen = await h.pickDirectory();
      if (chosen) await register(chosen);
    } catch (e) {
      setHostFailed(hostError(e));
      setTyping(true);
    }
  };

  const message = hostFailed ?? error;
  return {
    picked,
    open: () => void open(),
    intercept: (value) => {
      if (value !== PICK) return false;
      void open();
      return true;
    },
    row:
      typing || message ? (
        <div className="repo-picker" data-testid="repo-picker">
          {typing ? (
            <div className="repo-picker-row">
              <input
                aria-label="本机仓库路径"
                placeholder="仓库的完整路径，如 /Users/you/my-repo"
                value={dir}
                autoFocus
                disabled={pending}
                onChange={(e) => setDir(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.key !== 'Enter') return;
                  // 可能嵌在输入框的表单里，回车只登记仓库
                  e.preventDefault();
                  void register(dir);
                }}
              />
              <button type="button" disabled={pending || !dir.trim()} onClick={() => void register(dir)}>{pending ? '检查中…' : '使用这个仓库'}</button>
              <button type="button" className="ghost" disabled={pending} onClick={() => { setTyping(false); setHostFailed(null); clearError(); }}>取消</button>
            </div>
          ) : null}
          {message ? <ErrorBox message={message} /> : null}
        </div>
      ) : null,
  };
}
