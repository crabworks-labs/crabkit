# CrabKit SDK GitHub Actions CI 设计

## 状态

用户已批准先实施 CrabKit-only 阶段。CrabPad 集成 workflow 不属于本阶段。

## 目标

在 GitHub-hosted Windows runner 上验证当前 CrabKit SDK 改动，避免本地可用内存短缺阻断测试，同时保持 SDK 自身的资源保护规则不变。

## 范围与触发

- 新增 `crabkit/.github/workflows/sdk-ci.yml`。
- 支持 `push`、`pull_request` 与 `workflow_dispatch`，覆盖长期开发和手动重跑。
- 首阶段的全部 CrabKit 当前改动与 workflow 只提交/推送到已创建的临时分支 `ci/phase-a-sdk-ci-20261224`；不得推送到 `main`。
- 不 checkout CrabPad，不运行应用 verify 或 Release，也不配置跨仓 token。

## 工作流

1. 使用 `windows-latest`，设置 Node.js `22.23.1` 与 Rust `1.96.0`，作业超时 20 分钟。
2. `npm ci` 安装锁文件定义的 npm 依赖，再以 `cargo fetch --locked` 预取锁文件定义的 Cargo 依赖。仅在该 CI 作业中用 `CARGO_SOURCE_RSPROXY_SPARSE_REGISTRY=sparse+https://index.crates.io/` 将既有源替换指向 GitHub runner 可访问的官方稀疏索引；不改仓库的 `.cargo/config.toml` 或锁文件。
3. 以单 worker 环境运行 `npm run build`，再运行 `npm test`；任何一步失败都使 job 失败。SDK 构建保持 `--offline --locked`，源覆盖必须同时作用于预取和构建，让预取的缓存命中同一源；不修改依赖或门禁。
4. 通过 `CRABKIT_CARGO_JOBS=1`、`CRABKIT_RUST_TEST_THREADS=1`、`CRABKIT_NODE_TEST_WORKERS=1` 降低并发以减少峰值内存，不改并发守卫或门槛。
5. 继续使用 `build/process-budget.cjs` 与 SDK build policy 现有 `4096 MiB` 最低空闲内存门槛；若 runner 期间低于门槛，按原行为失败，不跳过 Rust/Node 测试或降低阈值。

## 验收

- 对临时分支的 workflow run 显示 `npm run build`、`npm test` 均成功。
- 检查 run 使用的分支及 commit SHA 与当前 CrabKit Phase A 工作树一致。
- 任一内存熔断、超时或测试失败均视为未通过，不得进入 CrabPad CI 阶段。

## 风险与边界

- Windows runner 的可用内存会波动；单 worker 只能降低峰值，不保证一定通过 4096 MiB 门槛。
- GitHub workflow 是额外的 CI 配置，不新增 Cargo/npm 依赖，也不修改 SDK build/test 逻辑。
- CrabKit 门禁通过后再单独处理 CrabPad workflow；该后续集成可能需要只读跨仓凭据，届时再配置。
