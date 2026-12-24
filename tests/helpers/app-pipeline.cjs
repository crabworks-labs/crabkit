'use strict'
// Pure-fiction application fixtures for the SDK application pipeline tests (project/app-*.cjs).
const fs = require('node:fs')
const path = require('node:path')
const { ownedScratch } = require('./cargo-target.cjs')

function write(file, content = 'fixture\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

function fakeSdkRoot(root) {
  const sdkRoot = path.join(root, 'sdk')
  const native = path.join(sdkRoot, '.artifacts', 'crabpad-sdk', 'starter', 'native')
  fs.mkdirSync(native, { recursive: true })
  return { sdkRoot, native }
}

// Writes a throwaway application project (config + entry + Cargo manifest + fake SDK kit) into the
// selected target's tmp area and returns its paths. Nothing here is a real product.
function applicationFixture(t, config = {}, { manifest } = {}) {
  const root = ownedScratch(t, 'app-pipeline-')
  write(path.join(root, 'src', 'main.js'), 'export default {}\n')
  write(path.join(root, 'Cargo.toml'), manifest ?? '[package]\nname = "fixture-app"\nversion = "0.1.0"\nedition = "2021"\n')
  write(path.join(root, 'crabpad.config.cjs'),
    `module.exports = ${JSON.stringify({ entry: 'src/main.js', ...config }, null, 2)}\n`)
  const { sdkRoot, native } = fakeSdkRoot(root)
  return { root, sdkRoot, native, target: path.join(root, 'target') }
}

function loadApplicationFixture(t, config = {}, { manifest, load = {} } = {}) {
  const fixture = applicationFixture(t, config, { manifest })
  const { loadApplicationConfig } = require('../../project/app-config.cjs')
  const app = loadApplicationConfig(fixture.root, {
    env: { CARGO_TARGET_DIR: 'target' }, sdkRoot: fixture.sdkRoot, verifySdk: false, ...load,
  })
  return { ...fixture, app }
}

module.exports = { write, fakeSdkRoot, applicationFixture, loadApplicationFixture }
