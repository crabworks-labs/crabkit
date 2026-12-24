# 组件作者脚手架

在 `examples/scaffold/App.vue` 写一个纯 UI 页面，通过现有原生组件窗口预览，再用同一页面的截图行为场景验证点击回流。它复用 `crabpad-ui` 与 QuickJS 中的 Vue、V 线渲染，不启动任何业务应用服务。

**先看能力边界：** [组件库与渲染兼容说明](COMPATIBILITY.md) 区分无 Chrome 运行依赖、Naive UI 定向适配、阴影/过渡/消息的真实支持范围，以及当前预览与未来独立脚手架的差距。

## 源码 API

页面通过构建提供的 `crabpad-ui` 别名导入：生成项目与应用工程的构建都把它指到 SDK 的原生组件出口 `vue-native/components/native/index.ts`。作者入口当前约定以下十项：

```ts
import {
  AppButton,
  AppCard,
  AppSwitch,
  AppSelect,
  AppConfigProvider,
  AppMessageProvider,
  AppNotificationProvider,
  appDarkTheme,
  useAppMessage,
  useAppNotification,
} from 'crabpad-ui'
```

不要把 SDK 内部 `vue-native/components/native` barrel 里上表未列的导出或 `naive-ui` 深路径当作产品预览页作者入口。App* 与两个 useApp* 目前是原始 naive 组件/函数的重命名导出，props、插槽和运行时依赖仍来自 naive；这只是本仓库的源码 API，不是已发布的公共 SDK，也不承诺可独立分发或没有组件运行时依赖。`ScaffoldApp` 是宿主内部注册名，不属于公开导出。独立 starter 的构建别名目前指向其复制的 native barrel，范围更大，但未逐项验证的别名不等于已支持。

## 框架能力矩阵（机器可读）

[框架能力清单](../../export/framework-capabilities.json) 是当前脚手架的唯一框架声明，由 [框架校验器](../../export/framework-capabilities.cjs) 在生成 starter 前严格校验；生成的项目会在 `native/framework-capabilities.json` 保留同一份清单。校验失败会在创建输出目录前终止，不会把旧产物或不完整项目报成成功。

- **Vue 3 普通 SFC：supported / renderer-subset。** 这是当前唯一被认证的作者编译器与运行时边界；认证的是本渲染器已覆盖的有界 DOM、输入和 CSS 子集，不是完整浏览器 DOM。
- **仓库本地 Naive 派生 API：targeted / adapter-scoped。** `App*` 与 `useApp*` 是经过审计的本地适配面，不是通用 Naive UI 兼容承诺；未列出的组件/API 不得从固定示例通过推断支持。
- **React、Preact、Svelte、Angular：unsupported / not-certified。** 当前没有对应的编译器/运行时适配器和直接原生证据；esbuild 能加载 `.jsx` 等后缀不代表这些框架可运行。清单外的框架同样按 unsupported 处理。

## CSS 与反馈能力矩阵（机器可读）

[CSS 能力清单](../../export/css-capabilities.json) 记录当前 CSS/反馈能力的证据边界，由 [CSS 校验器](../../export/css-capabilities.cjs) 校验；生成器在创建输出目录前拒绝非法声明，并把原始清单复制到 starter 的 `native/css-capabilities.json`。两份能力清单均先读取并验证字节快照，再复制和核对同一份字节，避免校验后重新读盘把并发修改带入输出；[并发修改行为探针](../../tests/scaffold/capability-snapshot.test.cjs) 覆盖这两条路径，但不是实际许可证/运行时生成验收。

- 盒模型、Flex/Grid 与 scoped 样式：`bounded / renderer-subset`，仅覆盖声明的渲染器子集。
- 阴影、过渡、消息与通知：`targeted / evidence-scoped`，仅限已有直接合同，不能外推任意浏览器效果或组件库。
- 完整跨引擎浏览器保真：`unsupported / not-certified`；缺失 DPR 的真实采集和当前源码复采仍是验收缺口，不能由原生测试代替。未列出的能力同样不认证。

清单中的 `evidence` 是仓库相对的测试/边界说明引用，不是本次测试通过记录；生成时的校验不执行渲染测试，不补造浏览器或活窗证据。历史 CSS 数字与完整限制见 [CSS 能力与验证边界](CSS-SUPPORT.md)，当前组件合同见 [兼容说明](COMPATIBILITY.md)。

## 写页面

- 页面只包含展示、交互编排与本地 UI 状态。不要导入产品 store、bridge 或宿主服务；IO、持久化、业务规则留在 Rust。本例的计数、开关、选择和遮罩开关都只保存在 Vue `ref` 中。
- `AppSwitch` 和 `AppSelect` 使用 **`v-model:value`**，不是原生控件的 `v-model` / `selectedIndex`。Select 的 options 使用 `{ label, value }` 对象。

```vue
<AppConfigProvider abstract :theme="appDarkTheme">
  <AppSwitch v-model:value="enabled" />
  <AppSelect v-model:value="selection" :options="options" />
</AppConfigProvider>
```

上例的 `enabled` 是布尔 ref；`selection` 初值为 `'native'`；`options` 为 `[{ label: 'Native', value: 'native' }, { label: 'Web', value: 'web' }]`。改动示例时保留可见状态读数，让点击前后的结果能被验证，而不是由探针直接改 ref 冒充交互。

- 独立 starter 支持普通 `<style>` 与 `<style scoped>`，已引用组件样式经共享编译器按 generation 输出；不要求作者手工使用 `scaffold-*` 前缀。产品内固定预览例仍保留 `scaffold-*` 限定以隔离已有多场景工装，勿以裸全局选择器改变其他场景。
- 示例遮罩在同一棵树内，用按钮打开/关闭、`@click.self` 处理背景点击；遮罩打开时必须阻挡底下的计数按钮，关闭后背景按钮恢复可点。

## 延时回调与帧回调

组件预览显式安装自己的定时器队列，不导入产品 `editor-shim`，也不启动产品服务。可以在组件内使用 `setTimeout`、`clearTimeout`、`setInterval`、`clearInterval`、`requestAnimationFrame` 和 `cancelAnimationFrame`；`performance.now()` 与帧回调时间戳使用同一个 Rust 单调时钟。

示例中的 **Delay +1** 在 1000ms 后更新 `Delayed` 读数，**Cancel** 撤销待办；重新点击 Delay 会替换上一次待办。组件用 `onBeforeUnmount` 清理句柄，预览卸载还会清空整个队列。两按钮使用 `AppButton text`，不触发 Naive 波纹自己的状态变化/定时器，完整按压链的即时 `ops=0` 有专门断言。

当前调度合同不是完整浏览器事件循环：

- timeout 只接受函数，支持参数转发、到期顺序和取消；0ms 不同步执行。
- interval 最小 1ms，每次宿主 pump 最多执行一次，错过的间隔不连续补跑。
- rAF 排到下一个 16ms 边界，同批回调共用时间戳；不是显示器刷新率同步保证。
- 每次 pump 最多执行 256 个到期回调，回调中新排的任务等下一次 pump；微任务在该批回调之后排空。
- 同步异常和回调返回 Promise 的拒绝写入 `diag.error`，不阻塞其他回调；卸载后的晚异步任务不能重新启动队列。
- 活窗有截止时间才使用 `WaitUntil`，没有待办使用 `Wait`；不是空闲时永久轮询。回调产生节点操作后才重建场景并请求重绘。

CSS transition/keyframes 已使用共享 Rust 单调时间轴；直接 import 与 SFC 的 `Transition`、`TransitionGroup` 共用原生适配。默认生命周期完成消费宿主帧反馈，不解析 CSS 猜时长。已验范围及专用 Group GPU、reduced-motion 和活窗时长/CPU 等未验面见 [兼容矩阵](COMPATIBILITY.md)，不能把 timer 能用等同于全部动画效果已认证。

组件 transition 的源码行为回归归入 `tests/runtime/motion.test.mjs`；运行所有 Node 回归请使用 `npm --prefix ui test`。截图、活窗输入与视觉效果由人工检查，不再维护临时观察器/探针入口。

## 最小消息展示

现有页面在 `AppMessageProvider placement="top-right"` 的子组件中调用 `useAppMessage()`。点击 **Show message** 显示 `Preview message N`，2000ms 后自动关闭；消息有独立编号、关闭按钮，Provider 卸载会清理其定时器。

```ts
const message = useAppMessage()
message.success('操作完成', { duration: 2000, closable: true })
```

调用函数必须位于 Provider 后代组件的 setup 中；在同一组件 setup 调用、再在该组件模板里包 Provider，不能取得子级 injection。示例使用页内局部 `MessageDemo`，无需引入产品 store 或桥。

消息样式通过现有 `tools/vue-nativec/extract-naive.mjs` 从原始 Naive CSS 提取进 `native-naive.tbl`，不是页面手写近似皮肤。消息当前仍以固定右上角展示及已有生命周期为认证范围；通知的独立矩阵见下节，不反向代替完整消息类型、placement、悬停和多条像素验收。

图标颜色有独立闸门：dark success 取真实主题 `#63e2b7`；close 为白色 `.52` 叠消息背景 `(72,72,78)`，完全覆盖像素约 `(167,167,170)`。离屏与活窗都检查各自 SVG 小区域的正确色像素数、零黑色残留与不超过75%的色覆盖率，避免文字/大背景或纯色矩形冒充图标。此合同针对示例两枚固定图标，不是任意 SVG 形状与浏览器抗锯齿认证。

## 通知（开发态有界 API）

`AppNotificationProvider` / `useAppNotification` 是原始 Naive 通知组件与函数。必须在 Provider 后代的 setup 中调用；与消息不同，通知的缺省 `duration` 和 `0` 都表示持久显示。

```vue
<!-- App.vue -->
<script setup>
import { AppConfigProvider, AppNotificationProvider } from 'crabpad-ui'
import NotificationActions from './NotificationActions.vue'
</script>
<template>
  <AppConfigProvider abstract>
    <AppNotificationProvider placement="top-right" :scrollable="false" :keep-alive-on-hover="true">
      <NotificationActions />
    </AppNotificationProvider>
  </AppConfigProvider>
</template>
```

```vue
<!-- NotificationActions.vue -->
<script setup>
import { h } from 'vue'
import { AppButton, useAppNotification } from 'crabpad-ui'
const notification = useAppNotification()
const show = () => notification.success({
  title: '操作完成', description: '任务已完成', content: '结果可在当前页面查看',
  duration: 4000, closable: true,
  action: () => h(AppButton, { text: true, onClick: () => notification.destroyAll() }, () => '关闭全部'),
})
</script>
<template><AppButton @click="show">显示通知</AppButton></template>
```

返回句柄可更新 title/description/content，或调用 `destroy()`；API `destroyAll()` 关闭当前队列。`onClose` 返回 false 可阻止关闭，允许 Promise；hover 开启时取消原截止，mouseleave 重新计完整 duration，不是只恢复剩余时长。局部 Provider 卸载只清自己的定时器/待测帧，不 dispose 无关任务。

原组件的同步 reflow 假设由构建适配转换为真实宿主帧测量：先取布局尺寸，播种折叠帧，再启动展开；离场也先确认起点，避免同一 ops 批把起点覆盖为 0。依赖源码锚点漂移拒编，未改写 node_modules；运行时不读取作者 CSS 猜时长。

定向验证：`node --test tests/runtime/notifications.test.mjs`、`node --test tests/compiler/ui-build-notification-lifecycle.test.cjs`、`node --test tests/runtime/notification.test.cjs`。后者原生 36 组＝6 placements×明暗主题×DPI1/1.5/2，含真实 CSS/GPU 入场/离场中点、own-box 位移/缩放、组透明度、堆叠/文字/操作/关闭、原生 hover/更新与局部卸载；另有三 DPI 默认滚动容器及多行内容用例。缺位移/缺透明度规则两条负控必须失败。默认滚动容器的溢出滚轮、拖动滚动条、任意内容宽度和真实活窗输入仍不据此认证，完整状态见 [兼容矩阵](COMPATIBILITY.md)。

## 可迁移源码与纯模板组件

构建入口（`project/scaffold-project.cjs` 的 `NativeProject`）按项目根解析依赖目录（`build.nodeModules` 可覆盖，缺省 `<root>/node_modules`），并从所选 SDK 的 `native/` 取用原生工具（`crabpad-native.exe` / `crabpad-stylec.exe`）。输出位于项目自己的 `<target>/build/<id>/`（`app.cjs` + `author.tbl` + `components.tbl` + `build-id.txt` + `native.config.json` + `fonts/` + `assets.manifest.json`），不是调用者的当前目录。

不需要为了编译而给展示型组件补空 `<script>`：

```vue
<template>
  <section class="scaffold-greeting">你好，原生桌面</section>
</template>

<style>
.scaffold-greeting { padding: 16px; }
</style>
```

`tests/compiler/ui-build-portability.test.cjs` 与 `tests/runtime/` 下的用例会真实编译纯模板组件和导入它的父组件，在原生渲染器中挂载并检查文本与样式。这证明**源码构建可迁移**，不等于独立分发或已切断原生运行时资产回退的分发证明；完整限制见仓库根 `README.md`。

## 构建与验证（仓库根目录）

SDK 自身的构建、测试与导出统一由 SDK CLI 驱动：

```sh
npm run build          # 编译 crabpad-assets/runtime/stylec/audio → Rust 与 Node 测试 → 导出 .artifacts/crabpad-sdk
npm run build -- --force
npm test               # SDK Node 测试（tests/）
```

新项目用导出的 CLI 初始化：

```sh
node .artifacts/crabpad-sdk/cli/crabpad-sdk.cjs init <应用目录> [--template blank|desktop-shell]
```

之后在生成项目里运行 `node native/cli.cjs dev|test|build|run|package|bundle`；它复用 `project/scaffold-project.cjs` 的 `NativeProject`，产物写入所选 `<target>/build/<id>/`。业务应用仓库（如 CrabPad）使用自己的 `crabpad.config.cjs` 与 SDK CLI 的 `build|test|verify|package|bundle|release` 模式，由 `project/app-*.cjs` 执行。

`build/` 提供 esbuild 插件、构建路径/策略、进程预算、资源拷贝与 SDK 测试状态等共享模块；前端编译由 `project/scaffold-project.cjs`（生成项目）或 `project/app-build.cjs`（业务应用）调用，不另设平行构建脚本。`crabpad-stylec` 从 UI 源生成 `.tbl`/`.json`；Naive 提取器生成 `native-naive.tbl`。样式表与已检入副本逐字节对账，**改完样式表必须重新生成并随构建重建**。正式验证前从 clean 重建全部产物，不得把旧表或旧截图当本轮结果。

target 由 `CARGO_TARGET_DIR` 指定；相对值始终按项目根解析。测试临时文件放在所选 `<target>/tmp/`。清理入口是 `node build/clean-target.cjs [--root <dir>] [--all | --check-only | --fresh-app | --fresh-sdk | --all-sdk]`。

## 测试与预览

SDK 用例位于 `tests/`（`tests/compiler`、`tests/runtime`、`tests/scaffold`、`tests/build`、`tests/package`、`tests/acceptance`），由 `npm test` 与 `npm run build` 统一运行。生成项目的 `node native/cli.cjs run` 启动由所选 SDK 导出的原生运行时；`crabpad-native.exe --check` 负责打包校验，`--shot <目录>` 离屏截图，`--dev-pipe` 提供开发管道。旧的产品内组件预览（`--vline-ui` / `--shot-ui` / `--layout-json`）、五档 bundle 与 `build/seal-bundles.cjs` 均已退役。

本批 CSS 能力矩阵与 Browser Use 专项参照说明见 [CSS 支持范围](CSS-SUPPORT.md)；当前组件合同见 [兼容说明](COMPATIBILITY.md)。webref/layout 夹具仍被构建/封印测试使用，其浏览器结果导入检查器已退役（见 CSS-SUPPORT 的说明）。

## 本地目录候选（不是发行包）

`project/scaffold-package.cjs` 导出 `packageStandalone({ projectRoot, source, runtime, outDir })` 与 `verifyStandaloneCandidate(...)`：只使用既有构建产物，不重编译、不安装运行库、不启动 GUI。输出必须位于项目 `target/` 内且不得覆盖已有证据；该模块不提供独立的命令行入口。生成器回归位于 `tests/scaffold/`（如 `starter-package.test.cjs`、`scaffold-components.test.mjs`），可用 `node --test tests/scaffold/*.test.*` 单独运行。

**不要把候选再分发为成品。** 许可完整性、隔离环境启动、图形运行条件与活窗保真仍需单独验收；小夹具只替代原生子进程，文件、拷贝、哈希、链接和拒覆盖均真实，打包测试不启动 GUI。

## 当前边界

这是支持点击与有界定时回调的原生组件预览与脚手架，不是完整浏览器控件环境。不保证键盘导航、IME、滚轮、拖拽、任意浏览器 CSS/DOM 或逐任务微任务顺序；没有新增 HUD，也不承诺 HUD 完整性。原生截图通过不代表新增页面与浏览器像素一致，已有 webref 对照不能外推成 scaffold 的浏览器 parity 证据。示例是单页，不等于未来禁止路由。
