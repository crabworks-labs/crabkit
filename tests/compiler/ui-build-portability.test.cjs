const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const esbuild = require(path.join(__dirname, '../../node_modules/esbuild'))
const plugins = require('../helpers/native-ui-compiler.cjs')

const ROOT = path.resolve(__dirname, '../..')
const { testTempRoot } = require('../helpers/project-temp.cjs')
const DEFINE = {
  'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'true',
  __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
}

function fixture(prefix) {
  return fs.mkdtempSync(path.join(testTempRoot(ROOT), prefix))
}

function copySource(from, to) {
  const stat = fs.lstatSync(from)
  assert.equal(stat.isSymbolicLink(), false, `author fixture must not retain source links: ${from}`)
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true })
    for (const name of fs.readdirSync(from)) copySource(path.join(from, name), path.join(to, name))
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
    assert.ok(fs.readFileSync(from).equals(fs.readFileSync(to)), `copied source bytes differ: ${from}`)
  }
}

function nativeHarness(component) {
  return `
import ${JSON.stringify(path.join(ROOT, 'vue-native/runtime/host-shims.js'))}
import { createRenderer } from 'vue'
import { createShell } from ${JSON.stringify(path.join(ROOT, 'vue-native/runtime/ops-core.js'))}
import Component from ${JSON.stringify(component)}
const shell = createShell()
const root = shell.makeRoot('body')
const app = createRenderer({ patchProp: shell.patchProp, ...shell.nodeOps }).createApp(Component)
app.config.errorHandler = shell.onError
app.config.warnHandler = shell.onWarn
app.mount(root)
const text = n => (n.nodeType === 3 ? n.__text : n.textContent || '') + (n.__children || []).map(text).join('')
export const rendered = text(root)
export const errors = shell.errs
app.unmount()
`
}

for (const mode of ['native', 'product-ts', 'browser']) {
  test(`template-only SFC compiles through ${mode} with its real render contract`, async (t) => {
    const dir = fixture(`template-only-${mode}-`)
    const component = path.join(dir, 'OnlyTemplate.vue')
    fs.writeFileSync(component, '<template><section class="template-only"><span>组件无需脚本</span></section></template><style>.template-only{padding:7px}</style>')
    const browser = mode === 'browser'
    const result = await esbuild.build({
      absWorkingDir: ROOT,
      stdin: { contents: browser ? `export { default as Component } from ${JSON.stringify(component)}` : nativeHarness(component), resolveDir: ROOT },
      outfile: path.join(dir, 'entry.cjs'), bundle: true, write: false, minify: true,
      format: 'cjs', platform: browser ? 'browser' : 'neutral', target: 'es2020',
      conditions: ['require', 'default'], mainFields: ['module', 'main'], define: DEFINE,
      alias: browser ? {} : { vue: plugins.NATIVE_VUE, '@css-render/vue3-ssr': plugins.CSSR_NATIVE },
      nodePaths: [path.join(ROOT, 'node_modules')], metafile: true,
      plugins: [
        ...(!browser ? [plugins.nativeVuePlugin] : []),
        ...(mode === 'product-ts' ? [plugins.templateTsPlugin] : []),
        plugins.createVueSfcPlugin({ browserStyles: browser }),
      ],
      logLevel: 'silent',
    })
    const js = result.outputFiles.find((f) => f.path.endsWith('.cjs'))
    assert.ok(js)
    const module = { exports: {} }
    vm.runInNewContext(js.text, { module, exports: module.exports }, { timeout: 10000 })
    if (browser) {
      assert.equal(typeof module.exports.Component.render, 'function')
      const css = result.outputFiles.find((f) => f.path.endsWith('.css'))
      assert.ok(css)
      assert.match(css.text, /padding:7px/)
    } else {
      assert.equal(module.exports.rendered, '组件无需脚本')
      assert.equal(module.exports.errors.error, '')
      assert.equal(module.exports.errors.warn, '')
      assert.equal(Object.keys(result.metafile.inputs).some((file) => file.includes('@vue/runtime-dom')), false)
      assert.equal(result.outputFiles.some((f) => f.path.endsWith('.css')), false)
    }
    t.diagnostic(`Real ${mode} SFC build; fixture=${dir}`)
  })
}

test('script setup still binds an imported template-only child', async () => {
  const dir = fixture('template-child-')
  fs.writeFileSync(path.join(dir, 'Child.vue'), '<template><b>child-content</b></template>')
  const component = path.join(dir, 'Parent.vue')
  fs.writeFileSync(component, '<script setup>import Child from "./Child.vue"; const label="parent-content"</script><template><div>{{ label }}<Child /></div></template>')
  const result = await esbuild.build({
    absWorkingDir: ROOT, stdin: { contents: nativeHarness(component), resolveDir: ROOT },
    outfile: path.join(dir, 'entry.cjs'), bundle: true, write: false, minify: true,
    format: 'cjs', platform: 'neutral', conditions: ['require', 'default'], mainFields: ['module', 'main'],
    define: DEFINE, alias: { vue: plugins.NATIVE_VUE, '@css-render/vue3-ssr': plugins.CSSR_NATIVE },
    nodePaths: [path.join(ROOT, 'node_modules')],
    plugins: [plugins.nativeVuePlugin, plugins.createVueSfcPlugin()], logLevel: 'silent',
  })
  const module = { exports: {} }
  vm.runInNewContext(result.outputFiles[0].text, { module, exports: module.exports }, { timeout: 10000 })
  assert.equal(module.exports.rendered, 'parent-contentchild-content')
  assert.equal(module.exports.errors.error, '')
  assert.equal(module.exports.errors.warn, '')
})
