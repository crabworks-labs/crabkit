'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { applicationFixture, loadApplicationFixture, write } = require('../helpers/app-pipeline.cjs')
const {
  loadApplicationConfig, readCargoManifest, packageNames, relativePath, packageRelativePath, OUTPUT_TOKEN,
} = require('../../project/app-config.cjs')
const sdkArtifact = require('../../sdk-artifact.cjs')

function validConfig() {
  return {
    rust: { binaries: ['fixture-app'], tools: ['fixture-tool'], styleTables: [] },
    assets: {
      trees: [{ source: 'assets/models', destination: 'models', skip: ['skip.bin'], require: ['weights/model.bin'] }],
      files: [{ source: 'assets/readme.txt', destination: 'README.md' }],
      texts: [{ destination: 'Data/marker.txt', content: 'fixture\n' }],
      plugins: [{ source: 'assets/plugins/sample', destination: 'plugins/sample' }],
      steps: [{ name: 'prepare-assets', command: 'node', args: ['tools/prepare.cjs'], env: { FIXTURE: '1' } }],
    },
    verifyGates: [
      { name: 'fixture gate', command: 'node', args: ['tests/gate.cjs'] },
      { name: 'check-binary', command: 'fixture-check.exe', args: ['--root', '{app}'] },
    ],
    nodeTests: { roots: ['tests'], timeoutMs: 120000 },
    licenses: { declared: ['fixture-license@1.0.0'] },
    installer: { language: 'assets/setup.isl', readme: 'assets/readme.txt', compile: false, uncompressed: ['weights'] },
    build: { maxRunMinutes: 10, minFreeMemoryMb: 4096, nodeModules: 'ui/node_modules' },
  }
}

function expectInvalid(fn, pattern) {
  assert.throws(fn, error => {
    assert.equal(error.code, 'INVALID_APP_CONFIG')
    assert.match(error.message, pattern)
    return true
  })
}

test('a valid application config becomes frozen, resolved build inputs', t => {
  const { root, app, target, sdkRoot } = loadApplicationFixture(t, validConfig())
  assert.equal(app.root, path.resolve(root))
  assert.equal(app.configFile, path.join(root, 'crabkit.config.cjs'))
  assert.equal(app.entryFile, path.join(root, 'src', 'main.js'))
  assert.equal(app.iconFile, null)
  assert.equal(app.sdk.root, sdkRoot)
  assert.equal(Object.isFrozen(app), true)

  assert.deepEqual(app.rust, {
    manifestFile: path.join(root, 'Cargo.toml'), name: 'fixture-app', version: '0.1.0',
    binaries: ['fixture-app'], tools: ['fixture-tool'], tests: ['fixture-app'], runArgs: ['--root'], styleTables: [],
  })

  assert.deepEqual(app.assets.trees, [{
    source: path.join(root, 'assets', 'models'), destination: 'models', skip: ['skip.bin'], require: ['weights/model.bin'],
  }])
  assert.deepEqual(app.assets.files, [{ source: path.join(root, 'assets', 'readme.txt'), destination: 'README.md' }])
  assert.deepEqual(app.assets.texts, [{ destination: 'Data/marker.txt', content: 'fixture\n' }])
  assert.deepEqual(app.assets.plugins, [{
    source: path.join(root, 'assets', 'plugins', 'sample'), destination: 'plugins/sample', manifest: 'plugin.json',
  }])
  assert.deepEqual(app.assets.steps, [{
    name: 'prepare-assets', command: 'node', args: ['tools/prepare.cjs'], env: { FIXTURE: '1' },
  }])

  assert.deepEqual(app.verifyGates, [
    { name: 'fixture gate', command: 'node', args: ['tests/gate.cjs'], env: {} },
    { name: 'check-binary', command: 'fixture-check.exe', args: ['--root', '{app}'], env: {} },
  ])
  assert.deepEqual(app.nodeTests, { roots: [path.join(root, 'tests')], timeoutMs: 120000 })
  assert.deepEqual(app.licenses, { approval: null, sources: null, assetIndex: null, declared: ['fixture-license@1.0.0'] })
  assert.deepEqual(app.installer, {
    language: path.join(root, 'assets', 'setup.isl'), readme: path.join(root, 'assets', 'readme.txt'),
    icon: null, config: null, compile: false, uncompressed: ['weights'],
  })
  assert.equal(app.build.minFreeMemoryMb, 4096)
  assert.equal(app.build.maxRunMinutes, 10)
  assert.equal(app.build.nodeModules, path.join(root, 'ui', 'node_modules'))

  assert.equal(app.paths.target, target)
  assert.equal(app.paths.deliverables, path.join(target, 'release'))
  assert.equal(app.paths.distribution, path.join(target, 'dist-app'))
  assert.equal(app.paths.installer, path.join(target, 'installer'))
  assert.equal(app.paths.packageName, 'fixture-app-app-v0.1.0')
  assert.equal(app.paths.package, path.join(target, 'dist-app', 'fixture-app-app-v0.1.0'))
  assert.equal(app.paths.archive, path.join(target, 'dist-app', 'fixture-app-app-v0.1.0.zip'))
  assert.equal(app.paths.installerFile, path.join(target, 'installer', 'fixture-app-app-v0.1.0.exe'))
})

test('an application config without optional sections gets the documented defaults', t => {
  const { root, app } = loadApplicationFixture(t, { rust: { binaries: ['fixture-app'] } })
  assert.deepEqual(app.rust.tests, ['fixture-app'])
  assert.deepEqual(app.rust.runArgs, ['--root'])
  assert.deepEqual(app.rust.styleTables, [])
  assert.equal(app.installer, null)
  assert.deepEqual(app.nodeTests, { roots: [path.join(root, 'tests')] })
  assert.deepEqual(app.verifyGates, [])
  assert.deepEqual(app.assets, { steps: [], trees: [], files: [], texts: [], plugins: [] })
  assert.equal(app.build.nodeModules, path.join(root, 'node_modules'))
  assert.equal(app.licenses.declared.length, 0)
})

test('installer.appId preserves an explicit GUID for stable application upgrades', t => {
  const appId = '0E620ADA-667F-494D-A204-EF88DF0E566A'
  const { app } = loadApplicationFixture(t, {
    ...validConfig(),
    installer: { ...validConfig().installer, appId },
  })
  assert.equal(app.installer.appId, appId)
})

test('installer.appId rejects malformed explicit GUIDs during config loading', t => {
  const fixture = applicationFixture(t, {
    ...validConfig(),
    installer: { ...validConfig().installer, appId: '{not-a-guid}' },
  })
  expectInvalid(() => loadApplicationConfig(fixture.root, {
    env: { CARGO_TARGET_DIR: 'target' }, sdkRoot: fixture.sdkRoot,
  }), /Invalid installer\.appId in crabkit\.config\.cjs: expected a GUID in 8-4-4-4-12 hexadecimal format/)
})

test('rust.styleTables keeps its declared contract, including output kind and tool', t => {
  const { app } = loadApplicationFixture(t, {
    rust: {
      binaries: ['fixture-app'],
      styleTables: [
        { label: 'author', checkedIn: 'ui/author.tbl', tool: 'stylec', args: ['--compile-ui', 'ui/src', '--out', '{outDir}', '--json', '{jsonOut}'] },
        { label: 'report', checkedIn: 'ui/report.json', tool: 'node', command: 'tools/report.cjs', args: [], output: 'json' },
        { label: 'extra', checkedIn: 'ui/extra.tbl', tool: 'check', command: 'fixture-check.exe', args: [] },
      ],
    },
  })
  assert.equal(app.rust.styleTables.length, 3)
  assert.equal(app.rust.styleTables[0].output, 'table')
  assert.equal(app.rust.styleTables[0].checkedIn, path.join(app.root, 'ui', 'author.tbl'))
  assert.equal(app.rust.styleTables[1].output, 'json')
  assert.equal(app.rust.styleTables[1].command, 'tools/report.cjs')
  assert.equal(app.rust.styleTables[2].tool, 'check')
  assert.equal(OUTPUT_TOKEN, '{outDir}')
})

test('unknown fields and unsafe values are rejected with INVALID_APP_CONFIG', t => {
  const run = config => {
    const fixture = applicationFixture(t, config)
    return () => loadApplicationConfig(fixture.root, { env: { CARGO_TARGET_DIR: 'target' }, sdkRoot: fixture.sdkRoot })
  }
  expectInvalid(run({ rust: { binaries: ['fixture-app'], secret: true } }), /Invalid rust in crabkit\.config\.cjs: unknown field secret/)
  expectInvalid(run({ assets: { trees: [{ source: 'assets', destination: 'models', skip: ['a/b'] }] } }),
    /Invalid assets\.trees\[0\]\.skip in crabkit\.config\.cjs: expected a bare name, got a\/b/)
  expectInvalid(run({ verifyGates: [{ name: 'dup', command: 'node' }, { name: 'dup', command: 'node' }] }),
    /Invalid verifyGates in crabkit\.config\.cjs: duplicate gate dup/)
  expectInvalid(run({ installer: { uncompressed: ['weights/'] } }),
    /Invalid installer\.uncompressed in crabkit\.config\.cjs: expected a package-relative directory without a trailing separator/)
  expectInvalid(run({ installer: { uncompressed: ['weights', 'weights'] } }),
    /Invalid installer\.uncompressed in crabkit\.config\.cjs: duplicate directory weights/)
  expectInvalid(run({ rust: { manifest: '../Cargo.toml' } }),
    /Invalid rust\.manifest in crabkit\.config\.cjs: path may not contain \. or \.\./)
  expectInvalid(run({ rust: { binaries: ['fixture-app'], styleTables: [{ label: 'x', checkedIn: 'a.tbl', tool: 'unknown' }] } }),
    /Invalid rust\.styleTables\[0\]\.tool in crabkit\.config\.cjs: expected stylec, check or node/)
  expectInvalid(run({ assets: { texts: [{ destination: 'a.txt', content: '' }] } }),
    /Invalid assets\.texts\[0\]\.content in crabkit\.config\.cjs: expected a non-empty string/)
  expectInvalid(run({ rust: { binaries: ['not a crate'] } }), /Invalid rust\.binaries in crabkit\.config\.cjs: invalid crate name not a crate/)
})

test('relative paths stay inside the application root and package paths always use forward slashes', () => {
  const root = path.resolve('fixture-root')
  assert.equal(relativePath(root, 'a\\b/c.txt', 'section'), path.resolve(root, 'a\\b/c.txt'))
  assert.equal(packageRelativePath('a\\b//c.txt', 'section'), 'a/b/c.txt')
  for (const bad of ['', ' ', '.', '..', '../out', '/abs', 'C:\\abs', 'a/../b', 'a/./b', 'nul\0byte']) {
    assert.throws(() => relativePath(root, bad, 'section'), error => error.code === 'INVALID_APP_CONFIG', bad)
    assert.throws(() => packageRelativePath(bad, 'section'), error => error.code === 'INVALID_APP_CONFIG', bad)
  }
  assert.throws(() => relativePath(root, 42, 'section'), /expected a relative path, got 42/)
  assert.throws(() => packageRelativePath(undefined, 'section'), /expected a relative package path, got undefined/)
})

test('readCargoManifest reads only [package] name and version', t => {
  const root = applicationFixture(t, {}).root
  const file = path.join(root, 'Cargo.toml')
  write(file, '[package]\nname = "fixture-app" # inline comment\nversion = "1.2.3"\n\n[dependencies]\nname = "ignored"\nversion = "9.9.9"\n')
  assert.deepEqual(readCargoManifest(file), { name: 'fixture-app', version: '1.2.3' })

  write(file, '[dependencies]\nserde = "1"\n')
  assert.throws(() => readCargoManifest(file), /Rust manifest package name is missing or invalid:/)
  write(file, '[package]\nname = "fixture-app"\n')
  assert.throws(() => readCargoManifest(file), /Rust manifest package version is missing or invalid:/)
  assert.throws(() => readCargoManifest(path.join(root, 'missing.toml')), /Rust manifest is missing:/)
})

test('packageNames derives the package, archive and installer names from the manifest', () => {
  assert.deepEqual(packageNames({ name: 'fixture-app', version: '1.2.3' }), {
    package: 'fixture-app-app-v1.2.3', archive: 'fixture-app-app-v1.2.3.zip', installer: 'fixture-app-app-v1.2.3.exe',
  })
})

test('an unbuilt SDK kit is reported with the path that is missing', t => {
  const fixture = applicationFixture(t, { rust: { binaries: ['fixture-app'] } })
  const missing = path.join(fixture.root, 'absent-sdk')
  assert.throws(
    () => loadApplicationConfig(fixture.root, { env: { CARGO_TARGET_DIR: 'target' }, sdkRoot: missing }),
    error => error.message.includes(`Verified SDK kit is missing: ${path.join(missing, '.artifacts', 'crabkit', 'starter', 'native')}`)
      && error.message.includes('Build the SDK first'),
  )
})

test('receipt-verified npm SDK root works without Cargo source inputs', t => {
  const fixture = applicationFixture(t, validConfig())
  write(path.join(fixture.sdkRoot, 'package.json'), JSON.stringify({ name: '@crabworks-labs/crabkit', version: '0.1.0' }))
  const seed = path.join(fixture.root, 'sdk-seed')
  write(path.join(seed, 'starter/native/crabkit-native.exe'), Buffer.from('MZ native fixture\n'))
  write(path.join(seed, 'starter/native/crabkit-stylec.exe'), Buffer.from('MZ stylec fixture\n'))
  const identity = 'a'.repeat(64)
  sdkArtifact.publishArtifact(fixture.sdkRoot, seed, identity)

  const load = () => loadApplicationConfig(fixture.root, {
    env: { CARGO_TARGET_DIR: 'target' }, sdkRoot: fixture.sdkRoot, verifySdk: true,
  })
  assert.equal(load().sdk.artifact, sdkArtifact.artifactDirectory(fixture.sdkRoot))
  write(path.join(fixture.sdkRoot, '.artifacts/crabkit/starter/native/crabkit-native.exe'), Buffer.from('tampered\n'))
  assert.throws(load, /SDK payload integrity mismatch/)
})

test('npm-packed CLI init reads its starter beneath .artifacts/crabkit', t => {
  const { spawnSync } = require('node:child_process')
  const { inventoryStarter } = require('../../cli/starter.cjs')
  const fixture = applicationFixture(t, validConfig())
  const packageRoot = fixture.sdkRoot
  fs.mkdirSync(path.join(packageRoot, 'cli'), { recursive: true })
  fs.copyFileSync(path.join(__dirname, '..', '..', 'cli', 'crabkit.cjs'), path.join(packageRoot, 'cli', 'crabkit.cjs'))
  fs.copyFileSync(path.join(__dirname, '..', '..', 'cli', 'starter.cjs'), path.join(packageRoot, 'cli', 'starter.cjs'))
  const artifactRoot = path.join(packageRoot, '.artifacts', 'crabkit')
  const starter = path.join(artifactRoot, 'starter')
  for (const [relative, bytes] of [
    ['native/crabkit-native.exe', Buffer.from('MZ native fixture\n')],
    ['native/crabkit-stylec.exe', Buffer.from('MZ stylec fixture\n')],
    ['native/components.tbl', Buffer.from('fixture components\n')],
  ]) write(path.join(starter, relative), bytes)
  const desktopTemplate = path.join(artifactRoot, 'templates', 'desktop-shell')
  write(path.join(desktopTemplate, 'crabkit.config.cjs'), 'module.exports = {}\n')
  write(path.join(desktopTemplate, 'src/App.vue'), '<template><main /></template>\n')
  write(path.join(artifactRoot, 'starter.manifest.json'), `${JSON.stringify({
    version: 1,
    files: inventoryStarter(starter),
    templates: { 'desktop-shell': inventoryStarter(desktopTemplate) },
  })}\n`)
  const output = path.join(fixture.root, 'created-starter')
  const result = spawnSync(process.execPath, [path.join(packageRoot, 'cli', 'crabkit.cjs'), 'init', output], {
    cwd: packageRoot, env: { ...process.env }, encoding: 'utf8', windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  for (const file of ['native/crabkit-native.exe', 'native/crabkit-stylec.exe', 'native/components.tbl']) {
    assert.equal(fs.lstatSync(path.join(output, file), { throwIfNoEntry: false })?.isFile(), true, file)
  }
  assert.equal(fs.existsSync(path.join(output, 'INCOMPLETE.txt')), false)
  const desktopOutput = path.join(fixture.root, 'created-desktop-shell')
  const desktop = spawnSync(process.execPath, [path.join(packageRoot, 'cli', 'crabkit.cjs'), 'init', desktopOutput,
    '--template', 'desktop-shell'], { cwd: packageRoot, env: { ...process.env }, encoding: 'utf8', windowsHide: true })
  assert.equal(desktop.status, 0, desktop.stderr)
  assert.equal(fs.readFileSync(path.join(desktopOutput, 'crabkit.config.cjs'), 'utf8'), 'module.exports = {}\n')
  assert.equal(fs.readFileSync(path.join(desktopOutput, 'src/App.vue'), 'utf8'), '<template><main /></template>\n')
})
