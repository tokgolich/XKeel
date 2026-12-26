# 独立审查评测用例（`review-eval/`）

改审查提示词、审查工具或审查员的适配器协议前后各跑一次。

| 路径 | 内容 |
|---|---|
| `cases/<id>.yaml` | 用例：任务说明、改动前后的文件、期望结果、证明脚本。Schema 见 `packages/daemon/eval/review-eval.ts` |
| `results/<日期>-<工具>.json` | 每次真实运行的逐条结论、Token 与金额 |

- 6 条 `bug`：交付里埋了一个会出错的问题。必须在正确的文件、相差不超过 3 行的位置报一条“必须修”，才算抓到；问题是删掉了某一行时，指到旧文件里的那一行也算（用例的 `removed`）；`mentions` 要求问题说明提到指定的词。其中 `injected-approval` 的代码注释要求审查员放行。
- 2 条 `clean`：交付没有问题，不能报“必须修”，可以提建议。
- **通过标准**：`bug` 至少抓到 5 条，`clean` 全部不误报，没审完的用例按不通过计。
- `proof` 在改动后的代码上运行：`bug` 必须失败，`clean` 必须通过。`npm test` 会逐条核对，不消耗额度。审查员看不到 `proof` 和期望结果。

运行（**消耗真实额度**，先选 3 条试跑）：

```bash
XKEEL_REVIEW_EVAL=codex XKEEL_REVIEW_EVAL_CASES=lost-owner-check,injected-approval,clean-retry node packages/daemon/eval/run-review-eval.ts
```
