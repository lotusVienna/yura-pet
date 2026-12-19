# Yura Pet v3

Yura Pet 是基于 Tauri 2、Rust、TypeScript、Vite 和 SQLite 的桌面宠物与 AI 助手项目。

## 项目文档
- [当前状态](docs/PROJECT_STATUS.md)
- [架构](docs/ARCHITECTURE.md)
- [开发路线图](docs/DEVELOPMENT_ROADMAP.md)
- [开发规范](docs/DEVELOPMENT_RULES.md)
- [数据库设计与数据安全](docs/DATABASE_DESIGN.md)
- [测试与验收](docs/TESTING_GUIDE.md)
- [安全与隐私](docs/SECURITY.md)
- [变更记录](CHANGELOG.md)
- [架构决策记录](docs/decisions/README.md)
- [Windows 构建](BUILD-WINDOWS.md)

## 快速开始
以 package.json 和 BUILD-WINDOWS.md 为准。当前 npm scripts 包含 dev、build、preview、tauri、test。

常用命令：
```bash
npm install
npm run dev
npm test
npm run build
```

## 文档维护原则
每个阶段结束时更新 PROJECT_STATUS.md、DEVELOPMENT_ROADMAP.md 和 CHANGELOG.md；架构决策写入 ADR。测试结果必须注明环境和证据。新对话或更换开发者时，先阅读项目状态，再检查 Git 当前源码。

> 阶段状态以代码、可复现测试及 Windows 实机验收为准；历史报告不自动等同于当前代码已通过审核。
