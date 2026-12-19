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
删除失败：
- [ ] 注入持久化失败。
- [ ] 会话仍存在，消息仍存在。
- [ ] 当前 conversationId 不变。
- [ ] UI 与 AI context 不产生虚假删除。
- [ ] 后续正常 flush 不提交此前失败的删除。
- [ ] 并发成功消息保留。

重命名失败：
- [ ] 注入持久化失败。
- [ ] 内存名称与 updatedAt 恢复到正确状态。
- [ ] SQLite 保留原始名称和时间。
- [ ] 后续正常 flush 不提交此前失败的重命名。
- [ ] 并发成功消息保留。

并发与恢复：
- [ ] 删除/重命名与消息保存交错。
- [ ] 多个 flush 连续排队。
- [ ] 失败后重试。
- [ ] 重新读取 SQLite，核对 UI/Store/磁盘一致性。
- [ ] 完全退出并重启后再次核对。

## B.3.1 会话切换回归
- [ ] A/B 两会话切换，内容不串线。
- [ ] A 生成中切换 B，A 迟到响应不污染 B。
- [ ] 快速切换多次，最终状态符合最后一次有效选择。
- [ ] 完全退出后恢复上次会话。
- [ ] 在 B 发送消息，只写入 B。

## 证据标准
截图、日志、测试输出和 Commit 链接应对应具体测试。未实际执行的项目必须标记 NOT TESTED。
