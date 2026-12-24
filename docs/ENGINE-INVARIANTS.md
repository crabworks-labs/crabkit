# 原生渲染与桌面运行时关键不变量（Engine Invariants）

本文档沉淀 `crabpad-runtime`、`crabpad-stylec` 与 `vue-native` 在演进中验证确立的技术不变量。修改渲染、布局、输入或组件适配层前请先核对本表。

## 1. 样式解析、布局测量与绘制同源

- **绘制与命中必须消费同一份样式解析副本**：`z-index`、`display`、`pointer-events`、`visibility` 只存在于 `resolve_frame_styles` 之后的树副本上；拿未解析的 live 树做 `hit_test_deep` 会导致越出父容器矩形的下拉浮层 miss。
- **布局测量与文本绘制必须使用同一套字体属性（`Attrs`）与继承链**：
  - `font-family` 与 `line-height` 均为继承属性，必须沿祖先取最近声明（`Tree::inherited_line_height`），测量闭包与 `paint` 文本分支必须同口径调用，否则会出现折行裁切或行内文字垂直偏移。
  - `em` 尺寸基准须折回逻辑像素域，避免在物理像素域被 DPI 二次放大。
  - 无显式宽高属性且无 CSS 尺寸的 `<svg>`，按 `viewBox` 尺寸落盒。
- **根节点与注释节点规则**：
  - 根节点 CSS 匹配 tag 必须为 `body`（保证字号、字体与根变量继承不断链）。
  - Vue `v-if` 关闭分支产生的注释锚点（`Kind::Comment`）在布局树构建时必须跳过，否则在 flex 容器中会被当作零尺寸子项额外计入 `gap`。
  - CSS 百分比 inset 放入 `calc()` 不被支持时退化为 `auto`，定位偏移统一使用 `left: 100%` + `margin-left`。

## 2. 假 DOM（`vue-native`）与 Naive UI 适配

- **文本/注释锚点必须提供 `nextElementSibling`**：Vue 3 生产模式的 Fragment 锚点为空文本节点，`vueuc` 的 `VResizeObserver` 依赖 `$el.nextElementSibling` 定位真实观察目标；缺失会导致虚拟列表测不到高度而渲染 0 行。
- **Naive 浮层显隐语义**：`NSelect` 等下拉菜单通过 `v-show`（`display: none`）收起而非卸载节点；判断菜单开闭必须同时检查节点缺失或 `style.display == None`。
- **虚拟列表收敛时序**：`VVirtualList` 选项行依赖 `ResizeObserver` 回喂容器几何（`set_rects` → flush RO → 重渲染），必须在帧收敛循环完成后再读取或断言选项节点。
- **事件目标判定**：`clickable` 仅按按压族事件（`click` / `mousedown` / `mouseup` / `dblclick`）判定，不能把仅绑定 `@contextmenu` 的外层容器算作左键可点击目标。

## 3. 窗口、图像与自定义图层合成

- **窗口工作区落位与失焦边框**：
  - 建窗按请求逻辑尺寸结合主显示器工作区计算初始落位（`primary_work_area` + `place_in_work_area`），不依赖建窗瞬间的 `inner_size()`。
  - 无边框窗口描边画在所有图层最上方（最大化时隐藏），失焦时降低对比度并在 `WindowEvent::Focused` 主动触发 `request_redraw()`。
  - Windows 下验证窗口真实画面使用桌面 `BitBlt`，不使用会给无边框窗口合成假系统标题栏的 `PrintWindow`。
- **图像纹素生命周期**：
  - `img[src]` 仅在树解析期登记，不在 `paint` 阶段登记（避免零尺寸早退死锁）。
  - UV 有效性需同时核对 `generation` 与 LRU `retains(keys)`；`Scene::set_images` 必须在 `Scene::set_lines` 之后执行。
  - 活窗口 UI 线程严禁同步解码阻塞，统一走后台异步加载唤醒。
- **自定义画布插槽（`CustomLayer`）**：
  - 如编辑器视口等原生高性能绘制层，必须严格裁剪在对应宿主 DOM 占位节点（如 `.editor-host`）的可见布局矩形内；当占位节点 `visibility: hidden` 或 `display: none` 时不绘制也不拦截指针事件，避免遮挡全屏预览或弹窗面板。
