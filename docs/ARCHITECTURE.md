# 架构说明

## 产品定位
Yura Pet 是桌面宠物与 AI 助手。当前仓库以 Tauri 2 桌面容器、Rust 原生能力、TypeScript 前端和本地 SQLite 聊天历史为基础。

## 技术边界
- Frontend：TypeScript、HTML、CSS、Vite，负责 UI 和应用编排。
- AI layer：ChatService 与 Provider 分离，处理请求生命周期、流式响应和模型适配。
- Persistence layer：Chat History 模块管理会话、消息、恢复和持久化。
- Native layer：Tauri/Rust 提供桌面生命周期及文件/数据库相关能力。
- Build/test：npm scripts、Node 测试脚本、Vite 与 Tauri CLI。

## 聊天请求主链路（设计概念）
ChatPanel → ChatService → AIProvider → Provider implementation → NDJSON parsing → ChatService → ChatPanel

Provider 负责模型服务通信；ChatService 负责请求生命周期、取消、流式事件和上下文组织。UI 不应直接承担底层 Provider 或数据库职责。历史实现包含 OllamaProvider。其他 Provider 的当前实现状态必须以最新源码为准。

## 聊天历史主链路（设计概念）
Chat UI → ChatHistory Bridge → Persistent Store → Persistence adapter → SQLite / Tauri native boundary

SQLite 是历史项目约定中的聊天记录持久化权威数据源；localStorage 中的上次会话 ID 仅作为恢复指针。具体调用关系以当前代码为准。

## 窗口职责边界（独立聊天窗口改造提议）

ADR-0003 提议将 Tauri UI 拆分为 `pet` 与 `chat` 两个 Webview 窗口：
- `pet` 负责桌宠渲染、动画、托盘入口、桌宠窗口位置和设置。
- `chat` 负责 ChatPanel、ChatService、AI Provider、ChatHistoryBridge 和 SQLite adapter。

**数据库单写者约束：只有 chat 窗口允许创建 ChatHistoryBridge / TauriFileAdapter。** pet 窗口不得创建隐藏 ChatPanel、Bridge 或 Store。禁止两个 Webview 各自持有 sql.js 数据库快照并写回同一 SQLite 文件，以免整库快照相互覆盖。

窗口间仅传递显示/隐藏/聚焦和必要的配置刷新通知，不复制聊天历史或数据库快照。该拆分仍处于提议/开发阶段；当前运行行为必须以实际代码为准。详见 docs/decisions/ADR-0003-independent-chat-window.md。

## 关键模块（路径以当前仓库为准）
- src/modules/chat.ts：聊天 UI 编排与会话管理入口。
- src/modules/ai/chatService.ts：聊天请求服务。
- src/modules/ai/ndjsonParser.ts：流式 NDJSON 解析。
- src/modules/ai/ollamaProvider.ts：Ollama Provider。
- src/modules/chatHistory/bridge.ts：UI 与历史存储桥接；含写库串行队列，以及会话创建/重命名/删除的失败回滚。
- src/modules/chatHistory/store.ts：持久化 Store。
- src/modules/chatHistory/persistence.ts：持久化适配。
- src/modules/chatHistory/schema.ts：数据结构/Schema。
- src/modules/chatHistory/sessionSwitch.ts：会话切换协调。
- src-tauri/src/lib.rs：Rust/Tauri 原生命令及应用生命周期。

## 关键不变量
1. 每个 AI 请求绑定创建时确定的 conversationId；结束时不得读取当前活动会话来决定保存目标。
2. 会话切换经过既有协调机制；旧会话迟到响应不能污染新会话 UI 或上下文。
3. AI 上下文只包含符合项目规则的完整对话轮次。
4. SQLite 是聊天历史持久化权威来源；UI 缓存和 localStorage 不能取代数据库。
5. 持久化失败必须可观察、可分类；后续写入不能意外提交失败操作。
6. 所有对聊天历史的写操作以及 Bridge 的 close 经 Bridge 的串行队列执行；失败补偿必须在释放队列之前完成。
7. 删除会话必须显式删除其消息，不得依赖外键级联。
8. 会话的新建、重命名、删除在 ChatPanel 中串行，并与发送互斥；删除活动会话前必须先取消请求并确认终态落盘。
9. 空状态（无活动会话）下不得自动创建会话，发送被禁用。
10. shutdown 必须协调前端异步任务与 Rust/SQLite 关闭，不能用固定延时假设写入已完成。
11. 若独立聊天窗口改造落地，整个应用生命周期内只能有一个聊天历史 Bridge/Store 写者实例，归属 chat 窗口；pet 窗口只发窗口控制意图。

## 已知例外
Bridge 通过类型转换访问 ChatHistoryStore 的私有 db 以执行回滚用原始 SQL，这是对冻结模块封装的有意例外，已作为临时架构例外接受，见 docs/decisions/ADR-0002；计划在 B.3.3 之后迁移到 Store 公开 API。

## 架构变更
修改关键边界前先记录调用链、数据流、新旧行为、并发/失败/取消/关闭场景、迁移策略和测试计划。重大决策写入 docs/decisions/。
