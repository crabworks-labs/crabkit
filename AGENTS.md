# AGENTS.md — CrabKit 原生桌面 SDK 宿主仓库规范

本仓库（`crabkit`）是跨平台原生桌面应用 **SDK 宿主**：跨平台原生窗口宿主、Vue 3 渲染运行时、CSS 编译器、资产清单与 exe 资源烘焙、系统级音频原语、脚手架工程与统一 CLI。它必须能在完全不存在下游业务应用仓库的情况下独立构建、测试与导出。

## 1. 边界（两条死标准）

- **零业务引用**：本仓库的任何源码、测试、配置、文档都不得引用业务应用专属的包名（应用装配层、业务域 crate、专项校验 CLI、旧宿主与旧工具壳）、业务配置文件名、业务作者样式表旧名、业务资产校验脚本名或 `backend/` 目录；具体禁词表只保存在守卫测试里，不在本文件复述。业务应用的配置与资产由业务仓库自己声明。
- **独立可构建**：`npm run build` 只依赖本仓库的 `Cargo.toml` / `Cargo.lock` / `.cargo/` / `package.json` / `node_modules`，产物为 `.artifacts/crabpad-sdk`（含 `starter/native/crabpad-native.exe` 与 `starter/native/crabpad-stylec.exe`）。

## 2. 硬性红线

1. 不做 `git commit` / `git push`，除非用户当次明确指示。
2. 新增任何外部 Cargo/npm 依赖或平台 feature 必须先经用户确认；严禁引入 `wry` / `webview` 类封装库。
3. 窗口生命周期、`winit` 事件循环、通用输入/焦点/表单/滑块/滚动/浮层、GPU 场景合成与组件预览只在此仓库实现。
4. 前端编译（单一入口 `app.cjs` + `author.tbl`）、CSS 审计、`assets.manifest.json` 封印、许可证清单生成、通用验收门禁执行器与安装器生成只在此仓库的 `cli/` + `project/` 中实现；业务仓库只通过 `crabpad.config.cjs` 声明配置。
5. 构建产物只落所选 `<target>`；测试临时文件统一落 `<target>/tmp/`；随包资产缺件必须可读地 fatal 点名，严禁静默跳过。
6. 禁止保留死代码、已退役过渡入口或空转发壳；移动/删除文件必须同批用 `rg` 扫清旧路径。
7. 系统可用物理内存低于 `4096 MiB` 时立即熔断；正式构建总限时 10 分钟（`MAX_RUN_MS=600000`）。
8. 全工作区继承 `[workspace.lints.rust] warnings = "deny"` 与 `[profile.release] debug = 0 / strip = "debuginfo"`；高熵权重免压（`Compression=lzma2/fast`、`SolidCompression=no`、ASR 资产 `nocompression`）。

## 3. 目录速览

| 路径 | 职责 |
| :--- | :--- |
| `Cargo.toml` / `Cargo.lock` / `.cargo/` | 独立工作区（`crates/*`）、依赖锁、rsproxy 配置 |
| `crates/crabpad-runtime/` | `winit` + `wgpu` + `cosmic-text` + Taffy + `rquickjs` 宿主运行时，产物 `crabpad-native.exe` |
| `crates/crabpad-stylec/` | 零依赖 CSS 编译器（`--parse-json` / `--compile-ui`），产物 `crabpad-stylec.exe` |
| `crates/crabpad-assets/` | 资产清单、SHA-256、exe 资源烘焙与许可证工具 |
| `crates/crabpad-audio/` | 纯系统级 PCM 音频采集/播放原语（Windows WASAPI；不含会议/ASR 业务） |
| `cli/` | `crabpad-sdk` CLI：`init` / `build-sdk` / `build-all` / `package-sdk` |
| `project/` | 脚手架与业务应用构建器：`project-config`、`app-config`、`app-build`、`app-verify`、`app-package`、`app-installer`、`app-publish`、`scaffold-project` |
| `build/` | 构建基础设施：路径解析、进程预算、清理、并发策略、流水线执行器 |
| `check/` `testing/` | 测试范围、测试运行器、回执校验与资源锁 |
| `vue-native/` | 原生 Vue 3 渲染运行时与组件适配层（`components.tbl`） |
| `templates/vue/` | 脚手架模板工程 |
| `export/` | SDK 能力清单与导出成品（`starter/`） |
| `licenses/` `tools/` `reference/` `docs/` | 许可证材料、`vue-nativec` 工具、跨引擎对照、设计文档 |

## 4. 命令

```sh
npm run build          # 全量：清理 → 编译 4 个 SDK crate → Rust/Node 测试 → 导出 .artifacts/crabpad-sdk
npm run build -- --force   # 同上，强制重编
npm test               # SDK Node 测试（check/test.cjs）
npm run clean:cache    # 清理 SDK 构建缓存
node cli/crabpad-sdk.cjs init <dir> --template blank|desktop-shell
```

业务应用仓库通过 `node ../crabkit/cli/crabpad-sdk.cjs release` 驱动自己的 Cargo 编译、门禁、目录包、Inno Setup 与 `SHA256SUMS.txt`。
