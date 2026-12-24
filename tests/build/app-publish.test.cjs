'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { ownedScratch } = require('../helpers/cargo-target.cjs')
const { write } = require('../helpers/app-pipeline.cjs')
const { SHA256SUMS_NAME, sha256Of, writeSums, publishRelease } = require('../../project/app-publish.cjs')

function releaseFixture(t, { compileInstaller = true } = {}) {
  const root = ownedScratch(t, 'app-publish-')
  const target = path.join(root, 'target')
  const distribution = path.join(target, 'dist-app')
  const packageName = 'fixture-app-app-v1.2.3'
  const archive = path.join(distribution, `${packageName}.zip`)
  const installerFile = path.join(target, 'installer', `${packageName}.exe`)
  const deliverables = path.join(target, 'release')
  write(archive, 'fixture archive bytes\n')
  if (compileInstaller) write(installerFile, 'fixture installer bytes\n')
  const app = {
    paths: { archive, installerFile, deliverables },
    installer: { compile: compileInstaller },
  }
  return { root, target, distribution, archive, installerFile, deliverables, app }
}

const digest = content => crypto.createHash('sha256').update(content).digest('hex')

test('sha256Of streams complete file contents into a stable SHA-256 digest', t => {
  const root = ownedScratch(t, 'app-publish-')
  const content = Buffer.alloc((1 << 20) + 123, 0x5a)
  const file = path.join(root, 'large-fixture.bin')
  fs.writeFileSync(file, content)
  assert.equal(sha256Of(file), digest(content))
})

test('writeSums validates inputs and emits sorted sha256sum-compatible records', t => {
  const root = ownedScratch(t, 'app-publish-')
  const zulu = write(path.join(root, 'zulu.zip'), 'zulu bytes\n')
  const alpha = write(path.join(root, 'alpha.exe'), 'alpha bytes\n')
  const sums = path.join(root, 'nested', SHA256SUMS_NAME)
  const entries = writeSums([zulu, alpha], sums)
  assert.deepEqual(entries.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })), [
    { name: 'alpha.exe', bytes: Buffer.byteLength('alpha bytes\n'), sha256: digest('alpha bytes\n') },
    { name: 'zulu.zip', bytes: Buffer.byteLength('zulu bytes\n'), sha256: digest('zulu bytes\n') },
  ])
  assert.equal(fs.readFileSync(sums, 'utf8'), `${digest('alpha bytes\n')}  alpha.exe\n${digest('zulu bytes\n')}  zulu.zip\n`)
  assert.throws(() => writeSums([], sums), /writeSums needs a non-empty array/)
  assert.throws(() => writeSums([zulu], 'relative-checksums.txt'), /sumsPath must be an absolute path/)
  const secondZuludir = path.join(root, 'another', 'zulu.zip')
  write(secondZuludir, 'different bytes\n')
  assert.throws(() => writeSums([zulu, secondZuludir], sums), /writeSums received two files named zulu\.zip/)
  const empty = write(path.join(root, 'empty.bin'), '')
  assert.throws(() => writeSums([empty], sums), /files\[0\] is empty, so the build that should have produced it never finished/)
})

test('publishRelease copies archive and installer, verifies bytes, and writes checksums last', async t => {
  const fixture = releaseFixture(t)
  const logs = []
  const result = await publishRelease(fixture.app, { log: line => logs.push(line) })
  const archiveName = path.basename(fixture.archive)
  const installerName = path.basename(fixture.installerFile)
  assert.deepEqual(result, {
    deliverables: fixture.deliverables,
    files: [archiveName, installerName],
    sums: path.join(fixture.deliverables, SHA256SUMS_NAME),
  })
  assert.equal(fs.readFileSync(path.join(fixture.deliverables, archiveName), 'utf8'), 'fixture archive bytes\n')
  assert.equal(fs.readFileSync(path.join(fixture.deliverables, installerName), 'utf8'), 'fixture installer bytes\n')
  assert.equal(fs.readFileSync(result.sums, 'utf8'), [
    `${digest('fixture installer bytes\n')}  ${installerName}`,
    `${digest('fixture archive bytes\n')}  ${archiveName}`,
    '',
  ].join('\n'))
  assert.equal(logs[0], `release: ${fixture.deliverables} (${archiveName}, ${installerName})`)
  assert.ok(logs.some(line => line.startsWith(`delivered: ${archiveName} `)))
  assert.ok(logs.some(line => line.startsWith(`delivered: ${installerName} `)))
  assert.equal(logs.at(-1), `sums: ${result.sums} (2 entries)`)
})

test('publishRelease supports a portable-only application only when installer.compile is false', async t => {
  const fixture = releaseFixture(t, { compileInstaller: false })
  const result = await publishRelease(fixture.app, { log() {} })
  assert.deepEqual(result.files, [path.basename(fixture.archive)])
  assert.equal(fs.existsSync(path.join(fixture.deliverables, path.basename(fixture.installerFile))), false)
  assert.equal(fs.readFileSync(result.sums, 'utf8'), `${digest('fixture archive bytes\n')}  ${path.basename(fixture.archive)}\n`)

  const withoutInstallerDeclaration = { paths: fixture.app.paths }
  await assert.rejects(publishRelease(withoutInstallerDeclaration, { log() {} }), /declares no installer section/)
})

test('publishRelease rejects missing, empty, colliding and incorrectly typed release inputs', async t => {
  {
    const fixture = releaseFixture(t)
    fs.rmSync(fixture.archive)
    await assert.rejects(publishRelease(fixture.app, { log() {} }), /app\.paths\.archive is missing or not a plain file/)
  }
  {
    const fixture = releaseFixture(t, { compileInstaller: false })
    fs.writeFileSync(fixture.archive, '')
    await assert.rejects(publishRelease(fixture.app, { log() {} }), /app\.paths\.archive is empty, so the build that should have produced it never finished/)
  }
  {
    const fixture = releaseFixture(t)
    fixture.app.paths.installerFile = path.join(path.dirname(fixture.archive), path.basename(fixture.archive))
    await assert.rejects(publishRelease(fixture.app, { log() {} }), /Two release inputs are named fixture-app-app-v1\.2\.3\.zip/)
  }
  {
    const fixture = releaseFixture(t, { compileInstaller: false })
    fs.rmSync(fixture.deliverables, { recursive: true, force: true })
    write(fixture.deliverables, 'this path is a file')
    await assert.rejects(publishRelease(fixture.app, { log() {} }), /app\.paths\.deliverables must be a directory/)
  }
  {
    const fixture = releaseFixture(t)
    await assert.rejects(publishRelease(fixture.app, { log: 'not a function' }), /io\.log must be a function/)
  }
})
