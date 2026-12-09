# Yura Pet v3 Phase 2.3.1

SQLite 聊天历史数据层。

## 本阶段实现

- `conversations` / `messages` 表，外键，索引
- 版本化迁移（schema_version）
- 创建、列表、重命名、删除会话
- 保存消息、更新状态、按会话读取
- 导出/导入字节（供后续重启恢复使用）
- 真实 sql.js SQLite 测试

## 尚未实现（后续子阶段）

- 接入 ChatService 自动保存（2.3.2）
- 会话 UI（2.3.3）
- 启动恢复与上下文（2.3.4）
- 异常与实机验收（2.3.5）

## 未修改

ChatService、OllamaProvider、NDJSON、请求生命周期、桌宠 UI。
