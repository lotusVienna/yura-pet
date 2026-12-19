# Architecture Decision Records（ADR）

ADR 记录重要技术决策的背景、备选方案、取舍和后续影响。

状态：Proposed（提议中）；Accepted（已批准）；Superseded（被替代）；Deprecated（不再推荐但保留历史原因）。

当前记录：
- [ADR-0001：SQLite 作为聊天历史持久化权威数据源](ADR-0001-sqlite-chat-history-source.md)
- [ADR-0002：Bridge 层串行写库与精确回滚](ADR-0002-bridge-rollback-and-serialized-writes.md)（Accepted，临时架构例外）
- [ADR-0003：桌宠与聊天界面拆分为独立 Tauri 窗口](ADR-0003-independent-chat-window.md)（Proposed，B.3.2 实机反馈修复）

新增决策请复制 ADR-TEMPLATE.md，使用递增编号，并同步更新 ARCHITECTURE.md。
