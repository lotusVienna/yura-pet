# 开发路线图

路线图记录顺序和依赖关系；阶段只有在源码审核、测试和用户验收后才能标记完成。

## 当前主线
### Phase 2.3.2-B.3.2 — Session Management UI 独立审核与验收
状态：Windows 实机验收由项目负责人确认完成；代码/PR 集成仍待审核与交付
- [x] 实现新建、列表、重命名、删除、空状态。
- [x] 删除失败时内存与 SQLite 一致（精确逆操作，已用磁盘 SQLite 故障注入验证）。
- [x] 重命名失败时名称与 updatedAt 恢复，后续 flush 不提交失败操作。
- [x] 写库串行化，失败操作不被其他写入的 flush 顺带提交。
- [x] 修复删除会话后残留孤儿消息的问题（foreign_keys 被 sql.js export 重置）。
- [x] TypeScript、npm test（24 个文件）、Vite 构建通过（Linux 沙箱）。
- [x] ADR-0002 临时例外已接受（2026-12-19）。
- [ ] PR #2/#3 的最终代码审核与合并决策（保持未合并，需负责人授权）。
- [x] 补充用例：重命名与消息保存并发、多操作排队、回滚失败保护、close 与进行中操作并发。
- [x] 补充用例：删除/重命名失败后重试同一操作。
- [x] 将 window.prompt / window.confirm 替换为应用内会话对话框（PR #3，待最终审核/合并）。
- [x] Windows Tauri 构建（B.3.2 CI run #37；不等于 B.3.3 构建）。
- [x] Windows 实机验收（由项目负责人于 2026-12-19 确认 B.3.2 验收结束；详细结果见交接记录）。

### Phase 2.3.2-B.3.3 — Unified Shutdown
状态：IN_PROGRESS（开发分支 feat/b33-unified-shutdown；Draft PR #4）。
目标：
- 前端完成受控 shutdown 后通知 Rust。
- Rust 确认可退出后再结束进程。
- 移除无条件固定延时提前退出逻辑。
- 关闭前等待已接受的持久化工作。
- 对等待超时、持久化失败和 Bridge 关闭失败进行明确分类（等待超时不触发强制退出）。
- 不绕过 Store.close 的失败状态机进行不安全重试。
- GitHub Actions run #67（HEAD `a00616af281c0cdaa4b10eec6b9f64e8c03abcaf`）：TypeScript check PASS、automated tests PASS、Windows NSIS installer build PASS、artifact upload PASS。
- Windows 实机：正常发送、生成中退出触发取消、重启恢复已生成的部分回复、正常退出与托盘退出 PASS（负责人报告）。终态写入失败和 15 秒超时/重试的 Windows 故障注入：NOT TESTED。

当前实现范围：ChatPanel 受控 shutdown、Bridge.close 串行化、Rust request/confirm/cancel 握手、窗口关闭行为与回归测试。

## 后续规划（未承诺排期）
- B.3.3 之后：单独评估把恢复/补偿能力迁入 ChatHistoryStore 公开 API，并移除 Bridge 对 `store.db` 的访问（需负责人批准解冻 store.ts，见 ADR-0002 第 5 节）。
- 会话管理交互可用性改进。
- AI Provider 扩展与配置体验。
- 独立 EmbeddingProvider 与检索能力（需产品需求确认）。
- 日志、诊断和备份/恢复工具完善。
- 发布、签名与更新机制完善。

## 阶段完成定义
适用条件全部满足后才能标记 ACCEPTED：需求范围明确且实现经过审核；自动化测试实际通过；类型检查与构建实际通过；风险和未完成项已披露；适用的 Windows 实机项目由用户验收；文档、CHANGELOG 和 Git Commit 已更新。PLANNED 或 CODE_REVIEWED 不得标记为 ACCEPTED。
