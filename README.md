# CrabKit

轻量跨平台原生桌面应用 SDK：Rust + wgpu 自绘渲染引擎与 QuickJS Vue 3 运行时工具链（零 Chromium/WebView 依赖）。npm 包名为 `@crabworks-labs/crabkit`，命令入口为 `crabkit`。

## 构建与验证

```sh
npm run build
npm test
node cli/crabkit.cjs init <应用目录> --template blank|desktop-shell
```

通过构建与测试的 SDK 导出到 `.artifacts/crabkit/`，包含 `starter/native/crabkit-native.exe` 和 `starter/native/crabkit-stylec.exe`。
