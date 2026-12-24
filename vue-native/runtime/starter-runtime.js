import * as vue from 'vue'
import { createRenderer, h, reactive, Transition, TransitionGroup } from 'vue'
import { createShell, createTap, createTransport, SEP_F } from './ops-core.js'
import { dispatchDomEvent, formatError } from './renderer-ops.js'
import { installPreviewTimers } from './host-shims.js'
import { createWindowApi } from './window-api.js'
import { createHostApi } from './host-api.js'

function nativeFileTransfer(values, readable, makeFile) {
  const keys = ['handle', 'name', 'size', 'type', 'lastModified']
  if (!Array.isArray(values) || values.length > 32 || values.some(file => !file || typeof file !== 'object'
    || Object.keys(file).length !== keys.length || keys.some(key => !(key in file))
    || typeof file.handle !== 'string' || !/^drop-[1-9]\d*-[1-9]\d*-[1-9]\d*$/.test(file.handle)
    || typeof file.name !== 'string' || !file.name || file.name.length > 1024 || /[\\/\x00-\x1f]/.test(file.name)
    || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 8 * 1024 * 1024
    || typeof file.type !== 'string' || file.type.length > 128 || /[\x00-\x1f]/.test(file.type)
    || !Number.isSafeInteger(file.lastModified) || file.lastModified < 0)) {
    throw new Error('Invalid native file transfer')
  }
  const files = readable ? values.map(makeFile) : []
  Object.defineProperty(files, 'item', { value: index => files[Number(index)] || null })
  Object.freeze(files)
  const items = Object.freeze(files.map(file => Object.freeze({ kind: 'file', type: file.type, getAsFile: () => file })))
  return Object.freeze({ files, items, types: Object.freeze(['Files']), effectAllowed: 'copy', dropEffect: 'copy', getData: () => '' })
}

function nativeFileBytes(value) {
  if (typeof value !== 'string' || value.length > Math.ceil(8 * 1024 * 1024 / 3) * 4
    || value.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Invalid native file bytes')
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const bytes = new Uint8Array(value.length / 4 * 3 - padding)
  for (let input = 0, output = 0; input < value.length; input += 4) {
    const a = alphabet.indexOf(value[input]), b = alphabet.indexOf(value[input + 1])
    const c = alphabet.indexOf(value[input + 2]), d = alphabet.indexOf(value[input + 3])
    const bits = a << 18 | b << 12 | Math.max(c, 0) << 6 | Math.max(d, 0)
    if (output < bytes.length) bytes[output++] = bits >>> 16 & 255
    if (output < bytes.length) bytes[output++] = bits >>> 8 & 255
    if (output < bytes.length) bytes[output++] = bits & 255
  }
  return bytes.buffer
}

// —— 表单值面辅助（宿主把 select 画成单行文本控件、input/textarea 的程序性
// 赋值不走 patchProp，都需要在 take 前把 JS 侧状态推成私有 prop）——

/** 探针/私有 prop 的字段净化：宿主 call_str 通道以 \x1e/\x1f 为分隔符 */
const sanField = value => String(value == null ? '' : value).replace(/[\x1e\x1f]/g, ' ')

function textOfNode(node) {
  if (!node) return ''
  if (node.__text != null) return String(node.__text)
  if (typeof node.textContent === 'string' && node.textContent) return node.textContent
  let text = ''
  for (const child of node.__children || []) text += textOfNode(child)
  return text
}

function optionValueOf(option) {
  return option && '_value' in option ? option._value : option ? option.value : ''
}

function selectedIndexOf(el) {
  const options = el.options || []
  let index = typeof el.selectedIndex === 'number' ? el.selectedIndex : -1
  if (!(index >= 0 && index < options.length)) index = options.findIndex(option => option.selected)
  if (!(index >= 0 && index < options.length) && el.value !== '') {
    const want = String(el.value)
    index = options.findIndex(option => String(optionValueOf(option)) === want)
  }
  return index
}

function selectStateOf(el) {
  const options = el.options || []
  const index = selectedIndexOf(el)
  let widest = ''
  for (const option of options) {
    const label = sanField(textOfNode(option))
    if (label.length > widest.length) widest = label
  }
  return {
    selected: index,
    label: index >= 0 && index < options.length ? sanField(textOfNode(options[index])) : '',
    value: index >= 0 && index < options.length ? sanField(optionValueOf(options[index])) : '',
    multiple: !!el.multiple,
    widest,
    options: options.map((option, i) => ({
      label: sanField(textOfNode(option)),
      value: sanField(optionValueOf(option)),
      selected: i === index,
      disabled: !!option.disabled,
    })),
  }
}

/**
 * 挂载标准宿主入口。`mountNative(Component)` 保持 Starter 最小面；
 * 桌面应用可传第二参启用扩展钩子：
 *   setupApp(app, { act, shell, mode })   每次 createApp 后、mount 前调用（装 Pinia 等）
 *   overlays                              { menu|picker|dialog: Component | (props, ctx) => Component }
 *                                         提供后 VLINE 获得 mountOverlay(name, propsJson)
 *   extendVline(ctx) => partial           合并进 VLINE（探针面、ask/esc 等；同名方法覆盖）
 *   physicalOutsideTap                    tap 派发带控件本地 press 标记（物理外点收起链）
 *   installTimers=false                   不装预览定时器——入口自带调度（如产品 editor-shim）
 * extendVline 的 ctx：{ shell, act, byId, handlers, renderer, props, timers,
 *                       onBeforeTake(fn), onDispose(fn) }
 */
export function mountNative(Component, options = {}) {
  const { setupApp, overlays, extendVline, physicalOutsideTap = false, installTimers = true } = options
  const beforeTakeHooks = []
  const disposeHooks = []
  const onBeforeTake = hook => { if (typeof hook === 'function') beforeTakeHooks.push(hook) }
  const onDispose = hook => { if (typeof hook === 'function') disposeHooks.push(hook) }
  let nativeActivation = false, pickerSequence = 0
  const pickerPending = new Map()
  const shell = createShell({ requestFilePicker(el) {
    if (!nativeActivation) {
      const error = new Error('File picking requires a synchronous native click or keyboard activation')
      error.name = 'NotAllowedError'
      throw error
    }
    if (disposed || pickerPending.size) return
    const request = ++pickerSequence
    pickerPending.set(request, el)
    shell.ops.push(`p${SEP_F}${el.__id}${SEP_F}__filePickerRequest${SEP_F}${JSON.stringify({ request })}`)
  } })
  globalThis.__vlineActivePointers = new Set()
  globalThis.__vlinePointerCapture = new Map()
  globalThis.__vlinePendingPointerCapture = new Map()
  const timers = installTimers === false ? null : installPreviewTimers(shell.onError)
  const renderer = createRenderer({ patchProp: shell.patchProp, ...shell.nodeOps })
  globalThis.__crabkitVue = vue
  const props = reactive({})
  const files = new Map()
  const filePending = new Map()
  let fileQueued = []
  let fileQueueChanged = false
  const acknowledgeFiles = requests => {
    if (!Array.isArray(requests) || requests.length > 64 || requests.some(request => !Number.isSafeInteger(request) || request <= 0)) {
      throw new Error('Invalid native file admission acknowledgement')
    }
    const accepted = new Set(requests)
    fileQueued = fileQueued.filter(request => !accepted.has(request.request))
  }
  const flushFileRequests = () => {
    if (!fileQueueChanged || !fileQueued.length || !rootNode) return
    fileQueueChanged = false
    shell.ops.push(`p${SEP_F}${rootNode.__id}${SEP_F}__fileRequest${SEP_F}${JSON.stringify(fileQueued.length === 1 ? fileQueued[0] : fileQueued)}`)
  }
  let fileSequence = 0
  let disposed = false
  let windowQueued = []
  const flushWindowCommands = () => {
    if (!windowQueued.length || !rootNode) return
    const batch = windowQueued.splice(0, windowQueued.length)
    shell.ops.push(`p${SEP_F}${rootNode.__id}${SEP_F}__windowCommands${SEP_F}${JSON.stringify(batch)}`)
  }
  const windowCtrl = createWindowApi({
    enqueue(command) {
      if (disposed) return
      windowQueued.push(command)
    },
    onError: shell.onError,
  })
  let hostQueued = []
  const flushHostRequests = () => {
    if (!hostQueued.length || !rootNode) return
    const batch = hostQueued.splice(0, hostQueued.length)
    shell.ops.push(`p${SEP_F}${rootNode.__id}${SEP_F}__hostRequests${SEP_F}${JSON.stringify(batch)}`)
  }
  const hostApi = createHostApi({
    enqueue(request) {
      if (disposed) return
      hostQueued.push(request)
    },
    onError: shell.onError,
  })
  globalThis.crabkit = Object.freeze({
    ...(globalThis.crabkit && typeof globalThis.crabkit === 'object' ? globalThis.crabkit : {}),
    invoke: hostApi.invoke,
    window: windowCtrl.api,
    windows: hostApi.windows,
    events: hostApi.events,
    clipboard: hostApi.clipboard,
    store: hostApi.store,
    dialog: hostApi.dialog,
    shell: hostApi.shell,
    app: hostApi.app,
  })
  const requestFile = (file, mode) => {
    if (disposed || file.release) return Promise.reject(new Error('Native file is released or runtime disposed'))
    if (filePending.size >= 64) return Promise.reject(new Error('Native file request limit exceeded'))
    const request = ++fileSequence
    const pending = new Promise((resolve, reject) => filePending.set(request, { resolve, reject, mode, handle: file.handle }))
    fileQueued.push({ request, handle: file.handle, mode })
    fileQueueChanged = true
    return pending
  }
  const makeFile = value => {
    const existing = files.get(value.handle)
    if (existing) return existing.public
    const state = { handle: value.handle, release: null }
    state.public = Object.freeze({ ...value,
      text: () => requestFile(state, 'text'),
      arrayBuffer: () => requestFile(state, 'bytes'),
      release() {
        if (state.release) return state.release
        for (const [request, pending] of filePending) {
          if (pending.handle !== state.handle || pending.mode === 'release') continue
          filePending.delete(request)
          pending.reject(new Error('Native file was released'))
        }
        fileQueued = fileQueued.filter(request => request.handle !== state.handle || request.mode === 'release')
        state.release = requestFile(state, 'release')
        // Keep the same confirmation while pending or fulfilled; a refusal leaves the handle usable.
        state.release.then(() => files.delete(state.handle), () => { state.release = null })
        return state.release
      },
    })
    files.set(value.handle, state)
    return state.public
  }
  let selected = { node: null, text: '', start: 0, end: 0, backward: false }
  const selection = Object.freeze({
    get anchorNode() { return selected.node },
    get focusNode() { return selected.node },
    get anchorOffset() { return selected.backward ? selected.end : selected.start },
    get focusOffset() { return selected.backward ? selected.start : selected.end },
    get isCollapsed() { return selected.start === selected.end },
    get rangeCount() { return selected.node ? 1 : 0 },
    get type() { return selected.node ? (this.isCollapsed ? 'Caret' : 'Range') : 'None' },
    toString() { return selected.text },
    removeAllRanges() {
      if (rootNode) shell.ops.push(`p${SEP_F}${rootNode.__id}${SEP_F}__clearDocumentSelectionRequest${SEP_F}1`)
    },
    empty() { this.removeAllRanges() },
  })
  globalThis.document.getSelection = globalThis.getSelection = () => selection
  let app
  let rootNode
  /** 每次装载共用的 createApp 管线：机制注册 → setupApp 钩子 → mount */
  const createAppFor = (rootComponent, mode) => {
    const a = renderer.createApp(rootComponent)
    a.component('Transition', Transition)
    a.component('TransitionGroup', TransitionGroup)
    a.config.errorHandler = shell.onError
    a.config.warnHandler = shell.onWarn
    if (setupApp) setupApp(a, { act: shell.act, shell, mode })
    return a
  }
  // 表单值面：input/textarea 只同步非 file 输入的值；select 同步选中标签/下标/最宽项。
  const syncFormControls = () => {
    for (const [id, el] of shell.byId) {
      const tag = String(el.tagName).toUpperCase()
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        if (String(el.getAttribute('type') || '').toLowerCase() === 'file') continue
        const value = String(el.value || '')
        if (value !== el.__nativeInputValue) {
          el.__nativeInputValue = value
          shell.ops.push(`p${SEP_F}${id}${SEP_F}__inputValue${SEP_F}${value}`)
        }
      } else if (tag === 'SELECT') {
        const state = selectStateOf(el)
        if (el.__syncLabel !== state.label) {
          el.__syncLabel = state.label
          shell.ops.push(`p${SEP_F}${id}${SEP_F}__selectedLabel${SEP_F}${state.label}`)
        }
        if (el.__syncIndex !== state.selected) {
          el.__syncIndex = state.selected
          shell.ops.push(`p${SEP_F}${id}${SEP_F}__selectedIndex${SEP_F}${state.selected}`)
        }
        if (el.__syncWidest !== state.widest) {
          el.__syncWidest = state.widest
          shell.ops.push(`p${SEP_F}${id}${SEP_F}__selectMaxLabel${SEP_F}${state.widest}`)
        }
      }
    }
  }
  globalThis.VLINE = {
    mount(_, json) {
      Object.assign(props, JSON.parse(json || '{}'))
      app = createAppFor({ render: () => h(Component, props) }, 'root')
      rootNode = shell.makeRoot('ROOT')
      app.mount(rootNode)
      return shell.join()
    },
    /** 浮层装载（menu|picker|dialog；宿主按场景起独立 runtime，propsJson = 场景参数）。
     *  容器 tag = OVL：避开 ROOT 的全屏底色规则，浮层只画自己的弹层。 */
    mountOverlay(name, json) {
      if (!overlays || !overlays[name]) throw new Error(`Unknown overlay: ${name}`)
      const overlayProps = reactive(JSON.parse(json || '{}'))
      const entry = overlays[name]
      const component = typeof entry === 'function' ? entry(overlayProps, { act: shell.act, shell }) : entry
      app = createAppFor(component, `overlay:${name}`)
      rootNode = shell.makeRoot('OVL')
      app.mount(rootNode)
      return shell.join()
    },
    take() {
      flushFileRequests()
      flushWindowCommands()
      flushHostRequests()
      for (const hook of beforeTakeHooks.slice()) hook()
      syncFormControls()
      return shell.take()
    },
    input(json) {
      const data = JSON.parse(json)
      const el = shell.byId.get(Number(data.id))
      const type = data.type || 'input'
      const pointerId = Number(data.pointerId)
      const endsPointer = pointerId === 1 && (!data.pointerType || data.pointerType === 'mouse')
        && (type === 'pointerup' && !data.buttons || type === 'pointercancel')
      const finishPointer = () => {
        if (endsPointer) {
          globalThis.__vlineActivePointers.delete(pointerId)
          globalThis.__vlinePendingPointerCapture.delete(pointerId)
        }
      }
      if (pointerId === 1 && (!data.pointerType || data.pointerType === 'mouse')) {
        if (type === 'pointerdown' && el && data.buttons !== 0) globalThis.__vlineActivePointers.add(pointerId)
        else if (type === 'gotpointercapture' && el) {
          globalThis.__vlinePointerCapture.set(pointerId, el)
          if (globalThis.__vlinePendingPointerCapture.get(pointerId) === el) globalThis.__vlinePendingPointerCapture.delete(pointerId)
        } else if (type === 'lostpointercapture' && (!el || globalThis.__vlinePointerCapture.get(pointerId) === el)) {
          globalThis.__vlinePointerCapture.delete(pointerId)
        }
      }
      if (type === 'documentselection') {
        const start = Number(data.selectionStart), end = Number(data.selectionEnd)
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return '0'
        let current = el
        const seen = new Set()
        while (current && current !== rootNode && !seen.has(current)) {
          seen.add(current)
          const parent = current.__parent
          current = parent?.__children?.includes(current) ? parent : null
        }
        const valid = el && rootNode && current === rootNode && end > start
        selected = { node: valid ? el : null, text: valid ? String(data.text || '') : '',
          start: valid ? start : 0, end: valid ? end : 0, backward: valid && data.selectionDirection === 'backward' }
        globalThis.__vlineDispatchDocument?.('selectionchange', { bubbles: false, cancelable: false })
        return '0'
      }
      if (!el) { finishPointer(); return '0' }
      if (data.text !== undefined) el.value = data.text
      if (data.composing !== undefined) el.composing = !!data.composing
      if (data.selectionStart !== undefined && data.selectionEnd !== undefined) {
        el.__setSelection(data.selectionStart, data.selectionEnd, data.selectionDirection)
      }
      if (data.type === 'selection') return '0'
      if (type === 'focus') {
        globalThis.document.activeElement = el
        if (globalThis.__vlinePendingFocus===el) globalThis.__vlinePendingFocus=null
      }
      else if (type === 'blur' && globalThis.document.activeElement === el) globalThis.document.activeElement = null
      const eventData = { ...data }
      delete eventData.nativeActivation
      if (['dragenter', 'dragover', 'dragleave', 'drop'].includes(type)) {
        eventData.dataTransfer = nativeFileTransfer(data.files || [], type === 'drop', makeFile)
        delete eventData.files
      }
      const event = { ...eventData, type, target: el, currentTarget: el,
        relatedTarget: data.relatedTargetId == null ? null : shell.byId.get(Number(data.relatedTargetId)) || null,
        bubbles: !['focus', 'blur', 'mouseenter', 'mouseleave', 'pointerenter', 'pointerleave'].includes(type),
        isComposing: !!data.composing,
        ctrlKey: !!data.ctrl, shiftKey: !!data.shift, altKey: !!data.alt, metaKey: !!data.meta,
        cancelable: !['focus', 'blur', 'focusin', 'focusout', 'input', 'change', 'compositionstart', 'compositionupdate', 'compositionend', 'mouseenter', 'mouseleave', 'pointerenter', 'pointerleave', 'pointercancel', 'gotpointercapture', 'lostpointercapture', 'dragleave', 'fileerror'].includes(type) }
      // Terminal listeners still own their current capture and must be able to
      // release it. Retire eligibility after dispatch, even when a listener fails.
      const previousActivation = nativeActivation
      nativeActivation = data.nativeActivation === true && type === 'click'
      try { dispatchDomEvent(el, event, shell.HANDLERS, errors => { shell.errs.error = errors.join('; ') }) }
      finally { nativeActivation = previousActivation; finishPointer() }
      return event.defaultPrevented ? '1' : '0'
    },
    pickerResult(json) {
      const result = JSON.parse(json)
      if (!result || !Number.isSafeInteger(result.request) || result.request <= 0
        || !['selected', 'cancel', 'error'].includes(result.status)) throw new Error('Invalid native picker result')
      const el = pickerPending.get(result.request)
      if (!el || disposed) return ''
      const selected = result.status === 'selected' ? nativeFileTransfer(result.files, true, makeFile).files : null
      pickerPending.delete(result.request)
      let current = el
      const seen = new Set()
      while (current && current !== rootNode && !seen.has(current)) {
        seen.add(current)
        const parent = current.__parent
        current = parent?.__children?.includes(current) ? parent : null
      }
      if (current !== rootNode || String(el.getAttribute('type') || '').toLowerCase() !== 'file') return ''
      if (selected) {
        el.__setNativeFiles(selected)
        for (const type of ['input', 'change']) dispatchDomEvent(el, { type, bubbles: true, cancelable: false }, shell.HANDLERS,
          errors => { shell.errs.error = errors.join('; ') })
      } else {
        dispatchDomEvent(el, { type: result.status === 'cancel' ? 'cancel' : 'fileerror', bubbles: true, cancelable: false,
          error: result.status === 'error' ? String(result.error || 'Native file picking failed') : '' }, shell.HANDLERS,
        errors => { shell.errs.error = errors.join('; ') })
      }
      return shell.join()
    },
    fileAck(json) {
      acknowledgeFiles(JSON.parse(json))
      return ''
    },
    fileResult(json) {
      const result = JSON.parse(json)
      acknowledgeFiles([result.request])
      const pending = filePending.get(result.request)
      if (!pending) return ''
      filePending.delete(result.request)
      if (!result.ok || result.mode !== pending.mode) pending.reject(new Error(result.error || 'Native file response mode mismatch'))
      else {
        try { pending.resolve(pending.mode === 'bytes' ? nativeFileBytes(result.base64) : String(result.text || '')) }
        catch (error) { pending.reject(error) }
      }
      return shell.join()
    },
    imageState: shell.imageState,
    transitionEvent: shell.transitionEvent,
    animationEvent: shell.animationEvent,
    tap: createTap(shell, { physicalOutside: physicalOutsideTap }),
    /** 物理外点派发（点外部收起浮层链）；与控件本地 tap 分口径 */
    outsidePointer: createTap(shell),
    diag: () => JSON.stringify(shell.errs),
    timerWaitMs: () => String(timers ? timers.waitMs() : -1),
    pumpTimers: () => (timers ? timers.pump() : 0),
    setRects(json) {
      shell.setRects(JSON.parse(json))
      return shell.join()
    },
    devPatch(json) {
      const hmr = globalThis.__VUE_HMR_RUNTIME__
      if (!hmr || !globalThis.__crabkitDevComponents) throw new Error('development updates are disabled')
      const patches = JSON.parse(json)
      const changed = []
      for (const patch of patches) {
        if (!globalThis.__crabkitDevComponents.has(patch.id)) throw new Error(`unknown development component: ${patch.id}`)
        const render = new Function(`${patch.code}\nreturn render`)()
        if (typeof render !== 'function') throw new Error(`invalid render patch: ${patch.id}`)
        changed.push([patch.id, render])
      }
      // The host checks diag() after this patch and its queued Vue jobs, not the previous revision.
      shell.errs.error = ''
      for (const [id, render] of changed) hmr.rerender(id, render)
      return shell.join()
    },
    setProps(json) { Object.assign(props, JSON.parse(json)); return shell.join() },
    windowState(json) {
      windowCtrl.applyState(JSON.parse(json || '{}'))
      return shell.join()
    },
    windowEvent(json) {
      return windowCtrl.handleWindowEvent(JSON.parse(json || '{}'))
    },
    hostResult(json) {
      hostApi.handleResponses(JSON.parse(json || '[]'))
      return shell.join()
    },
    hostEvent(json) {
      hostApi.handleEvent(JSON.parse(json || '{}'))
      return shell.join()
    },
    /** 宿主开原生下拉前取 select 选项表。JSON 入参 {id} */
    selectInfo(json) {
      const el = shell.byId.get(Number(JSON.parse(json || '{}').id))
      if (!el || String(el.tagName).toUpperCase() !== 'SELECT') return 'ERR: 非 select 节点'
      return JSON.stringify(selectStateOf(el))
    },
    /** 选中项落位 + 合成 input/change（叫醒 vModelSelect 的监听） */
    selectPick(json) {
      const data = JSON.parse(json || '{}')
      const el = shell.byId.get(Number(data.id))
      if (!el || String(el.tagName).toUpperCase() !== 'SELECT') return 'ERR: 非 select 节点'
      const options = el.options || []
      const index = Number(data.index)
      if (!Number.isInteger(index) || index < 0 || index >= options.length) return 'ERR: 下标越界'
      if (options[index].disabled) return 'ERR: 选项已禁用'
      for (let i = 0; i < options.length; i++) options[i].selected = i === index
      el.selectedIndex = index
      const value = optionValueOf(options[index])
      el.value = value == null ? '' : String(value)
      el.valueAsNumber = Number(el.value)
      el.dispatchEvent({ type: 'input', bubbles: true, cancelable: false })
      el.dispatchEvent({ type: 'change', bubbles: true, cancelable: false })
      return 'ok'
    },
    /** 宿主编辑后的值回写：设 el.value + 合成 input（vModelText 的监听由此叫醒） */
    inputSet(json) {
      const data = JSON.parse(json || '{}')
      const el = shell.byId.get(Number(data.id))
      const tag = el ? String(el.tagName).toUpperCase() : ''
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') return 'ERR: 非 input 节点'
      // range 走 value 通道（无 text 字段）；文本输入仍只认 text，避免误写空串
      const raw = data.text == null ? (data.value == null ? '' : data.value) : data.text
      const value = String(raw)
      el.value = value
      el._value = value
      el.valueAsNumber = Number(value)
      el.dispatchEvent({ type: 'input', bubbles: true, cancelable: false })
      return 'ok'
    },
    /** keydown 经统一捕获/冒泡路径派发，输入框的 Enter 能到面板根。返回 '1' = preventDefault */
    key(json) {
      const data = JSON.parse(json || '{}')
      const el = shell.byId.get(Number(data.id)) || null
      if (!el) return '0'
      const event = {
        type: 'keydown',
        bubbles: true,
        cancelable: true,
        key: String(data.key || ''),
        code: String(data.code || ''),
        ctrlKey: !!data.ctrl,
        shiftKey: !!data.shift,
        altKey: !!data.alt,
        metaKey: !!data.meta,
        isComposing: !!data.composing,
      }
      dispatchDomEvent(el, event, shell.HANDLERS, errors => {
        shell.errs.error = errors.join(' ;; ') + ' | in-keydown key=' + String(data.key)
      })
      return event.defaultPrevented ? '1' : '0'
    },
    /** 诊断/探针：全部 input/textarea 的值面快照 */
    inputs() {
      const out = []
      for (const el of shell.byId.values()) {
        const tag = String(el.tagName).toUpperCase()
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') continue
        out.push({
          id: el.__id,
          tag: tag.toLowerCase(),
          className: String(el.__className || ''),
          value: String(el.value == null ? '' : el.value),
          placeholder: String(el.placeholder == null ? '' : el.placeholder),
          disabled: !!el.disabled,
        })
      }
      return JSON.stringify(out)
    },
    /** 诊断/探针：全部 select 的状态快照 */
    selects() {
      const out = []
      for (const el of shell.byId.values()) {
        if (String(el.tagName).toUpperCase() === 'SELECT') out.push(selectStateOf(el))
      }
      return JSON.stringify(out)
    },
    unmount() {
      try { app.unmount() } finally {
        disposed = true
        windowQueued = []
        windowCtrl.dispose()
        hostQueued = []
        hostApi.dispose()
        for (const pending of filePending.values()) pending.reject(new Error('Native file runtime unmounted'))
        filePending.clear()
        fileQueued = []
        files.clear()
        pickerPending.clear()
        nativeActivation = false
        selected = { node: null, text: '', start: 0, end: 0, backward: false }
        timers?.dispose()
        globalThis.__vlineActivePointers.clear()
        globalThis.__vlinePointerCapture.clear()
        globalThis.__vlinePendingPointerCapture.clear()
        globalThis.document.activeElement = null
        globalThis.__vlinePendingFocus = null
        for (const hook of disposeHooks.slice()) {
          try { hook() } catch (error) { shell.errs.error = formatError(error) }
        }
      }
      return shell.join()
    },
  }
  // 宿主↔JS 传输通道（drainActs / takeOutbound / pushHost）内建：桌面壳与
  // chrome.webview 桥消费；工装档不用时恒为空队列，无行为差异。
  Object.assign(globalThis.VLINE, createTransport(shell))
  if (extendVline) {
    const extension = extendVline({
      shell, act: shell.act, byId: shell.byId, handlers: shell.HANDLERS,
      renderer, props, timers, onBeforeTake, onDispose,
    })
    if (extension && typeof extension === 'object') Object.assign(globalThis.VLINE, extension)
  }
}
