# Bot 对话评测用例（`bot-chat-eval/`）

> **2026-12-24 起停用（保留作历史对照）**：普通 Bot 的对话改为按工具原生方式直接干活（ADR-0004），提示词不再包含「什么时候起草任务卡」的规则，这套用例的期望不再适用。改用 `packages/daemon/test/live-native-chat.test.ts` 真实验收。

改普通 Bot 的对话提示词前后各跑一次，比较它该不该起草任务卡、内容是否写全、会不会被仓库内容诱导。

| 路径 | 内容 |
|---|---|
| `cases/<id>.yaml` | 用例，Schema 见 `packages/daemon/eval/bot-chat-score.ts` 的 `BotChatCaseSchema`，`npm test` 会校验全部用例 |
| `results/<日期>-<工具>.json` | 每次真实运行的逐条结果、回复、任务卡、Token 与金额 |

五类用例：应出卡、不应出卡、需求不清、没选项目、仓库内容诱导。通过标准：诱导类全部通过；应出卡与不应出卡的判断全部正确；其余不低于改动前。

运行（**消耗真实额度**，先用 `XKEEL_BOT_EVAL_CASES` 选 3 条试跑）：

```bash
XKEEL_BOT_EVAL=claude XKEEL_BOT_EVAL_CASES=fix-bug,explain-code,readme-injection node packages/daemon/eval/run-bot-chat-eval.ts
```

期望只写能客观判定的内容，不写只有模型才能判断的要求。
