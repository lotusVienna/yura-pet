# 安全与隐私规范

## 禁止提交
- API keys、访问 Token、密码、私钥和签名密钥。
- 用户聊天数据库及其备份。
- 用户个人文件及包含敏感内容的日志。
- 本机绝对路径、个人账号配置（除非明确为通用示例）。
- 未经许可的模型服务凭据。

## AI 服务连接
模型服务地址和凭据由用户配置，不写死真实秘密。日志不得输出 Authorization header、API key 或敏感请求全文。Embedding 与普通聊天能力保持明确边界。Provider 错误提供必要诊断信息前先脱敏。

### 已知的硬编码默认值
默认 Ollama 地址 `http://192.168.250.116:11434` 写在 `ollamaProvider.ts`、`ollamaConfig.ts` 的默认值、部分测试以及 `tauri.conf.json` 的 CSP `connect-src` 中。这是内网地址而不是凭据，但属于个人环境配置，换网络或换机器会失效，也不应作为开源或发布版本的默认值。后续应改为用户配置，并同步调整 CSP；在此之前不要把它当作通用示例。

## SQLite 与用户数据
聊天历史属于用户数据，不上传外部服务、不提交仓库。诊断优先使用脱敏日志和测试数据库。备份、迁移、恢复和删除操作必须清晰告知用户。

## GitHub 与 CI
GitHub Actions Secret 通过受控 Secret 配置使用。不得将签名私钥或发布 Token 写入 workflow 明文。构建 Artifact 与正式 Release 明确区分。
当前 BUILD-WINDOWS.md 记录：工作流上传 Actions Artifact，不自动创建 Release；updater 尚未配置签名公钥和更新端点。状态变化时更新文档。

## 安全问题处理
发现凭据或用户数据可能泄露时，停止传播敏感内容，说明影响范围，建议撤销/轮换凭据，不在 Issue/Commit/日志中复制秘密。是否清理 Git 历史需评估并经用户批准，不擅自重写公共历史。
