/**
 * Component scaffold contracts. Bundle only in memory through the SDK
 * SFC/naive/native-Vue plugins; never rewrite target/bundles here.
 * Node verifies Vue events and rect feedback, not native layout/pixel fidelity
 * (the latter belongs to --shot-ui and live-window acceptance).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const require = createRequire(new URL('../../package.json', import.meta.url))
const { build } = require('esbuild')
const { parse, compileScript } = require('@vue/compiler-sfc')
const {
  NATIVE_VUE, CSSR_NATIVE, naiveEsmPlugin, nativeVuePlugin, vueSfcPlugin, createVueSfcPlugin,
} = createRequire(import.meta.url)('../helpers/native-ui-compiler.cjs')
const sdkRoot = join(dirname(fileURLToPath(import.meta.url)), '../..')
const pagePath = join(sdkRoot, 'examples/scaffold/App.vue')
const nativeBarrel = join(sdkRoot, 'vue-native/components/native/index.ts')
// `crabpad-ui` is not an installed package: the SDK build supplies it as an esbuild alias
// (project/scaffold-project.cjs). Reproduce that alias so SDK author pages resolve it.
const crabpadUiAlias = {
  name: 'crabpad-ui-alias',
  setup(build) {
    build.onResolve({ filter: /^crabpad-ui$/ }, () => ({ path: nativeBarrel }))
  },
}
const publicNames = [
  'AppAlert', 'AppButton', 'AppCard', 'AppCheckbox', 'AppConfigProvider', 'AppDropdown', 'AppForm',
  'AppInput', 'AppMessageProvider', 'AppModal', 'AppNotificationProvider', 'AppPopover', 'AppRadio',
  'AppRadioGroup', 'AppSelect', 'AppSlider', 'AppSwitch', 'AppTable', 'AppTag', 'appDarkTheme',
  'useAppMessage', 'useAppNotification',
].sort()

function bundle(contents, extraPlugins = []) {
  return build({
    absWorkingDir: sdkRoot,
    stdin: { contents, resolveDir: sdkRoot, sourcefile: 'scaffold-test-entry.js' },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'neutral',
    conditions: ['require', 'default'],
    mainFields: ['module', 'main'],
    define: {
      'process.env.NODE_ENV': '"production"',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
    target: 'es2020',
    minify: true,
    metafile: true,
    alias: { vue: NATIVE_VUE, '@css-render/vue3-ssr': CSSR_NATIVE },
    nodePaths: [join(sdkRoot, 'node_modules')],
    plugins: [crabpadUiAlias, naiveEsmPlugin, nativeVuePlugin, ...extraPlugins, vueSfcPlugin],
    logLevel: 'silent',
  })
}

function evaluate(result, globals = {}) {
  const module = { exports: {} }
  const sandbox = { module, exports: module.exports, ...globals }
  runInNewContext(result.outputFiles[0].text, sandbox, { timeout: 10000 })
  sandbox.exports = module.exports
  return sandbox
}

function assertNativeInputs(result) {
  const inputs = Object.keys(result.metafile.inputs).map((p) => p.replace(/\\/g, '/'))
  assert.equal(inputs.some((p) => p.includes('@vue/runtime-dom')), false, 'runtime-dom must stay out')
  assert.equal(inputs.some((p) => p.includes('@css-render/vue3-ssr/')), false, 'real DOM style mounting must stay out')
  for (const file of ['cssr-native.js', 'vue-native.js']) {
    assert.ok(inputs.includes(`vue-native/${file}`), `bundle must consume the SDK adapter ${file}`)
  }
  return inputs
}

function text(node) {
  if (node.nodeType === 8) return ''
  if (node.nodeType === 3) return node.__text || ''
  return (node.textContent || '') + (node.__children || []).map(text).join('')
}

function findClass(root, name) {
  if (String(root.__className || '').split(/\s+/).includes(name)) return root
  for (const child of root.__children || []) {
    const found = findClass(child, name)
    if (found) return found
  }
  return null
}

function requiredClass(root, name) {
  const node = findClass(root, name)
  assert.ok(node, `missing .${name}`)
  return node
}

function sourceDescriptor() {
  const { descriptor, errors } = parse(readFileSync(pagePath, 'utf8'), { filename: pagePath })
  assert.deepEqual(errors, [])
  return descriptor
}

test('the crabpad-ui alias resolves the SDK native barrel and exposes exactly the declared aliases', async () => {
  const result = await bundle(`
    import * as api from 'crabpad-ui'
    import * as internal from './vue-native/components/native/index.ts'
    export const names = Object.keys(api).sort()
    export const aliasesMatch = Object.keys(api).every((key) => api[key] === internal[key])
  `)
  const inputs = assertNativeInputs(result)
  assert.ok(inputs.includes('vue-native/components/native/index.ts'), 'the alias must resolve the SDK native barrel exactly once')
  assert.equal(inputs.filter((p) => p === 'vue-native/components/native/index.ts').length, 1)
  const { names, aliasesMatch } = evaluate(result).exports
  assert.deepEqual(Array.from(names), publicNames)
  assert.equal(aliasesMatch, true, 'public names must remain the original native component objects')
})

test('native runtime-dom guard still rejects a direct browser runtime import', async () => {
  await assert.rejects(
    bundle("import { createApp } from '@vue/runtime-dom'; export { createApp }"),
    /禁止.*@vue\/runtime-dom/,
  )
})

test('scaffold imports only vue and crabpad-ui, has local refs, and uses unscoped prefixed CSS', async () => {
  const descriptor = sourceDescriptor()
  assert.equal(descriptor.script, null, 'one script setup, no extra component module')
  const script = compileScript(descriptor, { id: 'scaffold-contract' })
  assert.deepEqual([...new Set(Object.values(script.imports).map((item) => item.source))].sort(), ['crabpad-ui', 'vue'])
  for (const [name, initial] of [['count', '0'], ['enabled', 'false'], ['selection', "'native'"], ['overlayOpen', 'false']]) {
    assert.match(descriptor.scriptSetup.content, new RegExp(`\\b${name}\\s*=\\s*ref(?:<[^>]+>)?\\(${initial}\\)`), `local ref ${name}`)
  }
  assert.doesNotMatch(descriptor.scriptSetup.content, /defineExpose|globalThis|\bwindow\b|\bdocument\b|\bfetch\s*\(/)
  assert.ok(descriptor.styles.length > 0)
  for (const style of descriptor.styles) {
    assert.equal(style.scoped, undefined, 'native styles are unscoped')
    const selectors = [...style.content.matchAll(/(?:^|})\s*([^{}]+)\{/g)].flatMap((match) => match[1].split(','))
    assert.ok(selectors.length > 0)
    for (const selector of selectors) assert.match(selector.trim(), /^\.scaffold-[\w-]+(?:\s|$)/, selector)
  }
  const result = await bundle("export { default } from './examples/scaffold/App.vue'")
  const inputs = assertNativeInputs(result)
  assert.equal(inputs.some((p) => p.startsWith('node_modules/pinia/')), false, 'the pure UI example must not pull the store layer')
  assert.equal(inputs.some((p) => p.includes('vue-native/runtime/starter-runtime.js')), false, 'the example page is a component, not a starter entry')
})

const pageHarness = `
  import { installPreviewTimers } from './vue-native/runtime/host-shims.js'
  import { createRenderer, nextTick } from 'vue'
  import ScaffoldApp from './examples/scaffold/App.vue'
  import { createShell, createTap } from './vue-native/runtime/ops-core.js'
  const shell = createShell()
  const timers = installPreviewTimers(shell.onError)
  const renderer = createRenderer({ patchProp: shell.patchProp, ...shell.nodeOps })
  const app = renderer.createApp(ScaffoldApp)
  app.config.errorHandler = shell.onError
  app.config.warnHandler = shell.onWarn
  const root = shell.makeRoot('ROOT')
  app.mount(root)
  export { root, nextTick, timers }
  export const tap = createTap(shell)
  export const errors = shell.errs
  export const handlers = shell.HANDLERS
  // Generic attributes are authoritative in the emitted ops, not mirrored by
  // renderer-ops.patchProp onto the fake element's getAttribute() surface.
  export const attribute = (node, key) => {
    let value = null
    for (const op of shell.ops) {
      const [kind, id, name, next] = op.split(String.fromCharCode(31))
      if (kind === 'p' && Number(id) === node.__id && name === key) value = next
    }
    return value
  }
  export const rectNodes = () => [...shell.byId.values()]
  export const stop = () => { try { app.unmount() } finally { timers.dispose() } }
`

let pageBundle
function getPageBundle() {
  return pageBundle ||= bundle(pageHarness)
}

async function withPage(run) {
  const sandbox = evaluate(await getPageBundle(), { __vlineNowMs: () => 0 })
  const harness = sandbox.exports
  try {
    await harness.nextTick()
    assert.equal(harness.errors.error, '', 'initial render errors')
    assert.equal(harness.errors.warn, '', 'initial render warnings')
    await run(harness, sandbox)
    await harness.nextTick()
    assert.equal(harness.errors.error, '', 'interaction errors')
    assert.equal(harness.errors.warn, '', 'interaction warnings')
  } finally {
    harness.stop()
  }
}

async function click(harness, name) {
  const node = requiredClass(harness.root, name)
  assert.ok(harness.tap(node.__id, '{"type":"click","x":80,"y":80}') > 0, `click .${name}`)
  await harness.nextTick()
  return node
}

test('real scaffold components render exact initial readouts and update count/switch on ordinary clicks', async () => {
  await withPage(async (harness) => {
    const { root } = harness
    requiredClass(root, 'scaffold-root')
    assert.equal(text(requiredClass(root, 'scaffold-count')), 'Count: 0')
    assert.equal(text(requiredClass(root, 'scaffold-switch-state')), 'Enabled: no')
    assert.equal(text(requiredClass(root, 'scaffold-selection')), 'Selection: Native')
    assert.ok(requiredClass(root, 'scaffold-select'))
    await click(harness, 'scaffold-increment')
    assert.equal(text(requiredClass(root, 'scaffold-count')), 'Count: 1')
    const toggle = await click(harness, 'scaffold-switch')
    assert.equal(harness.attribute(toggle, 'aria-checked'), 'true')
    assert.equal(text(requiredClass(root, 'scaffold-switch-state')), 'Enabled: yes')
    await click(harness, 'scaffold-switch')
    assert.equal(harness.attribute(toggle, 'aria-checked'), 'false')
    assert.equal(text(requiredClass(root, 'scaffold-switch-state')), 'Enabled: no')
  })
})

test('real select options appear after rect feedback and Web selection updates the readout and closes the menu', async () => {
  await withPage(async (harness, sandbox) => {
    const select = requiredClass(harness.root, 'scaffold-select')
    const trigger = requiredClass(select, 'n-base-selection')
    assert.ok(harness.tap(trigger.__id, '{"type":"click","x":80,"y":160}') > 0)
    await harness.nextTick()
    // Geometry supplied by the test is not a native-layout assertion. It only
    // drives the same RO/Follower feedback that a settled native frame supplies.
    for (let round = 0; round < 4; round++) {
      for (const node of harness.rectNodes()) {
        const classes = String(node.__className || '')
        node.__rect = /n-base-selection/.test(classes) ? [40, 140, 260, 34] : [40, 174, 260, 160]
      }
      sandbox.__vlineViewport = { w: 960, h: 640 }
      sandbox.__vlineDispatchWindow('resize')
      sandbox.__vlineFlushResizeObservers()
      await harness.nextTick()
    }
    const options = harness.rectNodes().filter((node) =>
      node.__parent && String(node.__className || '').split(/\s+/).includes('n-base-select-option'))
    assert.deepEqual(Array.from(options, text).sort(), ['Native', 'Web'])
    const web = options.find((node) => text(node) === 'Web')
    assert.ok(harness.tap(web.__id, '{"type":"click","x":80,"y":220}') > 0)
    await harness.nextTick()
    assert.equal(text(requiredClass(harness.root, 'scaffold-selection')), 'Selection: Web')
    assert.ok(text(requiredClass(harness.root, 'scaffold-select')).includes('Web'), 'select label changed')
    const menu = findClass(harness.root, 'n-base-select-menu')
    assert.ok(menu, 'leave retains the menu until native frame completion')
    let now = 0
    sandbox.__vlineNowMs = () => now
    for (const time of [16, 32]) {
      now = time
      harness.timers.pump(); await harness.nextTick()
      for (const node of harness.rectNodes()) node.__setNativeFrame?.({ transitions: [], animations: [] })
      await harness.nextTick()
    }
    assert.equal(menu.style.display, 'none', 'v-show completion ' + JSON.stringify({
      id: menu.__id, classes: menu.__className, observerCount: menu.__nativeFrames?.size,
      display: menu.style.display, timers: harness.timers.stats(), wait: harness.timers.waitMs(),
    }))
  })
})

test('local overlay opens/closes through buttons and backdrop .self rejects an inside target', async () => {
  await withPage(async (harness) => {
    const { root, handlers } = harness
    assert.equal(findClass(root, 'scaffold-backdrop'), null)
    await click(harness, 'scaffold-open')
    const backdrop = requiredClass(root, 'scaffold-backdrop')
    const dialog = requiredClass(root, 'scaffold-dialog')
    assert.equal(harness.attribute(dialog, 'role'), 'dialog')
    assert.equal(harness.attribute(dialog, 'aria-modal'), 'true')
    const selfHandler = handlers.get(backdrop.__id).onClick
    selfHandler({ type: 'click', target: dialog, currentTarget: backdrop })
    await harness.nextTick()
    assert.equal(findClass(root, 'scaffold-backdrop'), backdrop, 'inside click must not close the overlay')
    assert.equal(text(requiredClass(root, 'scaffold-count')), 'Count: 0')
    await click(harness, 'scaffold-close')
    assert.equal(findClass(root, 'scaffold-backdrop'), null)
    await click(harness, 'scaffold-increment')
    assert.equal(text(requiredClass(root, 'scaffold-count')), 'Count: 1')
    await click(harness, 'scaffold-open')
    await click(harness, 'scaffold-backdrop')
    assert.equal(findClass(root, 'scaffold-backdrop'), null)
  })
})

// `sourceSeal` is the SDK's private layout-fixture seal: only the sealed author file carries
// the digest, ordinary components stay unsealed, and the property cannot be overwritten.
test('layout source seal covers exactly the sealed fixture and stays read-only', async () => {
  const fixture = join(sdkRoot, 'reference/webref/LayoutFixture.vue')
  const digest = createHash('sha256').update(readFileSync(fixture)).digest('hex')
  const sealed = await bundle("export { default } from './reference/webref/LayoutFixture.vue'", [
    createVueSfcPlugin({ sourceSeal: fixture }),
  ])
  const sealedOutput = sealed.outputFiles[0].text
  assert.ok(sealedOutput.includes('__crabpadLayoutSourceHash'), 'the sealed fixture must carry the layout source digest')
  assert.ok(sealedOutput.includes(digest), 'the seal must be the sha256 of the exact sealed file')
  assert.match(sealedOutput, /__crabpadLayoutSourceHash.,\s*\{\s*value\s*:/, 'the seal is a data property, not a setter probe')
  const plain = await bundle("export { default } from './examples/scaffold/App.vue'", [
    createVueSfcPlugin({ sourceSeal: fixture }),
  ])
  assert.equal(plain.outputFiles[0].text.includes('__crabpadLayoutSourceHash'), false, 'only the sealed file is sealed')
})
