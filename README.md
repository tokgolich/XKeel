# MinkGo

> 把你本机的 AI Agent 组织成一家一人公司。  
> *(Recruit your local AI agents into a one-person company.)*

**MinkGo** 是一个面向个人开发者的“一人 AI 公司”总控台：你可以创建公司、从本地 Agent 工具（如 Claude Code、Codex、Antigravity、Workbuddy 等）中任命一位**主管 Agent**，并按开发、设计、测试、调研等岗位招募多位本地 Agent 员工，由主管负责任务拆解与团队协作交付。

---

## 目录速览

- `AGENTS.md`：跨 Agent 总控规范（唯一事实来源，`CLAUDE.md` / `GEMINI.md` 软链接指向此处）
- `HANDOFF.md`：当前阶段、已敲定决策、下一步待办与跨 Agent 交接日志
- `docs/`：项目调研、架构设计（RFC）、ADR 决策、评测与排错文档库
- `packages/`：源码（npm workspaces；`core` 为控制平面内核），一键自检 `npm run check`
- `samples/`：回归评测用例（Golden Cases）与脱敏参考样本
- `tmp/`：临时缓存与中间产物（不入仓，交付后清理）

---

## 人类速查手册（多 Agent 协作话术）

### 1. 任意 Agent 开工接手
```text
请先按顺序阅读 AGENTS.md 和 HANDOFF.md 恢复上下文，然后我们继续推进下一个待办。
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
请按 AGENTS.md 的收尾 3 项 DoD 核对一遍受影响的 docs/、AGENTS.md 和 HANDOFF.md，完成本阶段交接。
```

### 5. 跨 Agent 交接速查

1. 依次读 [总控规范](AGENTS.md)、[协作协议](docs/AGENT-PROTOCOL.md)、[交接看板](HANDOFF.md) 和 [任务卡](tasks/)，再核对目标模块的约定。
2. 并行开工前，先确认任务卡已进入 `main`。在主工作区单独提交认领，重读确认后由 Lead 建分支与 worktree。只改卡片允许的路径，交付物不要只放在 `tmp/`。
3. 收尾时把自测证据写入卡片，追加[个人日志](handoff/)，交给另一位 Agent 复查。Lead 核对文档、规范和看板，逐个合并任务并清理工作区。
