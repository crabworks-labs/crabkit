# crabpad-runtime

共享 Rust/winit/wgpu + QuickJS 组件运行时。默认构建不启用产品编辑器、会议、插件或 Chrome/WebView；Vue 组件经 native 适配层生成操作流，CSS 经 crabpad-stylec 编成规则表。

## 源码边界

本 crate 的 `src/vline/`、`src/render/`、`src/input/`、`src/scheduler.rs`、`src/compose.rs` 等是通用权威实现；清单与 SHA-256 通过同级 crabpad-assets 依赖/re-export 复用，不复制算法。`scheduler` 提供帧调度、光标闪烁与定时器原语；`compose` 提供绘制索引合并、帧缓存指纹、通用组件帧收敛与冻结时钟驱动；`input/geometry.rs` 提供宿主与产品层共用的表单文本几何。产品适配位于独立业务应用仓库，由业务侧注入编辑内核/插件；通用 runtime 不依赖任何产品业务。

作者样式与规则表不在 SDK runtime：产品专用规则表由业务应用仓库编译期嵌入；SDK runtime 只保留通用样式能力与 `native-naive.tbl`。不存在 `product-compat` feature，独立作者项目通过 package manifest 加载外置作者样式。
Cargo targets、显式模块、内嵌资源与 Rust probes 都属于本 crate；没有 `#[path]` 指向产品源码。examples 的作者 bundle/夹具通过明确参数提供；依赖真实 UI bundle 的几何测试留在业务应用仓库，缺件仍失败。

## 验证

在仓库根：

```text
cargo test --offline --locked --release --workspace --all-targets -- --test-threads=2
node --test tests/runtime/runtime-source-package.test.cjs
```

后者仅复制 assets/runtime/stylec 三个源码包与锁文件到全新工作区，先编译全部 targets，再执行 lib/bin/integration/examples；不复制产品、UI 或 tools。测试字体 Noto Sans SC 两份/OFL 在独立 workspace 之外，校验字节后用 CRABPAD_TEST_FONT_DIR 明示传入。四个父工作区 release 二进制前后身份必须相同，不能拿子包构建覆盖产品。

本批一次完整脱仓轮次为 844 passed、89 条 Cargo 终态；这是该轮结果，不是后续改动的永久绿色基准。Windows 复合 Unicode 测试仍使用系统字体，不等于干净机器认证。

## 观测与交付边界

正常程序不启用观测截止；CRABPAD_MEASURE=1 才记录真实首帧、帧数、事件/deadline 唤醒。私有父管道读节点/内存/截止，读取不推进作者任务、不请求重绘。终态总数与空闲差量分开；小数截止向上取整。CRABPAD_DIAG_IDLE 仍是测量诊断，不是性能预算认证。

能力与预算见 `docs/scaffold/COMPATIBILITY.md` 当前矩阵。publish=false；独立源码编译、GPU 单测和来源哈希不能代替全部 CSS/输入、真实桌面、其他平台、性能、许可或 clean-machine 验收。Windows 是已验证平台，不由 cfg 分支宣称 macOS/Linux 可分发。
