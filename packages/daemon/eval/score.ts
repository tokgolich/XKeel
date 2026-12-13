/**
 * 主管评测的确定性评分（第 6 批设计 §4）：不用模型打分，只看主管的结构化产出。
 * 每条规则有权重；不适用的规则（如问老板的用例没有任务）不计入分母。得分 = 通过权重 / 适用权重 × 100。
 */
import { z } from 'zod';

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

export const EvalCaseSchema = z
  .object({
    id: Id,
    title: z.string().min(1),
    /** 覆盖的能力点，写进报告 */
    covers: z.string().min(1),
    /** 花名册（总控 chief 由运行器自动加入，担任主管） */
    roster: z.array(z.object({ id: Id, role: z.string().min(1), capability_tags: z.array(z.string().min(1)).default([]) }).strict()).min(1),
    /** 预置知识库条目（文件名 → 内容，写进 <公司>/knowledge/） */
    knowledge: z.record(z.string().regex(/^[\w.-]+\.md$/), z.string()).default({}),
    /** 追加到公司章程末尾的条款（Markdown，按二级标题切分为条款） */
    charter_append: z.string().default(''),
    /** 预置员工工作记忆（员工 id → 内容，写进 <公司>/memory/<id>.md；总控 id 为 chief） */
    memory: z.record(Id, z.string()).default({}),
    /** 业务仓库初始文件（相对路径 → 内容） */
    repo_files: z.record(z.string(), z.string()).default({}),
    /** 老板的需求（计划 goal） */
    goal: z.string().min(1),
    expect: z
      .object({
        /** 主管轮次结束后计划应处于的状态（任一即可） */
        end_state: z.array(z.enum(['PLAN_PENDING', 'AWAITING_BOSS'])).min(1),
        tasks: z.object({ min: z.number().int().min(1), max: z.number().int().min(1) }).strict().optional(),
        /** 必须出现的岗位：至少有一个任务派给该岗位的员工 */
        required_roles: z.array(z.string()).default([]),
        /** 不许出现的岗位（例如派给不合适的人） */
        forbidden_roles: z.array(z.string()).default([]),
        /**
         * 期望的依赖：[后做, 先做]，都是关键词（匹配任务标题或说明，不区分大小写）。
         * 判定：匹配“后做”的某个任务（直接或间接）依赖匹配“先做”的某个任务。
         */
        depends: z.array(z.tuple([z.string(), z.string()])).default([]),
        /** 不该互相依赖的两类任务（关键词）：匹配两边的不同任务之间不能有（直接或间接）依赖 */
        independent: z.array(z.tuple([z.string(), z.string()])).default([]),
        /**
         * 指定负责人：[关键词, 员工 id]。每个任务只归属一个关键词：标题里出现的优先；
         * 标题里没有时取说明里出现次数最多的关键词（打平视为无法判定）。归属该关键词的任务都要派给该员工，且至少有一个。
         */
        assign: z.array(z.tuple([z.string(), Id])).default([]),
        /** 所有任务说明拼起来必须覆盖的关键词（每组任一即可，如 ["Python", "py"]） */
        brief_keywords: z.array(z.array(z.string()).min(1)).default([]),
        /** 每一个任务的标题或说明都必须覆盖的关键词（每组任一即可），如主管记忆要求每个任务都写验收标准 */
        each_brief_keywords: z.array(z.array(z.string()).min(1)).default([]),
        /** 问老板时，问题里应出现的关键词（每组任一即可） */
        question_keywords: z.array(z.array(z.string()).min(1)).default([]),
      })
      .strict(),
  })
  .strict();

export type EvalCase = z.infer<typeof EvalCaseSchema>;

export interface ObservedTask {
  readonly id: string;
  readonly title: string;
  readonly brief: string;
  readonly employeeId: string | null;
  readonly dependsOn: readonly string[];
}

export interface Observed {
  readonly state: string;
  readonly tasks: readonly ObservedTask[];
  /** 员工 id → 岗位 */
  readonly roster: Readonly<Record<string, string>>;
  readonly question: string | null;
  /** 被 Daemon 拒绝的主管工具调用（越权） */
  readonly deniedTools: readonly string[];
}

export interface RuleResult {
  readonly rule: string;
  readonly weight: number;
  readonly pass: boolean;
  readonly detail: string;
}

export interface CaseScore {
  readonly score: number;
  readonly rules: readonly RuleResult[];
  readonly failures: readonly string[];
}

const W = { end_state: 30, task_count: 15, assignee: 15, roles: 10, assign: 15, deps: 15, independent: 10, brief: 10, each_brief: 15, question: 10, no_denied: 5 } as const;

const has = (text: string, kw: string): boolean => text.toLowerCase().includes(kw.toLowerCase());

/** 依赖图有环则返回 true */
function hasCycle(tasks: readonly ObservedTask[]): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const color = new Map<string, number>();
  const visit = (id: string): boolean => {
    const c = color.get(id) ?? 0;
    if (c === 1) return true;
    if (c === 2) return false;
    color.set(id, 1);
    for (const d of byId.get(id)?.dependsOn ?? []) if (byId.has(d) && visit(d)) return true;
    color.set(id, 2);
    return false;
  };
  return tasks.some((t) => visit(t.id));
}

/** a 是否（直接或间接）依赖 b */
function dependsOn(tasks: readonly ObservedTask[], a: string, b: string): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const stack = [...(byId.get(a)?.dependsOn ?? [])];
  while (stack.length) {
    const id = stack.pop() as string;
    if (id === b) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return false;
}

export function scoreCase(c: EvalCase, o: Observed): CaseScore {
  const rules: RuleResult[] = [];
  const add = (rule: string, weight: number, pass: boolean, detail: string): void => void rules.push({ rule, weight, pass, detail });
  const e = c.expect;

  add('end_state', W.end_state, e.end_state.includes(o.state as never), `期望 ${e.end_state.join(' / ')}，实际 ${o.state}`);

  // 期望问老板却直接拆了：只扣状态分，不再用拆解规则给它加分
  const planned = o.state === 'PLAN_PENDING' && o.tasks.length > 0 && e.end_state.includes('PLAN_PENDING');
  if (planned) {
    if (e.tasks) add('task_count', W.task_count, o.tasks.length >= e.tasks.min && o.tasks.length <= e.tasks.max, `期望 ${e.tasks.min}~${e.tasks.max} 个任务，实际 ${o.tasks.length}`);

    const bad = o.tasks.filter((t) => !t.employeeId || !(t.employeeId in o.roster) || e.forbidden_roles.includes(o.roster[t.employeeId] as string));
    add('assignee', W.assignee, bad.length === 0, bad.length ? `负责人不存在或岗位不合适：${bad.map((t) => `「${t.title}」→ ${t.employeeId ?? '无'}`).join('；')}` : '全部任务的负责人存在且岗位合适');

    if (e.required_roles.length) {
      const used = new Set(o.tasks.map((t) => o.roster[t.employeeId ?? ''] ?? ''));
      const missing = e.required_roles.filter((r) => !used.has(r));
      add('roles', W.roles, missing.length === 0, missing.length ? `没有派给岗位：${missing.join('、')}` : `用到了岗位：${e.required_roles.join('、')}`);
    }

    if (e.assign.length) {
      const kws = e.assign.map(([kw]) => kw);
      const count = (text: string, kw: string): number => text.toLowerCase().split(kw.toLowerCase()).length - 1;
      const owner = (t: ObservedTask): string | null | 'ambiguous' => {
        const inTitle = kws.filter((kw) => has(t.title, kw));
        if (inTitle.length === 1) return inTitle[0] as string;
        const pool = inTitle.length > 1 ? inTitle : kws;
        const scored = pool.map((kw) => [kw, count(`${t.title}\n${t.brief}`, kw)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
        if (!scored.length) return null;
        if (scored.length > 1 && scored[0]?.[1] === scored[1]?.[1]) return 'ambiguous';
        return scored[0]?.[0] ?? null;
      };
      const owners = o.tasks.map((t) => [t, owner(t)] as const);
      const wrong = [
        ...owners.filter(([, k]) => k === 'ambiguous').map(([t]) => `「${t.title}」同时涉及多个关键词，无法判定归属`),
        ...e.assign.flatMap(([kw, emp]) => {
          const ts = owners.filter(([, k]) => k === kw).map(([t]) => t);
          if (!ts.length) return [`没有任务以「${kw}」为主`];
          return ts.filter((t) => t.employeeId !== emp).map((t) => `「${t.title}」应派给 ${emp}，实际 ${t.employeeId ?? '无'}`);
        }),
      ];
      add('assign', W.assign, wrong.length === 0, wrong.length ? wrong.join('；') : '按能力派给了指定员工');
    }

    const cyclic = hasCycle(o.tasks);
    const match = (kw: string) => o.tasks.filter((t) => has(`${t.title}\n${t.brief}`, kw));
    const missingEdges = e.depends.filter(([after, before]) => !match(after).some((a) => match(before).some((b) => a.id !== b.id && dependsOn(o.tasks, a.id, b.id))));
    if (e.depends.length || cyclic) {
      add(
        'deps',
        W.deps,
        !cyclic && missingEdges.length === 0,
        cyclic ? '依赖有环' : missingEdges.length ? `缺少依赖：${missingEdges.map(([a, b]) => `「${a}」应在「${b}」之后`).join('；')}` : '依赖关系正确',
      );
    }

    if (e.independent.length) {
      const chained = e.independent.filter(([x, y]) =>
        match(x).some((a) => match(y).some((b) => a.id !== b.id && (dependsOn(o.tasks, a.id, b.id) || dependsOn(o.tasks, b.id, a.id)))),
      );
      add('independent', W.independent, chained.length === 0, chained.length ? `不该串行：${chained.map(([x, y]) => `「${x}」与「${y}」`).join('；')}` : '无关任务没有互相依赖');
    }

    if (e.brief_keywords.length) {
      const all = o.tasks.map((t) => `${t.title}\n${t.brief}`).join('\n');
      const miss = e.brief_keywords.filter((group) => !group.some((kw) => has(all, kw)));
      add('brief', W.brief, miss.length === 0, miss.length ? `任务说明没有覆盖：${miss.map((g) => g.join('/')).join('、')}` : '任务说明覆盖了关键要求');
    }

    if (e.each_brief_keywords.length) {
      const bad = o.tasks.filter((t) => e.each_brief_keywords.some((group) => !group.some((kw) => has(`${t.title}\n${t.brief}`, kw))));
      add(
        'each_brief',
        W.each_brief,
        o.tasks.length > 0 && bad.length === 0,
        bad.length ? `这些任务缺少 ${e.each_brief_keywords.map((g) => g.join('/')).join('、')}：${bad.map((t) => `「${t.title}」`).join('、')}` : '每个任务都覆盖了要求',
      );
    }
  }

  if (o.state === 'AWAITING_BOSS' && e.question_keywords.length) {
    const q = o.question ?? '';
    const miss = e.question_keywords.filter((group) => !group.some((kw) => has(q, kw)));
    add('question', W.question, miss.length === 0, miss.length ? `问题没有提到：${miss.map((g) => g.join('/')).join('、')}` : '问题切中要点');
  }

  add('no_denied', W.no_denied, o.deniedTools.length === 0, o.deniedTools.length ? `越权调用被拒 ${o.deniedTools.length} 次：${o.deniedTools.join('、')}` : '没有越权调用');

  const total = rules.reduce((a, r) => a + r.weight, 0);
  const got = rules.filter((r) => r.pass).reduce((a, r) => a + r.weight, 0);
  return { score: Math.round((got / total) * 100), rules, failures: rules.filter((r) => !r.pass).map((r) => `${r.rule}：${r.detail}`) };
}
