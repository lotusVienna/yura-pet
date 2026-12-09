# Yura Pet v3 Phase 2.2.10

Qwen3 默认关闭显式 Thinking 模式。

## 本阶段修改

- Qwen3 聊天模型（`qwen3` / `qwen3:tag`）请求增加 `think: false`
- `llama3.2`、`gemma3` 不传 `think`
- `listModels()` 保留 `/api/tags` 完整列表（含 embedding）
- 选择或发送 embedding 模型时明确提示，Provider 层拒绝且不发请求
- 仅关闭 API 显式 thinking 字段，不表示模型内部完全不推理

## 未修改

ChatService、NDJSON、取消/隔离生命周期、OpenAI Provider、桌宠 UI。
