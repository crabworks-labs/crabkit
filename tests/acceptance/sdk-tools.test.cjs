'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = require('../helpers/repository-root.cjs')

test('SDK-generic modules live in SDK directories, not a retired profile directory', () => {
  assert.equal(fs.existsSync(path.join(root, 'crabkit')), false, 'crabkit/ is retired')
  for (const file of [
    'export/create-scaffold.cjs', 'project/scaffold-project.cjs', 'project/scaffold-package.cjs',
    'vue-native/runtime/starter-runtime.js', 'build/ui-build-plugins.cjs', 'testing/node-test-gate.cjs',
    'build/build-paths.cjs', 'build/clean-target.cjs', 'build/sdk-test-state.cjs', 'build/build-policy.cjs',
    'check/test.cjs', 'reference/png.cjs', 'reference/build-layoutref.cjs',
    'reference/webref/layout-cases.cjs',
    'tools/generate/gen-icon.py', 'tools/vue-nativec/extract-naive.mjs', 'tools/vue-nativec/radio-decoration.mjs',
    'tools/vue-nativec/tbl.mjs',
  ]) {
    assert.ok(fs.existsSync(path.join(root, file)), file)
  }
})

test('product-specific tools and scripts never enter the SDK repository', () => {
  for (const file of [
    'tools/asr/model-presets.py', 'tools/check/coverage-tools.py', 'tools/generate/port-fns.py',
    'build/build-ui.cjs', 'build/seal-bundles.cjs', 'build/release.cjs', 'check/verify.cjs',
    'lib/release-names.cjs', 'package/package-app.cjs', 'package/build-installer-legacy.cjs',
    'package/publish-release.cjs', 'reference/build-webref.cjs', 'reference/check-webref.cjs',
  ]) {
    assert.equal(fs.existsSync(path.join(root, file)), false, `product file must not enter the SDK: ${file}`)
  }
  for (const directory of ['backend', 'packages', 'ui']) {
    assert.equal(fs.existsSync(path.join(root, directory)), false,
      `product directory must not exist in the SDK: ${directory}`)
  }
})
