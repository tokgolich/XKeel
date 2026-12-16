# XKeel

> 睡前派活，醒来验收：本机多 Agent 无人值守协作与编排——默认模式下改动不越界，交付带证据。  
> *(Recruit your local AI agents into a one-person company — safe by default, built to run overnight.)*

**XKeel** 是一个面向个人开发者的本机多 Agent 协作编排与总控台：支持把本地 Agent 工具（Claude Code、Codex、Antigravity 等）组织成团队，通过极简 CLI 或 Web/桌面控制台派发任务，在独立 Git Worktree、OS 级硬沙箱与零信任风控审批防线下无人值守运行，早晨集中审阅 Diff 与验证证据后合并。

---

## 快速上手（M1 过夜续航与 `xkeel` CLI）

首次在任意 Git 仓库中直接运行 `xkeel run` 即可开工：CLI 按 `XKEEL_COMPANY_DIR` → `<dataDir>/last-company-dir` → `~/XKeel/company` 自动复用已有公司或静默初始化（若目标目录已被非 XKeel 文件占用或当前运行中的 Daemon 指向其他公司，会直接报错不静默覆盖），并由轻量监督进程 `xkeel-supervisor` 后台拉起与保活 Daemon（所有启动入口含 `npm run daemon`、CLI 监督与桌面壳均强制启用 `--disable-sigusr1`）。

```bash
# 1. 普通沙箱派活 / 过夜续航派活（开启 macOS 防休眠守护、两阶段就绪检查与限流/崩溃断点续跑）
xkeel run "补齐支付模块单测并修复失败用例" --overnight
xkeel run "整理接口文档" --project /path/to/repo --mode auto --adapter claude

# 2. 查看计划与任务进度（支持 JSON 输出）
xkeel status [planId] [--json]

# 3. 查看任务相对集成分支的改动
xkeel diff <taskId> [--stat]

# 4. 只读查看待老板审批事项与控制台纯锚点链接（不返回登录链接、不在 CLI 执行高危放行）
xkeel approve [id]
```

> **零信任红线**：`xkeel` CLI 与本地 Unix Socket（`cli.sock`）仅负责只读查询与普通沙箱派活，拒绝 `--mode unsandboxed` 与 `--auto-approve-plan`；所有高危风控放行、Plan Gate 批准、项目级无沙箱授权、安全冻结解冻与最终合并均只在浏览器/桌面控制台凭内存 `HttpOnly` Cookie 完成。

---

## 三档执行权限与过夜防护

| 档位 | 说明与核心约束 |
|---|---|
| `guarded`（默认） | 受控沙箱：外层 OS 沙箱（macOS Seatbelt 加固：禁跨进程信号、禁 `launchctl`/`open`/`osascript` 及 LaunchServices/launchd Mach 服务、默认全拒非白名单 Unix Socket）+ 独立 Worktree + 全量风控审批。 |
| `auto_in_sandbox` | 沙箱免打扰（仅 OS 沙箱可用时允许，可在项目 YAML 配置）：外层 OS 沙箱保持开启；仅当无 `HARD_DENY` 且全部命中规则均在允许降噪集（无符号链接/无变量/无花括号的 Worktree 内单段 `rm`，或显式命中 `sandbox.extraRead` 正向白名单的外部只读）时免审批。 |
| `unsandboxed` | 项目级无沙箱（绝不写入业务仓库 YAML，仅由老板经控制台 Cookie 写入本机 Daemon SQLite）：关闭外层 OS 沙箱但保留审批桥拦截全部 `HARD_DENY`，并强制配套 4 项防护：<br>1. 绑定本机硬件指纹 + 仓库真实路径 + 脱敏 Git remote；<br>2. **30 天绝对租期 + 14 天不活跃回落**（仅控制台 Cookie 批准计划或显式续期刷新，CLI/自动化不刷新）+ 新增本地发布 tag 或 CI/CD 部署文件变更自动回落；<br>3. 计划级输入来源取严（`untrusted_external` 或来源不明整盘锁死 `guarded` 且禁外部 MCP 认领）；<br>4. 运行前后主仓关键 `.git/config`、hooks、`packed-refs` 与受保护分支事后核对，发现异常立即**冻结计划**并推送收件箱待核查解冻。 |

- **过夜续航保障**：活跃过夜计划期间自动开启 macOS `caffeinate` 防休眠；两阶段就绪检查（派发前环境/登录/租期覆盖检查 + 开跑前基线 `verify_cmd` 强制在 `guarded` 沙箱与临时 Worktree 试跑）；员工与主管全链路限流冷却（限流退避覆盖 5 小时以上，与崩溃/网络重试计数彻底分离，账单错误不重试）；崩溃恢复前核对子进程组启动时间与命令特征防 PID 复用误杀；单分支挂起/失败不拖死同计划内无关并行分支。
- **已知边界（如实声明）**：未接入出网域名白名单代理前，`guarded`/`auto_in_sandbox` 不防具备 Bash 混淆能力的恶意 Prompt 经合法出网渠道外泄 Agent 凭据；`unsandboxed` 不承诺进程级硬隔离，仅用于完全信任的个人本地实验项目；非 macOS 环境当前无等价外层 Seatbelt 沙箱与 `caffeinate` 防休眠。

---

## 目录速览

- `AGENTS.md`：跨 Agent 总控规范（唯一事实来源，`CLAUDE.md` / `GEMINI.md` 软链接指向此处）
- `docs/`：架构设计（[RFC v1.0](docs/architecture-rfc.md)）、专题设计与排错文档库
- `packages/`：源码（npm workspaces）：
  - `packages/core`：状态机内核、三档风控引擎、Seatbelt 沙箱与适配器契约
  - `packages/daemon`：运行态调度器、过夜续航引擎、HTTP/`cli.sock` 服务与 `xkeel` CLI（详见 [Daemon 说明](packages/daemon/README.md)）
  - `packages/web`：多 Bot 聊天工作台、收件箱冻结解冻与无沙箱警示 UI（详见 [Web 控制台说明](packages/web/README.md)）
  - `packages/desktop`：Tauri 桌面壳（强制 `--disable-sigusr1` 拉起 Daemon）
- `samples/`：回归评测用例（Golden Cases）与安全门禁样本
- 一键自检：`npm run check`、`npm run build`、`npm run e2e`、`npm run desktop:check`

---

## 人类速查手册（多 Agent 协作话术）

### 1. 任意 Agent 开工接手
```text
请先按顺序阅读 AGENTS.md 恢复上下文，然后我们继续推进下一个待办。
```

### 2. 明确立项 / 架构设计（走 A 档先出方案）
```text
针对 <具体模块或需求>，先出设计方案落盘到 docs/，等我确认后再开始写代码。
```

### 3. 快速微调（降 C 档直接干）
```text
不用写文档，直接帮我修改 <具体问题>。
```

### 4. 阶段收尾 / 切换工具交接
```text
请按 AGENTS.md 的收尾检查核对受影响的 docs/ 与测试，完成本阶段交接。
```
