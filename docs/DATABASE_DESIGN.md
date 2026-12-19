# 数据库设计与数据安全

## 权威数据源
项目既有约定：SQLite 是聊天历史唯一持久化数据源。前端状态是运行时视图；localStorage 的 yura-last-conversation-id 仅保存上次会话指针，不保存聊天消息。

历史记录的 Windows 路径：%APPDATA%\\com.yura.pet\\yura-chat.sqlite
历史记录的 Linux 路径：~/.local/share/com.yura.pet/yura-chat.sqlite

实际路径必须通过当前 Rust/Tauri 实现确认，不得猜测或硬编码替代。

## Schema 与迁移
历史阶段记录提及 SQLite Schema v2，包含 messages.updated_at。当前 Schema 以 src/modules/chatHistory/schema.ts 和 Rust 持久化实现为准。任何 Schema 变更必须说明版本升级路径和备份策略；对旧数据库和空数据库分别测试；验证迁移中断后的恢复行为；不得静默丢弃历史记录。

## 持久化不变量
- 会话和消息的写入目标必须稳定。
- 一个 AI 请求绑定不可变 conversationId。
- 写入失败应保留可恢复的数据状态。
- flush 遵守既有串行化/并发保护机制。
- close 开始后按状态机拒绝不符合条件的新增写入，并等待已接受任务排空。
- 不得绕过 Store 的失败状态继续写入。
- 数据库损坏或校验失败时保留原始文件并先诊断。

## 删除/重命名的特殊风险
业务操作不能先改变内存，再假定磁盘写入一定成功。审查持久化失败时内存是否恢复、失败操作是否留在待 flush 快照、后续 flush 是否可能顺带提交失败操作、并发消息是否被回滚误伤，以及 UI、活动会话 ID、AI context 和 SQLite 是否一致。
不能用粗粒度全局快照回滚掩盖并发问题。应结合当前 Store 队列和事务/命令语义设计可证明安全的方案。

## 外键与级联删除不可靠（已确认）
sql.js 的 export() 会重置 PRAGMA foreign_keys。数据库首次落盘之后，messages 对 conversations 的 ON DELETE CASCADE 不再生效，ChatHistoryStore.deleteConversation 只删会话行，会留下孤儿消息。因此：
- 删除会话必须显式删除其消息（Bridge 已实现）。
- 不要依赖外键级联完成任何数据清理。
- 回滚恢复使用 INSERT OR REPLACE，以应对会话行或消息行处于部分删除的中间状态。
- 此缺陷在 store.ts（冻结）中仍存在；根治方式见 ADR-0002。

## B.3.2 删除/重命名/创建的回滚设计
- Bridge 的所有写库操作以及 close() 经 exclusive() 串行（close 必须等进行中的补偿结束，否则其最终 flush 会提交未回滚的变更），“内存修改 → flush → 失败补偿”之间不会插入其他 flush。
- flush 失败后只对该会话做精确逆操作：重命名恢复 title 与 updated_at；删除按快照恢复会话行与全部消息行（含 created_at、updated_at、status）；创建则撤销内存中的新会话。
- 不使用整库快照回滚，因此不会丢失并发期间成功的其他写入。
- 逆操作失败时 Bridge 进入 inconsistent 状态：isAvailable() 返回 false，拒绝后续写入，close() 不再 flush，磁盘上保留原始数据。
- 删除前若会话有 pending / finalizing 的 turn，Bridge 拒绝删除；调用方必须先取消请求并确认终态落盘。
- 逆操作需要精确还原 updated_at，而 ChatHistoryStore 的公开方法做不到，因此 Bridge 通过类型转换访问 store.db 执行原始 SQL（见 ADR-0002）。

## 备份与恢复
迁移或排查用户数据前确认真实路径；应用完全退出或采用安全一致性备份；保留原始副本；不覆盖唯一备份；对副本执行完整性检查；恢复前确认目标路径和覆盖行为。不得要求用户为了排查 UI 问题删除数据库。

## 数据安全测试
正常读写与重启恢复、写入失败、flush 队列中断、连续/并发写入、删除/重命名失败、关闭期间写入、完整性检查和旧 Schema 迁移。
