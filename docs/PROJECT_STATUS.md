# Yura Pet — 项目当前状态

> 本文件是交接入口，不是源码事实的替代品。每次开始工作都必须对照目标分支最新 Commit 复核。

文档基线：本次更新对应的源码是 B.3.2 实现版本（含删除/重命名回滚修复）。此前记录的 main 分支 Commit 66be85c5746e31ac82d56fe73bcfb70541e0bb93（2026-12-17）是否已包含这些修改，**待对照 Git 确认**；未确认前不要把该 Commit 当作 B.3.2 修复的交付 Commit。

## 仓库信息
- 仓库：lotusVienna/yura-pet
- 默认分支：main
- 文档准备分支：docs/project-foundation
- 技术栈：Tauri 2、Rust、TypeScript、Vite、SQLite
- npm scripts：dev、build、preview、tauri、test

## 当前首要工作
**Phase 2.3.2-B.3.2 独立代码审核，然后 Windows 构建与实机验收。**

状态：**TESTED（仅自动化）**。代码已实现，自动化测试通过；尚未经过独立代码审核，Windows Tauri 构建与实机验收均未执行。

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
| 2.3.2-B.3.1 会话切换与隔离 | 代码审核曾通过；多会话实机验收未完成 | 与 B.3.2 一并验收 |
| 2.3.2-B.3.2 会话管理 UI | TESTED（自动化）；独立代码审核、Windows 构建、实机验收未完成 | 当前工作 |
| 2.3.2-B.3.3 Unified Shutdown | 尚未开始 | B.3.2 验收通过后再启动 |

“历史记录”来自此前交接，不代表本次重新执行过。

## 自动化验证证据（B.3.2）
- 环境：Linux 沙箱（Ubuntu），Node 与 npm 依赖按 package-lock 安装；**不是 Windows**。
- `npm test`：scripts/run-tests.mjs 运行的 24 个测试文件全部通过；`phase2_3_2b3_2.test.ts` 为 77 条 PASS。使用真实 Bridge、真实磁盘 SQLite 文件、写盘故障注入。
- `npx tsc --noEmit`：通过。
- `npm run build`：通过（有 Vite 的动态导入与分包警告，不影响构建）。
- 变异验证：分别临时移除重命名回滚、移除 close 互斥后，对应测试失败；恢复后通过。
- **未执行**：Windows Tauri 构建、Windows 实机验收、真实应用内的 prompt/confirm 弹窗验证。

## 当前风险
- 尚无独立代码审核结论。
- 基线 Commit 与 B.3.2 修复（含 close 互斥修复）的对应关系待对照 Git 确认；这些修改需要重新提交。
- B.3.1 与 B.3.2 的多会话 Windows 实机验收均未完成。
- 删除确认与重命名输入使用 `window.confirm` / `window.prompt`，在 Tauri 窗口中的行为未验证；不可用时需改为应用内对话框。
- 聊天面板高度由 320px 调为 372px，窗口 400px 高，是否被截断需实机确认。
- Bridge 访问 `store.db` 属于对冻结模块的例外，依赖 ChatHistoryStore 的内部字段名；若 store.ts 重构会失效（运行时有检查并报错，不会静默损坏）。
- B.3.3 关闭流程尚未开始。
- 默认 Ollama 地址 192.168.250.116 写死在代码、测试与 CSP 中（见 docs/SECURITY.md）。

## 下一步
1. 独立审核 B.3.2 源码，重点：Bridge 串行队列与回滚、chat.ts 会话操作并发、冻结文件是否未被改动。
2. ADR-0002 已接受为临时例外；独立审核时需确认该例外的实现符合 ADR 第 3 节的约束。
3. 在 Windows 构建安装包，完成 docs/TESTING_GUIDE.md 中的 B.3.1 / B.3.2 实机清单。
4. 实机通过后将 B.3.2 标记为 ACCEPTED，再启动 B.3.3。

## 状态更新规则
每次阶段交付更新阶段状态、基线与交付 Commit、修改文件、测试环境与证据、Windows 实机验收、未解决风险和下一步。状态只能使用 PLANNED、IN_PROGRESS、BLOCKED、CODE_REVIEWED、TESTED、ACCEPTED 等明确标记。不得把代码完成、自动化测试通过、Windows 构建成功和用户实机验收混为一谈。
