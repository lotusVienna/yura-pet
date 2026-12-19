# ADR-0002：Bridge 私有数据库访问的临时架构例外

- 状态：Accepted（临时架构例外）
- 日期：2026-12-19
- 适用阶段：Phase 2.3.2-B.3.2 — Session Management UI
- 涉及模块：ChatHistory Bridge、ChatHistory Store
- 决策类型：临时架构例外

> 决定记录：2026-12-19，项目负责人授权 Claude 在“接受例外”与“解冻 store.ts 重构”之间做决定，决定为**接受本例外，暂不解冻 store.ts**。理由：例外已有故障注入、并发与 close 竞争测试覆盖；解冻并改写已验证的持久化路径风险高于现有耦合；B.3.3 将重做关闭流程，Store 公开 API 的重构宜在其后单独评估。负责人可随时撤销或改变此决定。

> 本文以项目负责人提供的 ADR 文本为基础。与当前源码不一致处已修正，并在文末“与原稿的差异”中列出。

## 1. 背景（Context）
B.3.2 需要支持会话删除、重命名以及操作失败后的数据恢复。

现有 `ChatHistoryStore` 负责 SQLite 持久化，`PersistentChatStore` 管理 flush 串行队列和 close 生命周期。

删除或重命名先修改内存数据库再 flush。flush 失败时内存已变而磁盘未变，后续任一次成功的 flush 都会把失败的操作一并落盘。要对失败操作做精确补偿（含原始 `updated_at`），公开 API 做不到：`renameConversation` 写入当前时间，`addMessage` 会改写会话 `updated_at`。因此 Bridge 需要访问 Store 内部数据库连接执行必要的 SQL。这绕过了 Store 的封装边界，造成 Bridge 与 Store 内部实现的耦合。

另外还发现一个既有缺陷：sql.js 的 `export()` 会重置 `PRAGMA foreign_keys`，首次落盘后 `ON DELETE CASCADE` 失效，`ChatHistoryStore.deleteConversation` 会留下孤儿消息。因此删除时也必须用原始 SQL 显式删除消息。

## 2. 问题（Problem）
直接访问 Store 私有数据库接口存在以下风险：
1. Store 内部实现变化可能导致 Bridge 失效。
2. Bridge 可能绕过 Store 的写入串行化机制。
3. 数据库操作可能与正在进行的 flush 产生竞争。
4. 错误补偿可能破坏会话和消息之间的一致性。
5. Store 的 Close 状态机可能无法感知 Bridge 发起的操作。

因此，该实现不能作为长期架构方案。

第 3、5 项在审核中已被证实是真实问题：`Bridge.close()` 最初没有与写库操作互斥，删除/重命名 flush 失败时，close 的最终 flush 抢在补偿之前执行，把未回滚的变更落盘（磁盘上会话被删除或名称被改，而界面和返回值都报告“已保留/已恢复”）。已修复，见第 3 节第 2 条，并有回归测试。

## 3. 决策（Decision）
暂时接受 Bridge 对 Store 私有数据库接口（`store.db`）的访问，作为 B.3.2 阶段的临时架构例外。该例外仅允许用于 Session Management 相关操作，不得扩展为通用数据库访问方式。

所有涉及数据库修改的操作必须遵守：
1. **串行化**：Bridge 的所有写库操作（含 B.2 原有的消息保存）、失败补偿，以及 `close()`，都经 Bridge 的 `exclusive()` 队列依次执行。补偿完成前不放行其他写入或关闭。
2. **flush 与 close 仍走 Store 的正式路径**：持久化只通过 `PersistentChatStore.flush()` / `close()`，不自行写盘、不绕过 flush 队列和 Close 状态机。原始 SQL 只作用于内存数据库，自身不触发落盘。
3. 操作失败时必须执行明确的补偿，只恢复被操作的会话，不做整库回滚。
4. 补偿失败时必须进入可识别的 inconsistent 状态：`isAvailable()` 为 false，拒绝后续写入，`close()` 不再 flush，磁盘保持原始数据。
5. 数据一致性无法确认时，必须阻止后续危险写入。
6. 原始 SQL 只用于：精确还原会话/消息行（`INSERT OR REPLACE`）、还原重命名前的 `title`/`updated_at`、显式删除会话的消息。

## 4. 适用范围（Scope）
适用于：
- B.3.2 Session Management UI。
- 会话删除及其失败补偿，以及删除时显式清理消息。
- 会话重命名及其失败补偿。
- 会话创建失败的撤销（使用 Store 公开 API，不涉及原始 SQL）。
- 为上述操作提供必要的数据一致性保护，包括 Bridge 写库串行队列与 `close()` 互斥。

不适用于：
- ChatService 生命周期管理。
- 普通消息保存的业务逻辑（B.2 的保存流程、`finishPersist()` / `finishTurn()` 的逻辑不变；仅其底层 store 调用被包进串行队列）。
- 会话历史恢复。
- 通用数据库访问。
- 新功能直接访问 Store 私有数据库。

## 5. 后续改进（Future Improvement）
将事务、恢复和补偿能力迁移到 `ChatHistoryStore` 的正式公开 API：
- 可指定时间的 `renameConversation`。
- `restoreConversation(snapshot)`。
- 不依赖外键的 `deleteConversation`（显式删除消息）。

目标架构：`ChatHistory Bridge → ChatHistory Store Public API → SQLite`。Bridge 不再直接访问私有数据库连接。

这需要解冻 `store.ts`，必须单独评估并经项目负责人批准，不得为了改善封装而破坏已经验证的持久化逻辑。

## 6. 风险与约束（Risks）
主要风险：
- Store 内部实现变化可能影响 Bridge（运行时会检查句柄，缺失时报错，不会静默损坏）。
- 并发写入可能造成数据状态不一致。
- 回滚失败可能留下部分修改。
- 关闭流程可能与正在执行的补偿操作竞争（已发现并修复）。
- `store.ts` 自身的 `deleteConversation` 仍依赖失效的级联，其他调用方直接使用会产生孤儿消息。
- 管理操作等待期间，流式落盘会排队。

风险测试状态（`src/modules/chatHistory/phase2_3_2b3_2.test.ts`，Linux 沙箱，真实 Bridge + 磁盘 SQLite + 写盘故障注入）：

| # | 测试 | 状态 |
|---|---|---|
| 1 | 删除失败后的完整数据恢复 | PASS |
| 2 | 重命名失败后的原始字段恢复（含 updatedAt） | PASS |
| 3 | 删除与消息保存并发 | PASS |
| 4 | 重命名与消息保存并发 | PASS |
| 5 | 多个操作连续排队（重命名、消息、创建、重命名；其中一次 flush 失败） | PASS |
| 6 | 回滚失败后的 inconsistent 状态保护（拒绝写入，close 不 flush，磁盘保持原样） | PASS |
| 7 | Store Close 与 Bridge 操作并发（失败的删除/重命名与 close 并发；成功的删除与 close 并发） | PASS |
| 8 | Windows SQLite 实际持久化验证 | NOT TESTED |

另：失败后重试同一操作（重命名与删除各一次失败后重试成功，磁盘无残留、无孤儿消息）：PASS。

## 7. 批准状态（Approval）
已于 2026-12-19 按上述决定标记为 Accepted，并保留“临时架构例外”属性。该决策**不代表** B.3.2 已通过独立代码审核或 Windows 实机验收。

后续改进的启动条件：B.3.3 完成并验收之后，单独立项评估第 5 节的 Store 公开 API 重构；届时需要负责人明确批准解冻 `store.ts`。在此之前，任何新增的 Bridge 直接数据库访问都必须先修订本 ADR。

## B.3.3 重新评估记录（2026-12-19）

开始 Unified Shutdown 后，重新确认 Bridge 的关闭必须与所有写入及失败补偿共享同一 `exclusive()` 队列。B.3.3 分支已将 `close()` 放入该队列，并保留 inconsistent 状态下不 flush 的约束；同时整合删除写盘失败期间并发 close 的真实磁盘 SQLite 回归测试。

该变更当前位于 Draft PR #4。GitHub Actions run #67 已通过；代码审核仍在进行。负责人于 2026-12-19 报告 Windows 正常退出/托盘退出、生成中取消及重启恢复已生成部分回复通过；Windows 故障注入（终态写入失败、15 秒超时/重试）尚未实测。此记录不代表 ADR 风险已最终关闭。Store Public API 重构仍不在 B.3.3 范围内，`store.ts` 继续冻结。

## 8. 重新评估条件（Review Conditions）
- ChatHistoryStore 内部数据库接口发生变化。
- Bridge 新增其他直接数据库访问。
- 出现新的数据一致性问题。
- 开始实施 Unified Shutdown（B.3.3 必须重新评估 `Bridge.close()` 与新关闭流程的关系）。
- Store Public API 已具备所需的事务及补偿能力。

## 与原稿的差异（供负责人确认）
1. 原稿要求“写入操作必须经过 Store 的串行化机制”。实际串行化由 Bridge 的 `exclusive()` 提供，Store 的 flush 队列只保证 flush 本身的串行，不能覆盖“内存修改 → flush → 补偿”这一整段。已按实际实现改写，并说明 flush/close 仍走 Store 的正式路径。
2. 原稿未提及外键级联失效，以及删除时的显式消息清理。已补入背景、决策第 6 条与适用范围。
3. 原稿“不适用于普通消息保存”，但实现把 B.2 的 store 写调用包进了串行队列。已在适用范围中说明：业务逻辑不变，仅底层调用被串行化。
4. 原稿未列创建失败的撤销与 `Bridge.close()` 互斥。已补入。
5. 原稿的第 6 节测试清单只有项目，没有状态。已按实际执行情况标注 PASS / NOT TESTED。
6. 第 2 节补充了审核中证实的 close 竞争问题及修复。
