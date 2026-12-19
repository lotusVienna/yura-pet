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

## 关键模块（路径以当前仓库为准）
- src/modules/chat.ts：聊天 UI 编排与会话管理入口。
- src/modules/ai/chatService.ts：聊天请求服务。
- src/modules/ai/ndjsonParser.ts：流式 NDJSON 解析。
- src/modules/ai/ollamaProvider.ts：Ollama Provider。
- src/modules/chatHistory/bridge.ts：UI 与历史存储桥接。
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
6. shutdown 必须协调前端异步任务与 Rust/SQLite 关闭，不能用固定延时假设写入已完成。

## 架构变更
修改关键边界前先记录调用链、数据流、新旧行为、并发/失败/取消/关闭场景、迁移策略和测试计划。重大决策写入 docs/decisions/。
