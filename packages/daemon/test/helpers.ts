/**
 * 测试夹具：临时 Git 仓库 + 公司配置目录。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: cwd,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim();
}

/** 建一个带初始提交的仓库，main 分支在主工作区检出 */
export function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  writeFileSync(path.join(dir, '.gitignore'), '.env.local\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

export interface CompanyFixture {
  readonly companyDir: string;
  readonly repo: string;
}

export function makeCompany(
  root: string,
  opts: {
    repo?: string;
    verifyCmd?: string;
    global?: number;
    perAdapterDefault?: number;
    managerAdapter?: string;
    employees?: Array<{ id: string; adapter: string; archived?: boolean }>;
    copy?: string[];
  } = {},
): CompanyFixture {
  const companyDir = path.join(root, 'company');
  const repo = opts.repo ?? makeRepo(path.join(root, 'repo'));
  const cfg = path.join(companyDir, '.minkgo');
  mkdirSync(path.join(cfg, 'projects'), { recursive: true });
  mkdirSync(path.join(cfg, 'employees'), { recursive: true });
  writeFileSync(
    path.join(cfg, 'company.yaml'),
    `name: 测试公司\nconcurrency:\n  global: ${opts.global ?? 4}\n  perAdapterDefault: ${opts.perAdapterDefault ?? 2}\n`,
  );
  const verify = opts.verifyCmd ? `verify_cmd: ${JSON.stringify(opts.verifyCmd)}\n` : '';
  const copy = opts.copy?.length ? `worktree:\n  copy:\n${opts.copy.map((c) => `    - ${c}`).join('\n')}\n` : '';
  writeFileSync(
    path.join(cfg, 'projects', 'demo.yaml'),
    `id: demo\nname: 演示项目\nrepo: ${JSON.stringify(repo)}\ntargetBranch: main\nmanager: mgr\n${verify}${copy}`,
  );
  writeFileSync(path.join(cfg, 'employees', 'mgr.yaml'), `id: mgr\nname: 主管\nrole: manager\nadapter: ${opts.managerAdapter ?? 'stub-mgr'}\n`);
  for (const e of opts.employees ?? [{ id: 'dev', adapter: 'stub-dev' }]) {
    writeFileSync(
      path.join(cfg, 'employees', `${e.id}.yaml`),
      `id: ${e.id}\nname: 员工 ${e.id}\nrole: developer\nadapter: ${e.adapter}\n${e.archived ? 'archived: true\n' : ''}`,
    );
  }
  return { companyDir, repo };
}
