# @xkeel/web

控制台前端开发与界面验收以 [2026-12-18 定稿原型](design/harbor/README.md) 为准。可直接打开 [离线交互版](design/harbor/index.html)。

XKeel Web 控制台（React + Vite）。构建产物 `dist/` 由 Daemon 在 `http://127.0.0.1:3737/` 同源托管。设计见 [`docs/20261202-Web控制台设计.md`](../../docs/20261202-Web控制台设计.md)。

## 使用

```bash
npm run build                                   # 仓库根目录：构建控制台
XKEEL_COMPANY_DIR=<公司目录> npm run daemon     # 启动 Daemon，打开终端打印的一次性登录链接
npm run watch -w @xkeel/web                    # 开发：改代码自动重建，刷新页面即可（不用 Vite 开发服务器，见设计 §1）
```

## 结构

| 路径 | 内容 |
|---|---|
| `src/lib/` | 纯逻辑（有单元测试）：`api.ts` 同源请求与错误映射、`cache.ts` 请求缓存、`sse.ts` 事件流读取与断线重连、`invalidate.ts` 事件 → 缓存失效（含 `plan.security_frozen`/`plan.security_unfrozen`/`trust.*`）、`inbox.ts` 收件箱排序（高危审批 → 安全冻结 `plan_frozen` → 问题 / 熔断 → 提议 → 计划审批 → 验收合并 → 其他）、`trust.ts` 项目执行权限视图模型、剩余租期/临期计算、回落原因映射与接口未开启优雅降级、`actions.ts` 状态 → 老板可执行操作、`route.ts` hash 路由、`theme.ts` 四档主题（默认 Clay 奶油 / 浅色 / 深色 / 跟随系统）、`markdown.ts` 安全 Markdown 解析、`types.ts` 与 Daemon 共用的类型 |
| `src/ui/` | 多 Bot 聊天工作台（[设计](../../docs/20261203-多Bot聊天工作台与桌面端演进设计.md)）：`App.tsx` 三栏骨架；`BotSidebar` 左栏（⌘K 入口、收件箱含审批/冻结计数、计划与任务、自动化、用量；「员工 / 项目」视图切换记在 localStorage `xkeel_sidebar_mode`；处于无沙箱的项目行附醒目「无沙箱」标签）；`BotChatPane` 中栏（会话标签、消息流与「工作了 Xs · N 步」折叠条、业务卡片、回复操作、自由咨询 / 派发任务双模式输入舱）；`EmployeeInspector` 右栏（概览 / 能力 / 会话 / 文件 / 人设与记忆，`?task=` 时为 `TaskDetail` 任务详情）；`ProfileTab` 人设与记忆；`ProjectTrust` 项目执行权限与安全治理组件（项目页无沙箱警示与租期/续期/撤销面板、计划页无沙箱与安全冻结横幅、收件箱顶部无沙箱警示条、底部状态条权限速览弹出层）；`StatusBar` 底部状态条（SSE、零信任沙箱/无沙箱警示徽章、适配器、并发、今日用量、主题）；`CommandPalette` ⌘K 面板；`ReviewView` 审阅改动；`Automations` 定时自动化；`Inbox` 收件箱（高危审批之后、常规审批之前显式渲染 `frozenPlans` 安全冻结卡片，纯文本展示完整 `frozenReason` 并支持一键「确认核查并解冻」）；`RichText` 安全富文本；`Setup` / `Plans`（含 `#/plans` 总览与 `#/project/:id` 项目权限控制）/ `Usage`；`common.tsx` 加载 / 空 / 出错三态与操作按钮组 |
| `test/` | `node --test` 单元测试（随根目录 `npm test` 运行） |
| `e2e/` | 浏览器端到端：真实 Daemon + StubAdapter + 真实 Git，Playwright 驱动 Chromium |

## 约定

- **数据以接口为准**：SSE 只用来让缓存失效后重拉，不在前端推算状态；写操作不做乐观更新，失败如实显示服务端原因。
- **不渲染 HTML**：Bot 回复经 `lib/markdown.ts` 解析为语法树、`RichText` 渲染为 React 节点（链接只认 http / https），零 `dangerouslySetInnerHTML`；员工自述、审批参数按纯文本展示，员工自述标注“未经核实”，Daemon 实测与疑点单独醒目显示。
- **颜色只走语义变量**：`styles.css` 顶部的浅 / 深色 Token（`<html data-theme>`），组件里不硬编码色值；主题在 `main.tsx` 渲染前同步应用（CSP 不允许内联脚本）。
- **只给合法操作**：按钮由 `lib/actions.ts` 按 FSM 转移表给出；时机不对时服务端返回 409，页面显示原因。
- **无沙箱警示与安全冻结闭环（M1）**：
  - 项目处于 `unsandboxed` 有效模式时，在项目详情页、计划详情页、收件箱顶部、左栏项目列表与底部状态条均展示醒目的无沙箱警示徽章与剩余有效租期（30 天绝对租期与 14 天活跃窗口取较早者，≤3 天临期高亮），并提供一键续期（`POST /api/projects/:id/trust/unsandboxed`）与一键撤销回落受控沙箱（`DELETE /api/projects/:id/trust/unsandboxed`）；兼容后端暂未开启 `/trust` 接口时的优雅降级不报错。
  - 当无沙箱运行后事后核对触发计划冻结时，收件箱在顶部高优先级区（高危审批之后、常规审批之前）显式渲染 `frozenPlans` 卡片（计划详情页顶部同步展示冻结横幅），以纯文本展示完整 `frozenReason` 与核查提示，提供「确认核查并解冻」按钮（调用 `POST /api/plans/:id/unfreeze`，成功后刷新相关缓存）。
- 不引入 UI 组件库、状态库、路由库、`@vitejs/plugin-react`（设计 §4）。

## 浏览器端到端测试

```bash
npx playwright install chromium   # 首次：下载 Chromium 到用户缓存目录（约 150 MB）
npm run build && npm run e2e      # 仓库根目录
```

`console.e2e.ts` 覆盖：未登录提示、向导、空态、对话 → 提议 → 批准、Plan Gate、问题升级与答复存入知识库、高危审批先拒后允、验收合并、任务抽屉、加载态、报错态、SSE 断线重连、已处理提议的 409 原因、页面无脚本错误。`workbench.e2e.ts` 覆盖工作台 5 个场景：四档主题、员工自由咨询 + 折叠步骤条 + 存入知识库（含 XSS 载荷按文本展示）、专题会话管理、转为正式任务 + 直派 + 任务卡 + 右栏 4 Tab、⌘K 面板，以及 Diff 行级批注（`XKEEL_E2E_SHOTS=<目录>` 另存截图）。`automations.e2e.ts` 覆盖定时自动化全链路与熔断恢复。`profile.e2e.ts` 覆盖员工人设与记忆全链路。`trust-frozen.e2e.ts` 覆盖 M1 安全冻结卡片高优先级排序、XSS 纯文本展示与一键解冻，以及项目无沙箱警示徽章、剩余租期、续期/撤销、报错态与后端未开启接口优雅降级。全部零 Token。

真实工具 + 真实浏览器验收（**消耗额度**，默认跳过；2026-12-02 实测约 79 秒、约 $0.71）：`XKEEL_LIVE_WEB=claude XKEEL_LIVE_HEADED=1 npm run e2e`，可用 `XKEEL_LIVE_BUDGET_USD` 调整费用上限（默认 2），截图目录由 `XKEEL_E2E_ARTIFACTS` 指定。
