'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const ROOT = require('../helpers/repository-root.cjs')
const { artifactDirectory, loadPackagedArtifact } = require('../../sdk-artifact.cjs')
const { testTempRoot } = require('../helpers/project-temp.cjs')

test('SDK crates share the npm version and internal path dependencies declare registry versions', () => {
  const result = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  const metadata = JSON.parse(result.stdout)
  const npmVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
  const expected = new Set(['crabkit-assets', 'crabkit-runtime', 'crabkit-stylec', 'crabkit-audio'])
  const packages = metadata.packages.filter(pkg => expected.has(pkg.name))
  assert.equal(packages.length, expected.size)
  for (const pkg of packages) assert.equal(pkg.version, npmVersion, pkg.name)
  for (const pkg of packages) {
    const manifest = fs.readFileSync(path.join(ROOT, 'crates', pkg.name, 'Cargo.toml'), 'utf8')
    assert.match(manifest, /^version\.workspace\s*=\s*true\s*$/m)
    assert.match(manifest, /^publish\s*=\s*false\s*$/m)
  }
  for (const name of ['crabkit-runtime', 'crabkit-stylec']) {
    const pkg = packages.find(row => row.name === name)
    const dependencies = pkg.dependencies.filter(row => row.name === 'crabkit-assets')
    assert.ok(dependencies.length, `${name} must retain its local build dependency`)
    for (const dependency of dependencies) {
      assert.ok(dependency.path, `${name} must retain its local build path`)
      assert.notEqual(dependency.req, '*', `${name} must declare a registry version requirement`)
      assert.match(dependency.req, /0\.1\.0/)
    }
  }
})

test('packaged SDK receipt identity must be a lowercase SHA-256 digest', t => {
  const sdkRoot = fs.mkdtempSync(path.join(testTempRoot(ROOT), 'packaged-sdk-'))
  t.after(() => fs.rmSync(sdkRoot, { recursive: true, force: true }))
  const directory = artifactDirectory(sdkRoot)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'sdk.manifest.json'), JSON.stringify({ identity: 'A'.repeat(64) }))
  assert.throws(() => loadPackagedArtifact(sdkRoot), /lowercase SHA-256/)
})

test('npm manifest remains private and allowlists only runtime package inputs', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@crabworks-labs/crabkit')
  assert.equal(manifest.version, '0.1.0')
  assert.equal(manifest.private, true)
  const files = manifest.files.map(entry => entry.replace(/\/$/, ''))
  for (const root of ['package.json', 'README.md', 'crabkit-build.cjs', 'sdk-artifact.cjs', 'cli', 'project',
    'build', 'testing', 'licenses', 'export/cargo-licenses.cjs', 'vue-native', 'templates', '.artifacts/crabkit']) {
    assert.ok(files.includes(root), `missing npm file allowlist root: ${root}`)
  }
  for (const forbidden of ['Cargo.toml', 'Cargo.lock', '.cargo', 'crates', 'tests', 'target', 'node_modules']) {
    assert.equal(files.includes(forbidden), false, `forbidden npm root: ${forbidden}`)
  }
})

test('package entry validator rejects path escapes and Rust source trees', () => {
  const { allowedPackageEntry } = require('../../cli/verify-sdk-package.cjs')
  for (const entry of ['package.json', 'cli/crabkit.cjs', 'project/app-config.cjs',
    '.artifacts/crabkit/sdk.manifest.json', '.artifacts/crabkit/starter/native/crabkit-native.exe']) {
    assert.equal(allowedPackageEntry(entry), true, entry)
  }
  for (const entry of ['Cargo.toml', 'Cargo.lock', '.cargo/config.toml', 'crates/crabkit-runtime/Cargo.toml',
    'tests/package/sdk-package.test.cjs', 'target/release/file.exe', '../outside.txt', 'cli/../Cargo.toml']) {
    assert.equal(allowedPackageEntry(entry), false, entry)
  }
})

test('package verifier fails closed when required exported SDK files are absent', t => {
  const { verifySdkPackage } = require('../../cli/verify-sdk-package.cjs')
  const selected = path.resolve(ROOT, process.env.CARGO_TARGET_DIR || 'target')
  fs.mkdirSync(path.join(selected, 'tmp'), { recursive: true })
  const fixture = fs.mkdtempSync(path.join(selected, 'tmp', 'sdk-package-missing-'))
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }))
  fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({
    name: '@crabworks-labs/crabkit', version: '0.1.0', private: true,
  }))
  assert.throws(() => verifySdkPackage({ sdkRoot: fixture, env: { ...process.env, CARGO_TARGET_DIR: 'target' } }),
    /npm package is missing required entry/)
  assert.equal(fs.existsSync(path.join(fixture, 'target', 'tmp', 'crabworks-labs-crabkit-0.1.0.tgz')), false)
  assert.equal(fs.existsSync(path.join(fixture, 'target', 'tmp', 'crabworks-labs-crabkit-0.1.0.npm.json')), false)
})
