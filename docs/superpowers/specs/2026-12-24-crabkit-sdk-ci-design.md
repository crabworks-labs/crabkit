# CrabKit SDK GitHub Actions CI 设计

## 状态

用户已批准先实施 CrabKit-only 阶段。下游业务应用的集成 workflow 不属于本阶段。

## 目标

在 GitHub-hosted Windows runner 上验证当前 CrabKit SDK 改动，避免本地可用内存短缺阻断测试，同时保持 SDK 自身的资源保护规则不变。

## 范围与触发

- 新增 `crabkit/.github/workflows/sdk-ci.yml`。
- 新增 `.github/scripts/verify-vulkan-adapter.py`：CI 专用的只读 Vulkan 物理设备探针，不进入 SDK 产物或业务代码。
- 支持 `push`、`pull_request` 与 `workflow_dispatch`，覆盖长期开发和手动重跑。
- 首阶段的全部 CrabKit 当前改动与 workflow 只提交/推送到已创建的临时分支 `ci/phase-a-sdk-ci-20261224`；不得推送到 `main`。
- 不 checkout 下游业务应用仓库，不运行应用 verify 或 Release，也不配置跨仓 token。

## 工作流

1. 使用 `windows-latest`，设置 Node.js `22.23.1` 与 Rust `1.96.0`，作业超时 60 分钟（包含冷缓存依赖预取、完整 SDK build 与独立 Node 套件；最近一次 build 约 21 分钟，standalone 套件仍需完整跑完 784 项）。
2. `npm ci` 安装锁文件定义的 npm 依赖，再以 `cargo fetch --locked --target x86_64-pc-windows-msvc` 预取本作业 Windows 目标所需的锁文件依赖。仅在该 CI 作业中用 `CARGO_SOURCE_RSPROXY_SPARSE_REGISTRY=sparse+https://index.crates.io/` 将既有源替换指向 GitHub runner 可访问的官方稀疏索引；不改仓库的 `.cargo/config.toml` 或锁文件。
3. 运行 `npm run build`，从已通过 Rust workspace tests 产出的 `target/release/deps/starter_hmr-*.exe` 选择最新文件供后续独立 Node 测试复用，再运行 `npm test`；任何一步失败都使 job 失败。SDK 构建保持 `--offline --locked`，源覆盖必须同时作用于预取和构建，让预取的缓存命中同一源；不修改依赖或门禁。复用该已验证的测试可执行文件，避免 standalone `npm test` 再次冷编译同一 HMR 测试目标。
4. 通过 `CRABKIT_CARGO_JOBS=4`、`CRABKIT_RUST_TEST_THREADS=4` 使用公开仓库标准 Windows runner 的 4 vCPU 配额；不改并发守卫或门槛。`CRABKIT_NODE_TEST_WORKERS=1` 让 SDK build 内置 Node 套件串行执行。独立 `npm test` 使用不同的入口 `check/test.cjs`，其 runner 读取 `CRABKIT_TEST_WORKERS`、`CARGO_BUILD_JOBS`、`RUST_TEST_THREADS`，所以 workflow 的该步骤显式设置为 `1/4/4`。这使嵌套 Cargo 测试串行并让每次 Cargo build 使用 4 jobs，避免共享 target 争用；未改变任何断言或超时配置。
5. 继续使用 `build/process-budget.cjs` 与 SDK build policy 现有 `4096 MiB` 最低空闲内存门槛；若 runner 期间低于门槛，按原行为失败，不跳过 Rust/Node 测试或降低阈值。
6. Windows runner 没有可用 GPU 适配器时，在 CI 作业内发现 runner 预装的 Chrome/Edge SwiftShader Vulkan ICD，校验其 DLL 与 `vulkan-1.dll`；把该 loader 安装到临时 runner 的 `C:\Windows\System32\vulkan-1.dll`，仅为后续步骤设置 `VK_DRIVER_FILES`、`VK_ICD_FILENAMES` 与 `PATH`。随后在 `npm ci` 与编译前运行 `.github/scripts/verify-vulkan-adapter.py`，实际创建 Vulkan instance 并枚举物理设备；探针找不到 SwiftShader 时立即失败。这只调整 CI 环境，不改 SDK 的渲染后端选择或门禁。

## 测试同源性修正

- `crates/crabkit-runtime/src/vline/paint.rs` 的 `layout_measure_and_paint_use_same_font_family` 原先分别创建两个 `FontSystem`；按其自身契约，布局与绘制必须共享同一字体系统，因此改为用 `VLayout::build_with_font(..., Some(&mut font))` 与 `paint(..., &mut font)`。
- 共享字体系统后，GitHub runner 的字体宽度 `190.42969` 被 Taffy 的 `rects` 几何取整为 `190`，原断言把取整后的几何宽度与未取整文本宽度比较而误报。`VLayout` 新增 `#[cfg(test)]` 的只读访问器 `unrounded_width`，测试改为比较最终布局 `layout_sizes` 的未取整宽与同族文本宽；仍使用严格的 `>=`，不放宽容差，也不改变渲染结果。该访问器不进入 release SDK 产物，避免触发 `-D warnings` 的 dead_code。

## 软件光栅化精度与防串色断言

- 在 SwiftShader Vulkan 下，唯一剩余失败是 `crates/crabkit-runtime/tests/gpu/affine_contract.rs` 的旋转字形独立双线性 oracle 测试：128 个像素中有 16 个抗锯齿边缘像素的预乘 RGBA 四通道各自产生 `±2/255` 的等通道舍入差，`max_delta=2`。
- 本地用同一编译产物对照：SwiftShader 可复现 64 个通道偏差；切回 Intel 硬件适配器后同一测试通过且最大误差在 `±1/255` 内。例：同一像素 oracle 为 `135.18704`，SwiftShader 实际为 `137`，硬件实际为 `135`；采样邻点为 `[216,0,216,0]`，无洋红邻字形串入。因此这是软件光栅化的亚像素插值精度差异，不是图集串色或硬件渲染逻辑错误。
- 该测试把数值容差从 `>1/255` 调整为 `>2/255`，同时新增逐像素断言：白色 `H` 的预乘 RGBA 四通道必须完全相等。若洋红邻字形 `WWWW` 串色，通道会不相等且误差远大于 `2/255`，仍会被严格拦截。未修改渲染器逻辑，未跳过测试，也未改变 SDK 离线/内存门禁。

## CI 环境兼容性修正

- `tests/build/shared-domain-graph.test.cjs` 的 `cargo metadata --offline --locked --format-version 1` 增加 `--filter-platform x86_64-pc-windows-msvc`。CI 只预取 Windows 目标依赖，旧调用却要求解析整个锁文件的全部平台包，因而尝试离线下载 Linux-only 的 `ab_glyph` 并失败；过滤后仍完整遍历 Windows 目标下 `crabkit-assets` 与 `crabkit-audio` 的全部依赖边并保留宿主/渲染依赖拒绝断言。本地以仅含 Windows 目标依赖的隔离 `CARGO_HOME` 验证 3 项测试通过。
- `tests/runtime/runtime-source-package.test.cjs` 的 `runningBinaries(stderr)` 用 Node 内置 `stripVTControlCharacters` 去除 ANSI 控制序列后再解析 cargo 的 `Running ... (exe)` 行。Rust 工具链 action 在 GitHub runner 设置 `CARGO_TERM_COLOR=always`，带颜色的 stderr 会让旧正则匹配 0 行，误报 `summaries=28 running=0`。新增合成 ANSI 输出回归测试，保留全部枚举、覆盖率与子进程执行断言，不跳过测试。
- 四 worker 的 Node 套件虽然把该阶段从约 16 分钟缩短到约 14 分钟，却让 `tests/runtime/fragment-layout.test.cjs` 启动的嵌套 Cargo 编译在共享 target 争用下超过其既有 180 秒超时（`spawnSync cargo ETIMEDOUT`）。测试运行器的原策略会把四 worker 的嵌套 Cargo 并发收缩到每 worker 1 个；将 CI 的 Node worker 调回 1 后，嵌套 Cargo 恢复 4 并发且该测试在此前的单 worker 运行中已通过。保留 Cargo 编译与 Rust 测试的 4 并发、原 180 秒超时和全部断言，仅调整 CI 调度。
- standalone `npm test` 仍会执行 `tests/scaffold/starter-dev.test.cjs`。SDK build 已经构建并验证 `starter-hmr`，但独立入口没有继承 build 内部的 `CRABKIT_WORKSPACE_HMR_EXE` 时会再次调用 Cargo 冷编译该测试目标；此前 30 分钟 job 在 standalone 阶段只完成 384/784 项后被取消。workflow 在 build 成功后从 `target/release/deps` 选取最新且非空的 `starter_hmr-*.exe`，通过 `GITHUB_ENV` 设置 `CRABKIT_WORKSPACE_HMR_EXE`；新 run `51625670592` 的复用步骤已成功，standalone 测试在 7 分 28 秒完成到第 271 项后仍受 30 分钟作业截止影响，因此作业时限提升至 60 分钟以覆盖完整套件。缺失时仍 fail-closed，不改变测试断言、单测超时、内存或离线门禁。

## 验收

- 对临时分支的 workflow run 显示 `npm run build`、`npm test` 均成功。
- 检查 run 使用的分支及 commit SHA 与当前 CrabKit Phase A 工作树一致。
- 任一内存熔断、超时或测试失败均视为未通过，不得进入下游业务应用的 CI 阶段。

## 风险与边界

- Windows runner 的可用内存会波动；提高并发可缩短编译与测试，但峰值内存也上升，不保证一定通过 4096 MiB 门槛。若原守卫检测到内存不足，仍按原行为停止，不降并发门槛或跳过测试。
- GitHub workflow 是额外的 CI 配置，不新增 Cargo/npm 依赖；不修改 SDK 离线/内存门禁或跳过测试。除修正字体同源设置与取整几何比较外，仅依据上述硬件/SwiftShader 对照证据把旋转字形测试的数值容差从 `1/255` 调到 `2/255`，并以四通道严格防串色断言补偿，不改变渲染逻辑。
- CrabKit 门禁通过后再单独处理下游业务应用的 workflow；该后续集成可能需要只读跨仓凭据，届时再配置。
