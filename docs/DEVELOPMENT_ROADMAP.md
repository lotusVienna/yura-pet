# 开发路线图

路线图记录顺序和依赖关系；阶段只有在源码审核、测试和用户验收后才能标记完成。

## 当前主线
### Phase 2.3.2-B.3.2 — Session Management UI 独立审核与验收
状态：TESTED（自动化）；待独立代码审核与 Windows 实机验收
- [x] 实现新建、列表、重命名、删除、空状态。
- [x] 删除失败时内存与 SQLite 一致（精确逆操作，已用磁盘 SQLite 故障注入验证）。
- [x] 重命名失败时名称与 updatedAt 恢复，后续 flush 不提交失败操作。
- [x] 写库串行化，失败操作不被其他写入的 flush 顺带提交。
- [x] 修复删除会话后残留孤儿消息的问题（foreign_keys 被 sql.js export 重置）。
- [x] TypeScript、npm test（24 个文件）、Vite 构建通过（Linux 沙箱）。
- [x] ADR-0002 临时例外已接受（2026-12-19）。
- [ ] 独立代码审核（确认实现符合 ADR-0002 第 3 节约束）。
- [x] 补充用例：重命名与消息保存并发、多操作排队、回滚失败保护、close 与进行中操作并发。
- [x] 补充用例：删除/重命名失败后重试同一操作。
- [ ] 验证 window.confirm / window.prompt 在 Tauri 窗口中的行为，必要时改为应用内对话框。
- [ ] Windows Tauri 构建。
- [ ] Windows 实机验收（含 B.3.1 多会话五项）。

### Phase 2.3.2-B.3.3 — Unified Shutdown
状态：PLANNED，依赖 B.3.2 通过。
目标：
- 前端完成受控 shutdown 后通知 Rust。
- Rust 确认可退出后再结束进程。
- 移除无条件固定延时提前退出逻辑。
- 关闭前等待已接受的持久化工作。
- 对 timeout、持久化失败和关闭失败进行明确分类。
- 不绕过 Store.close 的失败状态机进行不安全重试。

历史设计指出可能涉及 src-tauri/src/lib.rs，但实际修改范围必须由源码审核决定。

## 后续规划（未承诺排期）
- B.3.3 之后：单独评估把恢复/补偿能力迁入 ChatHistoryStore 公开 API，并移除 Bridge 对 `store.db` 的访问（需负责人批准解冻 store.ts，见 ADR-0002 第 5 节）。
- 会话管理交互可用性改进。
- AI Provider 扩展与配置体验。
- 独立 EmbeddingProvider 与检索能力（需产品需求确认）。
- 日志、诊断和备份/恢复工具完善。
- 发布、签名与更新机制完善。

## 阶段完成定义
适用条件全部满足后才能标记 ACCEPTED：需求范围明确且实现经过审核；自动化测试实际通过；类型检查与构建实际通过；风险和未完成项已披露；适用的 Windows 实机项目由用户验收；文档、CHANGELOG 和 Git Commit 已更新。PLANNED 或 CODE_REVIEWED 不得标记为 ACCEPTED。
