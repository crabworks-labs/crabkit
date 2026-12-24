'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { resolveApplicationBuildPaths, resolveSdkBuildPaths, resolveVerificationBuildPaths, assertPlainTree } = require('../../build/build-paths.cjs')
const { testTempRoot } = require('../../tests/helpers/project-temp.cjs')

const ROOT = path.resolve(__dirname, '../..')

test('build paths are checkout-rooted for unset, empty, relative and absolute target values', () => {
  const base = path.resolve(ROOT, 'target/tmp/path-fixture')
  for (const selected of [undefined, '', 'target/tmp/path-fixture', base]) {
    const result = resolveApplicationBuildPaths(ROOT, '', { CARGO_TARGET_DIR: selected })
    const expected = selected ? path.resolve(ROOT, selected) : path.join(ROOT, 'target')
    assert.equal(result.target, expected)
    assert.equal(result.bundles, path.join(expected, 'bundles'))
    assert.equal(result.distribution, path.join(expected, 'dist-app'))
    // Package names are added by the application config, never by the SDK path resolver.
    assert.equal(result.package, undefined)
    assert.equal(result.installer, path.join(expected, 'installer'))
    assert.equal(result.deliverables, path.join(expected, 'release'))
    assert.equal(result.productManifest, undefined)
  }
})

test('application and verification paths share the repository target and refuse source directories', () => {
  for (const selected of [undefined, '', 'target', path.join(ROOT, 'target')]) {
    for (const resolve of [resolveApplicationBuildPaths, resolveVerificationBuildPaths]) {
      const result = resolve(ROOT, '', { CARGO_TARGET_DIR: selected })
      assert.equal(result.target, path.join(ROOT, 'target'))
      assert.equal(result.distribution, path.join(ROOT, 'target/dist-app'))
    }
    assert.equal(resolveSdkBuildPaths(ROOT, { CARGO_TARGET_DIR: selected }).target, path.join(ROOT, 'target'))
  }
  for (const selected of ['crates', 'build', 'vue-native', 'project', 'tests', '.tmp']) {
    assert.throws(() => resolveApplicationBuildPaths(ROOT, '', { CARGO_TARGET_DIR: selected }), /source|under|overlap/)
  }
  const selected = 'target/custom-app'
  assert.equal(resolveApplicationBuildPaths(ROOT, '', { CARGO_TARGET_DIR: selected }).target, path.join(ROOT, selected))
  assert.equal(resolveVerificationBuildPaths(ROOT, { CARGO_TARGET_DIR: selected }).target, path.join(ROOT, selected))
})

test('SDK paths resolve relative to the SDK repository and reject source-owned targets', () => {
  const expected = path.join(ROOT, 'target')
  for (const selected of [undefined, '', 'target', expected]) {
    assert.equal(resolveSdkBuildPaths(ROOT, { CARGO_TARGET_DIR: selected }).target, expected)
  }
  for (const selected of ['.', '..', 'crates/crabpad-runtime', 'vue-native', 'tests', 'tools']) {
    assert.throws(() => resolveSdkBuildPaths(ROOT, { CARGO_TARGET_DIR: selected }), /cannot|source|root|ancestor/)
  }
  const isolated = path.join(path.dirname(ROOT), 'test-build-target')
  assert.equal(resolveSdkBuildPaths(ROOT, { CARGO_TARGET_DIR: isolated }).target, isolated)
})

test('target path rejects root, repository, ancestor, and source-owned directories', () => {
  for (const target of ['.', '..', 'crates', 'build', 'vue-native/runtime', 'tools', '.tmp/evidence', 'project', 'tests/acceptance']) {
    assert.throws(() => resolveApplicationBuildPaths(ROOT, '', { CARGO_TARGET_DIR: target }), /cannot|source|root|repository/i, target)
  }
})

test('package output must stay under the selected target and cannot overlap build inputs', () => {
  for (const output of ['outside', 'target', 'target/release', 'target/release/pkg', 'target/bundles', 'target/bundles/pkg']) {
    assert.throws(() => resolveApplicationBuildPaths(ROOT, output, {}), /under|overlap|input/i, output)
  }
  const result = resolveApplicationBuildPaths(ROOT, 'target/tmp/custom-dist', {})
  assert.equal(result.distribution, path.join(ROOT, 'target/tmp/custom-dist'))
})

test('cleanup rejects a symlink/reparse entry before descending into build outputs', t => {
  const fs = require('node:fs')
  const temp = fs.mkdtempSync(path.join(testTempRoot(ROOT), 'build-path-link-'))
  const target = path.join(temp, 'target')
  const outside = path.join(temp, 'outside')
  fs.mkdirSync(target); fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep')
  try {
    fs.symlinkSync(outside, path.join(target, 'linked'), 'junction')
    assert.throws(() => assertPlainTree(target), /link|reparse/i)
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep')
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})
test('cleanup follows linked ancestors (user layout) while refusing linked entries inside the tree', t => {
  const fs = require('node:fs')
  const temp = fs.mkdtempSync(path.join(testTempRoot(ROOT), 'build-path-parent-link-'))
  const real = path.join(temp, 'real')
  const alias = path.join(temp, 'alias')
  const outside = path.join(temp, 'outside')
  fs.mkdirSync(real)
  fs.mkdirSync(outside)
  try {
    fs.symlinkSync(real, alias, 'junction')
    assert.doesNotThrow(() => assertPlainTree(path.join(alias, 'target')), 'a linked ancestor is the user\'s layout, not a build-path error')
    fs.symlinkSync(outside, path.join(real, 'inner'), 'junction')
    assert.throws(() => assertPlainTree(alias), /link|reparse/i, 'linked entries inside the tree are still refused')
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})
