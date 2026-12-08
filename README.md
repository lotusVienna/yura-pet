# Yura Pet v3 Phase 2.2.7.1

基于 Claude Phase 2.2.7 的独立复核与稳定性修复。

## 本阶段修复

- 测试脚本改用 `os.tmpdir()`，Windows/Linux/macOS 均可正确创建临时目录
- 菜单定位注释明确 CSS 逻辑像素，避免与 PhysicalPosition 混用
- 保留 Claude 的粉色透明、拖动阈值、智能菜单、托盘退出兜底

## AI 核心

未修改 Phase 2.2.6 已验收的 ChatService / OllamaProvider / NDJSON / state / agent。

## 尚未实现

- OpenAI 兼容 API
- 完整设置中心
- Windows Credential Manager
