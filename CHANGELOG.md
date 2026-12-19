# Changelog

记录对用户、开发流程、架构或数据行为有意义的变更。详细提交以 Git 历史为准。

## [Unreleased]
### Added
- B.3.3：ChatPanel 新增可等待的受控 shutdown，等待历史恢复、会话操作、发送任务和终态持久化。
- Rust 退出握手：request_quit → 前端完成受控关闭 → confirm_shutdown；持久化失败可 cancel_shutdown，阻止进程退出。
- B.3.3 回归测试：验证关闭等待进行中的发送、取消轮次落盘、终态写入失败时拒绝关闭；新增 timeout 后重试测试，验证旧关闭链不会在后台关闭 Bridge，重试后可完成关闭并从磁盘 SQLite 核对 cancelled assistant turn。

### Fixed
- Bridge.close() 纳入 Bridge exclusive 写操作队列，避免关闭最终 flush 与失败补偿竞争。
- 移除 Rust 固定 1500ms 强制退出兜底；原生窗口关闭在托盘可用时隐藏到托盘，否则走受控退出。

### Verification
- GitHub Actions run #67（HEAD `a00616af281c0cdaa4b10eec6b9f64e8c03abcaf`）：TypeScript check PASS、automated tests PASS、Windows NSIS installer build PASS、artifact upload PASS。
- Windows 实机：正常退出/托盘退出、生成中取消、重启恢复已生成部分回复 PASS（负责人报告）；终态写入失败与等待超时/重试的 Windows 故障注入 NOT TESTED。

### Added
- Phase 2.3.2-B.3.2 会话管理 UI：新建、会话列表、重命名、删除、空状态。
- Bridge：`createConversation` / `renameConversation` / `deleteConversation` / `getConversationPreview`。
- ADR-0002：Bridge 私有数据库访问的临时架构例外（Accepted）。

### Fixed
- 删除或重命名的持久化失败后，内存与磁盘不再不一致，失败操作不会被后续 flush 提交。
- 删除会话不再留下孤儿消息（sql.js export 会重置 foreign_keys，级联删除失效）。
- `Bridge.close()` 与进行中的删除/重命名并发时，不再把未回滚的变更落盘。

### Changed
- Bridge 的写库操作与 `close()` 经串行队列执行。
- 聊天面板高度由 320px 调整为 372px。

### Verification
- 自动化：Linux 沙箱中 `npm test`（24 个文件，B.3.2 测试 77 条 PASS）、`npx tsc --noEmit`、`npm run build` 通过。
- 未执行：Windows Tauri 构建与 Windows 实机验收。

### Documentation
- 建立长期项目文档入口与状态维护规范。
- 新增架构、路线图、开发规范、数据库安全、测试验收和安全隐私文档。
- 新增 ADR 管理目录与模板；新增 ADR-0002。
- 提出 ADR-0003：桌宠与聊天界面拆分为独立 Tauri 窗口；明确 chat 窗口是唯一 Bridge/SQLite 写者，pet 窗口只负责桌宠与窗口控制。该方案仍为 Proposed，尚未实现或验证。

## 历史阶段摘要
> 以下来自项目历史交接记录，不是本次重新执行的测试结论。准确状态以 docs/PROJECT_STATUS.md、Git 源码和实机验收为准。
- Phase 2.2.7.1：Windows 桌宠交互。
- Phase 2.2.9：Ollama 连接。
- Phase 2.2.10：Thinking 控制。
- Phase 2.3.2-A：SQLite 持久化基础设施。
- Phase 2.3.2-B.2：聊天自动保存。
- Phase 2.3.2-B.2-H2：历史恢复。
- Phase 2.3.2-B.3.1：Session Switching & Isolation。
- Phase 2.3.2-B.3.2：Session Management UI；Windows 实机验收已由项目负责人于 2026-12-19 确认结束，PR #2/#3 仍待最终审核与合并。
