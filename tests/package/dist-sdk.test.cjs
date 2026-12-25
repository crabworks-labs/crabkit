'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { testTempRoot } = require('../helpers/project-temp.cjs')
const repositoryRoot = require('../helpers/repository-root.cjs')
const { sourceIdentity, artifactDirectory, publishArtifact, loadArtifact } = require('../../sdk-artifact.cjs')
const { createSdkDistribution, parseDistributionArgs } = require('../../cli/dist-sdk.cjs')

function write(file, bytes = 'fixture\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
  return file
}

function createSdkFixture(t) {
  const parent = fs.mkdtempSync(path.join(testTempRoot(repositoryRoot), 'sdk-dist-'))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const sdkRoot = path.join(parent, 'sdk')
  fs.mkdirSync(sdkRoot)
  for (const file of ['Cargo.toml', 'Cargo.lock', 'package.json', 'package-lock.json']) {
    write(path.join(sdkRoot, file), file === 'package.json' ? JSON.stringify({ name: '@crabworks-labs/crabkit', version: '1.2.3' }) : `${file}\n`)
  }
  fs.copyFileSync(path.join(repositoryRoot, 'crabkit-build.cjs'), path.join(sdkRoot, 'crabkit-build.cjs'))
  for (const directory of ['.cargo', 'assets', 'crates', 'vue-native', 'cli', 'project', 'build', 'check', 'testing',
    'licenses', 'export', 'tools', 'templates']) write(path.join(sdkRoot, directory, 'fixture.txt'))
  fs.copyFileSync(path.join(repositoryRoot, 'sdk-artifact.cjs'), path.join(sdkRoot, 'sdk-artifact.cjs'))
  fs.copyFileSync(path.join(repositoryRoot, 'cli', 'starter.cjs'), path.join(sdkRoot, 'cli', 'starter.cjs'))
  fs.copyFileSync(path.join(repositoryRoot, 'build', 'build-paths.cjs'), path.join(sdkRoot, 'build', 'build-paths.cjs'))
  write(path.join(sdkRoot, 'README.md'), '# CrabKit fixture\n')

  const seed = path.join(parent, 'seed')
  write(path.join(seed, 'starter/native/crabkit-native.exe'), 'MZ fixture native\n')
  write(path.join(seed, 'starter/native/crabkit-stylec.exe'), 'MZ fixture stylec\n')
  const identity = sourceIdentity(sdkRoot)
  publishArtifact(sdkRoot, seed, identity)
  assert.equal(loadArtifact(artifactDirectory(sdkRoot), identity).directory, artifactDirectory(sdkRoot))
  const target = path.join(parent, 'build-target')
  return { parent, sdkRoot, identity, env: { ...process.env, CARGO_TARGET_DIR: target }, target }
}

function tarExecutable() {
  return path.join(process.env.SystemRoot, 'System32', 'tar.exe')
}

function listArchive(file) {
  const result = spawnSync(tarExecutable(), ['-t', '-f', file], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.split(/\r?\n/).filter(Boolean).map(name => name.replace(/\\/g, '/'))
}

test('SDK distribution writes a verified ZIP, release metadata and exact SHA sidecar under target/release', async t => {
  const fixture = createSdkFixture(t)
  const result = await createSdkDistribution({ sdkRoot: fixture.sdkRoot, tag: 'v1.2.3', commit: 'a'.repeat(40), env: fixture.env })
  const expectedName = 'crabkit-sdk-v1.2.3-win32-x64'
  assert.equal(path.basename(result.archivePath), `${expectedName}.zip`)
  assert.equal(path.basename(result.checksumPath), `${expectedName}.sha256`)
  assert.equal(path.dirname(result.archivePath), path.join(fixture.target, 'release'))
  assert.equal(result.metadata.identity, fixture.identity)
  assert.equal(result.metadata.gitTag, 'v1.2.3')
  assert.equal(result.metadata.version, '1.2.3')
  assert.equal(result.metadata.commit, 'a'.repeat(40))
  assert.equal(result.metadata.platform, 'win32-x64')
  const digest = createHash('sha256').update(fs.readFileSync(result.archivePath)).digest('hex')
  assert.equal(fs.readFileSync(result.checksumPath, 'utf8'), `${digest}  ${expectedName}.zip\n`)
  const entries = listArchive(result.archivePath)
  for (const required of ['crabkit/sdk.release.json', 'crabkit/sdk-artifact.cjs', 'crabkit/crabkit-build.cjs',
    'crabkit/.artifacts/crabkit/sdk.manifest.json', 'crabkit/.artifacts/crabkit/starter/native/crabkit-native.exe',
    'crabkit/Cargo.toml', 'crabkit/cli/fixture.txt']) {
    assert.ok(entries.includes(required), `archive is missing ${required}`)
  }
  assert.ok(entries.every(entry => !/(^|\/)(target|\.git|node_modules)(\/|$)/i.test(entry)))
  assert.ok(entries.every(entry => !/(^|\/)\.env(?:\.|$)/i.test(entry)), 'archive must not contain environment secret files')
})

test('SDK distribution rejects a tag that does not match the SDK version', async t => {
  const fixture = createSdkFixture(t)
  await assert.rejects(() => createSdkDistribution({ sdkRoot: fixture.sdkRoot, tag: 'v1.2.4', commit: 'b'.repeat(40), env: fixture.env }),
    /release tag must be v1\.2\.3/i)
  assert.equal(fs.existsSync(path.join(fixture.target, 'release')), false)
})

test('unreleased SDK candidates have a null tag and still carry a commit identity', async t => {
  const fixture = createSdkFixture(t)
  const result = await createSdkDistribution({ sdkRoot: fixture.sdkRoot, allowUnreleased: true, commit: 'c'.repeat(40), env: fixture.env })
  assert.equal(result.metadata.gitTag, null)
  assert.equal(result.metadata.commit, 'c'.repeat(40))
  assert.equal(result.metadata.platform, 'win32-x64')
  assert.equal(result.metadata.version, '1.2.3')
})

test('SDK distribution refuses output outside the selected target before creating it', async t => {
  const fixture = createSdkFixture(t)
  const outside = path.join(fixture.parent, 'outside-release')
  await assert.rejects(() => createSdkDistribution({ sdkRoot: fixture.sdkRoot, tag: 'v1.2.3', commit: 'd'.repeat(40), outputDir: outside, env: fixture.env }),
    /under selected target|selected target/i)
  assert.equal(fs.existsSync(outside), false)
})

test('SDK distribution refuses a missing verified artifact', async t => {
  const fixture = createSdkFixture(t)
  fs.rmSync(artifactDirectory(fixture.sdkRoot), { recursive: true, force: true })
  await assert.rejects(() => createSdkDistribution({ sdkRoot: fixture.sdkRoot, allowUnreleased: true, commit: 'e'.repeat(40), env: fixture.env }),
    /SDK unavailable|verified SDK receipt is missing/i)
})

test('SDK distribution refuses an artifact stale against current SDK sources', async t => {
  const fixture = createSdkFixture(t)
  write(path.join(fixture.sdkRoot, 'crates/fixture.txt'), 'changed after export\n')
  await assert.rejects(() => createSdkDistribution({ sdkRoot: fixture.sdkRoot, allowUnreleased: true, commit: 'f'.repeat(40), env: fixture.env }),
    /SDK unavailable|SDK artifact is stale/i)
})

test('SDK distribution rejects a copied artifact verifier that cannot validate the exported artifact', async t => {
  const fixture = createSdkFixture(t)
  write(path.join(fixture.sdkRoot, 'sdk-artifact.cjs'), 'module.exports = {}\n')
  await assert.rejects(() => createSdkDistribution({ sdkRoot: fixture.sdkRoot, allowUnreleased: true, commit: '9'.repeat(40), env: fixture.env }),
    /packaged SDK artifact module|verification API/i)
})

test('dist-sdk CLI parser requires exactly one release mode and rejects unknown arguments', () => {
  assert.deepEqual(parseDistributionArgs(['--tag', 'v1.2.3']), { tag: 'v1.2.3', allowUnreleased: false })
  assert.deepEqual(parseDistributionArgs(['--unreleased', '--out-dir', 'target/candidates']),
    { tag: undefined, allowUnreleased: true, outputDir: 'target/candidates' })
  assert.throws(() => parseDistributionArgs([]), /exactly one/i)
  assert.throws(() => parseDistributionArgs(['--tag', 'v1.2.3', '--unreleased']), /exactly one/i)
  assert.throws(() => parseDistributionArgs(['--other']), /Usage:/)
})
