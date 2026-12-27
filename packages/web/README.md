# @xkeel/web

控制台前端开发与界面验收以 [2026-12-18 Harbor 定稿基线](design/harbor/README.md) 为准。可直接打开 [离线参考原型](design/harbor/index.html)。

XKeel Web 控制台（React + Vite，零第三方 UI / 状态 / 路由库）。构建产物 `dist/` 由 Daemon 在 `http://127.0.0.1:3737/` 同源托管；桌面端通过 Tauri WKWebView 同源加载并注入 `window.__XKEEL_HOST__`。系统架构见 [`docs/architecture-rfc.md`](../../docs/architecture-rfc.md)，后端 HTTP/SSE 契约见 [`@xkeel/daemon`](../daemon/README.md)。

## 使用

```bash
npm run build                                   # 仓库根目录：构建控制台
XKEEL_COMPANY_DIR=<工作区目录> npm run daemon     # 启动 Daemon，打开终端打印的一次性登录链接
npm run watch -w @xkeel/web                    # 开发：改代码自动重建，刷新页面即可（不用 Vite 开发服务器）
```

## 结构

| 路径 | 内容 |
|---|---|
| `src/lib/` | 纯逻辑（有单元测试）：`api.ts` 同源请求与错误映射、`cache.ts` 请求缓存、`sse.ts` 事件流读取与断线重连、`invalidate.ts` SSE 事件 → 缓存失效（含 `harborInvalidationsFor` 映射 `events-recent` / `timeline:*` / `merge-preview:*` / `knowledge` / `deliverables` / `diagnostics` / `audit-status`）、`inbox.ts` 风险优先级收件箱排序、`trust.ts` 项目执行权限与 30/14 天租期视图模型、`actions.ts` 状态 → 老板合法操作、`route.ts` Harbor 与历史 Hash 路由（`parseHarborHash` 默认 `home`，100% 向后兼容旧链接）、`theme.ts` 四档主题（默认 `system` 跟随系统，循环 `system → light → dark → clay`）、`harbor-prefs.ts` 界面偏好持久化、`harbor-timeline.ts` 真实事件时间线与回放快照、`markdown.ts` 安全 Markdown 解析、`host.ts` 桌面壳协议识别、`types.ts` 与 Daemon 共用契约类型 |
| `src/styles/` | Harbor 作用域样式系统（`.xkharbor` / `.xkharbor-modal`），显式 `:root[data-theme='light'\|'dark'\|'clay']` 语义变量（零 `light-dark()` 兼容全部 macOS WKWebView）与 5 档响应式断点（320 / 375 / 736 / 1024 / 1440px）：`harbor-base.css`、`harbor-flow.css`、`harbor-work.css`、`harbor-review.css`、`harbor-chat-settings.css`；`src/styles.css` 统一桥接复用子组件色值并清理旧三栏壳死样式 |
| `src/ui/harbor/` | Harbor 两列自适应壳与全量真实数据页面：`HarborShell`（可折叠侧栏 + 顶栏面包屑/`+ 新建` + 断线锁写条 + 只读横幅 + `.hb-headwarn` 安全警示条 + 窄屏抽屉）、`HarborSidebar`（6 主导航 + 可折叠资源组（团队 / 知识库 / 自动化；工具与模型、执行权限、用量在设置里，旧地址仍可直达）+ 常用对话/最近项目双切 + T013 `DesktopUpdate` 桌面端更新胶囊）、`HarborTopbar`（窄屏 `phoneStrip`、四档主题切换、`+ 新建` 菜单）、`HomeView`（海岸 Banner + 待办 Top3 与协作图双向悬停联动 + 今日费用 + 快速对话）、`OrchestraCanvas` / `FlowView`（拖拽/缩放/全屏/真实 `/timeline` 回放）、`ScheduleView`（按引擎并发槽位与限流队列）、`NightDispatchView`（`POST /api/projects/:id/readiness` 真实睡前预检）、`ActivityView`（实时事件流）、`InboxView`、`ProjectsView` / `ProjectDetailView`、`BoardView`（三泳道看板）、`PlanDetailView`、`MergeConfirmModal`（真实 `/merge-preview` 明确标注并排除已取消任务）、`TaskModal`（承接 `?task=` 与 `openTask`，物理区分员工自述与 Daemon 实测）、`TrustView`（集中管控受控沙箱 / 沙箱免打扰 / 无沙箱租期与安全冻结解冻）、`DeliverablesView`、`ReviewWorkspace`（左栏行级批注 + 右栏真实 Daemon 证据与知悉风险确认框）、`DeliveryChecks`（文件范围与独立审查卡片，结论以服务端为准，界面不自己判断越界）、`ChatView`、`TeamView`、`Coordinator`（主控 Bot 启停卡片、无主管提示）、`ProfileView`（5 Tab 完整员工档案）、`KnowledgeView`、`ToolsView`（Claude Code / Codex / Antigravity 的状态与模型）、`SettingsModal`（`⌘,` 打开、关闭还原原页输入框焦点，支持真实写入公司配置、「在其他浏览器登录」复制一次性链接、M1.5 审计状态与 T013 桌面端更新） |
| `src/ui/` | 入口与跨页面复用核心组件：`App.tsx`（目录冲突拦截 + 未登录提示 + Harbor 全视图路由与全局模态框挂载）、`BotChatPane`、`EmployeeInspector`、`ProfileTab`、`ReviewView`、`DiffFiles`、`Automations`、`Usage`、`QuestionForm`、`ProjectTrust`、`TaskDetail`、`CommandPalette`（`⌘K` 全站导航与设置直达）、`EnginePicker`（输入框的工具 › 模型 › 推理强度级联菜单）、`HireEmployeeModal`（添加 Bot：只有工具和名字必填，可套用 14 套内置身份）、`McpBridgeModal`、`ContextMenu`、`Setup`（默认目录被占用或不可写时换目录）、`TaskDraftCard`（对话里的任务卡：全文可见、可改内容 / Bot / 项目 / 模式，点「开始」才执行；`draft_stale` 时刷新后重新确认）、`RepoPicker`（选择本机仓库：桌面端走 `pickDirectory` 系统目录框，浏览器和旧版桌面壳手填路径）、`ToolSetup`（还没有 Bot 时的安装 / 登录提示与重新检测）、`RichText`、`HostActions`、`common.tsx`、`hooks.tsx`、`Icons.tsx` |
| `test/` | `node --test` 单元测试（含 `harbor-shell.test.ts`、`harbor-timeline.test.ts`、`workbench-lib.test.ts`、`trust-and-frozen.test.ts`、`host.test.ts`、`lib.test.ts`） |
| `e2e/` | 浏览器端到端：真实 Daemon + StubAdapter + 真实 Git，Playwright 驱动 Chromium |

## 路由与向后兼容

- 空 Hash `#/` 默认进入 `#/home`（工作台）；还没有项目和计划时直接进 `#/chat`。`#/chat` 打开主控 Bot，没有启用时打开第一个 Bot（`lib/bots.ts`）；支持全部 Harbor 路由：`#/home`、`#/inbox`、`#/projects`、`#/project/:id`、`#/board`、`#/plan/:id`、`#/flow/:id?`、`#/schedule`、`#/night`、`#/files`、`#/review/:id`、`#/chat`、`#/bot/:id`、`#/team`、`#/profile/:id`、`#/kb`、`#/auto`、`#/usage`、`#/tools`、`#/trust/:id?`、`#/activity`。
- 100% 兼容历史书签与桌面通知深链：`#/chat`、`#/bot/:id?thread=`、`#/inbox?task=`、`#/plans`、`#/plan/:id`、`#/project/:id`、`#/usage`、`#/review/:id`、`#/automations`，任意路由携带 `?task=<id>` 均自动拉起 `TaskModal`，关闭时清除 `?task=` 并还原焦点。

## 主题与交互约定

- **四档主题（默认跟随系统）**：默认模式为 `system`（跟随操作系统 `prefers-color-scheme` 实时切换 `light` / `dark`），顶栏与 `⌘,` 设置弹窗均支持在 `system → light → dark → clay` 四档间切换，写入 `localStorage('xkeel_theme')` 并在 `main.tsx` 渲染前同步应用到 `<html data-theme>`（严格 CSP 零内联脚本）。
- **数据以真实 Daemon 为唯一真相**：SSE 经 `harborInvalidationsFor` 触发对应缓存失效重拉；断线时顶部展示断线提示条并锁定全部写控件（保留草稿），只读访问（`access !== 'boss'`）同样锁写；严禁任何演练模式、静态假剧本或伪造审查记录。
- **界面用词**：用户看得到的文字用「工作区、Bot、主控 Bot、你」，不出现「公司、员工、总控、主管、老板、招募、招聘」；内部标识与发给模型的提示词不改。`test/terms.test.ts` 扫描网页、Daemon 与桌面壳的字符串，新增提示词片段要在那里登记数量。库里存的任务指示同时发给模型，显示时经 `lib/questions.ts` 的 `noteText` 换称呼。
- **空首页**：还没有项目、计划和待办时，工作台只显示「和 Bot 对话」「选择仓库」；没有计划时不显示协作图。
- **不渲染原始 HTML**：所有 Markdown 经 `lib/markdown.ts` 解析、由 `RichText` 渲染为 React 节点（链接仅放行 `http`/`https`），零 `dangerouslySetInnerHTML`；Bot 自述、冻结原因、代码 Diff 与审批输入一律按纯文本展示。
- **安全治理与桌面端无损承接**：M1 无沙箱 30/14 天租期、安全冻结高优先级处置与接口故障「权限状态未知」防假安全态在侧栏、顶部 `.hb-headwarn`、收件箱、项目设置与 `#/trust` 全覆盖；桌面端更新检查、应用内更新（动作都不带参数）在侧栏底脚与设置「连接与诊断」页可用，浏览器直连模式零露出。

## 浏览器端到端测试

```bash
npx playwright install chromium   # 首次：下载 Chromium 到用户缓存目录（约 150 MB）
npm run build && npm run e2e      # 仓库根目录
```

全套 18 组零 Token Playwright E2E（真实 Daemon + StubAdapter + 真实 Git）：
- `native-chat.e2e.ts`：对话中的授权（允许一次 / 本会话 / 拒绝）、提问、停止、首次切到全部允许的说明、运行进展与改动的文件、同目录排队与直接开始、390px 宽度。
- `composer-layout.e2e.ts` / `settings-resources.e2e.ts`：输入框底栏与添加菜单的尺寸；设置里的工具、权限与用量可直接操作，二次确认框按 Esc 不关设置，快捷键可修改、冲突会拦下、刷新后保留（规则在 `src/lib/shortcuts.ts`），手机宽度不溢出。
- `first-run.e2e.ts`：全新环境直接进 Bot 对话、空首页两个入口（桌面 / 375px）、全程没有主控 Bot 的「选仓库 → 任务卡 → 执行 → 验收 → 合并」、各页面与设置无旧词、只填名字添加 Bot、无主控 Bot 建项目与直派、启用 / 停用主控 Bot、没有工具时重新检测、目录冲突换目录、工具与模型级联菜单（宽屏 / 窄屏 / 键盘）。
- `accept-merge.e2e.ts`：派活前提醒未提交的改动、弹窗先看改动、未配置测试直接「验收并合并」、改动重叠列出文件并保留用户内容、已验收未合并只重试合并、交付变化提示刷新、目标分支有新提交时合好并重跑测试、测试没通过须确认一次、多任务逐个「通过这一项」。
- `trusted-review.e2e.ts`：越界文件没允许不能合并、交付又变时刷新后重新决定、退回说明交给 Bot、未限定范围的中性状态；项目设置里开关独立审查、验收页与任务弹窗显示审查结论和旧版本提示。
- `file-preview.e2e.ts`：对话里点开本机文件、命令生成的文件列在回复下并有缩略图、网页隔离运行、任务弹窗与审阅页看成品、预览在右侧栏与内容并排（不弹窗）、拖动调宽度并记住、从任务弹窗点开可返回任务、换页面收起、375px 不溢出。
- `console.e2e.ts`：未登录提示与严格 CSP、启用主控 Bot、对话提议、Plan Gate、结构化提问与知识库沉淀、高危审批先拒后允、合并确认弹窗合并、用量台账、任务详情、加载/报错态、已处理提议 409 原因、SSE 断线锁写与重连自动刷新。
- `task-draft.e2e.ts`：Bot 起草的任务卡全文可见、改内容与选仓库、点击时项目设置变化则不执行、状态回到原对话并进入验收、个人工作区首次开始才创建、忽略、375px 不溢出。
- `workbench.e2e.ts`：默认 `system` 主题随系统配色实时联动与 4 档循环切换、Bot 对话 + 折叠步骤条 + XSS 纯文本防注入 + 存入知识库、专题会话管理、转正式任务与直派、侧栏「常用对话 / 最近项目」双态切换、Diff 行级批注（Shift 多行、草稿持久化、返工过时标记）、`⌘K` 命令面板焦点归位。
- `automations.e2e.ts`：定时自动化新建预览、间隔过短拦截、XSS 纯文本展示、试跑验收、启用额度确认、3 次失败熔断与收件箱恢复。
- `profile.e2e.ts`：Bot 人设与工作记忆编辑、预览防 XSS、Git 历史查看与恢复、注入执行 Prompt、聊天与审阅「记进记忆」。
- `trust-frozen.e2e.ts`：M1 无沙箱二次确认授权、30/14 天租期续期与撤销、顶部 `.hb-headwarn` 与侧栏红标、收件箱安全冻结排序与 XSS 防护及解冻、404 优雅降级与 500 报错态「权限状态未知」防假安全显示。
- `host-bridge.e2e.ts`：假桌面壳 `window.__XKEEL_HOST__` 外链交壳、工作区 Finder/IDE 仅传 `taskId`、标题栏 28px 留白，以及 T013 侧栏底脚与设置「连接与诊断」页更新检查、升级指引弹窗、无参 `openUpdatePage()` 与浏览器模式零露出。
- `desktop-update.e2e.ts`：应用内更新（假桌面壳）的下载进度、取消、重启、失败重试、不能更新的原因，以及设置页与侧栏不叠出两个弹窗。
- `create-modals.e2e.ts`：四个「新建」弹窗的正文不会被压扁。
- `harbor.e2e.ts`：工作台待办卡片与协作图双向联动、协作编排缩放/全屏/`Esc` 退出与真实 `/timeline` 回放、运行调度真实引擎槽位、活动记录、知识库新增与阅读、过夜派发预检、交付中心与审阅右栏真实 Daemon 证据及多任务逐项通过、合并确认排除取消任务、设置大弹窗（`⌘,`）修改工作区配置持久化与焦点归还、**320 / 375 / 736 / 1024 / 1440px** 5 档宽度零横向溢出与零假壳文案验证。

真实工具 + 真实浏览器验收（**消耗额度**，默认跳过）：`XKEEL_LIVE_WEB=claude XKEEL_LIVE_HEADED=1 npm run e2e`，可用 `XKEEL_LIVE_BUDGET_USD` 调整费用上限（默认 2）。
