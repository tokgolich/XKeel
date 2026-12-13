# @minkgo/web

MinkGo Web 控制台（React + Vite）。构建产物 `dist/` 由 Daemon 在 `http://127.0.0.1:3737/` 同源托管。设计见 [`docs/20261202-Web控制台设计.md`](../../docs/20261202-Web控制台设计.md)。

## 使用

```bash
npm run build                                   # 仓库根目录：构建控制台
MINKGO_COMPANY_DIR=<公司目录> npm run daemon     # 启动 Daemon，打开终端打印的一次性登录链接
npm run watch -w @minkgo/web                    # 开发：改代码自动重建，刷新页面即可（不用 Vite 开发服务器，见设计 §1）
```

## 结构

| 路径 | 内容 |
|---|---|
| `src/lib/` | 纯逻辑（有单元测试）：`api.ts` 同源请求与错误映射、`cache.ts` 请求缓存、`sse.ts` 事件流读取与断线重连、`invalidate.ts` 事件 → 缓存失效、`inbox.ts` 收件箱排序、`actions.ts` 状态 → 老板可执行操作、`route.ts` hash 路由、`theme.ts` 三档主题、`markdown.ts` 安全 Markdown 解析、`types.ts` 与 Daemon 共用的类型 |
| `src/ui/` | 多 Bot 聊天工作台（[设计](../../docs/20261203-多Bot聊天工作台与桌面端演进设计.md)）：`App.tsx` 三栏骨架；`BotSidebar` 左栏（⌘K 入口、收件箱 / 计划与任务 / 用量；「员工 / 项目」视图切换记在 localStorage `minkgo_sidebar_mode`：员工视图为员工单行列表总控置顶 + 项目列表，项目视图为 `SidebarProjects` 项目 → 任务树，显示状态点、员工 · 模型、当前状态已持续时长（30 秒刷新）、「待你」，点任务在右栏打开详情）；`BotChatPane` 中栏（会话标签、消息流与「工作了 Xs · N 步」折叠条、业务卡片、回复操作、自由咨询 / 派发任务双模式输入舱）；`EmployeeInspector` 右栏（概览 / 能力 / 会话 / 文件 / 人设与记忆，`?task=` 时为 `TaskDetail` 任务详情）；`ProfileTab` 人设与记忆（编辑与预览、字数上限、带 `baseSha` 保存、最近 10 次修改的查看与恢复、追加一条；聊天回复的「记进记忆」与审阅页「这条意见也记进记忆」共用 `RememberForm` / 同一接口）；`StatusBar` 底部状态条（SSE、适配器、并发、今日用量、主题）；`CommandPalette` ⌘K 面板；`ReviewView` 审阅改动（`#/review/<任务>`：文件列表 + unified diff 纯文本渲染，点行号 / Shift 多行批注，草稿存 localStorage `minkgo_review_draft:<任务>:<HEAD>`，底部「要求修改 / 验收通过」；非老板直派或不在待验收时只读）；`Automations` 定时自动化（`#/automations`：列表、新建 / 编辑表单实时预览接下来 5 次、启用前确认额度、试跑、熔断恢复、运行记录；收件箱的「自动化熔断」条目也在这里；左栏项目视图里自动化触发的任务带「⏱」）；`RichText` 安全富文本；`Setup` / `Inbox` / `Plans`（含 `#/plans` 总览）/ `Usage` 沿用；`common.tsx` 加载 / 空 / 出错三态与操作按钮组 |
| `test/` | `node --test` 单元测试（随根目录 `npm test` 运行） |
| `e2e/` | 浏览器端到端：真实 Daemon + StubAdapter + 真实 Git，Playwright 驱动 Chromium |

## 约定

- **数据以接口为准**：SSE 只用来让缓存失效后重拉，不在前端推算状态；写操作不做乐观更新，失败如实显示服务端原因。
- **不渲染 HTML**：Bot 回复经 `lib/markdown.ts` 解析为语法树、`RichText` 渲染为 React 节点（链接只认 http / https），零 `dangerouslySetInnerHTML`；员工自述、审批参数按纯文本展示，员工自述标注“未经核实”，Daemon 实测与疑点单独醒目显示。
- **颜色只走语义变量**：`styles.css` 顶部的浅 / 深色 Token（`<html data-theme>`），组件里不硬编码色值；主题在 `main.tsx` 渲染前同步应用（CSP 不允许内联脚本）。
- **只给合法操作**：按钮由 `lib/actions.ts` 按 FSM 转移表给出；时机不对时服务端返回 409，页面显示原因。
- 不引入 UI 组件库、状态库、路由库、`@vitejs/plugin-react`（设计 §4）。

## 浏览器端到端测试

```bash
npx playwright install chromium   # 首次：下载 Chromium 到用户缓存目录（约 150 MB）
npm run build && npm run e2e      # 仓库根目录
```

`console.e2e.ts` 覆盖：未登录提示、向导、空态、对话 → 提议 → 批准、Plan Gate、问题升级与答复存入知识库、高危审批先拒后允、验收合并、任务抽屉、加载态、报错态、SSE 断线重连、已处理提议的 409 原因、页面无脚本错误。`workbench.e2e.ts` 覆盖工作台 5 个场景：三档主题、员工自由咨询 + 折叠步骤条 + 存入知识库（含 XSS 载荷按文本展示）、专题会话管理、转为正式任务 + 直派 + 任务卡 + 右栏 4 Tab、⌘K 面板，以及 Diff 行级批注（从卡片进入审阅、单行与 Shift 多行批注、刷新后草稿仍在、要求修改、历史标出已过时；console 用例覆盖主管验收任务只读）（`MINKGO_E2E_SHOTS=<目录>` 另存浅 / 深色截图）。`automations.e2e.ts` 覆盖定时自动化：新建表单实时预览与间隔过短被拒、保存后仍停用、试跑、左栏「⏱」、启用确认、连续 3 次失败熔断（左栏红点、收件箱条目）与从收件箱恢复、名称里的 XSS 载荷按文本显示（调度器时钟注入、手动 tick）。`profile.e2e.ts` 覆盖员工人设与记忆：检查器新 Tab 编辑人设（XSS 载荷预览按文本显示）→ 保存 → 历史 → 查看旧版 → 恢复、派发任务时员工 Prompt 带上人设、聊天回复「记进记忆」、审阅「要求修改」勾选「这条意见也记进记忆」，记忆文件内容与服务端生成的来源逐行核对。零 Token。

真实工具 + 真实浏览器验收（**消耗额度**，默认跳过；2026-12-02 实测约 79 秒、约 $0.71）：`MINKGO_LIVE_WEB=claude MINKGO_LIVE_HEADED=1 npm run e2e`，可用 `MINKGO_LIVE_BUDGET_USD` 调整费用上限（默认 2），截图目录由 `MINKGO_E2E_ARTIFACTS` 指定。
