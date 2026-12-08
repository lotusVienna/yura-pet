# Yura Pet v3 Phase 2.2.9

设置面板 UI 与远程 Ollama 诊断。

## 本阶段修改

- 设置面板限制在窗口可视区域内，内容内部垂直滚动
- Ollama 与桌宠设置分组；CSP 提示紧凑
- 诊断信息增加：location.origin、protocol、Base URL、请求路径、耗时、错误名称与完整信息
- 连接测试区分：CSP 拒绝、网络错误、超时、HTTP 非 2xx、JSON 解析失败
- 不放宽 CSP，不修改 AI 核心请求生命周期

## CORS 建议

请在设置面板查看 `location.origin`，然后在 Ubuntu Ollama 配置：

```
OLLAMA_ORIGINS=<上方显示的 origin>
```

不要使用 `*`。

## 未进行真实远程连接测试

当前 Linux 环境无法访问用户局域网。
