# fsm-golden：状态机与风控回归门禁

- **日期**：2026-12-02
- **依据**：[RFC v1.0](../../docs/architecture-rfc.md) §4.1、§4.2（Plan / Task FSM）、§6.3（`risk-policy`）、§6.4（绕过类用例）
- **运行**：`npm test`（由 `packages/core/test/*.test.ts` 加载本目录，不消耗任何 Token）

| 目录 | 内容 | 门禁规则 |
|---|---|---|
| `plan/*.json` | Plan FSM 事件序列用例 | 逐步断言目标状态、命中规则 id、副作用和上下文；**转移表的每条规则至少要被一个用例覆盖**，否则测试失败 |
| `task/*.json` | Task FSM 事件序列用例 | 同上 |
| `security/risk-policy.json` | `RiskPolicyEngine` 三档判定用例（共 241 条，含 POSIX 反斜杠混淆防御与跨平台 Windows/Linux 路径、PowerShell/`cmd.exe`/`wsl`、`.exe`/`.cmd` 与凭据目录回归；`{WT}` / `{HOME}` / `{CO}` 在测试时替换为临时目录） | 逐条断言档位和规则 id |
| `security/risk-policy-default-datadir.json` | Worktree 位于默认运行态目录 `~/.xkeel/worktrees/` 下时的判定（共 14 条，含反斜杠与混合大小写逃逸回归：本 Worktree 放行，凭据 / 其他任务 / `..` 逃逸拒绝） | 同上，`{WT}` 替换为 `{HOME}/.xkeel/worktrees/task-1` |
| `security/bypass-cases.json` | 绕过类安全回归用例（共 18 条：4 条 `os_sandbox` 混淆手法 + 2 条 `safe_git` 钩子/CRLF 防护 + 12 条 `intent_layer` 跨平台/Windows 绕过回归） | `risk-policy.test.ts` 断言 `intent_layer_misses` 确实识别不了（如实记录局限）并逐条断言 `intent_layer` 跨平台回归精准拦截；`sandbox.test.ts` 对 `os_sandbox` 先跑无沙箱对照组证明会泄露，再断言 OS 沙箱内读取失败且哨兵不泄露；`safe-git.test.ts` 实测 `safe_git` 钩子隔离与 CRLF 无损切分 |

**用例格式（plan / task）**：

```json
{
  "name": "用例说明",
  "initial": { "state": "PENDING", "ctx": { "reviewer": "manager", "reworkCount": 0 } },
  "steps": [
    { "event": { "type": "DEPS_MERGED" }, "state": "QUEUED", "rule": "task.pending.deps_merged", "effects": ["CREATE_WORKTREE_FROM_INTEGRATION"] },
    { "event": { "type": "BOSS_CANCEL" }, "error": true }
  ]
}
```

`effects` 是“必须包含”的断言，不要求完全相等；`ctx` 只断言列出的字段；`error: true` 表示该事件在当前状态下必须是非法转移。

**修改纪律**（AGENTS.md §3.4-2）：改动状态机或风控规则时，必须同时更新 RFC 与本目录用例；不得删除用例或放宽断言来让测试通过。
