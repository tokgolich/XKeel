# @xkeel/daemon

- **日期**：2026-12-22
- **依据**：[RFC v1.0](../../docs/architecture-rfc.md) §2、§3、§4、§5、§6、§8.1
- **启动**：`XKEEL_COMPANY_DIR=<公司目录> npm run daemon`（默认 `127.0.0.1:3737`；Unix 上所有启动入口含 `npm run daemon`、CLI 监督进程 `xkeel-supervisor` 与桌面壳均强制启用 `--disable-sigusr1`，Windows 按平台跳过；`XKEEL_PORT`、`XKEEL_DATA_DIR`、`XKEEL_WIN_SANDBOX_BIN` 可覆盖，护栏变量见根目录 `.env.example`）。启动后终端打印一次性登录链接（10 分钟内有效，用一次即失效）。

## 当前实现范围

| 已落地 | 未落地 |
|---|---|
| **第一批**：`node:sqlite` 运行态（WAL、`PRAGMA user_version` 可追踪迁移、乐观锁、状态与事件同事务）；内存会话 Cookie + 只读密钥两级鉴权；Host / Origin 防线；Zod 校验；SSE 断线续传 | — |
| **第二批**：公司配置（YAML + Zod + 热加载）；调度器执行全部 FSM 副作用（集成分支、任务 Worktree、DAG 派发、两级并发槽、沙箱 `verify_cmd` / `worktree.setup`、合并、清理）；Per-Plan 主管锁 + 去抖 + 唤醒上限；审批（风控三档 + 墙钟暂停 + 超时自动拒绝）；适配器熔断；重启对账；主管 MCP（5 个原语） | — |
| **第三批**：真实适配器 `ClaudeAdapter`（`stream-json` + PreToolUse Hook 审批桥）与 `AgyAcpAdapter`（ACP + `request_permission`）；启动时自动探测本机工具；主管轮次物理只读；Agent 进程环境变量白名单；**Agent 进程 OS 沙箱**（默认开启） | |
| **第四批（公司模型）**：向导模式；岗位模板与权限；总控对话（只读轮次 + 公司 MCP）；立项 / 招聘提议与收件箱；托管工作区；配置写入自动提交；知识库检索与老板答复沉淀；升级链与第 6 个原语 `task_answer`；员工 `evidence` 与 Daemon 疑点核对 | |
| **第五批（Web 控制台）**：同源托管 `packages/web/dist`（`src/http/static.ts`：防路径穿越与符号链接越界、SPA 回退、严格 CSP）；首屏聚合 `/api/overview`；任务详情附疑点与事件流 | |
| **第六批（Codex）**：`CodexAdapter`（`codex app-server` JSON-RPC，见上表）；风控新增 `deny.agent_credentials`（拦截直接读取 Agent 工具明文凭据） | |
| **多 Bot 聊天 Phase 1**（`docs/20261203-多Bot聊天工作台与桌面端演进设计.md` §5）：迁移 v5（`bot_threads` + 消息 `thread_id` / `meta_json`，历史总控消息与 kv 会话首次取用时归并进总控主聊天）；`src/company/bot-chat.ts`（`BotChatDesk`，由 `ChiefDesk` 演进，`chief.ts` 保留旧导出名）：按线程串行排队合并、员工自由咨询物理只读（`mode=manager` + OS 沙箱只读）、步骤摘要脱敏、任务卡片进员工主聊天；员工咨询 MCP（`src/mcp/employee-chat-mcp.ts`，仅 `kb_search`）；老板手动存入知识库 | 前端工作台（Phase 2） |
| **第七批（用量与日志）**：用量台账 `usage_stats`（迁移 v4 + 历史回填；`src/runtime/usage-meter.ts` 在员工 / 主管 / 总控三处计量；结果 completed / failed / cancelled / timeout，Daemon 异常退出遗留的记为 interrupted）；`/api/usage`；原始事件日志（`src/runtime/raw-log.ts`：每轮一个 JSONL、凭据双重脱敏、单行 64 KiB / 单文件 20 MiB 上限、保留 14 天） | 预算与超额拦截（v0.1 不做） |
| **派出 / 汇报卡片与改动行数**（`docs/20261203-竞品调研-Orca.md` §4 P0）：主管统筹的任务（`reviewer≠boss`、员工不是总控本人）在「已派出 / 问题升级给老板 / 已交付 / 已验收 / 失败」节点以 `{ kind: 'dispatch', phase: 'dispatch'\|'report', taskId, planId, employeeId, state }` 卡片插进总控主聊天（`bot-chat.ts` `dispatchCard`，同任务同状态只插一次；老板直派的不插）。迁移 v6：`tasks.diff_files_json`，交付时 Daemon 用 `git diff --numstat -z -M` 实测逐文件增删行数（`git-ops.ts` `diffFiles` / `parseNumstatZ`，二进制为 null，最多 300 个文件），随后发 `task.diff_collected` 事件刷新界面 | |
| **结构化提问选项**（`docs/20261203-结构化提问选项设计.md`）：`open_questions` 每项可为字符串或 `{ question, options[2~6], recommended?, why_recommended? }`（`src/company/questions.ts`：Zod 校验、规范化、答复文字、知识条目）；`POST /api/tasks/:id/events` 与 `/api/plans/:id/events` 的 `BOSS_ANSWERED` 可带 `answers: [{ index, option \| null, text? }]`，注入员工 / 主管的文字由服务端确定性生成（`note` 追加为「其他说明」），越界 / 重复 / 自己写为空返回 400；存入知识库时每个问题一条，响应带 `knowledge.savedAll` | 真实工具按对象格式提问 `[待验证]` |
| **Diff 行级批注**（`docs/20261203-Diff行级批注设计.md`）：`src/runtime/diff-review.ts`（`taskDiff` / `fileHunks` / `parseUnifiedDiff` / `resolveComments` / `formatReviewFeedback` / `outdatedFlags`，git 参数数组调用、路径放在 `--` 之后）；`Orchestrator.reviewDecision` 支持逐行批注（用户和主控 Bot 都可用，只随 `request_changes`）、`taskDiffView`、`reviewHistory`；不改状态机、不加迁移（批注历史记在事件里，`Store.listEntityEventsOfType`） | — |
| **定时自动化**（`docs/20261203-定时自动化设计.md`）：`src/runtime/automation-schedule.ts`（cron 受限子集、预设、`Intl` 时区与夏令时、最小间隔、模板变量，纯函数）；`src/runtime/automations.ts`（`AutomationScheduler`：最长 60 秒醒一次；`(automation_id, scheduled_for)` 唯一保证幂等；错过的触发按 `catchUp` 规则补跑；护栏为不重叠 / 积压 / 每日 Token 预算（开跑前检查）/ 适配器离线 / 连续 3 次失败熔断（状态存 DB，不改 YAML）/ 单次墙钟 `tasks.wall_clock_ms`）；迁移 v7 | 交给主管拆计划的自动化、总控提议自动化（下一期） |
| **员工人设与工作记忆**（`docs/20261203-员工人设与记忆设计.md`）：`src/company/profile.ts`（人设 `.xkeel/employees/<id>.md`、记忆 `memory/<id>.md`；`profileBlock` 每轮现读注入员工任务 / 自由咨询 / 总控对话 / 主管四处 Prompt，位于岗位职责之后、公司规矩之前，人设 2000 字 / 记忆 4000 字超限截断并注明，文件不存在时 Prompt 逐字节不变；写入只提交这一个文件，`baseSha` 过期或文件有未提交修改返回 409；历史读 `git log -n10`，恢复作为新提交写回）。**只有老板能写**：员工 / 主管 / 总控没有任何写入途径 | 员工「建议记忆」（Q2 本期不做） |
| **M1 过夜续航、三档权限与极简 CLI**：迁移 v9（`project_trust_grants`、`daemon_git_writes`、计划级 `input_trust`/`overnight_*`/`frozen_reason`、任务 `effective_mode`/`session_adapter`/`active_pgid`/`pre_run_git_snapshot_json`/分离限流与崩溃计数器/`sandbox_denials_json`）；Seatbelt 信号/Mach/Unix Socket 加固与全入口 `--disable-sigusr1`；三档权限（`guarded`/`auto_in_sandbox`/`unsandboxed`）与 3×3 适配器逐轮矩阵；`trust-grants.ts` 四项防护与 5 处冻结检查点；`SleepGuard`（macOS `caffeinate`）与两阶段就绪检查；全链路限流冷却与进程身份校验崩溃恢复；`cli.sock` 隔离路由、`xkeel-supervisor` 监督保活与 `xkeel run/status/diff/approve` | M2 交付证据卡 / PR 导出；v0.3 跨引擎接力 / 出网域名代理 |
| **Harbor 后端轻量观测与配置写入（T014）**：零数据库迁移（保持 v10）；`src/http/harbor-routes.ts` 集中提供活动流倒序分页（`/api/events/recent`）、单计划时间线回放（`/api/plans/:id/timeline`，上限 2000 条）、只读合并预览（`/api/plans/:id/merge-preview`，显式分离已完成与已取消排除任务）、知识库全文（`/api/knowledge`）、交付中心聚合（`/api/deliverables`）、不建计划的项目级就绪预检（`POST /api/projects/:id/readiness`）与严格脱敏诊断（`/api/diagnostics`）；向后兼容扩展 `/api/overview`（按引擎并发槽 `concurrency.perAdapter`、`sleepGuard`、`projectTasks` 增量字段）与 `/api/usage`（缓存与思考 Token，全空返回 `null`）；受 `boss` Cookie + Zod + 路径安全保护的 `PATCH /api/company`、`PATCH /api/projects/:id`（严禁 `unsandboxed`）、`POST /api/projects`（支持 `external` / `managed` 自动初始化），均自动提交公司 Git 并热重载 | — |
| **任务卡与仓库登记（Bot 优先二期）**：迁移 v11（`task_drafts`）；`src/company/task-drafts.ts`（用户要求放到后台时，Bot 用 `task_draft` 起草 → 轮次成功后随回复显示 → 用户点「开始」时在建计划和任务的同一事务里标记，重复点击只有一个任务；隐藏字符一律拒绝）；`src/company/project-registry.ts`（选仓库、`xkeel run` 与新建项目共用的路径检查、复用与自动补齐，以及首次用到才创建的个人工作区）；由任务卡开始的任务，状态按事件序号去重后回到发起它的对话，不进执行 Bot 的主聊天 | 任务执行提示词未改 |
| **原生对话（ADR-0004，规格 `20261224-native-chat`）**：普通 Bot 的对话按工具原生方式运行（`TurnSpec.mode = 'chat'`）：直接在关联项目目录（没选项目时为个人工作区）干活，加载用户自己的规则、权限设置、Skills 与 MCP，**不套 OS 沙箱、不经过风控**；提示词只有用户的话，新开会话时才附人设、记忆与之前的对话。迁移 v12（`bot_threads.permission` / `runtime`、`chat_requests`）。`src/company/native-chat.ts`（同目录排队、可暂停计时、步骤与改动文件、脱敏）；授权与提问只能由浏览器会话处理一次，轮次结束或重启后一律失效。主控 Bot 的对话仍只读，后台任务、过夜、自动化与计划的隔离和风控不变 | 对话中的误改、误删不拦截（与直接用原生工具相同） |
| **跨平台 OS 沙箱与三端运行态适配（macOS / Linux / Windows，T023–T029）**：`agent-sandbox.ts` 接入 `@xkeel/core` `SandboxProvider`（macOS Seatbelt / Linux `bubblewrap` / Windows `xkeel-win-sandbox.exe`，缺失或受限一律 fail-closed）；`sleep-guard.ts` 支持三端防休眠（`caffeinate` / `systemd-inhibit` / `xkeel-win-sandbox.exe --sleep-guard`）；`readiness.ts` 支持三端电源探测（`pmset` / Linux `/sys/class/power_supply` / Windows `--power-status`）；`trust-grants.ts` 跨平台硬件指纹（macOS `IOPlatformUUID` / Linux `/etc/machine-id` / Windows 注册表 `MachineGuid`）；`cli-socket.ts` 与 `cli/` 兼容 Unix `0600` UDS 与 Windows Named Pipe（`\\.\pipe\xkeel-...`，`PIPE_REJECT_REMOTE_CLIENTS`）；`adapters/process.ts` 支持大小写不敏感环境变量白名单（含 Linux XDG 与 Windows 系统键）、Windows `.cmd`/`.bat` 安全 Node shim 解析（`resolveSpawnCommand`）与 `taskkill /T /F` 进程树清理；`claude-adapter.ts` / `codex-adapter.ts` 适配 Windows Hook 路径与 `cmd.exe`/`powershell`/`pwsh` 解包；`main.ts` / `cli/supervisor.ts` 支持非宿主与宿主双路径经 stdin `shutdown\n` 跨平台优雅停机（保障 Windows SQLite WAL checkpoint）与 `worktree.copy` 反斜杠防穿越 | 出网域名白名单代理（v0.3） |

## 真实适配器（`src/adapters/`）

| 键（员工配置 `adapter:`） | 工具 | 主管 | 员工 | 审批方式 | 结构化交卷 |
|---|---|---|---|---|---|
| `claude` | Claude Code | `--tools Read,Glob,Grep` + xkeel MCP | 内置工具白名单 + `--json-schema` | PreToolUse Hook → 本机审批桥（`127.0.0.1` 随机端口，轮次凭据）→ `RiskPolicyEngine` / 老板 | 原生 `structured_output` |
| `agy` | Antigravity | ACP 会话注入 xkeel MCP，非只读工具一律拒绝（命令只放行仓库内只读白名单，判定 25） | ACP + 原生 `--sandbox` | `session/request_permission` → `RiskPolicyEngine` / 老板；被拒后带原因续跑（≤ 3 次） | 从最终文本提取 JSON 块，缺失时追问 1 次 |
| `codex` | Codex CLI（`codex app-server`） | thread config 注入 xkeel MCP（Bearer 只走 stdin）；纯读取命令拆成 Read / Glob / Grep 判定；其他命令只放行仓库内只读白名单（RFC §3.4 判定 25） | `approvalPolicy: untrusted`；外层沙箱启用时内层 `danger-full-access` | 命令 / 文件修改审批 → `RiskPolicyEngine` / 老板（多个子审批全放行才 accept，不用 `acceptForSession`）；被拒后带原因续跑（≤ 3 次） | 从最终文本提取 JSON 块，缺失时追问 1 次 |

- 启动 Daemon 时自动探测，只注册“已安装且已登录”的工具；`XKEEL_ADAPTERS=claude` 可只启用部分工具。默认只探测 `claude` / `agy` / `codex`；其余 5 款 ACP 适配器保留代码、入口已下线，只能在 `XKEEL_ADAPTERS` 里显式列出后启用。
- **Agent 进程跨平台 OS 沙箱与三档权限（统一接入 `@xkeel/core` `SandboxProvider`，默认 `guarded`，`XKEEL_AGENT_SANDBOX=off` 关闭；任一平台沙箱不可用或初始化失败均严格 fail-closed 抛出 `SandboxUnavailableError` 并拒绝 `auto_in_sandbox`，绝不静默裸奔）**：
  - `guarded`（默认）：
    - **macOS（Seatbelt）**：`(deny signal)` + 仅放行 `self`/`children`，禁 `launchctl`/`open`/`osascript` 及 LaunchServices/launchd/AppleEvents Mach 服务，默认全拒 `remote unix-socket` 仅放行最小系统白名单如 `/private/var/run/mDNSResponder`，阻断 `docker.sock`、`$SSH_AUTH_SOCK` 与 `cli.sock`；
    - **Linux（`bubblewrap` / `bwrap`）**：启动前执行 `bwrap --ro-bind / / --unshare-pid -- /bin/true` 探针提前识别缺失或 Ubuntu 24.04 AppArmor `unprivileged_userns` 拦截并返回修复指引；以 `--ro-bind / /`、独立 PID/IPC/UTS 命名空间、`--die-with-parent`、`--tmpfs /tmp`（`network: 'none'` 追加 `--unshare-net`）隔离，并对 `~/.ssh`、`~/.xkeel`、`~/.local/share/keyrings`、`~/.password-store` 等敏感目录用 `--tmpfs` / `/dev/null` 遮蔽，`deniedWritePaths` 用 `--ro-bind` 锁定只读；
    - **Windows（`xkeel-win-sandbox.exe`）**：通过 `XKEEL_WIN_SANDBOX_BIN`（桌面包由 `<Resources>/runtime/xkeel-win-sandbox.exe` 注入）以 Restricted Token + Low Integrity + 绑定 `KILL_ON_JOB_CLOSE` 的 Job Object 启动子进程（先 `CREATE_SUSPENDED | CREATE_NO_WINDOW` 绑定 Job 再恢复），阻断 Worktree 与白名单外写入、以 `NO_READ_UP` 保护 `~/.ssh` / `~/.xkeel` 等敏感目录并确保超时/取消时整棵子进程树被彻底清理；
    - 三端统一：员工只能写本任务 Worktree、本任务分支与按项目+信任档位隔离的独立缓存目录（`<dataDir>/project-caches/<projectId>/<sandboxed|unsandboxed>/`）；触发拒绝时结构化回传给 Agent 告知禁止绕过重试；
  - `auto_in_sandbox`：保持外层 OS 沙箱开启，仅当无 `HARD_DENY`、无项目附加 `ASK_BOSS` 且全部命中规则均属于安全降噪项（单段 Worktree 内无符号链接/无变量/无花括号的 `rm` 或显式命中 `sandbox.extraRead` 正向白名单的外部只读）时免审批；
  - `unsandboxed`（仅限 `claude`/`codex`/`agy` 员工轮次；主管与主控 Bot 对话恒定物理只读 + OS 沙箱，普通 Bot 的对话见上文「原生对话」，5 款国产 ACP 锁定 `guarded`）：关闭外层沙箱但保留审批桥仅拦 `HARD_DENY`，强制配套跨平台硬件指纹（macOS `IOPlatformUUID` / Linux `/etc/machine-id` / Windows 注册表 `MachineGuid`）+ 仓库路径 + 脱敏 remote 绑定、30 天绝对租期 + 14 天不活跃回落（仅控制台 `HttpOnly` Cookie 批准计划或显式续期刷新）、本地发布 tag/部署文件变更回落、计划级不可信输入锁定 `guarded`，以及运行前后主仓关键 `.git/config`/hooks/`packed-refs`/受保护分支事后核对异常冻结。规则与边界测试见 `test/agent-sandbox.test.ts`、`test/trust-grants.test.ts`、`test/adapter-mode-matrix.test.ts`。
- **Windows 适配器进程与环境变量适配（`src/adapters/process.ts`）**：`BASE_ENV_KEYS` 按大小写不敏感匹配并增补 Linux XDG 变量与 Windows 系统键（`SystemRoot`/`ComSpec`/`PATHEXT`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TEMP`/`TMP`）；Windows 上通过 `resolveSpawnCommand` 解析 npm 全局 `.cmd`/`.bat` wrapper 指向的实际 `node.exe` + JS 入口直启（规避 Node 26 `EINVAL` 与 Shell 注入，不可解析时仅走拒绝危险元字符的受控 `ComSpec` 回退）；非沙箱超时清理走 `taskkill /PID <pid> /T /F`（`windowsHide: true`）。
- 员工配置的 `model` 会传给工具（Claude `--model`，agy `session/set_model`，codex `thread/start.model`）。
- 主管、主控 Bot 与后台任务里的 Codex 只加载 XKeel 注入的 MCP（原生对话保留用户自己的 MCP）：老板 `~/.codex/config.toml` 里的 MCP 服务器逐个禁用（只读名字），插件 / 应用 / 浏览器 / 电脑控制功能关闭；可用性用 app-server 的 `model/list` 判定（自定义上游渠道下 `codex login status` 不准）。
- 真实总控试跑（会消耗额度，默认跳过）：`XKEEL_LIVE_CHIEF=claude|agy|codex node --test --test-name-pattern=真实总控 packages/daemon/test/live-adapters.test.ts`，向导 → 对话 → 提议 → 批准 → 拆解，2026-12-02 实测：Claude 约 33 秒、折算约 $0.12；Codex 约 114 秒、约 5.6 万输入 Token。
- 真实工具全链路测试默认跳过（会消耗额度）：`XKEEL_LIVE_ADAPTERS=claude,agy,codex node --test packages/daemon/test/live-adapters.test.ts`。2026-12-02 实测：Claude 4 个轮次约 49 秒、折算约 $0.40；agy 4 个轮次约 3 分钟、约 20 万输入 / 7 千输出 Token；Codex 4 个轮次约 140 秒、约 39 万输入（大部分命中缓存）/ 1 万输出 Token。

## 公司配置（`<公司目录>/.xkeel/`，配置唯一真相）

第一次启动时如果还没有工作区，Daemon 会**自动准备好**（临时目录写齐、校验、提交后整体改名，失败不留半成品）：名称「我的工作区」，一个用第一个可用工具（Claude → Codex → Antigravity → 其余）创建的普通 Bot，没有主控 Bot。没有可用工具时先建零 Bot 的工作区，装好后点「重新检测」即可。默认目录里已有其他文件或不可写时不动它，改为进入目录冲突模式让用户换目录。手写配置也可以：

```yaml
# company.yaml
name: 我的一人公司
mission: 一句话使命            # 可选
chief: chief                   # 总控员工 id（全公司唯一与老板对话的员工）
autonomy: { approvePlans: false }  # 是否把计划审批下放给总控（默认老板拍板）
concurrency:
  global: 4              # 全局并发（计入主管轮次）
  perAdapterDefault: 2   # 每种适配器默认并发
  perAdapter: { claude: 2 }
automations: { enabled: true } # 定时自动化总开关（false = 全部停，试跑也不行）

# projects/web.yaml（文件名必须与 id 一致）
id: web
name: 官网
repo: /Users/me/code/web      # 绝对路径
targetBranch: main
manager: lead                 # 主管员工 id；不填由主控 Bot 担任，两者都没有时项目只能直派
kind: external                # external：关联已有仓库；managed：<公司目录>/workspaces/<id> 托管工作区
executionMode: guarded        # guarded（默认）| auto_in_sandbox；unsandboxed 绝不写入 YAML，仅存 Daemon SQLite
sandbox:
  extraRead: []               # 正向外部只读白名单（禁止与受保护目录、凭据目录、.xkeel 或 dataDir 重叠）
  extraWrite: []              # 正向外部写入白名单（同上严格防越界校验）
verify_cmd: npm test          # 在沙箱内执行（只允许本机回环网络）
review:                       # 可选，缺省关闭：独立审查（审查员的工具会读到本项目代码，并增加用量）
  by: [codex-reviewer]        # 1~3 个 Bot，取第一个与执行者工具不同且可用的；没有就不审并写明原因
  when: risk                  # risk 只审有风险的交付（含任务说明提到安全要求）；always 每次都审
  max_rounds: 2               # 每个任务最多审几次（1~2）
worktree:
  setup: npm ci               # 在沙箱内执行（允许联网，包管理器缓存可写）
  copy: [.env.local]          # 必须是被 .gitignore 忽略的文件，否则拒绝复制

# employees/lead.yaml
id: lead
name: 主管
role: chief                   # 有 roles/ 时必须是其中的岗位 id
adapter: claude               # 对应 Daemon 中注册的适配器键
capability_tags: [planning]

# roles/chief.yaml（建公司时预置：总控、开发工程师、调研员、内容写作、审核员）
id: chief
name: 总控
duty: ……
deliverable: ……
permissions: [boss_chat, propose_project, propose_hire, manage_plan, ask_boss]

# automations/daily-report.yaml（定时自动化，docs/20261203-定时自动化设计.md；建议在控制台「自动化」页里建）
id: daily-report
name: 工作日日报
enabled: false                # 新建默认停用；只有老板能启用
schedule: { preset: weekdays, at: "09:00", timezone: Asia/Shanghai }  # 或 cron: "0 9 * * 1-5"（5 段受限子集）
action: { kind: dispatch, project: notes, employee: writer, title: "日报 {{date}}", brief: "汇总 {{since}} 以来的进展……" }
limits: { timeoutMinutes: 20, dailyTokens: 300000, maxPendingReviews: 3 }
catchUp: once                 # 错过（Daemon 没开）时在 catchUpWindowMinutes（默认 120）内补跑一次；skip 不补
```

- 其他文件：`charter.md` 公司章程（注入总控与主管）；`<公司目录>/knowledge/*.md` 知识库（只有老板能写）；`<公司目录>/workspaces/` 托管工作区（各自是独立 Git 仓库，被公司仓库忽略）。
- **权限 = 轮次里挂载的工具**：`boss_chat` 全公司只能一人；主管必须有 `manage_plan`；`propose_*` / `ask_boss` 由岗位决定是否挂载。没有 `roles/` 的旧配置照常加载（项目主管隐含 `manage_plan` + `ask_boss`）。
- 由 Daemon 写入的配置（招聘、立项、知识沉淀）先整体校验再落盘，并以 `XKeel Daemon` 身份提交到公司仓库。
- 运行态目录（`~/.xkeel`）与公司目录不能互相包含。

- **自动化例外**：`automations/*.yaml` 逐个独立校验，坏一个只让它自己失效（控制台列出问题），不拖垮整套配置。校验含：cron / 时区 / 两次触发至少间隔 60 分钟 / 项目与员工存在 / 模板变量只能是 `{{date}}` `{{weekday}}` `{{since}}`。
- 任何一处校验失败则**整套配置不生效**；热加载失败时保留旧配置，并发出 `config.invalid` 事件。
- YAML 用 `js-yaml` 的默认 schema 解析，不执行任何自定义类型标签。

## 宿主模式（`XKEEL_HOST=desktop`，桌面壳专用）

由 `packages/desktop` 作为子进程拉起时设置，契约见 [Phase 3 设计 §5](../../docs/20261203-Phase3-Tauri桌面壳设计.md)。不设时行为与输出完全不变。

| 方向 | 内容 |
| --- | --- |
| stdout | 就绪后一行 `XKEEL_READY {"v":1,"port","loginUrl","mode","readKeyFile","version"}`（不再打印人类可读的登录链接）；`XKEEL_LOGIN {"loginUrl"}` 或 `{"error":"rate_limited","retryAfterMs"}`；`XKEEL_FATAL {"code":"port_in_use"\|"config_invalid"}` |
| stdin | 逐行：`login`（再签发一次性登录链接，每分钟最多 10 个）、`shutdown`（优雅关闭）；其他指令忽略且不回显 |
| stdin 关闭 | 壳退出或崩溃 → Daemon 优雅关闭，不留孤儿进程 |
| 退出码 | 端口被占用 2；`XKEEL_HOST` 取值非法 1 |

登录链接只走「Daemon stdout → 壳内存 → 窗口导航」，壳写日志前打码。测试：`test/host-mode.test.ts`（单测 + 真实子进程）。

## 安装包相关（[Phase 3c 设计 §6](../../docs/20261203-Phase3c-独立安装包设计.md)）

- **`XKEEL_WEB_DIR`**：Web 控制台目录；不设时用仓库里的 `packages/web/dist`。桌面安装包会把它指向包内的产物。
- **`XKEEL_WIN_SANDBOX_BIN`**：Windows 原生沙箱与电源辅助程序 `xkeel-win-sandbox.exe` 路径；Windows 桌面安装包启动时由壳指向 `<Resources>/runtime/xkeel-win-sandbox.exe`，缺失即 fail-closed 拒绝启动。
- **Claude 审批 Hook**：与入口同目录、同扩展名。源码运行时是 `src/adapters/claude-hook.ts`，打包后是 `daemon/claude-hook.mjs`。脚本缺失时 claude 适配器标为「不可用」：不注册、不能当总控、拒绝开轮次。绝不在没有 Hook 的情况下运行 claude。
- **迁移前备份**：库里有待执行的迁移、且不是全新库时，先用 `VACUUM INTO` 备份到 `<运行态目录>/backups/xkeel-v<旧版本>-<时间>.db`（目录 0700、文件 0600），只保留最近 3 份，别的文件不动。**降级限制**：v0.2.2 及更早版本打不开 v11、v12 库，退回旧版前要先停 Daemon、另存当前库，再恢复升级前的备份（备份之后的记录会丢失），并给没有主管的项目指定主管。备份失败就中止升级、拒绝启动，数据不受影响。降级保护照旧：库的版本比程序新时拒绝启动，此时可以用备份回退。
- **版本号**：`src/version.ts`，与根目录 `package.json` 等 7 处（含 `packages/desktop/win-sandbox/Cargo.toml`）保持一致，由 `test/packaging.test.ts` 检查。`/api/health` 和 READY 行都带 `version`。

## 鉴权级别

| 级别 | 凭据 | 能做什么 |
|---|---|---|
| `none` | 无 | 只能访问 `GET /api/health`、`GET /auth/login` |
| `read` | `Authorization: Bearer <daemon.token>` 或老板会话 | 只读查询与 SSE |
| `boss` | 只认内存会话 Cookie（`xkeel_sid`） | 所有写操作；同用户员工即便读到 `daemon.token` 也无法批准任何东西 |
| 主管轮次 | `/mcp` 专用的轮次 Bearer | 只能调主管 MCP（6 个原语 + `kb_search`）；绑定 `(plan_id, turn_id)`，轮次结束即作废；不含任何审批或合并主分支权限 |
| 总控轮次 | `/mcp` 专用的轮次 Bearer | 只能调公司 MCP（查询 + 提议，提议需老板批准）；与主管凭据互不通用 |
| 普通 Bot 对话轮次 | `/mcp` 专用的轮次 Bearer | 只能调员工咨询 MCP（`kb_search`，范围 = 线程关联项目 + 全公司；`task_draft` 只写本轮草稿，不建任务）；四类凭据互不通用 |
| 审查员轮次 | `/mcp` 专用的轮次 Bearer | 只能调 `task_diff` 和 `review_submit`，限当前任务；轮次结束即作废 |

## HTTP 接口

| 方法 | 路径 | 级别 | 说明 |
|---|---|---|---|
| GET | `/api/health` | none | 健康检查（`{ok, service, version}`） |
| GET | `/auth/login?nonce=` | none | 消费一次性登录链接，签发会话 Cookie，303 跳转到 `/` |
| GET | `/api/plans` · `/api/plans/:id` | read | 计划列表 / 详情（含任务、本计划用量合计 `usage`） |
| GET | `/api/usage?range=today\|7d\|30d\|all&groupBy=adapter\|employee\|project\|plan\|kind\|day` | read | 用量台账汇总：合计 + 分组（轮次、输入 / 输出 Token、金额、耗时，及已采集的 `cacheReadTokens` / `cacheWriteTokens` / `thoughtTokens`，全部未采集时返回 `null` 不伪造 `0`）。时间按 Daemon 本机时区；金额只来自工具自报，`costedTurns < turns` 表示金额不完整，没有金额的组 `costUsd` 为 null（不估价） |
| GET | `/api/overview` | read | 控制台首屏聚合：当前事件序号 `seq`（SSE 从这里续订）、访问级别、公司、项目（进行中计划数）、花名册（空闲 / 忙碌 / 离线）、适配器状态、计划列表、`projectTasks`（左栏「按项目」视图：进行中计划的全部任务，含计划标题、员工名、工具 / 模型、`needsBoss`（与收件箱口径一致）、`stateSince`、`automationId`、`resumeAfterAt`、`diffFilesCount`、`suspicionsCount`）、收件箱计数、今日用量 `usageToday`、全局与按引擎并发占用 `concurrency: { used, limit, perAdapter }`、防休眠守护 `sleepGuard: { active, supported, reason }`；花名册每人另带 `chatBusy` / `activeTasks` / `attentionCount` / `lastPreview` / `lastActivityAt` / `primaryThreadId` |
| GET | `/api/tasks/:id` | read | 任务详情（含 Daemon 实测 `diffStat` 文本与逐文件 `diffFiles: [{ path, added, deleted }]`，v6 前的旧任务 `diffFiles` 为 null）+ 待审批请求 + 老板指示 + Daemon 疑点 `suspicions` + 文件范围核对 `scope` + 独立审查 `review`（没有记录为 null）+ 该任务的事件流 `events` |
| POST | `/api/auth/login-link` | **仅 boss Cookie** | `{ url }`：给其他浏览器用的一次性登录链接（10 分钟内有效，用后作废）；只读密钥与 cli.sock 不能签发 |
| GET | `/api/setup` | read | 正常模式：`{ mode: 'running', initialized, companyDir, port }`（`initialized` 表示本次启动刚创建了工作区）；目录冲突模式：`{ mode: 'setup', reason: 'dir_not_empty' \| 'dir_unwritable', message, defaultDir, … }` |
| POST | `/api/setup` | boss（仅目录冲突模式） | `{ dir }`：换一个目录准备工作区，原地切到正常模式；该模式下其余 `/api/*` 返回 409 `setup_required` |
| GET | `/api/tools` | read | 本机工具状态与安装 / 登录命令（不含账号信息） |
| POST | `/api/tools/redetect` | boss | 重新检测工具：只新增可用的，不移除在用的；工作区从未有过 Bot 时顺带建第一个。返回 `{ tools, added, createdBotId }` |
| POST | `/api/coordinator` | boss | `{ adapter, name?, model? }`：启用主控 Bot（写 `company.chief`；停用过的恢复原 Bot 与对话）。已启用返回 409 |
| DELETE | `/api/coordinator` | boss | 停用主控 Bot：它负责的计划或分给它的任务未结束时返回 409 `coordinator_busy` 与清单（未启动的草稿计划不算） |
| GET | `/api/inbox` | read / `cli.sock` | Boss Inbox：待老板拍板的计划、高危审批与任务、安全冻结计划列表 `frozenPlans`（排在高危审批之后、常规审批之前）与待批提议 |
| GET | `/api/projects/:id/trust` | read / `cli.sock` | 返回项目执行模式与无沙箱信任状态：`{ projectId, yamlMode, effectiveMode, unsandboxedGrant, grantStatus, downgradedReason, evaluation, effectiveExpiresAt }` |
| POST | `/api/projects/:id/trust/unsandboxed` | **仅 boss Cookie** | 签发或续期项目级无沙箱授权（30 天绝对租期并刷新 `last_used_at`），发 `trust.granted` 事件 |
| DELETE | `/api/projects/:id/trust/unsandboxed` | **仅 boss Cookie** | 立即撤销项目无沙箱授权并回落 `guarded`，发 `trust.revoked` 事件 |
| POST | `/api/plans/:id/unfreeze` | **仅 boss Cookie** | 老板核查主仓事后核对差异后显式解冻计划，发 `plan.security_unfrozen` 事件并恢复调度 |
| POST | `/api/plans/:id/readiness` | boss Cookie / `cli.sock` | 两阶段睡前就绪检查：`{ stage: 'pre_dispatch' \| 'pre_execute', skipVerifyProbe?: boolean }` → `{ ok, stage, blockers[], warnings[], checks }`（`pre_execute` 基线 `verify_cmd` 固定在 `guarded` 沙箱 + 临时 Worktree 试跑，永不碰主工作区） |
| POST | `/api/plans/:id/overnight` | boss Cookie / `cli.sock` | 开启 / 关闭过夜续航：`{ enabled, deadlineAt?, maxOvernightMs?, maxCrashResumes? }`，联动三端防休眠守护（macOS `caffeinate` / Linux `systemd-inhibit` / Windows `xkeel-win-sandbox.exe --sleep-guard`） |
| POST | `/api/cli/bootstrap-project` | **仅 `cli.sock`** | 在当前 Git 仓库隐式登记项目与默认员工（已存在则复用）；拒绝 HTTP TCP 来源 |
| GET | `/api/chat?after=N` | read | 和总控的对话（老板 / 总控 / 系统卡片），以及总控是否正在回复 |
| POST | `/api/chat` | boss | `{ text }`：发消息，202；触发总控轮次（进行中则排队合并）。v5 起两个 `/api/chat` 接口都是总控主聊天线程的兼容代理 |
| GET | `/api/employees/:id/threads` | read | 员工（含总控）的会话线程：主聊天在前（没有就自动建），每项带 `busy` / `messageCount` / `lastPreview`；已归档或不存在 404 |
| POST | `/api/employees/:id/threads` | boss | `{ title?, projectId? }`：新建专题会话，201；项目不存在 400 |
| GET | `/api/files/info`、`/api/files/raw` | boss | `?thread=` 或 `?task=` 加 `&path=`：成品预览（`raw` 支持 Range）。可看项目仓库、任务目录里的文件，以及 Bot 在该对话中提到的目录外图片 / 视频 / 网页等；凭据、`.git`、跳出目录的软链接返回 400，文件不在返回 409。网页以 `sandbox` 隔离，读不到控制台接口；网页引用的同目录脚本和样式不加载 |
| PATCH | `/api/threads/:threadId` | boss | `{ title?, projectId?, resetSession?, permission? }`：改标题 / 关联项目（换项目自动重置会话续接）/ 重置会话 / 权限档位 `ask`（需要时问我）或 `full`（全部允许）；切到 `full` 立刻生效，正在等的授权一并放行，切回 `ask` 从下一轮起生效，新对话沿用上次选择；主控 Bot 的对话没有档位（400） |
| POST | `/api/threads/:threadId/stop` | boss | 停止进行中或排队中的轮次，连同子进程；已完成的改动和会话保留，排队的消息不再发送；没有在运行 409 |
| POST | `/api/threads/:threadId/start-now` | boss | 不等同目录的其他对话，直接开始；没有在排队 409 |
| POST | `/api/chat-requests/:id/answer` | boss | 授权 `{ decision: 'allow' \| 'allow_session' \| 'deny', message? }`，提问 `{ answers: { [问题 id]: string[] } \| null }`；只能处理一次，已处理或已失效 409 |
| DELETE | `/api/threads/:threadId` | boss | 删除专题会话及其消息；主聊天或有进行中轮次的会话 409 |
| GET | `/api/threads/:threadId/messages?after=N` | read | `{ thread, employee, busy, live, waitingFor, requests, messages, drafts, activeTasks }`；`live` 是进行中轮次的步骤与文字，`waitingFor` 是正在等的同目录对话，`requests` 是授权与提问（对应卡片 `{ kind: 'chat_request', requestId }`）；`drafts` 是这个对话的任务卡（当前状态、执行 Bot、项目、仓库、`projectMode` / `defaultMode` / `modes`），对应卡片 `{ kind: 'task_draft', draftId }` 的消息；消息 `meta` 含耗时、Token、脱敏步骤摘要 `steps`、看过的文件 `files`、改动的文件 `changed`、`savedToKb` |
| POST | `/api/threads/:threadId/messages` | boss | `{ text }`，202：总控线程触发总控轮次；普通 Bot 线程触发原生对话轮次（cwd = 关联项目目录，否则个人工作区）；员工已归档 409 |
| GET | `/api/task-drafts/:id?projectId=&employeeId=` | read | `{ draft }`：按用户改选的项目（空为个人工作区）和 Bot 重新计算卡片，只读 |
| POST | `/api/task-drafts/:id/start` | **仅 boss Cookie** | `{ revision, title, brief, employeeId, projectId \| null, requestedMode, expected: { repo, projectMode } }`：201 `{ plan, task }`；已开始过返回同一任务（200）；与点击时看到的不符则不执行，返回 409 `draft_stale` 与最新 `draft`。项目为无沙箱时默认 `guarded`，只有主动选 `unsandboxed` 才刷新授权的最近使用时间 |
| POST | `/api/task-drafts/:id/dismiss` | **仅 boss Cookie** | 忽略任务卡；已开始的返回 409 |
| GET | `/api/employees/:id/workspace?projectId=` | read | 右栏检查器聚合：员工名片、岗位、真实挂载的 MCP 工具（`chat` / `manager` / `task`）、沙箱边界说明、待老板处理事项、最近 20 条任务、今日 / 近 7 天用量、适用的知识库条目 |
| POST | `/api/knowledge` | boss | `{ question, answer, scope: 'company' \| 'project', projectId?, sourceMessageId? }`：写 `knowledge/YYYYMMDD-*.md` 并提交公司仓库，201 `{ saved, entryId }`；带 `sourceMessageId` 时记到消息 `meta.savedToKb` |
| GET | `/api/proposals?status=` | read | 立项 / 招聘提议 |
| POST | `/api/proposals/:id/decision` | boss | `{ decision: 'approve' \| 'reject', note?, overrides?: { adapter?, model? } }`：批准即执行（写配置并提交、建托管工作区、开计划） |
| GET | `/api/company` | read | 公司配置只读视图 + 适配器在线 / 熔断状态 |
| PATCH | `/api/company` | **仅 boss Cookie** | 更新 `.xkeel/company.yaml`（公司名、使命、计划审批自主权、并发上限、自动化总开关、公司级审计档位与保留期）；先整套校验再提交公司 Git 并热重载，返回 `{ company, auditStatus }`（不突破 `XKEEL_AUDIT_LEVEL=off` 急停） |
| POST | `/api/employees` | **仅 boss Cookie** | 添加 Bot：只有 `{ name, adapter }` 必填；`employee_id` 自动分配，`role` 默认 `assistant`（老工作区缺少该岗位时同一次提交补上） |
| POST | `/api/projects` | **仅 boss Cookie** | 新增外部（`external`）或托管（`managed`，自动 `git init`）项目，复用 ID / 路径防穿越 / 禁止与公司与运行态目录互相包含校验并提交公司 Git、热重载，返回 201 `{ project }` |
| POST | `/api/projects/from-repo` | **仅 boss Cookie** | `{ repo }` → `{ project, created }`：已登记的仓库直接复用（200），否则补齐名称、ID 与目标分支后登记（201）；非 Git 目录、没有提交、受保护或与工作区重叠的目录返回 400 与原因 |
| PATCH | `/api/projects/:id` | **仅 boss Cookie** | 更新 `.xkeel/projects/<id>.yaml`（项目名、受限执行模式 `guarded` / `auto_in_sandbox`、单项目 `auditLevel`、`verifyCmd`、独立审查 `review`，传 null 关闭）；严禁设为 `unsandboxed`（400），提交公司 Git 并热重载，返回 `{ project, auditStatus, effectiveAudit }` |
| POST | `/api/projects/:id/readiness` | boss Cookie / `cli.sock` | 不建计划的项目级就绪预检：`{ adapter?, overnight?, skipVerifyProbe? }` → `{ ok, projectId, blockers[], warnings[], checks }`（检测仓库/分支、引擎在线、防休眠、无沙箱租期与可选临时 `guarded` 沙箱 `verify_cmd` 探活） |
| GET | `/api/events/recent?limit=50&beforeSeq=` | read | 活动记录倒序分页 `{ events, hasMore, nextBeforeSeq }`（`limit` 钳制 `1..200`，事件载荷强制脱敏） |
| GET | `/api/plans/:id/timeline` | read | 计划与全部下属任务的升序事件时间线回放 `{ plan, tasks, events, sleepGuardActive, truncated }`（单计划上限 2000 条） |
| GET | `/api/plans/:id/merge-preview` | read | 合并前只读预览：已完成 `includedTasks` 与已取消 `excludedCancelledTasks`、总 diff 统计、疑点原因；`canFastForward` 表示现在能否合并，不能时 `block` 给出 `{ code, reason, files }`；`targetMoved` 表示目标分支有新提交、合并时会先合好；`testsNotRun` 表示项目没配置测试（只说明，不算风险） |
| GET | `/api/projects/:id/uncommitted` | read | 项目目录里没提交的文件（≤200）、当前分支与目标分支：放到后台前提醒用 |
| GET | `/api/knowledge?scope=all\|company\|project&projectId=` | read | 知识库全量条目与正文 `{ entries: [{ id, title, scope, projectId, date, path, content }] }` |
| GET | `/api/deliverables?status=all\|reviewing\|rework\|completed\|conflict&projectId=` | read | 交付中心聚合（最多 100 条）：近期有产出或处于验收 / 返工 / 完成 / 冲突态的任务及所属计划 / 项目元信息与实测验证/疑点计数 |
| GET | `/api/diagnostics` | read | 严格脱敏运行摘要 `{ version, gitSha, dataDirName, companyDirName, port, auditStatus, sleepGuard, backups, adapters }`（绝不含凭据、Token 或完整敏感路径） |
| GET | `/api/events?after_seq=N` | read | SSE：先补齐 `seq > N` 的历史，再推送实时事件 |
| POST | `/api/plans` | boss | `{ projectId, title, goal }`；项目没有主管时返回 409 `coordinator_required`（`BOSS_REQUEST` 同样检查） |
| POST | `/api/plans/:id/tasks` | boss | `{ title, brief, employeeId?, dependsOn? }`（老板手动加任务，计划执行中会直接入队） |
| POST | `/api/plans/:id/events` | boss | `{ type, note?, answers?, saveToKb?, kbScope? }`（`answers` 只用于 `BOSS_ANSWERED`，见上方「结构化提问选项」）（`BOSS_ANSWERED` 默认把问答存入知识库）：`BOSS_REQUEST` / `PLAN_APPROVED` / `REPLAN_REQUESTED` / `BOSS_CANCEL` / `BOSS_ANSWERED` / `BOSS_ABANDON` / `BOSS_MERGE_CONFIRMED` / `BOSS_SENT_BACK`；`note` 记为老板指示 |
| POST | `/api/tasks/:id/events` | boss | `{ type, note?, answers?, saveToKb?, kbScope? }`（同上）：`APPROVAL_ALLOWED` / `APPROVAL_DENIED` / `BOSS_INTERRUPT` / `BOSS_ANSWERED` / `CONFLICT_REWORK` / `CONFLICT_RESOLVED_BY_BOSS` / `STALE_REDO` / `RETRY` / `SKIP` / `BOSS_CANCEL` |
| POST | `/api/tasks/:id/accept-and-merge` | boss | `{ head, acknowledgeRisks? }`：单任务计划一步验收并合并（规格 20261224-accept-and-merge）。返回 `merged`（含前后提交）/ `conflict` / `accepted_not_merged`；合并前就能发现的阻碍返回 409 `merge_blocked` 与 `code`、`files`，任务仍是待验收，可直接重试。计划级 `BOSS_MERGE_CONFIRMED` 走同一套合并规则（`src/runtime/final-merge.ts`） |
| POST | `/api/tasks/:id/scope-exception` | boss（仅浏览器会话） | `{ decision: 'allow' \| 'return', head, files, note? }`：处理超出 `owned_paths` 的改动（规格 20261226-trusted-handoff-review）。`head` 与 `files` 须与当前交付完全一致，否则 409 `delivery_changed`。允许只对同一份改动有效；没允许时，任务的所有合入入口（主控 Bot 或用户验收、一步合并、冲突解决后确认）都返回 409 `merge_blocked`，`code` 为 `out_of_scope`。核对结果见任务详情的 `scope`：`unrestricted` / `inside` / `outside` / `allowed` / `unknown`（读不到改动，不能合并）；匹配规则见 `src/runtime/scope-gate.ts` |
| POST | `/api/tasks/:id/review` | boss | `{ decision, feedback, head?, comments? }`：老板验收直派任务（`reviewer=boss`）。`comments: [{ path, side: 'new'\|'old', line, endLine?, body }]`（≤50 条）只能随 `request_changes` 提交，`head` 必须等于任务分支当前 HEAD（否则 409）；路径 / 行号不在 diff 内返回 400；被批注的原代码由服务端截取，注入员工的返工清单由服务端确定性生成，并记一条 `task.review_comments` 事件 |
| GET | `/api/tasks/:id/diff` | read | 任务改动的文件列表 `{ base, head, files: [{ path, oldPath?, added, deleted, binary, tooLarge }] }`（项目仓库里比较集成分支与任务分支，Worktree 清理后照样能看；已合并的任务取合并前的集成分支为起点）；`?path=` 另带该文件的 `hunks`（路径必须在列表里，否则 404；二进制 / 超过 3000 行或 512 KB 为 null） |
| GET | `/api/employees/:id/profile` | read | `{ persona, memory }`，各为 `{ text, chars, limit, path, sha, dirty, history: [{ sha, at, message }] }`（`sha` 为该文件最近一次提交，保存时作为 `baseSha` 回传；`dirty` = 工作区有未提交修改） |
| GET | `/api/employees/:id/(persona\|memory)/versions/:sha` | read | 某一版的内容 `{ text }`；`sha` 必须是 40 位十六进制且在该文件的历史里，否则 400 / 404 |
| PUT | `/api/employees/:id/(persona\|memory)` | boss | `{ text, baseSha }` 整份覆盖并提交公司 Git（只提交这一个文件）；`baseSha` 过期或文件有未提交修改 → 409；超上限 → 400 |
| POST | `/api/employees/:id/memory/items` | boss | `{ text, source: { kind: 'review', taskId } \| { kind: 'chat', messageId } \| { kind: 'manual' } }` 追加一条 `- 文字（日期，来源）`；来源文字由服务端生成（任务必须属于该员工、消息必须在该员工的会话里，否则 400）→ 201 `{ entry, memory }` |
| POST | `/api/employees/:id/(persona\|memory)/restore` | boss | `{ sha }` 恢复到某一版（作为新提交写回，不改历史）；写入后发 `profile.updated` 事件 |
| GET | `/api/automations` | read | 定时自动化列表 `{ automations: [{ id, file, valid, issues, config, scheduleText, timezone, nextRuns, state: { tripped, trippedAt, consecutiveFailures }, lastRun }], globalEnabled }` |
| GET | `/api/automations/:id/runs` | read | 最近 50 条运行记录（`trigger: schedule\|catch_up\|manual`，`status: started\|skipped\|succeeded\|failed`，`skipReason`） |
| POST | `/api/automations/preview` | boss | 校验一份定义（不落盘）→ `{ issues, scheduleText, nextRuns }` |
| PUT | `/api/automations/:id` | boss | 新建 / 修改：写 YAML 并提交公司 Git；**新建一律停用**，修改保留原 `enabled` |
| POST | `/api/automations/:id/enable` | boss | `{ enabled }`：启用 / 停用（改 YAML 并提交）；从现在开始算，之前的触发点不算错过 |
| DELETE | `/api/automations/:id` | boss | 删除 YAML 并提交；运行记录保留 |
| POST | `/api/automations/:id/run` | boss | 试跑一次（停用时也能跑，不计入熔断；受总开关、不重叠、积压、预算、适配器检查，不通过 409） |
| POST | `/api/automations/:id/reset` | boss | 熔断恢复：计数清零，从现在开始算 |
| GET | `/api/tasks/:id/review-comments` | read | 历次审阅批注 `{ rounds: [{ round, at, by, head, feedback, comments: [{ path, side, line, endLine, quote, body, outdated }] }] }`；`outdated` 表示返工后员工改过被批注的行 |
| POST | `/api/direct-dispatch` | boss | `{ projectId, title, brief, employeeId }`：同一事务内建计划 + 直派 + 建任务 |
| POST | `/api/adapters/:type/reset` | boss | 恢复已熔断的适配器 |
| POST | `/mcp` | 主管 / 总控 / 员工咨询 / 审查员轮次 | 按凭据分流到公司 MCP、员工咨询 MCP、审查员 MCP 或主管 MCP（Streamable HTTP，无状态） |
| GET | `/`、其余非 `/api` `/mcp` `/auth` 路径 | none | Web 控制台静态文件（不含数据）：严格 CSP + nosniff + 禁止嵌入；无扩展名路径回退 `index.html`；未构建时 503 提示 `npm run build` |

**错误码**：400 请求不合法；401 未鉴权；403 Host / Origin 不符、缺少老板会话或 `cli.sock` 越权调用高危写接口；404 不存在；409 非法状态转移、计划已安全冻结、并发冲突或当前状态下不可执行（如目标分支被检出、需手动合并）；413 请求体过大。

## 本地跨平台 CLI IPC（Unix `cli.sock` / Windows Named Pipe）与极简 `xkeel` CLI（M1 / AC-5）

- **跨平台本地 IPC 通道（`src/http/cli-socket.ts`）**：
  - **Unix（macOS / Linux）**：权限严格 `0600`，默认路径 `<dataDir>/cli.sock`；若路径 UTF-8 字节长超过 96 字节（规避 macOS 104 字节 `sun_path` 上限），自动回落到 `/tmp/xkeel-<uid>/xkeel-<uid>-<sha8(dataDir)>.sock`（目录权限 `0700` 且校验属主，启动前仅清理死 socket）；沙箱内进程连接任意 `cli.sock` 均被 OS 沙箱阻断。
  - **Windows**：使用本机 Named Pipe `\\.\pipe\xkeel-<sha8(user)>-<sha8(absDataDir)>`，由 libuv 以 `PIPE_REJECT_REMOTE_CLIENTS` 拒绝远程 SMB 接入（仅当前用户安全上下文可见），数据目录位于用户主目录外时启动收紧 NTFS ACL 仅允许当前用户 SID 与 `SYSTEM` 访问。
- **路由白名单硬隔离**：Unix UDS 与 Windows Named Pipe 共享完全一致的 `CLI_GET_ALLOWLIST` / `CLI_POST_ALLOWLIST` 与进程内不可伪造 `WeakSet<Request>` 标记（HTTP TCP 无法通过任何请求头冒充），仅允许只读查询（`/api/overview`、`/api/plans*`、`/api/tasks*`、`/api/projects/:id/trust`、`/api/inbox`、`diff`）与普通沙箱派活（`/api/cli/bootstrap-project`、普通建计划/直派、`/api/plans/:id/readiness`、`/api/plans/:id/overnight`）。**严禁通过本地 CLI IPC 放行高危审批（`APPROVAL_ALLOWED`）、批准 Plan Gate（`PLAN_APPROVED`）、无沙箱授权（`/trust/unsandboxed`）、合并主分支（`BOSS_MERGE_CONFIRMED`）、计划解冻（`/unfreeze`）或获取登录链接/nonce**，一律返回 `403`；且 CLI 派活绝不刷新无沙箱授权的 `last_used_at`。
- **防休眠、电源预检与优雅停机（`src/runtime/sleep-guard.ts` / `readiness.ts` / `src/cli/supervisor.ts`）**：
  - 防休眠守护：macOS 走 `/usr/bin/caffeinate -i -m -s -w <pid>`，Linux 走 `systemd-inhibit --what=idle:sleep --mode=block`（绑定父进程 PID 防孤儿），Windows 走 `xkeel-win-sandbox.exe --sleep-guard --watch-pid <pid>`；不支持或缺失时诚实返回 `supported: false` + 告警，不阻断普通任务；
  - 电源预检：macOS 解析 `pmset -g batt`，Linux 读取 `/sys/class/power_supply/`，Windows 调用 `xkeel-win-sandbox.exe --power-status` 返回 `{"acOnline": true | false | null}`；
  - 优雅停机：`main.ts`（含非宿主管道模式）与 `xkeel-supervisor` 统一支持经子进程 stdin 下发 `shutdown\n` 触发优雅退出，规避 Windows 无法捕获 `SIGTERM` 导致 SQLite WAL 未 checkpoint 即被强杀的问题（非宿主模式下严格忽略 stdin EOF，防止 CLI/脚本关闭 stdin 误杀 Daemon）。
- **隐式初始化与监督守护（`src/cli/`）**：
  - 公司目录发现顺序：`XKEEL_COMPANY_DIR` → `<dataDir>/last-company-dir`（失效自动回落）→ `~/XKeel/company`（非空非公司目录或与运行中 Daemon 公司冲突时明确报错中止）；
  - 后台拉起经 `xkeel-supervisor` 守护（Unix 强制带 `--disable-sigusr1`，Windows 按平台跳过；10 分钟内最多重启 2 次，重启窗口期保活防休眠，耗尽后写入 `<dataDir>/supervisor-fatal.log` 与 `<dataDir>/supervisor-alert.json` 并释放电源锁）；
  - 命令集：`xkeel run "<brief>" [--project <path>] [--mode guarded|auto] [--adapter claude|codex|agy] [--overnight] [--skip-verify-probe]`（拒绝 `--mode unsandboxed` 与 `--auto-approve-plan`）、`xkeel status [planId] [--json]`、`xkeel diff <taskId> [--stat]`、`xkeel approve [id]`（只读，输出纯锚点链接 `http://127.0.0.1:<port>/#/inbox?task=<id>`）。

## 主管 MCP 原语（RFC §3.3）

| 原语 | 行为 |
|---|---|
| `roster_list()` | 未归档员工 + 实时状态（`idle` / `busy` / `offline`） |
| `plan_propose(summary, tasks[])` | 仅 `PLANNING` 可调；1~10 个子任务，`key` 唯一、依赖无环、员工必须在花名册中；成功后进入 Plan Gate |
| `task_inspect(task_id)` | 只能看本计划任务；返回 Daemon 采集的 `diff_stat`、`verify` 实测结果、`boss_overrides`、文件范围核对 `scope`、独立审查 `review`、疑点 `suspicions`（依据文件不存在 / 越界、自述与实测不符、完成却无依据），员工自述包在 `<untrusted_employee_output>` 中 |
| `task_diff(task_id, path?, offset?)` | 只读，只限本计划。不带 `path` 返回 `head`、文件清单和看不了内容的文件；带 `path` 分段返回带行号的改动（每次最多 400 行，用 `next_offset` 续读）。内容包在 `<untrusted_employee_output>` 中 |
| `task_review_decision(task_id, decision, feedback, head?, comments?, dismissals?)` | 只能审核本计划内 `reviewer=manager` 且处于 `REVIEWING` 的任务；有改动时 `approve` 必须带 `head`，且本轮用 `task_diff` 看过这个版本；独立审查有未解决的必须修问题时，`approve` 要用 `dismissals` 逐条写理由；`comments` 只用于打回，指到具体行。`approve` 由 Daemon 合并进集成分支，冲突则转 `MERGE_CONFLICT`；越界且用户没允许时不能通过 |
| `ask_boss(question, options[], recommended?)` | 登记问题并挂起计划（`AWAITING_BOSS`），非阻塞；只挂给有 `ask_boss` 权限的主管。`recommended` 是主管推荐的选项下标（越界、选项重复拒绝），老板在界面上一键选择 |
| `task_answer(task_id, answer?, answers?, citations[])` | 代答本计划内主管统筹、处于 `NEEDS_INPUT` 的任务；`citations` 必须是 `kb_search` 返回且适用于本项目的 id，否则拒绝；`answers[]` 按序号选择员工给的选项（同老板答复格式），`answer` 与 `answers` 至少一个；主管答不了的问题本轮结束后自动转老板 |
| `kb_search(query)` | 辅助查询：知识库 + 章程，全公司与本项目范围 |

员工咨询 MCP：`kb_search` 只读；`task_draft(title, brief)` 起草本轮的任务卡，每轮最多一张，不接受项目、Bot 或执行模式。原生对话不带起草规则，改 `nativePrompt` 前后跑 `XKEEL_LIVE_NATIVE=<工具> node --test packages/daemon/test/live-native-chat.test.ts`（消耗真实额度）。

公司 MCP（总控）：`roster_list` / `role_list` / `project_list` / `plan_status` / `kb_search` 只读；`propose_project` / `propose_hire` 只登记提议（按岗位权限挂载）。

## 调度规则（实现期判定，已在 RFC §3.4 登记）

- **控制锁**：所有“状态转移 + 副作用”串行执行；Agent 轮次、`verify_cmd`、`worktree.setup` 在锁外后台运行，完成后再进锁回写结果。
- **独立审查**（`src/runtime/review.ts`、`src/mcp/reviewer-mcp.ts`）：测试与范围核对通过后仍处于 `VERIFYING`，审查轮次占用并发槽，默认限时 10 分钟，出错重试一次。审查员只有 `task_diff` 和 `review_submit` 两个工具。状态由 `task.review_started` / `task.review_finished` / `task.review_dismissed` 事件推算，见任务详情的 `review`。
- **主管轮次**：同一计划至多一个；运行期间到达的唤醒原因排队，结束后合并为一次唤醒；默认去抖 3 秒。
- **派发**：主管轮次优先占槽；员工任务按创建顺序（FIFO）派发，只派发 `EXECUTING` 计划中的 `QUEUED` 任务（`AWAITING_BOSS` 天然暂停）。
- **最终合并**：Daemon 永不改动老板的工作区。目标分支正被检出或已分叉时返回 409 并给出 `git merge` 指令；目标分支未被检出且可快进时用带旧值校验的 `update-ref` 快进。托管工作区（`kind: managed`）例外：目标分支检出在工作区本身、工作区完全干净且可快进时，Daemon 在工作区里执行 `merge --ff-only`；有任何改动或已分叉仍返回 409（RFC §3.4 判定 23）。
- **代提交**：员工交卷时若有未提交改动，由 Daemon 以 `XKeel Daemon` 身份提交（`.gitignore` 内的复制文件不会被纳入）。

## 本地审计埋点与隐私开关（M1.5 P0，默认关闭）

- **三档纯本地开关（`src/runtime/audit.ts`）**：零远程上报、零额外 LLM Token 消耗，默认 `off`：
  - `off`（默认）：仅保留既有 `usage_stats` 基础总用量与 `events`，不写 P0 扩展列，**且默认关闭 `<dataDir>/runs/*.jsonl` 原始帧日志**；
  - `metrics`：开启轻量结构化埋点（`usage_stats` 追加 `cache_read_tokens` / `cache_write_tokens` / `thought_tokens`、`turn_purpose`、`resumed`、`effort`、`execution_mode`、`prompt_chars`、`tool_calls_count`、不含路径/命令原文的 `tool_summary_json` 与版本/模板/风控指纹锚点；`tasks` 追加 5 段耗时与 `task_kind`），默认不写原始帧（若显式叠加 `XKEEL_RAW_LOG=on` 则仍写原始帧）；
  - `full`：在 `metrics` 基础上开启强脱敏 `raw-log`（默认保留 14 天；`redactLine` 新增常见密钥前缀 `sk-`/`sk-ant-`/`ghp_`/`github_pat_`/`AKIA`/`AIza`/`xox*-` 与 PEM 私钥头脱敏）。
- **配置与优先级**：`project.yaml` `auditLevel` > `XKEEL_AUDIT_LEVEL` > `company.yaml` `audit.level` > `'off'`；显式设置 `XKEEL_AUDIT_LEVEL=off` 或单项目 `auditLevel: off` 均严格返回 `off` 且绝不写 `.jsonl`（优先于 `XKEEL_RAW_LOG=on`）。未被显式 `off` 锁定时，`XKEEL_RAW_LOG=on` 开启原始帧（默认 `off` 将同步提升为 `full` 保持“off 档绝不写 `.jsonl`”不变量）；`TurnSpec.recordRawLog` 采用 fail-closed 缺省 `false`。`XKEEL_EVENTS_RETENTION_DAYS` / `company.yaml` `audit.eventsRetentionDays` 为正整数时按批仅清理已终态实体与 `system` 的超期 `events`（未设置默认不自动删除）。
- **统计口径与已知限制**：`tool_summary_json.byTool` 键严格限制为 `^[A-Za-z0-9_.:-]{1,64}$`（不含 `..`，最多 64 键，其余归 `other`）；`toolErrors` 记录策略拒绝（`HARD_DENY`）与只读/MCP 拒绝次数（适配层不单独暴露工具进程退出码错误）；任务 5 段耗时（`queued`/`setup`/`running`/`verifying`/`waiting`）互斥切换且起点驻留内存，Daemon 重启或被 `SIGKILL` 强杀时当前未结算半段会丢失。
- **只读查询与可选归因**：`GET /api/audit/status` 返回当前档位与保留期；`POST /api/plans/:id/events`、`POST /api/tasks/:id/events`、`POST /api/tasks/:id/review` 支持可选白名单 `reasonCode`，`POST /api/plans/:id/unfreeze` 支持可选 `verdict`（`true_positive` / `false_positive` / `unknown`；非法枚举返回 400，`off` 档不落库）。

## 设计取舍

- **不依赖 `@hono/node-server`**：它只有约 0.7k Star，也不在 RFC 已批准的依赖清单里。`src/http/node-server.ts` 用约 80 行代码完成 Node `http` 与 Web Fetch 的适配。（`@modelcontextprotocol/sdk` 自身声明了对它的依赖，会随 SDK 安装，但本包不引用。）
- **重启即失效**：会话与只读密钥都在每次启动时重新生成，重启后需要重新登录（RFC 三审 R3-3 已接受这一 UX 代价）。
