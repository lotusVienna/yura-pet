# Yura Pet v3 Phase 2.2.8.5

配置保存原子性修复。

## 本阶段修复

- 保存与恢复默认均先调用 `saveOllamaConfig()`
- 仅保存成功后才修改正式 Provider
- 保存失败不改变 Provider，不覆盖已有配置，并显示错误

## 未修改

ChatService、OllamaProvider 请求逻辑、NDJSON、停止生成、Agent、CSP、桌宠交互。
