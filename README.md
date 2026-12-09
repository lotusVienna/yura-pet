# Yura Pet v3 Phase 2.3.2-A

SQLite 聊天历史磁盘持久化基础设施。

## 本阶段实现

- 数据库文件：`yura-chat.sqlite`
- Windows 路径：`%APPDATA%\com.yura.pet\yura-chat.sqlite`
- Linux 路径：`~/.local/share/com.yura.pet/yura-chat.sqlite`
- Rust 命令：`chat_db_path` / `chat_db_read` / `chat_db_write`
- 首次启动自动创建目录和数据库
- Schema v2：messages.updated_at
- 会话不存在时拒绝写入消息
- 初始化失败返回明确错误

## 未接入

ChatService、ChatPanel、OllamaProvider。下一阶段再集成。

## Windows 实机

本环境未执行 Windows 打包和实机验收。
