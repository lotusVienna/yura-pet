# Yura Pet — 项目当前状态

> 本文件是交接入口，不是源码事实的替代品。每次开始工作都必须对照目标分支最新 Commit 复核。

文档基线：B.3.3 开发分支 `feat/b33-unified-shutdown`。正式 main 仍为旧基线；PR #2、#3、#4 均未合并。B.3.2 Windows 实机验收已由项目负责人于 2026-12-19 明确确认结束；该用户验收记录不代表 PR 已合并或 B.3.3 已验收。

## 仓库信息
- 仓库：lotusVienna/yura-pet
- 默认分支：main
- 文档准备分支：docs/project-foundation
- 技术栈：Tauri 2、Rust、TypeScript、Vite、SQLite
- npm scripts：dev、build、preview、tauri、test

## 当前首要工作
**Phase 2.3.2-B.3.3 — Unified Shutdown。**

状态：**IN_PROGRESS**。Draft PR #4 已创建；实现了 ChatPanel 可等待 shutdown、Bridge.close 串行化、Rust 退出确认握手及关闭回归测试。最新分支 HEAD `a00616af281c0cdaa4b10eec6b9f64e8c03abcaf` 的 GitHub Actions run #67（2026-12-19）已全部成功：TypeScript check、automated tests、Windows NSIS installer build、artifact upload 均 PASS。Windows 实机已验证正常发送、生成中退出触发取消、重启恢复已生成的部分回复、正常退出与托盘退出；终态写入失败及 15 秒超时场景尚未做 Windows 故障注入实测。

### B.3.2 已实现
- 新建会话、会话列表（按 updatedAt 倒序，当前会话高亮，显示名称/摘要/时间）、重命名、删除（二次确认）、空状态。
- 删除或重命名的持久化失败后，Bridge 对该会话做精确逆操作（会话行、全部消息、原 updatedAt），不整库覆盖，不损害并发期间成功的其他写入。
- Bridge 的所有写库操作以及 `close()` 经串行队列，避免失败操作被其他写入或关闭时的 flush 顺带落盘。
- 回滚本身失败时 Bridge 进入保护状态：拒绝后续写入，且 close() 不再 flush，磁盘保持原样。
- 删除活动会话前先取消活动请求并确认终态落盘，失败则不删除。
- 删除最后一个会话后进入空状态，不自动创建会话，发送被禁用。

### 审核中发现并已修复的问题
`Bridge.close()` 原先没有与写库操作互斥：删除/重命名 flush 失败时，若此时调用 close，close 的最终 flush 会抢在补偿之前执行，把未回滚的变更落盘（磁盘上会话被删除、名称被改，而返回值报告“已保留/已恢复”）。已让 close 经串行队列，并新增回归测试；去掉该修复后测试会失败（变异验证）。

### 本轮发现并处理的既有缺陷
sql.js 的 `export()` 会重置 `PRAGMA foreign_keys`，数据库首次落盘后 `ON DELETE CASCADE` 不再生效，`ChatHistoryStore.deleteConversation` 会留下孤儿消息。因 store.ts 冻结，已在 Bridge 层显式删除消息。详见 docs/DATABASE_DESIGN.md 与 ADR-0002。

### 对冻结模块的例外（已接受，临时）
Bridge 通过类型转换访问 `store.db` 并执行原始 SQL，以便精确还原 updatedAt。未修改 store.ts、persistence.ts、schema.ts、lib.rs、Provider、Parser、ChatService、sessionSwitch.ts。B.2 中原有的 store 写调用被包进串行队列，逻辑不变。已于 2026-12-19 作为临时架构例外接受（ADR-0002，Accepted）；Store 公开 API 重构推迟到 B.3.3 之后单独评估。

## 阶段记录
| 阶段 | 记录 | 当前处理 |
|---|---|---|
| 2.2.7.1 桌宠交互 | Windows 实机验收通过（历史记录） | 回归时按需验证 |
| 2.2.9 Ollama 连接 | Windows 实机验收通过（历史记录） | 回归时按需验证 |
| 2.2.10 Thinking 控制 | Windows 实机验收通过（历史记录） | 回归时按需验证 |
| 2.3.2-A SQLite 持久化 | 已完成并冻结 | 不得无理由修改 |
| 2.3.2-B.2 自动保存 | 已完成并冻结 | 不得无理由修改 |
| 2.3.2-B.2-H2 历史恢复 | Windows 实机验收通过（历史记录） | 回归时按需验证 |
| 2.3.2-B.3.1 会话切换与隔离 | Windows 实机验收由负责人确认已随 B.3.2 验收结束 | 回归时按需验证 |
| 2.3.2-B.3.2 会话管理 UI | Windows 实机验收由负责人确认完成；PR #2/#3 尚未合并 | 等待最终代码审核与合并授权 |
| 2.3.2-B.3.3 Unified Shutdown | IN_PROGRESS；Draft PR #4 | 完成 CI、代码审核、Windows 实机验收后暂停等待负责人验收 |

“历史记录”来自此前交接，不代表本次重新执行过。

## 自动化验证证据（B.3.2）
- 环境：Linux 沙箱（Ubuntu），Node 与 npm 依赖按 package-lock 安装；**不是 Windows**。
- `npm test`：scripts/run-tests.mjs 运行的 24 个测试文件全部通过；`phase2_3_2b3_2.test.ts` 为 77 条 PASS。使用真实 Bridge、真实磁盘 SQLite 文件、写盘故障注入。
- `npx tsc --noEmit`：通过。
- `npm run build`：通过（有 Vite 的动态导入与分包警告，不影响构建）。
- 变异验证：分别临时移除重命名回滚、移除 close 互斥后，对应测试失败；恢复后通过。
- B.3.2 Windows Tauri 构建：历史 CI run #37 成功；该记录不代表当前 B.3.3 构建。
- B.3.2 Windows 实机验收：项目负责人于 2026-12-19 明确确认已结束；本对话不重新声称执行或复测。
- B.3.2 原生 prompt/confirm 已由 PR #3 的应用内对话框替换；PR #3 尚未合并。

## 当前风险
- PR #2/#3 尚未合并；其变更在 B.3.3 开发分支中集成，仍需最终审核与合并授权。
- 基线 Commit 与 B.3.2 修复（含 close 互斥修复）的对应关系待对照 Git 确认；这些修改需要重新提交。
- B.3.2 实机验收已由负责人确认结束；具体逐项验收结果以负责人实机记录为准。
- 删除确认与重命名输入使用 `window.confirm` / `window.prompt`，在 Tauri 窗口中的行为未验证；不可用时需改为应用内对话框。
- 聊天面板高度由 320px 调为 372px，窗口 400px 高，是否被截断需实机确认。
- Bridge 访问 `store.db` 属于对冻结模块的例外，依赖 ChatHistoryStore 的内部字段名；若 store.ts 重构会失效（运行时有检查并报错，不会静默损坏）。
- B.3.3 最新 CI run #67：PASS（TypeScript check、automated tests、Windows NSIS installer build、artifact upload）。Artifact：`Yura-Pet-Windows-a00616af281c0cdaa4b10eec6b9f64e8c03abcaf`，2,387,509 bytes，SHA-256 `3ebf3604c4a0ed2a30a00dda5e224aad93eb70decd2f6f3ac451b46b3da1fff8`，有效期至 2027-01-02 13:09:34Z。
- B.3.3 未实现自动强制退出超时：等待超时只报告失败并保持应用运行，避免在数据状态未知时退出。
- 默认 Ollama 地址 192.168.250.116 写死在代码、测试与 CSP 中（见 docs/SECURITY.md）。

## 下一步
1. 完成 B.3.3 代码审核，重点检查 shutdown 的异步任务排空、失败重试、Bridge.close 串行化及 Rust request/confirm/cancel 握手。
2. Windows 实机已确认：正常发送、生成中退出后请求停止、重启后已生成的部分回复完整恢复、正常退出与托盘退出。尚未实测：终态持久化失败时拒绝退出，以及 15 秒等待超时后的实机重试；这两项由自动化测试覆盖，不能替代 Windows 故障注入。
3. 由负责人完成 B.3.3 Windows 实机验收；通过后暂停等待明确验收，不自动进入下一阶段。
4. B.3.3 验收通过后，再单独评估 ADR-0003 双窗口与 Store Public API 重构。

## 状态更新规则
每次阶段交付更新阶段状态、基线与交付 Commit、修改文件、测试环境与证据、Windows 实机验收、未解决风险和下一步。状态只能使用 PLANNED、IN_PROGRESS、BLOCKED、CODE_REVIEWED、TESTED、ACCEPTED 等明确标记。不得把代码完成、自动化测试通过、Windows 构建成功和用户实机验收混为一谈。
