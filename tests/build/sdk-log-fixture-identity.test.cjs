'use strict'
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { sourceIdentity, INPUTS } = require('../../sdk-artifact.cjs')

let directory, base
// Files that may only ever live in an application repository. They sit beside the SDK in a
// developer's workspace but are not SDK inputs, so editing them must never invalidate an SDK artifact.
const APPLICATION_FILES = [
  'app/Cargo.toml',
  'app/crates/acme-app/src/lib.rs',
  'app/crates/acme-app/src/vline/author-style.tbl',
  'app/ui/src/App.vue',
  'app/ui/src/components/LogViewer.vue',
  'app/ui/src/native/editor-shim.js',
  'app/tests/helpers/workspace-temp.cjs',
]
const SDK_FILES = [
  'crates/crabkit-runtime/src/lib.rs',
  'vue-native/components/AppTitleBar.vue',
  'vue-native/components/native/index.ts',
  'Cargo.lock',
]

before(() => {
  assert.ok(process.env.CRABKIT_TEST_TMP, 'Test fixtures must use selected target/tmp')
  directory = fs.mkdtempSync(path.join(process.env.CRABKIT_TEST_TMP, 'sdk-decouple-identity-'))
  base = path.join(directory, 'base')
  for (const input of INPUTS) {
    const target = path.join(base, input)
    if (path.extname(input)) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, 'fixture\n')
    } else fs.mkdirSync(target, { recursive: true })
  }
  for (const file of [...APPLICATION_FILES, ...SDK_FILES]) {
    fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true })
    fs.writeFileSync(path.join(base, file), 'original\n')
  }
})
after(() => fs.rmSync(directory, { recursive: true, force: true }))

for (const input of APPLICATION_FILES) {
  test(`SDK identity stays decoupled from product source ${input}`, () => {
    const root = fs.mkdtempSync(path.join(directory, 'product-'))
    fs.cpSync(base, root, { recursive: true })
    const before = sourceIdentity(root)
    fs.appendFileSync(path.join(root, input), 'product edit\n')
    assert.equal(sourceIdentity(root), before, 'Product edits must not invalidate SDK identity or force sdk:build')
  })
}

for (const input of SDK_FILES) {
  test(`SDK identity invalidates when SDK source ${input} changes`, () => {
    const root = fs.mkdtempSync(path.join(directory, 'sdk-'))
    fs.cpSync(base, root, { recursive: true })
    const before = sourceIdentity(root)
    fs.appendFileSync(path.join(root, input), 'sdk edit\n')
    assert.notEqual(sourceIdentity(root), before, 'SDK source edits must invalidate SDK identity')
  })
}
