# ADR-0003：桌宠与聊天界面拆分为独立 Tauri 窗口

- 状态：Proposed
- 日期：2026-12-19
- 范围：后续独立窗口阶段；依赖 B.3.3 Unified Shutdown 完成并验收

## 背景

> 状态说明（2026-12-19）：项目负责人已确认 B.3.2 Windows 实机验收结束。B.3.3 Unified Shutdown 已开始实施；在受控关闭协议完成并通过验收前，本 ADR 仍保持 Proposed，当前不在本阶段实现双窗口运行时代码。

Windows 实机验收发现聊天面板无法独立移动，并会遮挡桌宠角色。当前 `tauri.conf.json` 仅定义 `pet` 窗口，`index.html` 同时承载桌宠、设置和聊天面板；聊天面板与桌宠共享同一 WebView 和窗口坐标。

## 决策提议

将 UI 拆分为两个 Tauri Webview 窗口：

- `pet`：继续负责桌宠渲染、动画、托盘入口、桌宠位置和设置。
- `chat`：负责聊天 UI、ChatService、AI Provider、ChatHistoryBridge 与 SQLite adapter；独立拖动、显示、隐藏。

两个窗口可以共享无敏感配置（例如 Ollama URL/model 的 localStorage 配置），但**只有 chat 窗口可以打开 ChatHistoryBridge / TauriFileAdapter**。pet 窗口不得打开数据库、不得维护第二份 Store/Bridge，也不得对聊天数据库发起读写。这样避免两个 sql.js 内存快照并行写回同一 SQLite 文件而相互覆盖。

窗口间只传递 UI 控制意图（显示、聚焦、隐藏、必要的配置刷新通知），不传递整份聊天历史或数据库快照。SQLite 仍是聊天历史唯一权威持久化数据源。

## 生命周期与行为约束

1. 桌宠菜单/双击通过 Tauri 窗口 API 显示并聚焦 `chat` 窗口；不存在时按明确的单实例策略创建。
2. 聊天窗口关闭按钮默认隐藏窗口而非退出应用；再次打开复用同一窗口实例及其唯一 Bridge。
3. 用户退出应用时由应用级退出路径终止两个窗口；聊天窗口应先取消/完成既有请求并执行现有 Bridge close 约束，不能依赖固定延时推断写入完成。
4. 聊天窗口不可用或创建失败时，桌宠仍可运行；错误应可诊断，不能悄悄退回到同一窗口嵌入式聊天。
5. 不改变 ChatService、Bridge、Store、SQLite schema、数据库路径、conversationId 语义或 Provider 协议。
6. 不引入第二个聊天历史数据源，也不在 pet 窗口保留隐藏的 ChatPanel/Bridge 实例。
7. 桌宠窗口的拖动、位置保存、菜单和设置行为保持原样；聊天窗口仅允许在标题栏拖动，控件区不触发拖动。

## 备选方案

- 允许聊天标题栏拖动当前主窗口：实现简单，但桌宠角色随窗口一起移动，无法满足“聊天窗口不遮挡角色”的实机反馈。
- 保持单窗口并把聊天 UI 放到独立 HTML 容器：仍共享同一窗口位置，不能独立移动。
- 由 pet 与 chat 两个窗口各自打开 Bridge：拒绝此方案。两个 sql.js Store 会持有独立内存快照，基于文件整体导出写回时存在互相覆盖风险。

## 影响与风险

- 新增第二个 Webview 窗口配置及相应 capability 权限。
- 前端入口需按窗口 label 分流初始化，避免桌宠逻辑在 chat 窗口重复运行，亦避免 ChatPanel/Bridge 在 pet 窗口初始化。
- 配置面板仍属于 pet 窗口；模型刷新/配置变更需通过配置存储与显式通知协调，不能共享 ChatService 实例。
- 应用退出、窗口关闭、隐藏/重开、异步恢复及 Bridge close 的顺序需要专门测试。
- Windows WebView2 双窗口行为必须实机验收；CI 构建成功不能替代实机验收。

## 测试与验收

自动化/静态验证至少覆盖：

- pet/chat 窗口入口分流，pet 不创建 ChatPanel 或 Bridge。
- chat 窗口只创建一个 ChatPanel 和一个 Bridge。
- 从 pet 多次打开聊天只复用同一 chat 窗口，不创建重复窗口。
- chat 关闭后隐藏，再打开可恢复原会话；关闭/隐藏不产生第二个数据库实例。
- Bridge 初始化失败、窗口创建失败时错误可见且不触发数据库写入。
- 现有 B.3.2 Bridge 故障回滚、close 串行化及聊天历史测试保持通过。
- TypeScript 检查、自动化测试、Vite build、Rust check、Windows Tauri build 分项报告。
- Windows 实机确认：聊天窗口独立拖动且桌宠不移动；窗口关闭/重开；会话切换、重命名、删除；AI 请求与停止；重启后历史完整。

## 回滚方案

通过独立分支和 PR 交付。若多窗口生命周期、持久化唯一性或 Windows 实机验收失败，关闭该 PR 并保留当前单窗口版本；不迁移、不删除、不重建、不覆盖用户数据库。回滚只撤销应用代码/配置，不触碰 app data。
