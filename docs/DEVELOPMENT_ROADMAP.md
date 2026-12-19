# 开发路线图

路线图记录顺序和依赖关系；阶段只有在源码审核、测试和用户验收后才能标记完成。

## 当前主线
### Phase 2.3.2-B.3.2 — Session Management UI 独立审核与安全收尾
状态：BLOCKED / REVIEW_REQUIRED
- [ ] 阅读最新 chat.ts、bridge.ts、store.ts、persistence.ts 和相关测试。
- [ ] 审查删除失败时内存与 SQLite 一致性。
- [ ] 审查重命名失败时内存与 SQLite 一致性。
- [ ] 审查 flush 串行队列、并发消息和失败操作的后续提交风险。
- [ ] 设计不损害并发成功写入的修复方案。
- [ ] 用户确认后实施修复。
- [ ] 完成故障注入、并发、重试和磁盘 SQLite 测试。
- [ ] 完成 TypeScript、自动化测试和 Vite 构建。
- [ ] 完成 Windows Tauri 构建与实机验收。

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
- 会话管理交互可用性改进。
- AI Provider 扩展与配置体验。
- 独立 EmbeddingProvider 与检索能力（需产品需求确认）。
- 日志、诊断和备份/恢复工具完善。
- 发布、签名与更新机制完善。

## 阶段完成定义
适用条件全部满足后才能标记 ACCEPTED：需求范围明确且实现经过审核；自动化测试实际通过；类型检查与构建实际通过；风险和未完成项已披露；适用的 Windows 实机项目由用户验收；文档、CHANGELOG 和 Git Commit 已更新。PLANNED 或 CODE_REVIEWED 不得标记为 ACCEPTED。
