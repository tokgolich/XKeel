# XKeel 架构设计规格（RFC v1.0 · A 档定稿）

- **日期**：2026-12-01（2026-12-02 融合二审安全/状态机/集成分支修订与第二轮 Spike 实证；同日按三审补：安全保证边界与 OS 级沙箱 §6.4、FSM 缺口）
- **状态**：`A 档定稿 v1.0 —— 老板已于 2026-12-02 签字确认（已吸收三轮 Claude 红队评审与本机 8 项实测摸底/Spike）；进入 v0.1 脚手架开发。后续变更须走 A 档增量修订`
- **增量修订**：
  - 2026-12-02 老板确认《[公司模型与 v0.1 产品闭环设计](./20261202-公司模型与v0.1产品闭环设计.md)》（下称“公司模型修订”），涉及 §1.1、§3.3、§4.2、§7.3、§8.1、§8.2，各处已就地标注；
  - 2026-12-16 经 `ADR-0001` 与 M1 过夜续航设计确认增量修订（下称“M1 增量”）：定位校准为“睡前派活，醒来验收”的本机多 Agent 无人值守协作与编排控制平面，涉及 §4.2（`AUTO_RESUME`）、§5（v9 信任与续跑表列）、§6.3（风控漏判修复与三档执行模式）与 §6.4（H4 信号/Mach/Unix Socket 加固与隔离缓存原语），各处已就地标注。
- **前置依据与评审链**：
  - 全景生态调研：[20261201-同类开源项目调研.md](./20261201-同类开源项目调研.md)
  - 双巨头（Paperclip / Orca）拆解：[20261201-头部标杆拆解-Paperclip与Orca.md](./20261201-头部标杆拆解-Paperclip与Orca.md)
  - 进阶标杆拆解：[20261201-进阶标杆拆解-OpenRig-AgentTeams-cchaha.md](./20261201-进阶标杆拆解-OpenRig-AgentTeams-cchaha.md)
  - 跨 AI 两轮红队评审（Claude）：[20261201-架构RFC评审意见-Claude.md](./20261201-架构RFC评审意见-Claude.md)
  - 本机工具实测与安全 Spike 报告：[20261201-本机Agent适配能力摸底.md](./20261201-本机Agent适配能力摸底.md)

---

## 1. 产品定位、核心约束与反臃肿红线

### 1.1 一句话定位
**XKeel** 是一个面向**一人公司创始人（懂一点技术，本机能装好并登录 AI Agent 工具）**的**通用“一人 AI 公司”本地总控台**，不为具体业务定制（先自用高频打磨，成熟后开源；公司模型修订）：将本机已安装的本地 AI Agent 工具（v0.1 首批 `Claude Code`、`Antigravity ACP`、`Codex`（Codex 须先复测），可按适配器扩展）编组为公司与项目团队，任命真实本地 Agent 担任主管，由老板下达目标、主管负责规划与验收、控制平面确定性调度员工在隔离 Worktree 中协同交付。

### 1.2 核心架构哲学
**把“思考、拆解与验货判断”交给主管 Agent（大脑），把“DAG 派发、物理隔离、风险判定、确定性测试门禁、状态机、审批鉴权与防暴走护栏”锁死在控制平面（操作系统）。**

### 1.3 已锁定的反臃肿红线
1. **不做重型企业 ERP**：拒绝百表 Postgres 与冷启动心跳割裂，坚持本地单文件 SQLite WAL + Git 友好 YAML/Markdown。
2. **绝不自造代码编辑器 / LSP**：专注指挥台、任务流、Diff 审阅与审批，手改一键 `Open in IDE`。
3. **绝不用 PTY 模拟粘贴回车 + 定时刮屏作主力通道**：全面淘汰无结构化输出的 Tier 3 通用 CLI，全部走原生 ACP JSON-RPC 或结构化 `stream-json`。
4. **本地优先 + 零信任同用户安全边界**：默认仅监听 `127.0.0.1`；高危审批凭据与落盘 Token 彻底分离（仅认内存会话 Cookie），所有源码、凭据与执行均留在本机（未来若支持局域网远程访问，须另走 A 档安全设计）。

---

## 2. 总体架构与技术栈定稿

### 2.1 同一内核 × 双端外壳

```text
┌─────────────────────────────────────┐    ┌──────────────────────────────────────┐
│    Web 控制台（v0.1 先行落地）        │    │   Tauri v2 原生桌面端（v0.2 套壳）     │
│    React + Vite · 127.0.0.1:3737    │    │   复用同一套前端 + 菜单栏托盘/原生通知  │
└──────────────────┬──────────────────┘    └──────────────────┬───────────────────┘
                   │   HTTP API + SSE 增量事件流（高危写操作仅认内存 HttpOnly Cookie）
                   │   极少数宿主动作走薄接口 HostBridge（打开 IDE / 选目录 / 通知）
                   └────────────────────┬─────────────────────┘
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────────┐
│                 XKeel Local Daemon（TypeScript · Node.js v26+）                  │
│  ┌──────────────┐  ┌───────────────────┐  ┌──────────────────┐  ┌─────────────┐  │
│  │ 组织与配置层  │  │ 事件驱动调度内核   │  │ 安全与风控门禁    │  │ 控制原语层   │  │
│  │ Company/Proj │  │ Short-Turn Manager│  │ risk-policy/HITL │  │ HTTP API +  │  │
│  │ Role/Snapshot│  │ Per-Plan Lock/DAG │  │ 沙箱Verify/禁推  │  │ Manager MCP │  │
│  └──────────────┘  └───────────────────┘  └──────────────────┘  └─────────────┘  │
│  ┌────────────────────────────────────────────────────────────────────────────┐  │
│  │ 双轨存储：.xkeel/ YAML+MD（配置唯一真相）+ ~/.xkeel/xkeel.db（node:sqlite）│  │
│  │          + ~/.xkeel/runs/*.jsonl（原始事件流归档，定期清理）                 │  │
│  └────────────────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────┬──────────────────────────────────────────┘
                                        │ 统一 AgentRuntimeAdapter（含能力声明）
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────────┐
│                        员工与主管适配层（本机实测全项锁定）                        │
│  [Tier 1: 原生 ACP]        [Tier 2: Headless + Guard]         [零成本回归替身]    │
│  AgyAcpAdapter (v0.1 ✅)   ClaudeAdapter (v0.1 ✅)            StubAdapter (v0.1)  │
│  CodexAdapter (v0.1 ✅, app-server JSON-RPC)                                       │
└──────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 技术栈定稿与开源活跃度核验（实测日期：2026-12-01 / 2026-12-02）

| 层级 | 选型 | 实测依据 / GitHub Star 与最近更新 | 选型理由 |
|---|---|---|---|
| **运行时与语言** | TypeScript + Node.js（本机 `v26.13.0`） | — | 官方 MCP/ACP SDK 一等生态；前后端共享 Zod Schema；多子进程流式 I/O 与 SSE 天然契合 |
| **SQLite 运行态** | **Node 原生 `node:sqlite`**（锁定） | 本机实测 SQLite `3.54.1` 无实验性告警可用 | 零 C++ 原生编译依赖、WAL 模式零运维；`WiseLibs/better-sqlite3`（7.6k · `2026-11-14`）仅作低版本 Node 备选 |
| **HTTP / SSE 引擎** | `honojs/hono` | 33.2k · `2026-12-01` | 轻量、标准 Web Fetch/SSE API、TypeScript 类型极佳；**不引入 `@hono/node-server`**（约 0.7k Star，不在批准清单内），由 `packages/daemon/src/http/node-server.ts` 自研约 80 行适配层（2026-12-02 实现期决定） |
| **Schema 校验** | `colinhacks/zod` | 44.5k · `2026-11-22` | 配置文件热加载校验、API/MCP/TaskResult 契约唯一来源 |
| **MCP 服务端** | `modelcontextprotocol/typescript-sdk` | 13.9k · `2026-11-30` | 官方 Streamable HTTP MCP SDK，已实测跑通 Claude（主管 + Guard）与 Agy ACP |
| **YAML 配置解析** | `nodeca/js-yaml` | 6.6k · `2026-10-27` | 2026-12-02 实现期新增（老板确认）：解析 `<company-dir>/.xkeel/*.yaml`；只用默认安全 schema，不执行自定义类型。备选 `eemeli/yaml`（1.7k）星数较低未选 |
| **前端 / 桌面壳** | React + `vitejs/vite` / `tauri-apps/tauri`（v0.2） | Vite 84.3k · `2026-12-01`；Tauri 113.4k · `2026-12-01` | 极速热更新与双端同源复用；v0.2 再评估 Node SEA / Bun compile 打包 sidecar。第 5 批实现期（老板 2026-12-02 确认）：`react@19.3.1`（facebook/react 253.0k · `2026-12-02`）、`vite@8.4.1`；**不引入** `@vitejs/plugin-react`（1.2k Star）；浏览器端到端测试引入开发依赖 `@playwright/test@1.65.2`（microsoft/playwright 101.6k · `2026-12-02`），详见 `docs/20261202-Web控制台设计.md` |

### 2.3 进程生命周期与健壮性要求
- **独立进程组管理**：所有子 Agent 与 `verify_cmd` 均以 `detached: true` 启动独立进程组，取消或超时统一 `kill(-pgid)` 回收整棵进程树。
- **优雅关闭与冷启动恢复**：Daemon 退出时清理全部子进程；启动时扫描 SQLite 中残留的 `RUNNING` / `VERIFYING` 记录并核验 PID，失联任务统一转为 `INTERRUPTED` 并通知老板决定重试或取消。

---

## 3. 主管执行模型与核心调度架构

### 3.1 事件驱动的短轮次唤醒 + Per-Plan 互斥锁
主管与员工一样是本地 CLI / ACP 会话，**主管绝不阻塞进程空等员工执行或老板回复**：

```text
老板发需求 ──► 获取 Per-Plan 锁 ──► 主管轮次 #1（物理只读调研 → plan_propose）──► 退出释锁
老板批准   ──► Control Plane 创建集成分支 xkeel/plan-<id> ──► 按 DAG 确定性派发员工
员工交卷   ──► Control Plane 在沙箱内跑 verify_cmd 确定性门禁
                ├─ 红灯且未超重做上限 ──► 自动附真实报错打回原员工自修（省主管唤醒）
                └─ 绿灯 / 需澄清 / 异常 ──► 入该 Plan 事件队列（Debounce 3~5s）
                                                │（若主管轮次运行中则排队等待，绝不并发 resume）
                                                ▼
             获取 Per-Plan 锁 ──► 主管轮次 #N（注入 PlanState 增量）──► task_inspect / task_review_decision / ask_boss ──► 退出释锁
全部通过   ──► 主管汇总轮次 ──► READY_FOR_BOSS（老板审 Diff 并确认将集成分支合并进主分支）
```

关键工程规则：
1. **Per-Plan 串行互斥锁 + 事件队列**：同一个 Plan 任意时刻**至多运行 1 个主管轮次**；若主管轮次运行期间有新事件到达，一律写入该 Plan 的事件队列，待当前轮次退出后再合并触发下一次唤醒，彻底避免对同一 `sessionId` 并发 `resume`。
2. **并发槽位统一计数**：全局并发上限**计入主管轮次**；同时 v0.1 增加**单适配器并发上限**（每个适配器类型一个整数上限配置，如默认 `2`），防止同一订阅下主管与员工并发打爆 429。
3. **派发权归控制平面**：已批准 Plan 内的子任务由 Daemon 按 DAG 确定性派发；**超出已批准计划的新增任务必须重新调用 `plan_propose` 过 Plan Gate**（防 Prompt 注入扩大范围）。

### 3.2 主管会话生命周期：SSOT 账本 + 优先 Resume 策略
- **唯一真相（SSOT）在 Daemon**：每个 Plan 在 SQLite 中维护结构化 `PlanState`（目标、已批准 DAG、集成分支状态、各任务最新 `TaskResult` 与 Verify 实测摘要、决策日志、`boss_overrides[]`）。
- **同 Plan 优先 Resume + 随时可冷切**：
  - 同一 Plan 内优先 `resume` 主管会话（`Claude --resume` 与 `Agy ACP session/resume` 均已实测通过）；
  - 所有增量事件与 `boss_overrides` **一律通过 User Message 注入**（避开 Claude `--system-prompt-snapshot` 默认锁定）；
  - 当会话达到上下文阈值、`resume` 异常、或需要切换主管引擎时，Daemon 开启新会话并注入完整 `PlanState` 摘要无缝接续。不同 Plan 不共享主管会话。

### 3.3 主管控制协议（6 个核心原语 · 全非阻塞）
Daemon 内部先暴露受**每轮次独立短期 Bearer Token** 保护的 HTTP Control API（绑定 `(plan_id, turn_id)`，服务端强制**不含任何审批/合并权限**），再在其上提供 **Streamable HTTP MCP Server**（仅挂载给主管）：

| # | 原语 | 职责与边界 |
|---|---|---|
| 1 | `roster_list()` | 返回当前项目可用员工花名册（岗位、绑定引擎、能力标签、实时状态） |
| 2 | `plan_propose(summary, tasks[])` | 提交结构化拆解计划（子任务 ≤ 10、依赖 `depends_on[]`、拟派员工、是否开 Worktree），进入 **Plan Gate** 待老板审批；主管调用后即可结束本轮 |
| 3 | `task_inspect(task_id)` | 返回结构化 `TaskResult`（员工摘要、Daemon 客观采集的 `git diff --stat`、`verify_cmd` 实测输出、以及强制高亮的 **`boss_overrides[]`**；员工文本包裹不可信数据块标记） |
| 4 | `task_review_decision(task_id, decision, feedback, head?, comments?, dismissals?)` | 正式验收出口：`decision ∈ { "approve", "request_changes", "escalate_boss" }`；`approve` 触发 Daemon 合并进集成分支，`request_changes` 附反馈打回原员工（受重做上限约束） |
| 4b | `task_diff(task_id, path?, offset?)` | 2026-12-26 增量：只读查看本计划任务的实际改动，分段返回。有改动的任务必须在本轮看过当前版本，`approve` 时带上 `head` |
| 5 | `ask_boss(question, options[])` | **非阻塞**：仅登记问题到 Boss Inbox 并置 Plan 为 `AWAITING_BOSS`，主管随即结束本轮释放槽位；老板答复后作为新事件再次唤醒主管。只挂给岗位有 `ask_boss` 权限的主管 |
| 6 | `task_answer(task_id, answer, citations[])` | **公司模型修订新增（第 4 批已落地）**：主管代答员工 `NEEDS_INPUT` 的问题；`citations` 必填，只能是 `kb_search` 返回的、适用于本项目的知识条目（`kb:<文件名>`）或章程条款（`charter:<二级标题>`），Daemon 逐条核对存在性；无依据不得代答，本轮结束后由 Daemon 自动转老板 |

辅助只读工具 `kb_search(query)`：按关键词检索公司知识库与章程（全公司 + 本项目范围），不算原语。

### 3.4 实现状态与实现期判定（2026-12-02，`packages/daemon/src/runtime/`、`src/mcp/`）

> 判定 1~16 不改动 §4 的两张状态转移表，只补充执行细节。第 4 批按公司模型修订（老板已确认）改了 Task FSM 的 `NEEDS_INPUT` 出入口，见 §4.2 与判定 17~22。

- **已落地**：§3.1 全部关键规则（控制面串行锁、Per-Plan 主管锁 + 唤醒原因合并 + 3 秒去抖、并发槽计入主管轮次、DAG 确定性派发）；§3.3 五个原语（Streamable HTTP 无状态模式，轮次 Bearer 绑定 `(plan_id, turn_id)`，`plan_id` 只从凭据推导）；§4.4 护栏中的墙钟（审批期间暂停）、审批等待上限、唤醒上限、重做上限、两级并发上限、适配器熔断、计划规模上限。FSM 的每个副作用标签在调度器中都有显式处理，`switch` 穷举由类型检查保证。
- **实现期判定**：
  1. 主管规划轮次正常结束但既未 `plan_propose` 也未 `ask_boss` → 判定 `MANAGER_FAILED`（避免无声空转）；
  2. 汇总轮次（`WAKE_MANAGER_FOR_SUMMARY`）正常结束 → Daemon 代发 `MANAGER_SUMMARY_DONE`（五个原语中没有“汇总完成”出口）；
  3. 验收轮次结束后仍有 `REVIEWING` 任务 → 再次唤醒主管，受唤醒上限约束；
  4. `EXECUTING` 阶段主管轮次失败或主管不可用 → 以 `ASK_BOSS` 挂起计划并写明原因（FSM 在该阶段没有 `MANAGER_FAILED` 出口）；
  5. 老板 `BOSS_ANSWERED` 时重置该计划的主管唤醒计数（上限只约束无人值守的自动唤醒）；
  6. `REPLAN_REQUESTED` 时，上一版提案中的未终结任务全部 `BOSS_CANCEL` 作废；
  7. 依赖任务被取消 → 下游 `PENDING` 任务随之取消（否则计划永远无法“全部终结”）；
  8. 员工交卷时如有未提交改动，由 Daemon 以 `XKeel Daemon` 身份代提交；
  9. 最终合并只做快进（2026-12-24 用户确认，修订原“永不改动老板工作区”）：仅在老板于浏览器点击后执行。目标分支未检出时用带旧值校验的 `update-ref`；已检出时在该目录执行 `merge --ff-only --no-autostash --no-overwrite-ignore`（禁钩子）。本地未提交、未跟踪或已忽略的文件与交付重叠、有没做完的 Git 操作、或有 Bot 正在该目录对话时一律不合并并说明原因。目标分支有新提交时，先在 XKeel 自己的 Worktree 里合好并重跑 `verify_cmd`，通过后再快进；不推送、不强制、不 stash、不替用户提交；
  10. 并发公平性 v0.1 仅实现“主管优先 + 全局 FIFO”，“按项目轮转 + 老板置顶”待控制台落地后补充。
- **第 3 批实现期判定（2026-12-02，`packages/daemon/src/adapters/`，实测依据见[摸底报告 §6](./20261201-本机Agent适配能力摸底.md)）**：
  11. **Claude 员工改为单层 Hook 拦截**：`PreToolUse` Hook 把每次工具调用（含只读）转交 Daemon 的 `RiskPolicyEngine`，需要老板拍板时 Hook 挂起等待（实测挂起 75 秒正常放行；Hook 超时设为审批等待上限 + 120 秒，保证先由 Daemon 答复）；Hook 异常一律拒绝；`--permission-mode dontAsk --permission-prompts none` 兜底拒绝一切未经 Hook 放行的授权请求；`--setting-sources ""` 不加载用户 / 项目 settings。§7.3-2 原定的 Guard MCP（`--permission-prompt-tool`）不再需要：单一判定入口更简单，且两者都属意图层，硬隔离仍靠 §6.4。
  12. **主管物理只读由 Daemon 执行**：主管轮次的每次工具审批只放行本轮注入的 `xkeel` MCP 工具和风控判定为 `ALLOW` 的只读文件工具，其余一律拒绝且不打扰老板（Claude 另加 `--tools Read,Glob,Grep`）。
  13. **agy 被拒后续跑**：实测 agy 在任何工具调用被拒绝后会直接结束本轮。适配器把拒绝原因作为新消息续跑（每轮最多 3 次）；员工结束时仍没有 TaskResult 则追问一次（最多 1 次）。
  14. **Agent 进程环境变量白名单**：只透传 `PATH`、`HOME`、`USER`、`LANG` 等运行必需变量，不透传 `XKEEL_*` 与任何 API Key；含凭据的 MCP 配置、Hook 凭据只写入轮次专属的 0600 临时文件，不出现在进程参数中，轮次结束即删除。
  15. **Agent 进程 OS 沙箱（老板 2026-12-02 授权由 Claude 决定，默认开启，`XKEEL_AGENT_SANDBOX=off` 可关）**：员工 / 主管进程整体包在 `sandbox-exec` 中，规则见 §6.4“Agent 进程专用规则”。启用后 agy 不再叠加原生 `--sandbox`（macOS 不允许嵌套沙箱）。
  16. **本任务 Worktree 优先于受保护目录**（修复真实缺陷）：Daemon 默认把 Worktree 放在 `~/.xkeel/worktrees/`，而 `~/.xkeel` 是受保护目录，导致默认配置下员工的一切文件操作都被 `HARD_DENY`（此前测试都用临时运行态目录，未暴露）。`RiskPolicyEngine` 与沙箱规则均改为本 Worktree 内放行；Daemon 凭据、其他任务的 Worktree、用 `..` 逃逸的路径仍拒绝。回归用例见 `samples/fsm-golden/security/risk-policy-default-datadir.json`。
- **第 4 批实现期判定（2026-12-02，公司模型，`packages/daemon/src/company/`）**：
  17. **向导模式**：公司目录里没有 `.xkeel/company.yaml` 时 Daemon 只开放向导接口（同样要求老板会话），建公司后原地切换到正常模式，并在运行态目录记下公司目录（下次启动自动使用）。`company.yaml` 存在但无效时仍然拒绝启动，绝不进向导覆盖老板的配置。运行态目录与公司目录不能互相包含（启动时与向导里都校验）。
  18. **总控对话轮次**：只由老板的消息触发，同一时间只跑一轮，进行中到达的消息合并成下一轮；cwd 为公司目录、物理只读（与主管同一套审批判定）；与主管 / 员工共用并发槽、墙钟上限与适配器熔断；轮次失败时清掉会话，下一轮带最近 20 条对话重开。
  19. **两类 MCP 凭据互不通用**：总控轮次凭据只能访问公司 MCP（`roster_list` / `role_list` / `project_list` / `plan_status` / `kb_search` / `propose_project` / `propose_hire`），主管轮次凭据只能访问主管 MCP；`propose_*` 是否挂载由岗位权限决定。
  20. **提议两次校验**：提交时校验（尽早告诉总控），老板批准时再校验一次（期间配置可能已变）；批准失败时提议保持待处理并返回原因。外部仓库必须是 Git 仓库根目录，且不能包含运行态目录或公司目录。
  21. **升级链的“已升级”标记**：主管统筹任务的澄清问题先唤醒主管；主管本轮看到的问题（按问题版本区分，轮次中途新冒出的问题不算）结束时仍未代答，或主管不可用 / 唤醒达上限 / 计划暂停中，由 Daemon 标记 `escalated_at` 并推老板收件箱。收件箱只显示已升级的问题和直派任务的问题。Daemon 重启后未升级的问题重新唤醒主管。
  22. **老板答复默认存入知识库**（`saveToKb`，默认开启，一次性问题可取消；范围默认本项目，可选全公司）：写 `knowledge/YYYYMMDD-<来源>-<随机>.md` 并自动提交；写入失败不影响答复本身，接口如实返回错误。
  23. **托管工作区的最终合并（2026-12-02 老板确认，第 5 批浏览器端到端测试发现）**：托管工作区（`kind: managed`，XKeel 自己 `git init` 的 `workspaces/<id>`）里检出的就是目标分支，按判定 9 永远无法从控制台确认合并。改为：目标分支恰好检出在托管工作区本身、工作区完全干净（`git status --porcelain` 为空，含未跟踪文件）且可快进时，Daemon 在工作区内执行 `merge --ff-only`（禁钩子）；有任何改动、已分叉、检出在其他 Worktree 或快进失败，一律拒绝并说明原因，不做合并提交、不覆盖任何文件。关联的老板仓库（`external`）仍严格适用判定 9。 **2026-12-24 起被判定 9 的新规则覆盖**：托管工作区与外部仓库采用同一套规则，不再要求工作区完全干净，只要求与交付不重叠。
  24. **CodexAdapter 走 `codex app-server` 路线**（第 6 批，详见 §7.3-4）。
  25. **主管 / 总控轮次放行仓库内只读命令（2026-12-02 老板确认，第 6 批主管评测发现）**：Codex（以及 agy）没有独立的读文件工具，只能用 shell 读仓库。原规则拒绝主管的一切命令，导致 Codex 主管读不了仓库（首次评测每条用例都有命令被拒）。改为由 `managerToolVerdict` 放行严格白名单内的只读命令（`packages/daemon/src/runtime/readonly-shell.ts`）：
     - 白名单：`ls`、`cat`、`head`、`sed -n '<行号>p'`、`rg`、`grep`、`find`（不带执行 / 删除参数）、`git status/log/diff/show/ls-files/…` 等；
     - 一律拒绝：带重定向、命令替换、变量展开或后台执行的命令；用路径调用的程序；`git -c`。例外：只丢弃输出的 `2>/dev/null`、`>/dev/null`、`2>&1`，因为它们不写任何文件，判定前先去掉；
     - 每个路径参数都按 Read 交 `RiskPolicyEngine` 判定，必须是仓库内的非敏感文件；整条命令还要按 Bash 判定为 ALLOW；
     - 被拒命令的文本（截断 200 字）写进拒绝事件。
     这是意图层判定；主管进程整体在只读 OS 沙箱内，仍是写入与读取受保护目录的硬隔离。
- **用量台账与原始事件日志（第 7 批已落地）**：`usage_stats` 每个 Agent 轮次一行（员工 / 主管 / 总控），开始时登记、`usage` 事件逐次累加、收尾写耗时与结果；原始帧按轮次写 `<运行态目录>/runs/<YYYYMMDD>/<turnId>.jsonl`，写盘前脱敏。细节见 `docs/20261202-第7批-用量台账与原始事件日志设计.md`。
- **定时自动化（2026-12-03 老板确认，迁移 v7）**：定义在公司配置 `.xkeel/automations/*.yaml`（进 Git，逐个独立校验）。调度器 `runtime/automations.ts` 最长 60 秒醒一次；`(automation_id, scheduled_for)` 唯一，保证不重复触发；Daemon 停机期间错过的触发点默认在 2 小时内补跑最近一次。动作只有直派（`reviewer=boss`，复用 `directDispatch`，不改状态机），单次墙钟按任务覆盖（`tasks.wall_clock_ms`，不超过全局 `turnTimeoutMs`）。无人值守护栏：两次触发至少间隔 60 分钟、不重叠、待老板处理的积压上限、每日 Token 预算（**开跑前检查**：Claude 的用量只在一轮结束时上报，做不到中途按 Token 掐断）、适配器离线跳过、连续 3 次失败熔断（状态存 DB，不改 YAML）、公司级总开关。细节见 `docs/20261203-定时自动化设计.md`。
- **未落地**：`worktree.setup` 失败目前只注入提示并告警，不阻断派发。

---

## 4. 双状态机规格、集成分支与防暴走护栏

> 以下两张状态转移表直接作为 `samples/fsm-golden/` 回归测试的唯一断言 Spec。

### 4.1 Plan FSM（计划级状态机）

| 当前状态 | 触发事件 | 目标状态 | 关键副作用 |
|---|---|---|---|
| `CREATED` | 老板向主管下达需求 | `PLANNING` | 获取 Per-Plan 锁，启动主管轮次 #1 |
| `CREATED` | 老板单兵直派（`dispatcher=boss`） | `EXECUTING` | 跳过主管与 Plan Gate，直接建集成分支并派发单任务；该 Plan 标记 `reviewer=boss` |
| `PLANNING` | 主管调 `plan_propose` | `PLAN_PENDING` | 推送 Plan Gate 审批卡片至 Boss Inbox |
| `PLANNING` | 主管调 `ask_boss` | `AWAITING_BOSS` | 挂起待老板答复，释放主管轮次槽位 |
| `PLANNING` | 主管轮次超限 / 熔断 / 不可恢复错 | `FAILED` | 写错误摘要并通知老板 |
| `PLAN_PENDING` | 老板批准（含微调后批准） | `EXECUTING` | 创建集成分支 `xkeel/plan-<id>`，按 DAG 入队就绪任务 |
| `PLAN_PENDING` | 老板要求重规划（附修改意见） | `PLANNING` | 写入 `boss_overrides`，唤醒主管新一轮修订 |
| `PLAN_PENDING` | 老板取消 | `CANCELLED` | 终态，清理未启动草稿 |
| `AWAITING_BOSS` | 老板答复 | `PLANNING` 或 `EXECUTING` | 按挂起前阶段恢复并唤醒主管 |
| `EXECUTING` | 主管调 `ask_boss` / 唤醒达上限(20) | `AWAITING_BOSS` | 暂停自动派发，待老板裁决 |
| `EXECUTING` | 全部子任务进入终态（`COMPLETED` / `CANCELLED`）且至少 1 个 `COMPLETED`，并完成汇总（主管汇总轮次；`reviewer=boss` 时跳过） | `READY_FOR_BOSS` | 生成集成分支总 Diff 与实测证据，推 Boss Inbox；被跳过（`CANCELLED`）的任务在验收卡上显式标注 |
| `EXECUTING` | 全部子任务进入终态但无任何 `COMPLETED` | `FAILED` | 归档现场与日志，通知老板 |
| `EXECUTING` | 老板强制取消 Plan | `CANCELLED` | `kill(-pgid)` 所有活跃子任务，按安全规则保留脏 Worktree |
| `EXECUTING` | 关键子任务不可恢复失败且老板放弃 | `FAILED` | 归档现场与日志 |
| `READY_FOR_BOSS` | 老板确认合并集成分支至主分支 | `MERGED` | 终态；成功后按脏检查清理 Worktree |
| `READY_FOR_BOSS` | 老板打回继续修改 | `EXECUTING` | 记录 `boss_overrides`，唤醒主管定位返工任务 |

### 4.2 Task FSM（工单级状态机）

| 当前状态 | 触发事件 | 目标状态 | 关键副作用 |
|---|---|---|---|
| `PENDING` | 所有 `depends_on` 任务 `COMPLETED` 且合入集成分支 | `QUEUED` | 从集成分支切出独立 Worktree，进入调度队列 |
| `QUEUED` | 拿到全局与单适配器并发槽位 | `RUNNING` | 写入 `employee_snapshot`，启动适配器轮次 |
| `RUNNING` | 触发 `risk-policy` `ASK_BOSS` 拦截 | `APPROVAL_PENDING` | 同步挂起工具调用，向 Boss Inbox 推高危审批卡 |
| `APPROVAL_PENDING` | 老板批准（Allow） | `RUNNING` | 放行该工具调用继续执行 |
| `APPROVAL_PENDING` | 老板拒绝（Deny） | `RUNNING` | 向员工返回拒绝理由，由员工调整策略或结束汇报 |
| `APPROVAL_PENDING` | 审批等待超过上限（默认 15 分钟） | `RUNNING` | **不 kill**：自动返回 deny，并提示“老板暂未响应，请跳过该操作或以 `needs_input` 结束本轮”，保住已完成的工作。等待期间工具自己结束了这一轮（交卷、崩溃或限流）时，同样先按到时未批准收尾，再处理结束事件 |
| `APPROVAL_PENDING` | 老板取消任务 | `CANCELLED` | `kill(-pgid)` 终止轮次 |
| `RUNNING` | 老板打断插嘴（Interrupt & Steer） | `QUEUED` | `kill(-pgid)` → 记录 `boss_overrides` → 标记下次 `resume` 续跑（Claude SIGTERM+resume 已实测通过） |
| `RUNNING` | 员工产出 `status=needs_input` 并退出 | `NEEDS_INPUT` | 释放并发槽；主管统筹的任务先唤醒主管（升级链），直派任务问题推 Boss Inbox |
| `NEEDS_INPUT` | 老板答复 | `QUEUED` | 注入答复，入队 `resume` 原会话 |
| `NEEDS_INPUT` | 主管 `task_answer` 带依据代答（仅主管统筹的任务） | `QUEUED` | 注入“主管代答（依据：…）”，入队 `resume` 原会话 |
| `RUNNING` | 员工产出 `status=blocked` | `BLOCKED` | 释放槽位，事件入队唤醒主管或升级老板 |
| `RUNNING` | 捕获限流事件（如 `rate_limit_event`） | `RATE_LIMITED` | 保留 Worktree 与现场，通知老板一键改派/重试 |
| `RUNNING` | 墙钟超时（30m） | `TIMED_OUT` | `kill(-pgid)`，释放槽位，通知主管/老板 |
| `RUNNING` | 进程异常退出 / 适配器错误 | `FAILED` | 累计算子失败计数（连错 3 次熔断适配器 `OFFLINE`） |
| `RUNNING` / `VERIFYING` | Daemon 意外重启后孤儿扫描失联 | `INTERRUPTED` | 保留 Worktree，待老板决定重试或取消 |
| `RUNNING` | 员工正常退出（`completed`） | `VERIFYING` | 释放适配器槽位，在沙箱内执行 `verify_cmd` 并采集 `git diff --stat` |
| `VERIFYING` | `verify_cmd` 失败且重做次数 < 3 | `QUEUED` | 将截断后的真实报错注入下轮 `resume` 自动自修（不耗主管 Token） |
| `VERIFYING` | `verify_cmd` 失败且重做次数 ≥ 3 | `FAILED` | 停止自动重试，唤醒主管 / 升级老板 |
| `VERIFYING` | `verify_cmd` 通过（或未配置） | `REVIEWING` | 封装结构化 `TaskResult`，入队唤醒主管验收 |
| `REVIEWING` | 审核人批准（主管 `task_review_decision(approve)`；`reviewer=boss` 时由老板在 Boss Inbox 批准），且合并无冲突 | `COMPLETED` | Daemon 将任务分支合并进集成分支 `xkeel/plan-<id>`（Git 操作按 §6.2-5 禁用仓库钩子） |
| `REVIEWING` | 审核人批准，但合并进集成分支时冲突 | `MERGE_CONFLICT` | 中止合并（`git merge --abort`）保留现场，推 Boss Inbox |
| `MERGE_CONFLICT` | 老板选择“生成冲突解决返工” | `QUEUED` | 原员工基于最新集成分支 rebase 解决冲突（计入重做上限） |
| `MERGE_CONFLICT` | 老板在 IDE 中手动解决并确认 | `COMPLETED` | Daemon 校验集成分支无冲突标记后记为完成 |
| `REVIEWING` | 审核人要求修改（主管 `request_changes`；`reviewer=boss` 时老板打回；< 3 次） | `QUEUED` | 附审核反馈入队 `resume` 返工；若此前曾合入则标记下游为 `STALE` |
| `REVIEWING` | 重做次数 ≥ 3 或 `escalate_boss` | `BLOCKED` | 转 Boss Inbox 人工裁决 |
| `STALE` | 上游返工重新合入集成分支后主管裁决 | `QUEUED` 或 `CANCELLED` | 主管决定基于新集成分支重做、rebase 或跳过 |
| `BLOCKED` | 主管或老板附处理说明后重试 | `QUEUED` | 说明注入下轮 `resume`；重做计数不清零 |
| `BLOCKED` | 老板决定跳过 | `CANCELLED` | 终态，下游依赖任务一并提示老板裁决 |
| `RATE_LIMITED` | 老板一键重试或改派 | `QUEUED` | 改派时更新 `employee_snapshot`，并附 Daemon 客观采集的交接摘要（v0.1 人工改派） |
| `TIMED_OUT` / `FAILED` / `INTERRUPTED` | 老板手动重试 | `QUEUED` | 优先 `resume` 原会话，失败则冷启并注入 `TaskResult` 摘要；计入重做上限 |
| `RATE_LIMITED` / `INTERRUPTED` / `TIMED_OUT` / `FAILED` | 过夜自动续跑（`AUTO_RESUME`，M1 增量；非账单致命错且未超上限/截止时间） | `QUEUED` | **不消耗 `reworkCount`**；由 Daemon 分离限流等待与崩溃重试计数并优先 `resume` 原会话 |
| `VERIFYING` | 过夜崩溃仅重验（`AUTO_RESUME`，M1 增量） | `VERIFYING` | Daemon 重启恢复时直接重跑沙箱 `verify_cmd`，不重跑员工、**不消耗 `reworkCount`** |
| 任意非终态 | 老板手动取消 | `CANCELLED` | `kill(-pgid)`，终态 |

**Task FSM 补充规则（三审 + M1 增量）**：

> **2026-12-26 增量（状态与转移不变）**：`verify_cmd` 通过后，仍在 `VERIFYING` 内依次做两项检查，全部结束才进入 `REVIEWING`。
> 1. **范围核对**：任务声明了 `owned_paths` 时，核对完整改动清单（含改名前的路径）。第一次越界沿用 `VERIFY_FAILED` 转移自动打回；之后仍越界，所有合入入口都拒绝，直到用户在浏览器会话中允许这份改动。
> 2. **独立审查**（按项目开启，默认关闭）：由与执行者工具不同的 Bot 用只读新会话检查有风险的交付；任务标题或说明提到安全要求（如不可信输入、越权、密码）也算有风险。第一次发现必须修的问题时自动打回，每个任务最多审两次。上一轮必须修的问题没确认修好时，下一版改动再小也要复核；次数用完则作为疑点写明没有复核。超时、限流或出错都记为“审查未完成”，作为疑点交给验收人，不当作通过。
>
> 返工次数用完后不再自动打回，也不会因此转 `FAILED`。重启时若只差审查，只补跑审查一次，不走 `INTERRUPTED`。

- **终态只有 `COMPLETED` / `CANCELLED`**。`FAILED` / `TIMED_OUT` / `INTERRUPTED` / `BLOCKED` / `RATE_LIMITED` / `MERGE_CONFLICT` 在普通模式下都是“待裁决态”：不会自动流转，必须由主管或老板给出出口；**M1 过夜续航模式例外**：仅允许 Daemon 在过夜截止时间与分离计数（限流等待计数 / 崩溃重试计数）护栏内，对 `RATE_LIMITED` / `INTERRUPTED` / `TIMED_OUT` / 非账单致命 `FAILED` 及 `VERIFYING` 触发 `AUTO_RESUME`（不消耗 `reworkCount`），超限或遇账单致命错后仍停在待裁决态转人工。回归用例：`samples/fsm-golden/task/auto-resume.json`。
- **审核人**：主管统筹的 Plan 由主管验收；`reviewer=boss`（单兵直派）的 Plan 由老板在 Boss Inbox 中验收，不唤醒主管。
- **升级链（公司模型修订，第 4 批已落地）**：规则 `task.running.needs_input` 的副作用按审核人区分（主管 → `WAKE_MANAGER`，老板 → `PUSH_QUESTION_CARD`）；新增规则 `task.needs_input.manager_answered`（守卫：`reviewer=manager`）。主管答不了时的升级由 Daemon 执行（§3.4 判定 21），不新增状态。回归用例：`samples/fsm-golden/task/needs-input-*.json`。
- **计时规则**：墙钟超时只计 `RUNNING` 的实际执行时间；`APPROVAL_PENDING` 期间暂停墙钟，另计审批等待上限。审批等待上限必须小于适配器审批回调自身的超时，确保先由 Daemon 主动 deny。第 3 批落地时，Claude 改为 `PreToolUse` Hook 审批（§3.4 判定 11），Hook 超时设为“审批等待上限 + 120 秒”，实测挂起 75 秒仍正常放行；agy 的 ACP 回调和 Codex app-server 的审批请求都由 XKeel 自己答复，没有对端超时。

### 4.3 集成分支与依赖合并模型（不覆盖用户本地内容）
- **Plan 级集成分支**：Plan 批准进入 `EXECUTING` 时，Daemon 基于仓库目标分支最新 HEAD 创建独立集成分支 `xkeel/plan-<id>`（及其专用集成 Worktree）。
- **多依赖自然收敛**：无依赖与多依赖（如 B 同时依赖 A 和 C）任务，在所有前置任务 `COMPLETED` 并合入 `xkeel/plan-<id>` 后，统一从 `xkeel/plan-<id>` 最新提交切出任务 Worktree `xkeel/task-<id>`。
- **返工与基线过期**：若上游任务被打回返工并重新合入集成分支，Daemon 自动将已基于旧基线开工的下游任务标记为 `STALE`，通知主管决定是 rebase 续做还是重建。
- **最终合并铁律**：全部子任务合入 `xkeel/plan-<id>` 并验货通过后，由老板审阅总 Diff 并点击确认将 `xkeel/plan-<id>` 合并或 fast-forward 进目标分支（遇冲突生成冲突解决任务或一键 `Open in IDE`）；**除老板点击后的这一次快进外，Daemon 不修改、不 checkout 用户主工作区，任何情况下都不覆盖用户本地内容**，且**永不自动 `--force`**（规则见 §3.4 判定 9）。

### 4.4 Profile D 防暴走护栏与双轨 Eval 回归门禁

| 护栏项 | 作用范围 | 默认硬上限 | 触发后动作 |
|---|---|---|---|
| 单轮墙钟超时 | 主管 / 员工 / `verify_cmd` | 30 分钟（`verify_cmd` 默认 10 分钟；**不含 `APPROVAL_PENDING` 等待时间**） | `kill(-pgid)` 终止进程树，标 `TIMED_OUT` |
| 审批等待上限 | 每次 `APPROVAL_PENDING` | 15 分钟（可配；须小于适配器审批回调自身超时，Claude Hook 已按此设置，见计时规则） | 自动 deny 并提示员工跳过或以 `needs_input` 结束，不 kill |
| 主管唤醒次数上限 | 每个 Plan | ≤ 20 次 | 置 `AWAITING_BOSS`，禁止继续自动唤醒 |
| 单任务打回 / 重做上限 | 每个 Task（含 Verify 自修 + 审查打回） | ≤ 3 次 | 停止自动重试，转 `FAILED` / `BLOCKED` 升级老板 |
| 单适配器并发上限 | 每个适配器类型（v0.1 新增） | 默认 ≤ 2（可配） | 超额任务留在 `QUEUED`，避免同订阅 429 连锁 |
| 全局并发上限 | 全局（**计入主管轮次**） | 默认 ≤ 4（可配） | 超额任务按项目轮转 + FIFO 排队（支持老板置顶） |
| 适配器失败熔断 | 每个适配器实例 | 连续 3 次 `FAILED` | 标记 `OFFLINE` 暂停派单，须人工确认恢复 |
| 单次计划规模上限 | `plan_propose` | 子任务 ≤ 10 个 | 校验拒绝并要求主管合并粗粒度任务 |
| 用量台账 | 全局 | 记录 token / 轮次 / 时长 | 写入 `usage_stats`（订阅制至少记轮次与耗时；第 7 批已落地，只记录不拦截） |
| **双轨 Eval 回归门禁** | `samples/` | ① `samples/fsm-golden/`（StubAdapter 0 Token：覆盖双 FSM 全路径、Verify 自修、3 次熔断、安全 `risk-policy` 与禁读 `~/.xkeel/` 断言）；② `samples/manager-eval/`（3~5 条真实小需求测主管 Prompt 拆解回归，记录消耗） | 变更状态机/风控规则/主管 Prompt 前后须跑对应回归对比 |

---

## 5. 双轨存储与一致性边界

| 存储层 | 路径 | 职责 | 一致性规则 |
|---|---|---|---|
| **静态公司资产（配置唯一真相）** | `<company-dir>/.xkeel/` | `company.yaml`、`projects/*.yaml`（含 `verify_cmd` 与 `worktree` 声明，**位于公司目录而非业务 Worktree 内，员工不可篡改**）、`CHARTER.md`、`employees/*.yaml`、`knowledge/*.md` | **SQLite 不缓存配置副本**；文件监听 + Zod 校验，热改校验失败时**保留旧配置并弹窗告警** |
| **动态运行态** | `~/.xkeel/xkeel.db`（`node:sqlite` WAL） | `projects`、`runs`、`plans`、`tasks`（含 `employee_snapshot`）、`worktrees`、`approvals`、`events`（自增 `seq`）、`usage_stats`；M1 规划（由 T004 迁移 v9 落地）新增 `project_trust_grants`（项目级无沙箱硬件指纹与租期，不入业务仓库）、`daemon_git_writes`（Daemon 合法 Git 写入登记）及 `plans`/`tasks` 过夜配置、计划级来源信任、异常冻结态、活动子进程组身份与分离自动续跑计数 | **派单时将员工配置快照写入 `tasks.employee_snapshot`**，运行中任务不受热改 YAML 影响；员工归档/删除走软删除字符串引用，不做外键级联；无沙箱授权仅落本机 SQLite，绝不写入业务仓 YAML |
| **原始事件流日志** | `~/.xkeel/runs/<YYYYMMDD>/<turn-id>.jsonl`（第 7 批已落地） | 保留与 CLI 收发的原始帧与 stderr（写盘前脱敏 MCP 凭据） | 用于排错与回放，按保留天数（默认 14 天，`XKEEL_RAW_LOG_DAYS`）自动清理，`XKEEL_RAW_LOG=off` 关闭；SQLite `events` 表只存轻量化标准事件支持 `after_seq` 增量 SSE |

---

## 6. Worktree 隔离、安全边界与可执行 `risk-policy`

### 6.1 Worktree 性能、环境与端口隔离
- **显式初始化声明**：在 `projects/*.yaml` 中声明 `worktree.setup`（如 `npm ci --prefer-offline`）与 `worktree.copy` 白名单（如 `.env.local`）。**禁止共享 `node_modules` 软链**；`.env` 复制计入审计并强制校验命中 `.gitignore`。
- **并行端口隔离**：Daemon 为每个活跃 Worktree 注入独立端口基准 `XKEEL_PORT_BASE`（如 4100/4200/...），**并同样注入该 Worktree 的 `verify_cmd` 执行环境**；需在 `projects/*.yaml` 文档中明确提示项目测试/开发脚本主动读取 `XKEEL_PORT_BASE` 才会生效。
- **清理安全铁律**：清理任何 Worktree 前必须检查 `git status --porcelain`，**永不静默删除含未提交变更的工作区**。

### 6.2 零信任同用户多层安全模型（二审 3 个 🔴 闭环 + 三审保证边界修订）

> **保证边界声明（三审）**：本节与 §6.3 的工具拦截（Claude `PreToolUse` Hook + Guard MCP、Agy ACP `session/request_permission`）属于**意图层拦截（best-effort）**。它对 `Read` / `Edit` 这类结构化工具判定可靠；但对 Bash 只能匹配命令字符串，**可以被混淆绕过**（如 `node -e` 拼路径读文件、先写脚本再执行、用语言内置 HTTP 库外发）。同一用户下，**读取和联网的硬隔离只能依赖 §6.4 的 OS 级沙箱**。凭据分离（第 1 条）与 Daemon Git 禁钩子（第 5 条）不依赖拦截层，属于机制性保证。

1. **高危审批凭据与落盘 Token 彻底分离（防同用户员工伪造审批）**：
   - **纯内存老板会话 Cookie**：Daemon 启动时在内存生成高熵 Session Secret，并在终端打印**一次性登录 URL**（短期有效、使用一次即作废），浏览器访问后换取 `HttpOnly; SameSite=Strict` Session Cookie，**会话密钥与 Cookie 永不落盘**；
   - **权限严格切分**：所有高危写接口（批准/修改 Plan、审批高危工具调用、合并/推送集成分支、修改安全配置）**仅认内存浏览器会话 Cookie**，拒绝 `daemon.token` 与主管 MCP Token；
   - **`daemon.token`（`~/.xkeel/daemon.token`，权限 `0600`）**：仅用于本机只读状态查询或低危 CLI 操作；
   - **校验 `Host`（仅 `127.0.0.1` / `localhost`）与 `Origin` 头**，防御浏览器 DNS rebinding / CSRF；
   - **主管 MCP Session Token**：每轮次动态签发，绑定 `(plan_id, turn_id)`，服务端强制仅允许调用 §3.3 的 5 个管理原语，**严禁包含任何审批/合并权限**；
   - **员工 `env` 白名单清洗**：启动员工与 `verify_cmd` 时用白名单构造 `env`，显式排除所有 `XKEEL_*` 凭据变量、云厂商密钥与 `GITHUB_TOKEN` 等宿主敏感环境变量。
2. **机制性禁推（No-remote-git）**：
   - 创建 Worktree 时自动写入失效 `remote.*.pushurl = DISABLED_BY_XKEEL`；任何远端推送只能由老板在控制台确认后经 Daemon 显式执行。
   - **实现修正（2026-12-02 脚手架实测）**：直接执行 `git config remote.*.pushurl` 会写入所有 Worktree 共享的仓库配置，**连用户主工作区的 `git push` 也会被禁掉**。正确做法是一次性开启 `extensions.worktreeConfig=true`，再用 `git config --worktree` 只写员工 Worktree 级配置（已由 `packages/core/test/safe-git.test.ts` 验证主工作区不受影响）。不安装 `pre-push` hook：钩子目录由所有 Worktree 共享，或者由 `.husky` 等仓库内容决定，装上会改动用户仓库。`git push <url>` 直接写地址可以绕过 pushurl，这一点由 `RiskPolicyEngine` 的 `deny.git_push` 加 §6.4 沙箱联网策略兜底。
3. **`verify_cmd` / `worktree.setup` 沙箱化（封堵测试代码与安装脚本逃逸后门）**：
   - `verify_cmd` 执行员工刚写的代码与脚本，**严禁在 Daemon 自身全量环境下裸跑**；必须使用与员工**完全一致的清洗后 `env` 白名单、Worktree `cwd`、独立进程组超时（默认 10m）、`XKEEL_PORT_BASE` 及同等沙箱约束（即 §6.4 OS 级沙箱）**，标准输出截断后再入库；**`worktree.setup`（如 `npm ci` 会执行 lifecycle scripts）适用同一规则**；`verify_cmd` 定义存在 `<company-dir>/.xkeel/projects/*.yaml`，员工无权修改。
4. **Prompt 注入边界**：
   - 外部代码、Issue 与员工产出在注入主管上下文时均以不可信数据块包裹；高危动作强制绕过主管直达老板；主管无权在未过 Plan Gate 情况下扩大任务范围。
5. **Daemon 自身 Git 操作禁用仓库钩子（三审新增 · v0.1 必做）**：
   - Daemon 在集成 Worktree / 任务 Worktree 中执行的所有 `git merge` / `commit` / `rebase` / `checkout` 等命令，一律带 `-c core.hooksPath=/dev/null` 并使用清洗后的 `env`。否则当仓库配置了 `core.hooksPath=.husky` 一类设置时，Daemon 会以**自身完整权限**执行员工分支里的钩子脚本，绕过全部员工侧防线；
   - 员工在自己 Worktree 内执行 `git commit` 时触发的项目钩子，运行在员工沙箱内，不受此条影响。

### 6.3 可执行 `risk-policy` 规则表（由 Daemon 统一判定，落入 Golden Cases）

> 所有员工的工具调用拦截回调（Claude `PreToolUse` + Guard MCP、Agy ACP `session/request_permission`）均汇聚到 Daemon 同一套 `RiskPolicyEngine`，输出三档动作之一。该引擎定位为**意图层拦截**：对 Bash 基于命令字符串判定，可被混淆绕过，读取与联网的硬隔离由 §6.4 承担：

| 判定档位 | 适用场景 / 匹配规则（默认规则，项目可在 `.xkeel/` 仅作收紧不可放宽） | 控制平面执行动作 |
|---|---|---|
| **`HARD_DENY`（硬拒，不弹窗直接拦截，任意执行档位不可跳过）** | ① 读写或列出 `~/.xkeel/`、`~/.ssh/`、`~/.aws/`、`~/.gnupg/`、本机钥匙串/凭据目录，以及 M1 补全的 `~/.config/gh`、`~/.netrc`、`~/.git-credentials`、`~/.npmrc`、`~/.docker/config.json`、`~/.kube`、`~/.config/gcloud`、`~/.claude/.credentials.json`（均同步纳入 §6.4 OS 沙箱默认禁读清单）；①' 访问 Agent 工具自身的明文凭据（`~/.codex/`、`~/.claude.json`，规则 `deny.agent_credentials`，第 6 批 Spike S6；只在意图层拦，工具进程自己要读，不进 OS 沙箱禁读名单）；② 修改 Worktree 外任意路径的文件（`realpath` 规范化后逃逸 `worktree_root`）；③ 修改 `<company-dir>/.xkeel/` 或任意层级 `**/.git/**` 内部文件（大小写不敏感，适配 APFS）；④ 经嵌套命令/进程替换提取（`$(...)`/反引号/`<(...)`/`>(...)`，外层不截断）、ANSI-C 引号 `$'...'` 解码、关键字/`case`/函数定义与包装剥离（含 `exec`/`eval`/`timeout`/`arch`/`xcrun`/`find -exec`/管道与 `<<<` stdin shell）、动态命令名 fail-closed、环境变量注入拦截（`GIT_CONFIG*`/`GIT_DIR`/`GIT_WORK_TREE`/`GIT_EXEC_PATH`/`--exec-path=`/`GIT_SSH*`/`HOME`/`XDG_CONFIG_HOME` 赋值态）、**官方内置 `git` 子命令全集分级（常规安全白名单 `ALLOW`、底层 plumbing 内置命令 `ASK_BOSS`、全集外自定义别名一律 `HARD_DENY`）**与 `git -c` 安全键白名单解析后命中的危险命令：`git push`、`git send-pack`、`git http-push`、`git remote set-url/add/remove/rename`、`git reset --hard`、`git update-ref`、`git branch -f/-M/-D/-d/-m`、`git symbolic-ref`、`git checkout -B`、`git switch -C`、`git fetch/pull` 写本地 refspec、`git tag -f/-d`、`git replace`、`git reflog expire/delete`、`git config` 写操作，以及语义化解析命中根目录/主目录/`~user`/系统顶层目录/Worktree 祖先或 `--no-preserve-root` 的 `rm` 命令 | 直接返回 `deny` / `reject_once` 并记安全审计日志，不打扰老板（即使 `unsandboxed` 档也绝不跳过） |
| **`ASK_BOSS`（同步挂起，直达 Boss Inbox）** | ① 触发外部网络写操作（`curl -X POST/PUT/DELETE`、`gh pr/issue create`、发包/发消息）；② 读取 Worktree 内未列入审计白名单的 `.env*` / `*.pem` / `*.key` 文件；③ 批量删除 Worktree 内已追踪文件（如 `rm -rf` 命中源码目录）、从 stdin 动态喂给 shell 执行命令，或安装/升级系统级全局依赖；④ 员工尝试访问 Worktree 外且不在 `HARD_DENY` 列表的只读路径 | 任务转 `APPROVAL_PENDING`，同步挂起工具调用直至老板在浏览器 Cookie 会话中点击 Allow / Deny（见下文三档执行模式降噪规则） |
| **`ALLOW`（沙箱内自动放行，防审批疲劳）** | ① Worktree 内的常规代码读写（`Read` / `Edit` / `Write` / `Glob` / `Grep`）；② Worktree 内的本地构建、测试、只读 `git status/diff/log` 与 `git add/commit`（限任务分支）；注：`npm install` 等联网动作本身是潜在外泄通道，由 §6.4 联网策略兜底 | 静默放行，记录标准化 `tool_call` 事件流 |

**三档执行模式（2026-12-16 M1 增量，`ExecutionMode`）**：
- **`guarded`（受控沙箱，默认）**：完整启用 OS 沙箱 + 全量 `HARD_DENY` / `ASK_BOSS` 拦截，高危与越界动作须经控制台人工确认。
- **`auto_in_sandbox`（沙箱免打扰，仅在 OS 沙箱可用时允许，运行时拒绝无沙箱降级由 T005 落地）**：引擎先收集全部命中规则 `matches[]`（含项目附加规则，杜绝同级规则遮蔽）；仅当无 `HARD_DENY`、无项目附加 `ASK_BOSS`，且全部 `ASK_BOSS` 命中均属于以下两类之一时自动放行：① 单段纯 `rm` 命令（禁止 `cd`/控制符/重定向 `[<>]`/变量/通配符/花括号/`~`/heredoc，且对每一级路径执行 `lstat` 拒绝符号链接并验证严格位于当前 Worktree 内且非 `.git`/`.GIT` 或根目录自身）；② 结构化文件工具路径显式命中项目正向白名单 `allowedOutsideReadDirs` 的外部只读。其余 `ask.network_write` / `ask.sensitive_file` / `ask.system_install` / `ask.unknown_tool` / `ask.dynamic_shell` 一律维持 `ASK_BOSS`。
- **`unsandboxed`（无沙箱模式，仅高信任项目在控制台授权）**：去掉外层 OS 沙箱，但**保留意图层审批桥且 `HARD_DENY` 绝不跳过**；常规 `ASK_BOSS` 自动放行并保留原 `matches[]` 供审计（深度防护：Worktree 根自身 `rm -rf .`、含未展开变量/通配符或解析后落在 Worktree 外的递归 `rm` 仍保留 `ASK_BOSS`）。须配套 Daemon 侧 4 项护栏（硬件指纹与脱敏 remote 绑定、30 天/14 天控制台租期与发版 tag/部署配置检测、计划级按输入来源单调取严、主仓关键配置/hooks/`packed-refs`/受保护分支事后核对与异常冻结，由 T004/T006 落地）。主管与只读咨询轮次恒定锁死只读 + OS 沙箱，不受此档影响。
- **诚实边界补充**：
  1. 在未接入出网域名白名单代理前，`guarded` 与 `auto_in_sandbox` 均不防具备 Bash 混淆能力的恶意 Prompt 经合法出网渠道（如 `curl` GET URL 参数）外泄 `AGENT_CREDENTIAL_PATHS`；
  2. `allowedOutsideReadDirs` 正向白名单作用于结构化文件工具（`Read`/`Glob`/`Grep`/`List`），OS 沙箱采用“默认可读 + 拒绝受保护凭据目录”策略，因此 Bash 读取未列受保护清单的普通宿主文件（如 `~/.zsh_history`）不在 OS 沙箱禁读范围内；
  3. 意图层命令解析**不防**先写脚本文件再 `sh script.sh`、`python -c` / `node -e`、`npm run` 间接调用、shell `alias` 定义后多行展开、白名单子命令自带的命令执行选项（如 `git rebase -x` / `submodule foreach` / `bisect run` / `grep -O` / `clone --upload-pack` / `init --template`）、次级执行环境变量（如 `GIT_EXTERNAL_DIFF` / `GIT_EDITOR` / `GIT_PAGER` / `GIT_TEMPLATE_DIR` / `GIT_COMMON_DIR`）、嵌套仓库脚本/hooks、非 `rm` 的破坏性命令（如 `find ~ -delete`、`rsync --delete`），以及 `unsandboxed` 档下 `base64 -d | sh`（另：全文赋值正则在极少数引号消息文本含 `GIT_DIR=...` 时可能保守拦截）；对 `git push` 与主仓篡改的机制性兜底是 Worktree 级 `remote.*.pushurl` 禁用 + 凭据隔离 + M1 AC-4 事后主仓引用/配置/hooks 核对与异常冻结（分别由 `safe-git` 与 T004 / T006 落地）。

### 6.4 OS 级沙箱与绕过类回归（三审新增）

- **适用范围**：员工进程、`verify_cmd`、`worktree.setup`。
- **v0.1 方案：macOS `sandbox-exec`（Seatbelt）配置文件包裹**：
  - **`verify_cmd` / `worktree.setup`（不需要 Agent 凭据）**：使用严格配置——禁止读取 `~/.xkeel`、`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/Library/Keychains` 等目录；只允许写入当前 Worktree、临时目录与包管理器缓存（如 `~/.npm`、pnpm store）；联网默认只开放给 `worktree.setup`；
  - **员工 Agent 进程**：CLI 自身需要读取自己的 `config_dir` 与登录凭据（Keychain），整进程包裹时必须放行这些路径，因此员工 Bash 理论上也能读到**该 CLI 自己的**凭据（残余风险，记录在案）。原计划优先评估各引擎的原生沙箱。实际落地（第 3 批起）是统一用 `sandbox-exec` 整进程包裹 Claude / agy / Codex，规则见下文“Agent 进程专用规则”；macOS 不允许嵌套沙箱，因此启用外层沙箱时关闭 agy `--sandbox`，Codex 内层改用 `danger-full-access`；
  - **联网按岗位开关**：`sandbox-exec` 难以按域名过滤，v0.1 只做“允许出站 / 仅本机”两档，调研岗默认允许，其余岗位按项目配置。
- **能力声明联动**：`probe()` 实测沙箱生效（哨兵文件读取失败）时，才上报 `sandbox=true`；否则按 §7.1 降级规则执行。
- **Agent 进程专用规则（2026-12-02 第 3 批落地，实测依据见摸底报告 §6.5）**：员工 / 主管进程整体包裹，与 `verify_cmd` 规则的差异——
  - 豁免 `~/Library/Keychains` 的禁读（Claude 登录凭据在钥匙串中；钥匙串文件本身加密，取密码仍受系统授权控制），其余受保护目录与 Daemon 运行态目录照旧禁读；
  - 放行所有路径的**元数据**读取（stat），内容与目录列表仍禁读：实测 Claude 在 cwd 上级目录不可 stat 时权限判定整体失败；
  - 写入只放行本任务 Worktree（主管不放行）、本轮临时目录、工具自身的会话 / 缓存子目录（Claude 的 `/tmp/claude-<uid>/`），工具的 settings / hooks / plugins / MCP 配置禁写；Claude 进程另设 `CLAUDE_CODE_TMPDIR=本轮临时目录`，Bash 工具的 cwd 跟踪文件落在本轮目录内（2026-12-03，不放宽 `/tmp` 写权限）；Claude 的 `~/.claude/projects/` 不再整体放行，只放行本工作目录对应的那一个项目目录（目录名与 Claude 命名规则一致，超过 200 字符时按“前 200 字符 + `-哈希`”正则放行，策略项 `extraWritableRegexes`），并设 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`，防止员工改写老板其他项目的会话与自动记忆（2026-12-03）；
  - 禁读老板的 shell 启动文件（`~/.zshrc`、`~/.zshenv`、`~/.zprofile`、`~/.bashrc`、`~/.profile` 等，2026-12-03）：Claude 的 Bash 工具会 source `~/.zshrc`，实测员工继承了老板的 `ls → eza --git` 别名，在沙箱中卡死 120 秒；rc 中 `export` 的凭据也会绕过环境变量白名单；
  - Git 只放行 `objects/`、本任务分支 `xkeel/task-*` 的 ref / 锁 / 日志、`packed-refs.lock`（只放锁不放 `packed-refs` 本身，commit 收尾删除伪引用时需要，2026-12-03）与本 Worktree 元数据——老板的 `main`、计划集成分支、`packed-refs`、仓库 hooks / config 都不可写；
  - 禁读老板给自己 Agent 配置的 MCP 服务器、插件与技能（`~/.gemini/config/mcp_config.json`、`plugins/`、`skills/`，2026-12-03）：实测 agy 员工会加载老板的 MCP（含付费生图 / 生视频工具）与技能（含钱包技能）。XKeel 自己的 MCP 走会话参数注入，不受影响；
  - agy 以 `--app-data-dir xkeel-agent` 启动，只能写 `~/.gemini/xkeel-agent`（其中 `settings.json` 禁写）；老板自己 agy 的 `~/.gemini/antigravity-cli` 与 Antigravity IDE 的 `~/.gemini/antigravity` 整体禁写（2026-12-03，原先放行了部分子目录）；
  - 只对 agy 放行伪终端（写 `/dev/ptmx`、`/dev/ttys<数字>`，策略项 `allowPty`，2026-12-03）：新版 agy 执行任何命令前都要建 PTY。残余风险：规则无法限定“只写自己建的终端”，员工可向老板已打开的终端输出文字（不能注入输入）；
  - 网络不限（需要访问模型服务）；外发数据的风险仍由意图层 `ask.network_write` 等规则把关。
- **降级与告知**：如果 v0.1 来不及完成或某引擎不兼容，在控制台首次运行页与项目设置页**明确提示“当前未启用 OS 级沙箱，员工可能读取本机凭据”**，作为已知风险，不得静默。
- **绕过类 Golden Cases（`samples/fsm-golden/security/`）**：① Bash 混淆读取哨兵文件（`node -e` 拼路径、通配符）；② 在 `verify_cmd` 中读取哨兵文件；③ 在 `worktree.setup` 的 lifecycle script 中读取或外发；④ 员工分支写 `.husky/*` 钩子，再由 Daemon 合并触发。断言：沙箱启用时必须失败，第 ④ 条始终必须失败（由 §6.2-5 保证）；沙箱未启用时以显式 `skip(已知风险)` 标记，**严禁假装通过**。
- **实现状态（2026-12-02，`packages/core/src/sandbox/`）**：
  - **已落地**：`runSandboxedShell`（`sandbox-exec -p` + 独立进程组超时 `kill(-pgid)` + 每次运行专属 `TMPDIR` + 输出截断）、`runVerifyCmd`（网络 `localhost`）、`runWorktreeSetup`（网络 `all` + 包管理器缓存可写）、`probeSandbox`（用哨兵文件实测生效后，才允许上报 `capabilities.sandbox=true`）。上面 ①~③ 号用例已经转为真实断言：先用无沙箱对照组证明同一命令确实能读到哨兵，再断言沙箱内读取失败且标记不泄露；④ 号由 `safe-git` 测试覆盖。
  - **网络规则实测坑**：`(allow network* (local ip "localhost:*"))` 会连带放行对外网的出站连接（测试抓到）。正确写法是 `deny network*` 之后，按方向分别放行：`network-outbound (remote ip "localhost:*")`、`network-bind` / `network-inbound (local ip "localhost:*")`。
  - **员工 / 主管 Agent 进程整体包裹**：已落地（第 3 批 Claude / agy，第 6 批 Codex），默认开启，实测见摸底报告 §6.5 / §6.6，边界测试见 `packages/daemon/test/agent-sandbox.test.ts`。
  - **H4 进程信号、系统服务与 Unix Socket 加固及隔离缓存原语（2026-12-16 M1 实测落地）**：
    - `defaultDeniedReadDirs` 同步覆盖 §6.3 新增的 8 类本机凭据路径（`.config/gh`、`.netrc`、`.git-credentials`、`.npmrc`、`.docker/config.json`、`.kube`、`.config/gcloud`、`.claude/.credentials.json`）；
    - 默认开启 `hardenProcessAndMach=true`：追加 `(deny signal)` + `(allow signal (target same-sandbox))`（实测阻断向外部进程、非 `detached` 父进程 Daemon 及其他独立沙箱实例发送 `SIGUSR1`/`SIGTERM`，配合 Daemon / CLI / 桌面壳启动入口加 `--disable-sigusr1` [分别由 T007 / T008 落地]；同时完整保留同一沙箱进程树内含 `detached` 子进程组孙进程的 `kill(-pgid)` 回收与外部 `kill(-pgid)` 回收，已通过 `kill -0` 实证孙进程退出无孤儿）；
    - 追加 `(deny lsopen)`、`(deny appleevent-send)`、禁止 `com.apple.lsd.*` / `com.apple.coreservices.*` / `com.apple.xpc.launchd.domain.user` / `com.apple.appleevents` Mach 查找，并禁止 `process-exec` 执行 `/bin/launchctl`、`/usr/bin/open`、`/usr/bin/osascript`（实测重签拷贝二进制含对照组：`launchctl submit`/`bootstrap` 写逃逸、`open` 拉起应用[进程对比]与 `osascript` 跨应用 AppleEvent 均被阻断；残余已知信息面：重签拷贝后的只读 `launchctl print` 经 bootstrap port 仍可列出服务名但无法拉起沙箱外任务）；
    - `network=all` 时默认全拒所有 `remote unix-socket` 出站连接（阻断 `docker.sock`、`$SSH_AUTH_SOCK`、GPG/1Password agent、`<dataDir>/cli.sock` 及 `/tmp` 回落 socket），仅以 `(path-literal ...)` 放行最小系统白名单（默认 `/private/var/run/mDNSResponder`，已实测正向连通，可通过 `allowedUnixSocketPaths` 追加）；
    - 新增受控 `isolatedReadWriteDirs` 字段：在 `deniedRead`/`deniedWrite` 之后放行运行态目录之下的专属隔离叶子目录（位于运行态目录内时强制校验形态为 `<dataDir>/project-caches/<projectId>/<tier>`，拒绝运行态根自身、集合父目录、他人 `worktrees`、任何受保护凭据目录及其子路径或包含 `deniedWritePaths` 的目录）。
  - **未落地**：非 macOS 平台直接抛 `SandboxUnavailableError`，绝不静默降级成无沙箱执行（Linux 方案后续另议）。
- **残余风险（记录在案）**：① Agent 工具的明文凭据（如 `~/.codex/config.toml` 中的上游渠道 token）工具进程必须能读，OS 沙箱作用于整个进程树，拦不住其子命令；意图层 `deny.agent_credentials` 只能挡住直接写出路径的读取，混淆路径的命令拦不住（2026-12-02 老板确认按此处理）。② 主管 MCP Session Token 在主管轮次期间以配置文件或参数形式存在。同用户员工如果绕过拦截读到它，理论上可以对自己的任务调用 `task_review_decision(approve)`；由于合并进主分支前还有老板审阅总 Diff 这一关，影响可控。

---

## 7. 适配层契约与本机实测落地清单

### 7.1 统一契约、能力声明与自动降级
每个员工实体配置：`(id, role, adapter_type, model, env_whitelist, config_dir, capability_tags)`。

`AgentRuntimeAdapter` 统一接口：
- `probe()` → 返回安装状态、版本、登录态与 `capabilities`：
  ```ts
  capabilities: {
    streamEvents: boolean;      // 结构化实时事件流
    resume: boolean;            // 跨轮次会话续接
    structuredOutput: boolean;  // 原生 JSON Schema 最终产出
    midTurnInput: boolean;      // 运行中流式追加输入
    approvalCallback: boolean;  // 工具执行前同步双向审批回调
    mcp: boolean;               // 动态注入带鉴权 HTTP MCP
    sandbox: boolean;           // 原生工作区沙箱 / Hook 路径防护
  }
  ```
- `startTurn(turnSpec)` / `onEvent(cb)` / `respondApproval(approvalId, decision)` / `cancel(turnId)`。

**按能力自动降级铁律**：
- `mcp === false` → 禁止任命为主管；
- `approvalCallback === false` → 员工只能运行在强沙箱或受限只读工具集下，禁止开放任意 Bash；
- `midTurnInput === false` → 老板中途插嘴统一走 `cancel + resume`（附 `boss_overrides`）。

### 7.2 统一结构化 `TaskResult` 契约
员工交卷主路径优先通过原生 `--json-schema` 或约定 JSON 尾块产出标准 `TaskResult`：
`{ status: "completed" | "needs_input" | "blocked", summary, changed_files[], verification_notes, open_questions[], evidence?[] }`；
`evidence` 为“结论 + 依据”列表（公司模型修订 §7.2，第 4 批新增）：Daemon 核对其中引用的文件是否存在于任务 Worktree、是否越界，并在“自述验证通过但实测 `verify_cmd` 失败”或“完成却没有依据”时生成疑点（`task_inspect` 的 `suspicions`），供主管验收参考；
`open_questions[]` 的每一项是字符串（开放式问题），或结构化提问对象 `{ question, options?[2~6]{label, detail?}, recommended?, why_recommended? }`（2026-12-03 结构化提问修订，见 [结构化提问选项设计](./20261203-结构化提问选项设计.md)）：推荐项越界、选项数量不对、label 重复都按校验失败处理；老板 / 主管以 `answers[]` 选择选项或自己写，注入员工的文字由 Daemon 确定性生成，状态机不变；
兜底由 Daemon 客观采集的 `git diff --stat`（2026-12-03 起另存逐文件 `--numstat`）+ 沙箱 `verify_cmd` 输出 + 末尾文本自动封装，绝不丢单。

### 7.3 本机全项实测适配器清单（详见 [本机摸底与 Spike 报告](./20261201-本机Agent适配能力摸底.md)）
1. **`AgyAcpAdapter`（Tier 1 · v0.1 首发，主管 + 员工全能 ✅）**：
   - 基于实测全通的 `agy acp --stdio --sandbox`（ACP Server `1.5.21`）：`session/new` 原生动态注入带 Bearer 的本地 HTTP MCP、`session/set_model` 动态切模型、`session/update` 实时事件与 `usage`、**`session/request_permission` 同步双向审批回调并附精确 `rawInput.Path`（接入 `RiskPolicyEngine`）**、**跨进程 `session/resume` 实测通过**；
   - 注：XKeel MCP Server 宽容 ACP 握手初期 1~2 次无 Header 探针（正常返回 `401`，勿误熔断）。
2. **`ClaudeAdapter`（Tier 2 · v0.1 首发，主管 + 员工全能 ✅）**：
   - 基于实测全通的 `claude -p --output-format stream-json --verbose`（`2.1.334`）：
     - **主管模式**：`--tools Read,Glob,Grep --permission-mode dontAsk --permission-prompts none --mcp-config <ephemeral> --strict-mcp-config --allowedTools Read Glob Grep mcp__xkeel__* -- "<prompt>"`（物理只读、规避 `plan` 模式误杀 MCP 与 `--allowedTools` 吞参数坑）；
     - **员工双层拦截模式（Spike 实测全通 ✅）**：`--settings` 注入 `PreToolUse` Hook（实测截获全部工具调用（含只读命令），硬拒 `~/.xkeel/` 等 `HARD_DENY` 路径；属于意图层拦截，Bash 混淆绕过由 §6.4 兜底）+ `--permission-mode manual --permission-prompts host --permission-prompt-tool mcp__guard__approve`（挂载仅暴露 `approve` 单工具的员工 Guard MCP，不违背 Hub-and-Spoke，精准对接 `RiskPolicyEngine`）；
     - **中断续接实测通过 ✅**：工具执行中被 `kill(-pgid, SIGTERM)` 强杀后再 `--resume` 无 dangling `tool_use` 报错，可稳健承载降级版打断插嘴；增量信息一律放 user message 避开 `--system-prompt-snapshot`；原生流含 `rate_limit_event` 与 `structured_output`。
3. **`StubAdapter`（v0.1 首发，零成本状态机与风控回归替身）**：
   - 确定性脚本化模拟全量 Plan/Task FSM 路径与 `risk-policy` 安全拦截，驱动 `samples/fsm-golden/`。
4. **`CodexAdapter`（v0.1 首批，第 6 批已落地，2026-12-02；设计见《[第 6 批设计](./20261202-第6批-Codex适配器与主管评测设计.md)》，Spike 见摸底报告 §6.6）**：
   - **判定 24（改走 app-server 路线）**：不用 `codex exec`，改用 `codex app-server`（stdio JSON-RPC v2，CLI 标注 experimental）。它有同步审批回调，因此 Codex 员工与 Claude 一样每条命令、每次文件修改都过 `RiskPolicyEngine`，不再按“无审批回调 → 强沙箱 + 禁 Bash”降级。
   - 每轮一个 app-server 进程：`thread/start` / `thread/resume` → `turn/start`；`approvalPolicy: "untrusted"`；从不回答 `acceptForSession`。Codex 解析出的纯读取动作拆成 Read / Glob / Grep 判定（主管因此能读仓库），其余命令剥掉 `zsh -lc` 外壳后按 Bash 判定。
   - MCP 与 Bearer 经 `thread/start.config.mcp_servers.<名>.http_headers` 从 stdin 传入，不进命令行、不进环境变量；老板自己配置的 MCP 服务器逐个禁用，插件 / 应用 / 浏览器 / 电脑控制功能关闭。
   - 沙箱：macOS 不能嵌套 `sandbox-exec`，启用 §6.4 外层沙箱时内层用 `danger-full-access`，由外层兜底（越界写实测被拦）；未启用时用 Codex 原生沙箱。`~/.codex` 下会话 / 状态库可写，配置、凭据、规则、技能、插件禁写。
   - `outputSchema` 在自定义上游渠道下不生效，TaskResult 从文本提取（与 agy 一致）；上游额度类错误 → `rate_limited` + 失败，计入适配器熔断。
   - 实测（2026-12-02）：全链路 4 轮约 140 秒、约 39 万输入（大部分命中缓存）/ 1 万输出 Token；当总控约 114 秒、约 5.6 万输入 Token。
5. **`WorkBuddy`**：纯 Electron 桌面应用、无 headless CLI / ACP，暂不纳入 v0.x。

---

## 8. 控制台 UI 与 MVP 分期路线

### 8.1 UI 信息架构（顶部待办 + 三栏极简指挥台）
- **顶部栏（Boss Inbox）**：聚合全部项目的待批计划（Plan Gate）、`APPROVAL_PENDING` 高危权限审批、`NEEDS_INPUT` 澄清、`READY_FOR_BOSS` 集成分支合并验收、直派任务（`reviewer=boss`）验收，以及 `MERGE_CONFLICT` 等待裁决状态；公司模型修订后还聚合 `ask_boss` 提问、总控的立项提议与招聘提议，按紧急程度排序（高危审批最前）；
- **总控对话（公司模型修订）**：老板与公司级总控的长期对话，计划关键节点以卡片插入对话；首次启动先走创建向导（建公司 → 检测本机工具 → 任命总控）；
- **左栏（极简多项目切换 + 花名册）**：项目列表切换 + 主管状态 + 员工列表（点击即单兵直派）；
- **中栏（老板指挥室）**：老板 ↔ 主管对话流（或直连单兵对话）+ 可交互 **Plan Gate 计划卡** + DAG 进度；
- **右栏（透视与拍板抽屉）**：结构化事件流、**打断并纠正输入框（`cancel + resume`）**、Git Diff 与沙箱 `verify_cmd` 实测日志、审批/合并按钮、一键 `Open in IDE`。

### 8.2 分期交付边界

- **v0.1（骨架闭环 · Local Daemon + Web Console）**：
  1. 单公司 + **极简多项目切换** + 全局并发上限（计入主管）+ **单适配器并发上限** + 老板手动置顶；
  2. 事件驱动短轮次主管（Per-Plan 互斥锁 + `PlanState` SSOT + 优先 Resume）+ 5 个非阻塞控制原语（HTTP API + MCP Server）+ Control Plane 按 DAG 确定性派发；
  3. Plan Gate + 老板单兵直派 + 降级版打断插嘴（`cancel + resume` + `boss_overrides`）+ `NEEDS_INPUT` 澄清续跑；
  4. **集成分支 `xkeel/plan-<id>`** + Worktree 隔离（`setup`/`copy`/`XKEEL_PORT_BASE`）+ 机制性禁推 + **Daemon Git 操作禁用仓库钩子** + **OS 级沙箱（`sandbox-exec`）包裹员工 / `verify_cmd` / `worktree.setup`**（来不及则作为显式已知风险提示）+ 确定性 `verify_cmd` 门禁 + 老板确认本地合并（只快进，不覆盖本地内容）；
  5. 首批适配器：**`ClaudeAdapter` + `AgyAcpAdapter` + `StubAdapter`**，以及复测通过后的 **`CodexAdapter`**（公司模型修订）；
  6. **内存 `HttpOnly` Cookie 审批鉴权** + `risk-policy` 引擎 + 完整 Profile D 护栏 + 双轨 `samples/` 回归门禁（`fsm-golden/` + `manager-eval/`）+ `node:sqlite` 运行态 + JSONL 日志归档；
  7. 极简 Web 控制台；
  8. **公司模型（公司模型修订）**：创建向导、总控对话、岗位模板与“工具即权限”、决策分级（仅 Plan Gate 可下放）、立项 / 招聘提议进收件箱、托管 Git 工作区、防编造规矩与客观核对、知识库与升级链（含 `task_answer`）。

- **v0.2（桌面体验 + 弹性协作 + 多引擎红利）**：
  - Tauri v2 同源原生桌面壳（复用同一前端，宿主直连内存会话）；
  - 员工一键克隆扩招 / 项目临时工归档；
  - 细粒度账号并发池与多 `config_dir` 隔离（**须向用户显式提示各厂商多开/轮换的 ToS 合规风险 `[待验证：各家 ToS 条款]`**）；
  - 限流自动接力（`HandoffBrief`）+ 跨引擎交叉 Review 模板 + Worktree 预热池 + 结案自学习提案。

- **v0.3（远程与生态）**：
  - 远程 IM 审批桥接（飞书/微信/Telegram，单走 A 档安全设计）；
  - 公司/岗位模板导入导出与第三方适配器插件规范。

---

## 9. 三轮评审决议归档（ADR 摘要）

| 议题 | 最终决议 |
|---|---|
| **Q1 技术栈与存储** | 锁定 **TypeScript / Node.js v26 + 原生 `node:sqlite` + Hono + Zod + 官方 MCP SDK + React/Vite**；`detached: true` 进程组回收与启动孤儿扫描；v0.2 打包再评估 Node SEA / Bun compile。 |
| **Q2 主管执行模型** | **事件驱动短轮次 + Per-Plan 互斥锁 + Control Plane 按 DAG 派发**；5 个全非阻塞原语（`ask_boss` 去 `blocking`，正式纳入 `task_review_decision`）；`PlanState` 为 SSOT，同 Plan 优先 `resume` 且随时可冷切。 |
| **Q3 直连干预一致性** | 直派与 `cancel + resume` 打断插嘴均记 `source=boss`；`task_inspect` 固定高亮 `boss_overrides[]` 且老板指示优先于原计划；已实测 Claude SIGTERM 后 `--resume` 安全可用。 |
| **Q4 Worktree 与合并模型** | 每个 Plan 建**集成分支 `xkeel/plan-<id>`** 承接多依赖与验收合并，上游返工标下游 `STALE`，最终合并只在老板点击后快进、不覆盖本地内容；`worktree.setup/copy` 显式声明 + `XKEEL_PORT_BASE` 注入员工与 `verify_cmd`。 |
| **Q5 调度与限流** | v0.1 采全局并发上限（计主管）+ 单适配器并发上限 + 按项目轮转/FIFO + 老板置顶；限流标记通知老板一键改派；v0.2 落地自动接力 `HandoffBrief`。 |
| **Q6 双轨配置一致性** | `.xkeel/` YAML 为配置唯一真相（位于公司目录而非业务 Worktree 内），SQLite 仅存运行态与 `tasks.employee_snapshot` 快照；热改 Zod 校验失败保旧配置；员工删除走软删除字符串引用。 |
| **二审安全闭环（3 🔴）** | ① 高危审批与 `daemon.token` 彻底分离，只认纯内存浏览器 `HttpOnly` Cookie；② 实测闭环 Claude 双层拦截（`PreToolUse` Hook + Guard MCP `--permission-prompt-tool`）与 Agy ACP `session/request_permission`，统一归口 Daemon `risk-policy` 三档规则表；③ `verify_cmd` 强制复用员工同款清洗 `env` 与沙箱隔离。 |
| **三审修订** | ① **保证边界**：Hook / `risk-policy` 定位为意图层拦截，读取与联网的硬隔离靠 §6.4 OS 级沙箱（含绕过类 Golden Cases 与未启用时的显式风险提示）；Daemon 自身 Git 操作一律 `-c core.hooksPath=/dev/null`；`worktree.setup` 纳入沙箱。② **FSM 补齐**：新增 `CREATED` / `MERGE_CONFLICT`；直派 Plan 设 `reviewer=boss`；`APPROVAL_PENDING` 暂停墙钟，等待 15 分钟自动 deny 不 kill；为失败类状态补出口；Plan 完成条件改为“全部终态且至少 1 个完成”。 |
