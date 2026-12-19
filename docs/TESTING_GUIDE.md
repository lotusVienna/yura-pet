# 测试与验收指南

## 测试层级
| 层级 | 命令/方式 | 能证明什么 |
|---|---|---|
| TypeScript | npx tsc --noEmit | 类型检查 |
| 自动化测试 | npm test | scripts/run-tests.mjs 实际执行的测试 |
| Vite build | npm run build | TypeScript + Vite 生产构建 |
| Tauri build | Windows 环境运行 Tauri CLI | 桌面原生构建 |
| Windows 实机 | 用户真实 Windows 环境操作 | 安装、生命周期、托盘、数据库等真实行为 |
| SQLite 验证 | 对测试数据库执行检查 | 数据结构和持久化完整性 |

当前 package.json 中 npm test 调用 node scripts/run-tests.mjs；npm run build 调用 tsc && vite build。运行前检查 package.json 和 workflow 是否变化。

## 报告规则
每项结果注明 PASS / FAIL / NOT TESTED / BLOCKED、执行命令、操作系统、测试范围、关键输出、是否 Mock、是否使用真实磁盘 SQLite、是否用户实机验收。npm test 通过不能证明 Tauri 构建或 Windows 实机验收通过。

## B.3.2 删除/重命名验收
标记说明：PASS = 自动化测试已覆盖（环境：Linux 沙箱，真实 Bridge + 磁盘 SQLite + 写盘故障注入，测试文件 src/modules/chatHistory/phase2_3_2b3_2.test.ts）；NOT TESTED = 尚未执行。自动化 PASS 不等于 Windows 实机验收通过。

删除失败：
- [x] PASS 注入持久化失败。
- [x] PASS 会话仍存在，消息仍存在（逐字段比对，含 updatedAt）。
- [x] PASS 当前 conversationId 不变。
- [x] PASS UI 与 AI context 不产生虚假删除（真实 ChatPanel）。
- [x] PASS 后续正常 flush 不提交此前失败的删除（重新打开磁盘数据库核对）。
- [x] PASS 并发成功消息保留。

重命名失败：
- [x] PASS 注入持久化失败。
- [x] PASS 内存名称与 updatedAt 恢复。
- [x] PASS SQLite 保留原始名称和时间。
- [x] PASS 后续正常 flush 不提交此前失败的重命名。
- [x] PASS 并发成功消息保留。

并发与恢复：
- [x] PASS 删除与消息保存交错。
- [x] PASS 重命名与消息保存交错。
- [x] PASS 多个操作连续排队（重命名、消息保存、创建、重命名四个并发，其中一次 flush 失败）。
- [x] PASS 失败后重试同一操作（重命名、删除各一次）。
- [x] PASS 重新读取 SQLite，核对 Store/磁盘一致性（测试内重新打开数据库）。
- [ ] NOT TESTED 在真实应用中完全退出并重启后再次核对（测试内用重新打开数据库模拟，非真实应用重启）。

其他自动化已覆盖：回滚失败后的 inconsistent 保护；失败的删除/重命名与 close 并发、成功的删除与 close 并发；创建失败撤销；删除成功后无孤儿消息；有 pending turn 时拒绝删除；重命名校验（空、超长、不存在）；新建/排序/摘要/重命名/删除/空状态/重启恢复；删除生成中的活动会话；销毁后操作不更新 DOM。

Windows 实机补充项（全部 NOT TESTED）：
- [ ] window.confirm 删除确认能弹出并可操作。
- [ ] window.prompt 重命名输入能弹出并可操作。
- [ ] 372px 高的聊天面板在 400px 窗口内无截断，会话列表可滚动。
- [ ] 删除当前会话后切到最近会话；删除最后一个会话进入空状态且发送被禁用。
- [ ] 新建会话后聊天窗口与上下文为空。

## B.3.1 会话切换回归
- [ ] A/B 两会话切换，内容不串线。
- [ ] A 生成中切换 B，A 迟到响应不污染 B。
- [ ] 快速切换多次，最终状态符合最后一次有效选择。
- [ ] 完全退出后恢复上次会话。
- [ ] 在 B 发送消息，只写入 B。

## 证据标准
截图、日志、测试输出和 Commit 链接应对应具体测试。未实际执行的项目必须标记 NOT TESTED。
