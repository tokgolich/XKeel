# 主管评测用例（`manager-eval/`）

RFC §5 双轨回归门禁的第二轨（第一轨是 `../fsm-golden/`）：用固定用例 + 确定性评分比较主管的拆解能力。说明、评分规则与历次结果见 [`docs/20261202-主管评测记录.md`](../../docs/20261202-主管评测记录.md)。

| 路径 | 内容 |
|---|---|
| `cases/<id>.yaml` | 用例：花名册、业务仓库初始文件、老板需求、期望。Schema 为 `packages/daemon/eval/score.ts` 中的 `EvalCaseSchema`，`npm test` 会校验全部用例 |
| `results/<日期>-<适配器>.json` | 每次真实运行的结果：各用例得分、不合格项、拆出的任务、问老板的问题、轮次与 Token / 金额 |

用例可预置知识库（`knowledge`）、章程条款（`charter_append`）和员工工作记忆（`memory`，员工 id → 内容，总控为 `chief`）；`each_brief_keywords` 要求**每一个**任务都覆盖某组关键词（如 `memory-acceptance`：主管记忆要求每个任务写验收标准）。

新增用例：文件名与 `id` 一致；期望只写能客观判定的内容（状态、任务数区间、岗位、依赖关键词、说明关键词）。不要写只有模型才能判断的要求。
