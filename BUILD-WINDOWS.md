# Windows 自动打包

本项目包含 GitHub Actions 工作流：`.github/workflows/build-windows.yml`。

## 触发方式

- 推送任意分支后自动构建 Windows x64 NSIS 安装包。
- 也可以在 GitHub 仓库的 **Actions** 页面手动运行 `Build Yura Pet for Windows`。

## 下载安装包

1. 打开 GitHub 仓库的 **Actions** 页面。
2. 进入最新一次成功的 `Build Yura Pet for Windows` 运行记录。
3. 在页面底部 **Artifacts** 区域下载 `Yura-Pet-Windows-...`。
4. 解压 Artifact，运行其中的 `.exe` 安装程序。

## 注意

- 本工作流在 GitHub 托管的 Windows Runner 上构建，不需要在本地安装 Node.js 或 Rust。
- 当前生成的是 Windows x64 NSIS `.exe` 安装包。
- 这是未配置代码签名的个人测试构建。Windows 可能显示 SmartScreen 或未知发布者警告；只安装自己仓库构建出的文件。
- 当前工作流上传 Actions Artifact，不会自动创建 GitHub Release。
- Tauri updater 当前没有配置签名公钥和更新端点；本工作流只负责生成可手动下载安装的安装包，不启用应用内自动更新。
