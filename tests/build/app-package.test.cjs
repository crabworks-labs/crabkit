'use strict'
// Packaging is exercised against a pure-fiction application: the license writers (which read the
// npm/Cargo dependency graph) are replaced by recorders, while every file copy, the staging/rollback
// logic and the Windows tar.exe archive round trip are the real implementation.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { ownedScratch } = require('../helpers/cargo-target.cjs')
const { write } = require('../helpers/app-pipeline.cjs')

const PROJECT = path.resolve(__dirname, '../../project')
const STAMPS = Object.freeze({ now: '2026-12-23T00:00:00.000Z', buildId: 'gen-20261223a' })

const stubs = { captureCargo: [], writeDistribution: [], jsPackages: [], cargoPackages: [] }
function installStub(relative, exports) {
  const resolved = require.resolve(path.join(PROJECT, relative))
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports }
}
installStub('../export/cargo-licenses.cjs', {
  cargoPackages: (root, name) => { const value = { root, name }; stubs.cargoPackages.push(value); return value },
})
installStub('../licenses/license-materials.cjs', {
  captureCargo: input => { stubs.captureCargo.push(input) },
  writeDistribution: input => {
    stubs.writeDistribution.push(input)
    return { packages: [{ ecosystem: 'npm', name: 'fixture-pkg' }], missing: [] }
  },
})
installStub('../licenses/audit-scaffold-licenses.cjs', {
  jsPackages: (metafile, options) => {
    stubs.jsPackages.push({ metafile, options })
    return [{ ecosystem: 'npm', name: 'fixture-pkg' }]
  },
  declaredPackages: () => [],
})
installStub('../licenses/cargo-source.cjs', {
  sha256: bytes => crypto.createHash('sha256').update(bytes).digest('hex'),
})
const { packageApplication, resolveBuildOutput } = require(path.join(PROJECT, 'app-package.cjs'))

function resetStubs() {
  for (const list of Object.values(stubs)) list.length = 0
}

function packageFixture(t) {
  const root = ownedScratch(t, 'app-package-')
  const target = path.join(root, 'target')
  const buildOutput = path.join(target, 'build', STAMPS.buildId)
  const distribution = path.join(target, 'dist-app')
  const packageName = 'fixture-app-app-v0.1.0'
  const sdkNative = path.join(root, 'sdk', '.artifacts', 'crabpad-sdk', 'starter', 'native')

  write(path.join(target, 'current.txt'), `${STAMPS.buildId}\n`)
  write(path.join(buildOutput, 'app.cjs'), 'console.log("fixture")\n')
  write(path.join(buildOutput, 'author.tbl'), 'author-tbl\n')
  write(path.join(buildOutput, 'components.tbl'), 'component-tbl\n')
  write(path.join(buildOutput, 'build-id.txt'), `${STAMPS.buildId}\n`)
  write(path.join(buildOutput, 'native.config.json'), '{"window":{"title":"Fixture"}}\n')
  write(path.join(buildOutput, 'assets.manifest.json'), JSON.stringify({ buildId: STAMPS.buildId, assets: [] }))
  write(path.join(buildOutput, 'metafile.json'), JSON.stringify({ absWorkingDir: root, inputs: {} }))
  write(path.join(buildOutput, 'fonts', 'fixture.ttf'), 'font-bytes\n')
  write(path.join(target, 'release', 'fixture-app.exe'), 'MZ-fixture-exe\n')
  write(path.join(root, 'assets', 'models', 'weights', 'model.bin'), 'model-weights\n')
  write(path.join(root, 'assets', 'models', 'skip-me.bin'), 'skipped\n')
  write(path.join(root, 'assets', 'models', 'readme.txt'), 'model readme\n')
  write(path.join(sdkNative, 'crabpad-native.exe'), 'MZ-fixture-sdk\n')

  const app = {
    root,
    paths: {
      target, deliverables: path.join(target, 'release'), distribution, packageName,
      package: path.join(distribution, packageName), archive: path.join(distribution, `${packageName}.zip`),
      installer: path.join(target, 'installer'), installerFile: path.join(target, 'installer', `${packageName}.exe`),
    },
    rust: { name: 'fixture-app', version: '0.1.0', binaries: ['fixture-app'], tools: [], tests: [], styleTables: [], runArgs: [] },
    assets: {
      steps: [{ name: 'prepare-assets', command: 'fixture-step.exe', args: ['--prepare'], env: { FIXTURE: '1' } }],
      trees: [{ source: path.join(root, 'assets', 'models'), destination: 'models', skip: ['skip-me.bin'], require: ['weights/model.bin'] }],
      files: [],
      texts: [{ destination: 'Data/note.txt', content: 'hello\r\nfixture\r\n' }],
      plugins: [],
    },
    config: { app: { name: 'Fixture App', identifier: 'fixture.app' } },
    licenses: { approval: null, sources: null, assetIndex: null, declared: [] },
    build: { nodeModules: path.join(root, 'node_modules'), maxRunMinutes: 10, minFreeMemoryMb: 4096 },
    sdk: { root: path.join(root, 'sdk'), artifact: path.join(root, 'sdk', '.artifacts', 'crabpad-sdk'), native: sdkNative },
    installer: null, verifyGates: [], nodeTests: { roots: [] },
  }
  return { root, target, buildOutput, distribution, packageName, packageDir: app.paths.package, archive: app.paths.archive, deliverables: app.paths.deliverables, sdkNative, app }
}

function packageIo(fixture, { manifest = null } = {}) {
  const calls = []
  const logs = []
  const native = path.join(fixture.sdkNative, 'crabpad-native.exe')
  const run = async (command, args, options = {}) => {
    calls.push({ command, args, options })
    if (command === native) {
      const staged = args[args.indexOf('--write-manifest') + 1]
      const buildId = args[args.indexOf('--build-id') + 1]
      const generatedAt = args[args.indexOf('--generated-at') + 1]
      const sealed = typeof manifest === 'function' ? manifest(buildId, generatedAt)
        : { buildId, generatedAt, assets: [{ path: 'app.cjs', size: 23 }, { path: 'fixture-app.exe', size: 15 }] }
      fs.writeFileSync(path.join(staged, 'assets.manifest.json'), JSON.stringify(sealed))
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command.toLowerCase().endsWith('tar.exe')) {
      const result = spawnSync(command, args, { cwd: options.cwd, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(`fixture tar failed: ${result.stderr || result.stdout}`)
      return { code: 0, stdout: result.stdout, stderr: result.stderr }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { io: { run, log: line => logs.push(line), now: () => STAMPS.now }, calls, logs }
}

test('resolveBuildOutput requires pointer, generation directory, sealed manifest and stamps to agree', t => {
  const fixture = packageFixture(t)
  const build = resolveBuildOutput(fixture.app)
  assert.equal(build.buildId, STAMPS.buildId)
  assert.equal(build.output, fixture.buildOutput)
  assert.equal(build.manifest.buildId, STAMPS.buildId)
  assert.equal(Object.isFrozen(build), true)

  const broken = [
    ['missing pointer', f => fs.rmSync(path.join(f.target, 'current.txt')), /Front-end build pointer is missing: .*current\.txt\. Run the front-end build \(SDK build\) first\./],
    ['invalid pointer', f => write(path.join(f.target, 'current.txt'), 'not a valid id\n'), /Front-end build pointer names no build: .*contains "not a valid id"/],
    ['missing generation', f => write(path.join(f.target, 'current.txt'), 'gen-absent\n'), /Front-end build output is missing: .*gen-absent\. Run the front-end build/],
    ['missing generation file', f => fs.rmSync(path.join(f.buildOutput, 'components.tbl')), /Front-end build output is missing or empty: .*components\.tbl\. Run the front-end build/],
    ['missing fonts directory', f => fs.rmSync(path.join(f.buildOutput, 'fonts'), { recursive: true }), /Front-end build output has no fonts directory: .*fonts\. Run the front-end build/],
    ['inconsistent build-id stamp', f => write(path.join(f.buildOutput, 'build-id.txt'), 'gen-other\n'), /Front-end build output is inconsistent: .*build-id\.txt names "gen-other" but the generation directory is gen-20261223a/],
    ['stale manifest buildId', f => write(path.join(f.buildOutput, 'assets.manifest.json'), JSON.stringify({ buildId: 'gen-old', assets: [] })), /Front-end build manifest is stale: .*seals "gen-old" but the generation is gen-20261223a/],
    ['unreadable manifest', f => write(path.join(f.buildOutput, 'assets.manifest.json'), '{not json'), /Front-end build manifest is unreadable: .*assets\.manifest\.json/],
  ]
  for (const [label, mutate, pattern] of broken) {
    const f = packageFixture(t)
    mutate(f)
    assert.throws(() => resolveBuildOutput(f.app), pattern, label)
  }
})

test('packageApplication copies the generation, applies tree skip/require, seals and promotes directory + zip', async t => {
  resetStubs()
  const fixture = packageFixture(t)
  const { io, calls, logs } = packageIo(fixture)
  const result = await packageApplication(fixture.app, io)
  assert.deepEqual(result, { packageDir: fixture.packageDir, archive: fixture.archive, buildId: STAMPS.buildId })

  const packaged = name => path.join(fixture.packageDir, ...name.split('/'))
  for (const name of ['app.cjs', 'author.tbl', 'components.tbl', 'build-id.txt', 'native.config.json', 'fonts/fixture.ttf', 'fixture-app.exe', 'models/weights/model.bin', 'models/readme.txt', 'Data/note.txt', 'THIRD_PARTY_LICENSES.txt', 'assets.manifest.json']) {
    assert.equal(fs.statSync(packaged(name)).isFile(), true, name)
  }
  assert.equal(fs.existsSync(packaged('metafile.json')), false, 'the compiler metafile never ships')
  assert.equal(fs.existsSync(packaged('models/skip-me.bin')), false, 'a skipped tree entry is not copied')
  assert.equal(fs.readFileSync(packaged('models/weights/model.bin'), 'utf8'), 'model-weights\n')
  assert.equal(fs.readFileSync(packaged('Data/note.txt'), 'utf8'), 'hello\nfixture\n')
  const manifest = JSON.parse(fs.readFileSync(packaged('assets.manifest.json'), 'utf8'))
  assert.equal(manifest.buildId, STAMPS.buildId)
  assert.equal(manifest.generatedAt, STAMPS.now)
  assert.equal(fs.existsSync(path.join(fixture.packageDir, 'INCOMPLETE.txt')), false)
  assert.deepEqual(fs.readdirSync(fixture.distribution).sort(), [fixture.packageName, `${fixture.packageName}.zip`])
  assert.ok(fs.statSync(fixture.archive).size > 0)

  assert.equal(calls[0].command, 'fixture-step.exe')
  assert.deepEqual(calls[0].args, ['--prepare'])
  assert.equal(calls[0].options.cwd, fixture.root)
  assert.equal(calls[0].options.env.FIXTURE, '1')
  const sealer = calls.find(call => call.command === path.join(fixture.sdkNative, 'crabpad-native.exe'))
  assert.ok(sealer, 'the SDK sealer runs on the staged tree')
  assert.deepEqual(sealer.args, ['--write-manifest', path.join(fixture.distribution, `.${fixture.packageName}-staging-${process.pid}`, fixture.packageName), '--build-id', STAMPS.buildId, '--generated-at', STAMPS.now])
  assert.equal(calls.filter(call => call.command.toLowerCase().endsWith('tar.exe')).length, 2)
  assert.ok(logs.includes('asset step: prepare-assets'))
  assert.ok(logs.some(line => line.startsWith('third-party: 1 packages')))
  assert.ok(logs.some(line => line.startsWith('package: ')))

  assert.equal(stubs.jsPackages.length, 1)
  assert.equal(stubs.jsPackages[0].metafile, path.join(fixture.buildOutput, 'metafile.json'))
  assert.equal(stubs.jsPackages[0].options.lockfile, path.join(fixture.root, 'package-lock.json'))
  assert.equal(stubs.writeDistribution.length, 1)
  const distribution = stubs.writeDistribution[0]
  assert.equal(distribution.buildId, STAMPS.buildId)
  assert.equal(distribution.source, path.join(fixture.distribution, `.${fixture.packageName}-staging-${process.pid}`, fixture.packageName))
  assert.equal(distribution.bundleMetadata.buildId, STAMPS.buildId)
  assert.equal(distribution.bundleMetadata.absWorkingDir, fixture.root)
  assert.equal(distribution.bundleMetadata.bundleSha256['app.cjs'],
    crypto.createHash('sha256').update(fs.readFileSync(path.join(fixture.buildOutput, 'app.cjs'))).digest('hex'))
  assert.equal(stubs.cargoPackages.at(-1).name, 'fixture-app')
  assert.equal(stubs.captureCargo.length, 1)
})

test('packageApplication refuses a missing or out-of-root esbuild metafile before any deliverable exists', async t => {
  resetStubs()
  {
    const fixture = packageFixture(t)
    fs.rmSync(path.join(fixture.buildOutput, 'metafile.json'))
    const { io } = packageIo(fixture)
    await assert.rejects(packageApplication(fixture.app, io),
      /UI esbuild metafile is missing: .*metafile\.json, so the npm license inventory cannot be built\. Run the front-end build \(SDK build\) first\./)
    assert.deepEqual(fs.readdirSync(fixture.distribution), [])
    assert.equal(fs.existsSync(fixture.packageDir), false)
    assert.equal(fs.existsSync(fixture.archive), false)
    assert.equal(stubs.writeDistribution.length, 0)
  }
  for (const absWorkingDir of [parent => path.dirname(parent), () => 'relative-fixture-root']) {
    const fixture = packageFixture(t)
    write(path.join(fixture.buildOutput, 'metafile.json'), JSON.stringify({ absWorkingDir: absWorkingDir(fixture.root), inputs: {} }))
    const { io } = packageIo(fixture)
    await assert.rejects(packageApplication(fixture.app, io),
      /UI esbuild metafile was produced outside the application root: .*metafile\.json \(absWorkingDir=/)
    assert.deepEqual(fs.readdirSync(fixture.distribution), [])
    assert.equal(stubs.writeDistribution.length, 0)
  }
})

test('packageApplication fails closed when a required asset tree entry is absent', async t => {
  resetStubs()
  const fixture = packageFixture(t)
  fixture.app.assets.trees[0].require = ['weights/missing.bin']
  const { io } = packageIo(fixture)
  await assert.rejects(packageApplication(fixture.app, io),
    /Asset tree models did not produce the required entry weights\/missing\.bin: /)
  assert.deepEqual(fs.readdirSync(fixture.distribution), [])
  assert.equal(fs.existsSync(fixture.packageDir), false)
  assert.equal(fs.existsSync(fixture.archive), false)
  assert.equal(stubs.writeDistribution.length, 0)
})

test('packageApplication rejects a sealed manifest from another generation or another run', async t => {
  resetStubs()
  {
    const fixture = packageFixture(t)
    const { io } = packageIo(fixture, { manifest: () => ({ buildId: 'gen-other', generatedAt: STAMPS.now, assets: [{ path: 'app.cjs', size: 1 }] }) })
    await assert.rejects(packageApplication(fixture.app, io), /Packaged manifest records "gen-other" instead of gen-20261223a: /)
    assert.deepEqual(fs.readdirSync(fixture.distribution), [])
  }
  {
    const fixture = packageFixture(t)
    const { io } = packageIo(fixture, { manifest: buildId => ({ buildId, generatedAt: '2000-01-01T00:00:00.000Z', assets: [{ path: 'app.cjs', size: 1 }] }) })
    await assert.rejects(packageApplication(fixture.app, io),
      /Packaged manifest was not written by this run \(generatedAt="2000-01-01T00:00:00\.000Z", expected 2026-12-23T00:00:00\.000Z\): /)
    assert.deepEqual(fs.readdirSync(fixture.distribution), [])
  }
  {
    const fixture = packageFixture(t)
    const { io } = packageIo(fixture, { manifest: (buildId, generatedAt) => ({ buildId, generatedAt, assets: [] }) })
    await assert.rejects(packageApplication(fixture.app, io), /Packaged manifest lists no assets: /)
    assert.deepEqual(fs.readdirSync(fixture.distribution), [])
  }
})

test('packageApplication names the missing executable and the missing SDK manifest sealer', async t => {
  resetStubs()
  {
    const fixture = packageFixture(t)
    fixture.app.rust.binaries = []
    const { io } = packageIo(fixture)
    await assert.rejects(packageApplication(fixture.app, io), /The application declares no rust\.binaries, so no executable can be packaged/)
  }
  {
    const fixture = packageFixture(t)
    fs.rmSync(path.join(fixture.deliverables, 'fixture-app.exe'))
    const { io } = packageIo(fixture)
    await assert.rejects(packageApplication(fixture.app, io),
      /Release executable for crate fixture-app is missing: .*fixture-app\.exe\. Build it first \(cargo build --release --bin fixture-app --target-dir .*\)\./)
  }
  {
    const fixture = packageFixture(t)
    fs.rmSync(path.join(fixture.sdkNative, 'crabpad-native.exe'))
    const { io } = packageIo(fixture)
    await assert.rejects(packageApplication(fixture.app, io),
      /SDK manifest sealer is missing: .*crabpad-native\.exe\. Build the SDK first \(npm run build in crabpad-sdk\)\./)
    assert.deepEqual(fs.readdirSync(fixture.distribution), [])
  }
})
