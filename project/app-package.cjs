'use strict'
// Application packaging: one built front-end generation becomes the runnable package directory and
// the ZIP archive under the selected target.
//
// The SDK owns the mechanism and `crabpad.config.cjs` owns everything product-specific, so nothing
// here names a crate, an asset tree or a license file. Every failure closes the run: a tree is
// staged, marked, sealed and only then promoted over the previous output, because a half-written
// package directory looks exactly like a finished one to the next reader.
//
// Injected io (only run/log are mandatory):
//   run(command, args, {cwd, env, timeoutMs, allowFailure}) -> {code, stdout, stderr}, throws on non-zero
//   log(message)
//   now() -> ISO timestamp, defaults to the current time
//   copyFile(source, destination) / copyTree(source, destination, {skip}) default to this module
const fs = require('node:fs')
const path = require('node:path')
const { assertPlainTree } = require('../build/build-paths.cjs')
const { copyAssetTree } = require('../build/copy-assets.cjs')
const { cargoPackages } = require('../export/cargo-licenses.cjs')
const { captureCargo, writeDistribution } = require('../licenses/license-materials.cjs')
const { jsPackages, declaredPackages } = require('../licenses/audit-scaffold-licenses.cjs')
const { sha256 } = require('../licenses/cargo-source.cjs')

const REBUILD = 'Run the front-end build (SDK build) first.'
const BUILD_ID = /^[0-9a-z][0-9a-z-]*$/i
const GENERATION_FILES = Object.freeze(['app.cjs', 'author.tbl', 'components.tbl', 'build-id.txt', 'native.config.json', 'assets.manifest.json'])
const MANIFEST = 'assets.manifest.json'
const INCOMPLETE = 'INCOMPLETE.txt'
const LICENSES = 'THIRD_PARTY_LICENSES.txt'
// The manifest is re-sealed for the packaged tree (it must hash the files that actually ship) and
// the metafile only records how the bundle was compiled, so neither one is copied.
const NOT_COPIED = new Set(['metafile.json', MANIFEST])

// A missing entry has to be reported by the caller, because the platform error only names the
// syscall. `lstat` keeps a planted link visible instead of following it.
const entry = file => fs.lstatSync(file, { throwIfNoEntry: false })

function readJson(file, what) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) {
    throw new Error(`${what} is unreadable: ${file}: ${error.message}`)
  }
}

function copyOrdinaryFile(source, destination) {
  const stat = entry(source)
  if (!stat?.isFile()) throw new Error(`Packaged input file is missing: ${source}`)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.copyFileSync(source, destination)
}

function copyOrdinaryTree(source, destination, { skip = [] } = {}) {
  if (!entry(source)?.isDirectory()) throw new Error(`Packaged input directory is missing: ${source}`)
  const names = new Set(skip)
  copyAssetTree(source, destination, { shouldSkip: (file, name) => names.has(name) })
}

// The pointer, the generation directory and its manifest have to name one build: a package
// assembled from two generations is the failure every check here exists to catch.
function resolveBuildOutput(app) {
  const target = app.paths.target
  const pointer = path.join(target, 'current.txt')
  const current = entry(pointer)
  if (!current?.isFile() || !current.size) throw new Error(`Front-end build pointer is missing: ${pointer}. ${REBUILD}`)
  const buildId = fs.readFileSync(pointer, 'utf8').trim()
  if (!BUILD_ID.test(buildId)) throw new Error(`Front-end build pointer names no build: ${pointer} contains ${JSON.stringify(buildId)}. ${REBUILD}`)
  const output = path.join(target, 'build', buildId)
  if (!entry(output)?.isDirectory()) throw new Error(`Front-end build output is missing: ${output}. ${REBUILD}`)
  for (const name of GENERATION_FILES) {
    const file = path.join(output, name)
    const stat = entry(file)
    if (!stat?.isFile() || !stat.size) throw new Error(`Front-end build output is missing or empty: ${file}. ${REBUILD}`)
  }
  const fonts = path.join(output, 'fonts')
  if (!entry(fonts)?.isDirectory()) throw new Error(`Front-end build output has no fonts directory: ${fonts}. ${REBUILD}`)
  const stamped = path.join(output, 'build-id.txt')
  const declared = fs.readFileSync(stamped, 'utf8').trim()
  if (declared !== buildId) throw new Error(`Front-end build output is inconsistent: ${stamped} names ${JSON.stringify(declared)} but the generation directory is ${buildId}. ${REBUILD}`)
  const manifestFile = path.join(output, MANIFEST)
  const manifest = readJson(manifestFile, 'Front-end build manifest')
  if (manifest?.buildId !== buildId) throw new Error(`Front-end build manifest is stale: ${manifestFile} seals ${JSON.stringify(manifest?.buildId)} but the generation is ${buildId}. ${REBUILD}`)
  return Object.freeze({ output, buildId, manifest })
}

// The plugin id becomes the directory name at runtime, so a manifest that disagrees with its
// directory ships a plugin the host cannot address.
function validatePlugins(app, staging) {
  const plugins = []
  for (const plugin of app.assets.plugins) {
    const directory = path.join(staging, ...plugin.destination.split('/'))
    if (!entry(directory)?.isDirectory()) throw new Error(`Plugin directory is missing from the package: ${directory} (declared by assets.plugins source ${plugin.source})`)
    const manifest = path.join(directory, plugin.manifest)
    const stat = entry(manifest)
    if (!stat?.isFile() || !stat.size) throw new Error(`Plugin manifest is missing: ${manifest} (assets.plugins manifest field)`)
    const value = readJson(manifest, 'Plugin manifest')
    const expected = path.basename(directory)
    if (value?.id !== expected) throw new Error(`Plugin id does not match its directory: ${manifest} has id=${JSON.stringify(value?.id)}, expected ${expected}`)
    plugins.push(expected)
  }
  return plugins
}

// A license input the config names but that is absent would otherwise surface as a bare ENOENT from
// inside the license writer, so the field is resolved here first.
function licenseInput(file, field) {
  if (!file) return undefined
  if (!entry(file)?.isFile()) throw new Error(`License input declared by ${field} is missing: ${file}`)
  return file
}

// The inventory belongs to the SDK, not to the application: the config only says where the owner
// approval, the asset index and the extra declared components are. The Cargo snapshot is captured
// from the packaged runtime because the inventory binds the exact executable bytes it was taken
// from, which the SDK kit's own snapshot cannot satisfy.
function composeLicenses(app, build, directory, binary) {
  const metafile = path.join(build.output, 'metafile.json')
  const stat = entry(metafile)
  if (!stat?.isFile() || !stat.size) throw new Error(`UI esbuild metafile is missing: ${metafile}, so the npm license inventory cannot be built. ${REBUILD}`)
  const metadata = readJson(metafile, 'UI esbuild metafile')
  if (typeof metadata?.absWorkingDir !== 'string' || !path.isAbsolute(metadata.absWorkingDir) || path.relative(app.root, metadata.absWorkingDir)) {
    throw new Error(`UI esbuild metafile was produced outside the application root: ${metafile} (absWorkingDir=${JSON.stringify(metadata?.absWorkingDir)}, root=${app.root})`)
  }
  // esbuild's metafile records inputs and outputs only. The distribution evidence binds it to
  // this generation and to the sealed bundle bytes below, which is what actually ships.
  const nodeModules = app.build.nodeModules
  const lockfile = path.resolve(nodeModules, '..', 'package-lock.json')
  // licenses.sources is the supplemental original-license inventory for npm/Cargo packages;
  // licenses.assetIndex (below) is the redistribution asset index and only feeds writeDistribution.
  const index = app.licenses.sources
  const bundleMetadata = { ...metadata, buildId: build.buildId,
    bundleSha256: { 'app.cjs': sha256(fs.readFileSync(path.join(build.output, 'app.cjs'))) } }
  const javascript = jsPackages(metafile, { index, lockfile })
  if (app.licenses.declared.length) {
    javascript.push(...declaredPackages(app.licenses.declared, { root: app.root, index, lockfile,
      resolveFrom: name => require.resolve(name, { paths: [nodeModules] }) }))
  }
  const runtime = path.join(directory, `${binary}.exe`)
  // The Cargo snapshot reaches the writer as evidence and never ships, so it lives in the target's
  // disposable tmp area instead of inside the package.
  const cargoDirectory = path.join(app.paths.target, 'tmp', `${app.paths.packageName}-cargo-licenses-${process.pid}`)
  fs.rmSync(cargoDirectory, { recursive: true, force: true })
  const approval = licenseInput(app.licenses.approval, 'licenses.approval')
  const assetIndex = licenseInput(app.licenses.assetIndex, 'licenses.assetIndex')
  try {
    // The root package name is the Cargo graph `cargo metadata` walks: it resolves the executable's
    // whole dependency graph, so the packaged runtime and the inventory describe the same build.
    captureCargo({ packages: cargoPackages(app.root, app.rust.name), runtime, directory: cargoDirectory })
    const inventory = writeDistribution({ source: directory, buildId: build.buildId, runtime, cargoDirectory, javascript,
      ...(approval ? { approval } : {}), ...(assetIndex ? { assetLicenseIndex: assetIndex } : {}), bundleMetadata })
    fs.writeFileSync(path.join(directory, LICENSES), licensesText(app, build, inventory), { flag: 'wx' })
    return inventory
  } finally {
    removeTree(cargoDirectory)
  }
}

// Deterministic pointer at the sealed inventory: the manifest hashes this file, so it cannot carry
// a timestamp, and every reader has to reach the original texts through the tree it names.
function licensesText(app, build, inventory) {
  const npm = inventory.packages.filter(pkg => pkg.ecosystem === 'npm').length
  return [
    `Third-party license materials for ${app.paths.packageName}`,
    '',
    `Build: ${build.buildId}`,
    `Inventory entries: ${inventory.packages.length} (${npm} npm, ${inventory.packages.length - npm} cargo); unresolved: ${inventory.missing.length}`,
    '',
    'Complete inventory, unresolved inputs included: third-party/inventory.json',
    'Human-readable notices: third-party/NOTICES.md',
    'Original license texts: third-party/texts/ and third-party/asset-texts/',
    '',
    'This file only points at that inventory; it neither grants a license nor certifies redistribution.',
    '',
  ].join('\n')
}

function tarExecutable() {
  if (process.platform !== 'win32') throw new Error('Application packaging needs the Windows tar.exe to write the ZIP archive')
  const systemRoot = process.env.SystemRoot
  if (!systemRoot) throw new Error('SystemRoot is not set, so tar.exe cannot be located for the ZIP archive')
  const tar = path.join(systemRoot, 'System32', 'tar.exe')
  if (!entry(tar)?.isFile()) throw new Error(`ZIP archive tool is missing: ${tar}`)
  return tar
}

// `source` holds the shipped directory under its final name, so the archive root is the package
// directory rather than a staging name. It is read back before promotion: a ZIP that dropped an
// entry would install as a broken product.
async function createArchive(app, source, zip, run) {
  const tar = tarExecutable()
  const distribution = app.paths.distribution
  const root = app.paths.packageName
  fs.rmSync(zip, { force: true })
  try {
    await run(tar, ['-a', '-c', '-f', zip, '-C', source, root], { cwd: distribution })
    const listed = await run(tar, ['-t', '-f', zip], { cwd: distribution })
    const names = String(listed?.stdout ?? '').split(/\r?\n/).filter(Boolean)
      .map(line => line.replace(/\\/g, '/').replace(/\/+$/, ''))
    for (const name of fs.readdirSync(path.join(source, root))) {
      if (!names.includes(`${root}/${name}`)) throw new Error(`ZIP archive is missing packaged entry ${name}: ${zip}`)
    }
    const stray = names.find(name => name !== root && !name.startsWith(`${root}/`))
    if (stray) throw new Error(`ZIP archive contains an entry outside the package: ${stray} (${zip})`)
  } catch (error) {
    fs.rmSync(zip, { force: true })
    throw error
  }
}

// Both outputs are replaced inside one transaction: either the directory and the archive are the
// ones produced by this build, or the previous pair is still in place. The backups carry the pid so
// a leftover from an interrupted run is detected instead of being overwritten.
function promote(staging, zip, output, archive) {
  for (const target of [output, archive]) {
    const stat = entry(target)
    if (!stat) continue
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error(`Refusing to replace non-ordinary package output: ${target}`)
    if (stat.isDirectory()) assertPlainTree(target)
  }
  const backupOutput = `${output}.previous-${process.pid}`
  const backupArchive = `${archive}.previous-${process.pid}`
  const stale = [backupOutput, backupArchive].filter(file => entry(file))
  if (stale.length) throw new Error(`Package promotion backup already exists: ${stale.join(', ')}`)
  let movedOutput = false
  let movedArchive = false
  let promotedOutput = false
  let promotedArchive = false
  try {
    if (entry(output)) { fs.renameSync(output, backupOutput); movedOutput = true }
    if (entry(archive)) { fs.renameSync(archive, backupArchive); movedArchive = true }
    fs.renameSync(staging, output)
    promotedOutput = true
    fs.renameSync(zip, archive)
    promotedArchive = true
  } catch (error) {
    const failures = []
    const attempt = action => { try { action() } catch (failure) { failures.push(failure) } }
    if (promotedArchive) attempt(() => fs.rmSync(archive, { force: true }))
    if (promotedOutput) attempt(() => fs.rmSync(output, { recursive: true, force: false }))
    if (movedArchive) attempt(() => fs.renameSync(backupArchive, archive))
    if (movedOutput) attempt(() => fs.renameSync(backupOutput, output))
    if (failures.length) throw new AggregateError([error, ...failures], `Package promotion failed and rollback was incomplete: ${error.message}`)
    throw error
  }
  const pending = []
  if (movedOutput) { try { fs.rmSync(backupOutput, { recursive: true, force: false }) } catch (error) { pending.push({ file: backupOutput, error }) } }
  if (movedArchive) { try { fs.rmSync(backupArchive, { force: false }) } catch (error) { pending.push({ file: backupArchive, error }) } }
  if (pending.length) {
    const error = new AggregateError(pending.map(row => row.error), `Package was promoted, but the previous output could not be removed: ${pending.map(row => row.file).join(', ')}`)
    error.code = 'PACKAGE_PROMOTED_CLEANUP_FAILED'
    error.committed = true
    error.pendingCleanup = pending.map(row => row.file)
    throw error
  }
}

// A handled failure removes its staging tree, so the distribution holds no half-built package. The
// marker exists for the case where the process dies before it can do that. A removal that fails
// must not replace the error that caused it.
function removeTree(directory) {
  try { fs.rmSync(directory, { recursive: true, force: true }) } catch { /* the dot-prefixed tree stays visible */ }
}

async function packageApplication(app, io = {}) {
  const { run, log } = io
  if (typeof run !== 'function' || typeof log !== 'function') {
    throw new Error('Application packaging requires io.run(command, args, options) and io.log(message)')
  }
  const now = io.now ?? (() => new Date().toISOString())
  const copyFile = io.copyFile ?? copyOrdinaryFile
  const copyTree = io.copyTree ?? copyOrdinaryTree
  const build = resolveBuildOutput(app)
  const distribution = app.paths.distribution
  fs.mkdirSync(distribution, { recursive: true })
  // Asset steps prepare the sources the copies read, so they run before anything is staged.
  for (const step of app.assets.steps) {
    log(`asset step: ${step.name}`)
    await run(step.command, step.args, { cwd: app.root, env: { ...process.env, ...step.env },
      ...(step.timeoutMs ? { timeoutMs: step.timeoutMs } : {}) })
  }

  const staging = path.join(distribution, `.${app.paths.packageName}-staging-${process.pid}`)
  const staged = path.join(staging, app.paths.packageName)
  const zip = path.join(distribution, `.${app.paths.packageName}-${process.pid}.zip`)
  // A staging tree left by an earlier attempt is incomplete by definition; merging into it would
  // ship files from a build that never finished.
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staged, { recursive: true })
  // The marker sits beside the shipped directory so it can never travel inside the package.
  const marker = path.join(staging, INCOMPLETE)
  fs.writeFileSync(marker, ['Application package staging is incomplete.', `pid: ${process.pid}`,
    `startedAt: ${now()}`, `description: ${app.config.app?.name ?? app.paths.packageName}`, ''].join('\n'), { flag: 'wx' })

  try {
    for (const item of fs.readdirSync(build.output, { withFileTypes: true })) {
      if (NOT_COPIED.has(item.name)) continue
      const source = path.join(build.output, item.name)
      const destination = path.join(staged, item.name)
      if (item.isDirectory()) copyTree(source, destination)
      else if (item.isFile()) copyFile(source, destination)
      else throw new Error(`Front-end build output contains a non-regular entry: ${source}`)
    }
    const binary = app.rust.binaries[0]
    if (!binary) throw new Error('The application declares no rust.binaries, so no executable can be packaged')
    const executable = path.join(app.paths.deliverables, `${binary}.exe`)
    if (!entry(executable)?.isFile()) {
      throw new Error(`Release executable for crate ${binary} is missing: ${executable}. Build it first (cargo build --release --bin ${binary} --target-dir ${app.paths.target}).`)
    }
    copyFile(executable, path.join(staged, `${binary}.exe`))

    for (const tree of app.assets.trees) {
      const destination = path.join(staged, ...tree.destination.split('/'))
      copyTree(tree.source, destination, { skip: tree.skip })
      for (const name of tree.require) {
        if (!entry(path.join(destination, ...name.split('/')))) throw new Error(`Asset tree ${tree.destination} did not produce the required entry ${name}: ${tree.source}`)
      }
    }
    for (const file of app.assets.files) copyFile(file.source, path.join(staged, ...file.destination.split('/')))
    for (const text of app.assets.texts) {
      const destination = path.join(staged, ...text.destination.split('/'))
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      // Packaged text is checked in and diffed by tools, so the line ending cannot depend on the host.
      fs.writeFileSync(destination, text.content.replace(/\r\n?/g, '\n'), { flag: 'wx' })
    }
    const plugins = validatePlugins(app, staged)
    const inventory = composeLicenses(app, build, staged, binary)
    log(`third-party: ${inventory.packages.length} packages (${inventory.packages.length - inventory.missing.length} resolved, ${inventory.missing.length} unresolved)`)

    // The marker is removed first: from here on the tree is expected to be finished, and a failure
    // while sealing must not leave something a later step would accept as complete.
    fs.rmSync(marker)
    assertPlainTree(staged)
    const native = path.join(app.sdk.native, 'crabpad-native.exe')
    if (!entry(native)?.isFile()) throw new Error(`SDK manifest sealer is missing: ${native}. Build the SDK first (npm run build in crabpad-sdk).`)
    const stamp = now()
    await run(native, ['--write-manifest', staged, '--build-id', build.buildId, '--generated-at', stamp], { cwd: app.root })
    const manifestFile = path.join(staged, MANIFEST)
    const sealed = readJson(manifestFile, 'Packaged manifest')
    if (sealed?.buildId !== build.buildId) throw new Error(`Packaged manifest records ${JSON.stringify(sealed?.buildId)} instead of ${build.buildId}: ${manifestFile}`)
    if (sealed.generatedAt !== stamp) throw new Error(`Packaged manifest was not written by this run (generatedAt=${JSON.stringify(sealed.generatedAt)}, expected ${stamp}): ${manifestFile}`)
    if (!Array.isArray(sealed.assets) || !sealed.assets.length) throw new Error(`Packaged manifest lists no assets: ${manifestFile}`)
    // The manifest it wrote is the only trustworthy file inventory of the package, and it is not
    // part of its own list.
    const files = sealed.assets.length + 1
    const bytes = sealed.assets.reduce((total, asset) => total + asset.size, fs.statSync(manifestFile).size)

    await createArchive(app, staging, zip, run)
    promote(staged, zip, app.paths.package, app.paths.archive)
    removeTree(staging)
    log(`package: ${app.paths.package} (${files} files, ${bytes} bytes, plugins=${plugins.length}) + zip -> ${app.paths.archive}`)
    return { packageDir: app.paths.package, archive: app.paths.archive, buildId: build.buildId }
  } catch (error) {
    removeTree(staging)
    fs.rmSync(zip, { force: true })
    throw error
  }
}

module.exports = { resolveBuildOutput, packageApplication }
