'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { resolveSdkBuildPaths, assertPlainTree } = require('../build/build-paths.cjs')
const { INPUTS, artifactDirectory, sourceIdentity, loadArtifact } = require('../sdk-artifact.cjs')

const SDK_ROOT = path.resolve(__dirname, '..')
const ARCHIVE_PREFIX = 'crabkit-sdk'
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/

function inside(parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function assertNoReparseAncestors(candidate) {
  let current = path.resolve(candidate)
  while (true) {
    const info = fs.lstatSync(current, { throwIfNoEntry: false })
    if (info?.isSymbolicLink()) throw new Error(`SDK build target path contains a link/reparse point: ${current}`)
    const parent = path.dirname(current)
    if (parent === current) return
    current = parent
  }
}

function packageMetadata(sdkRoot) {
  let value
  try { value = JSON.parse(fs.readFileSync(path.join(sdkRoot, 'package.json'), 'utf8')) }
  catch (error) { throw new Error(`SDK package.json is unreadable: ${error.message}`) }
  if (typeof value?.version !== 'string' || !VERSION.test(value.version)) {
    throw new Error('SDK package.json must contain a valid version before distribution')
  }
  return value
}

function commitFromGit(sdkRoot) {
  const result = spawnSync('git', ['-C', sdkRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true })
  const commit = result.status === 0 ? result.stdout.trim() : ''
  if (!COMMIT.test(commit)) throw new Error(`Unable to resolve a full Git commit for SDK distribution: ${result.stderr || result.error?.message || 'git rev-parse failed'}`)
  return commit.toLowerCase()
}

function tarExecutable() {
  if (process.platform !== 'win32') throw new Error('SDK distribution currently requires Windows tar.exe for win32-x64 ZIP assets')
  const systemRoot = process.env.SystemRoot
  if (!systemRoot) throw new Error('SystemRoot is not set, so tar.exe cannot be located for SDK distribution')
  const tar = path.join(systemRoot, 'System32', 'tar.exe')
  if (!fs.lstatSync(tar, { throwIfNoEntry: false })?.isFile()) throw new Error(`ZIP archive tool is missing: ${tar}`)
  return tar
}

function inventoryTree(root, prefix = '') {
  const info = fs.lstatSync(root)
  if (info.isSymbolicLink()) throw new Error(`SDK distribution input contains a link/reparse point: ${root}`)
  if (info.isFile()) return [prefix]
  if (!info.isDirectory()) throw new Error(`SDK distribution input is not an ordinary file or directory: ${root}`)
  return fs.readdirSync(root).sort().flatMap(name => inventoryTree(path.join(root, name), prefix ? `${prefix}/${name}` : name))
}

function copySdkTree(sdkRoot, packageRoot) {
  const files = []
  const copyInput = relative => {
    const source = path.join(sdkRoot, ...relative.split('/'))
    const info = fs.lstatSync(source, { throwIfNoEntry: false })
    if (!info || (!info.isFile() && !info.isDirectory()) || info.isSymbolicLink()) {
      throw new Error(`SDK distribution input is missing or not an ordinary file/directory: ${source}`)
    }
    const destination = path.join(packageRoot, ...relative.split('/'))
    if (info.isDirectory()) {
      assertPlainTree(source)
      fs.cpSync(source, destination, { recursive: true, errorOnExist: true, force: false })
    } else {
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL)
    }
    files.push(...inventoryTree(destination, `crabkit/${relative}`))
  }

  for (const input of INPUTS) copyInput(input)
  for (const input of ['sdk-artifact.cjs', 'README.md']) copyInput(input)
  const artifact = artifactDirectory(sdkRoot)
  assertPlainTree(artifact)
  const artifactInfo = fs.lstatSync(artifact, { throwIfNoEntry: false })
  if (!artifactInfo?.isDirectory() || artifactInfo.isSymbolicLink()) throw new Error(`Verified SDK artifact directory is missing: ${artifact}`)
  const artifactTarget = path.join(packageRoot, '.artifacts', 'crabkit')
  fs.mkdirSync(path.dirname(artifactTarget), { recursive: true })
  fs.cpSync(artifact, artifactTarget, { recursive: true, errorOnExist: true, force: false })
  files.push(...inventoryTree(artifactTarget, 'crabkit/.artifacts/crabkit'))
  return files
}

function runTar(tar, args, cwd) {
  const result = spawnSync(tar, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 600000, maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw new Error(`SDK ZIP command could not complete: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`SDK ZIP command failed (exit=${result.status}): ${String(result.stderr || '').trim()}`)
  return String(result.stdout || '')
}

async function sha256File(file) {
  const digest = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', chunk => digest.update(chunk))
    stream.once('error', reject)
    stream.once('end', resolve)
  })
  return digest.digest('hex')
}

function resolveOutputDirectory(sdkRoot, outputDir, env) {
  const target = resolveSdkBuildPaths(sdkRoot, env).target
  assertNoReparseAncestors(target)
  const directory = outputDir === undefined ? path.join(target, 'release') : path.resolve(sdkRoot, outputDir)
  if (!inside(target, directory)) throw new Error(`SDK distribution output must be under the selected target: ${directory}`)
  return { target, directory }
}

async function createSdkDistribution({ sdkRoot = SDK_ROOT, outputDir, tag, commit, allowUnreleased = false, env = process.env } = {}) {
  const root = path.resolve(sdkRoot)
  const pkg = packageMetadata(root)
  const currentPlatform = `${process.platform}-${process.arch}`
  if (currentPlatform !== 'win32-x64') throw new Error(`SDK distribution platform is not supported: ${currentPlatform}`)
  if (allowUnreleased ? tag !== undefined && tag !== null : tag !== `v${pkg.version}`) {
    throw new Error(allowUnreleased
      ? 'Unreleased SDK distribution must not declare a Git tag'
      : `SDK release tag must be v${pkg.version}`)
  }
  const exactCommit = commit === undefined ? commitFromGit(root) : String(commit).toLowerCase()
  if (!COMMIT.test(exactCommit)) throw new Error('SDK distribution commit must be a full 40- or 64-character Git object id')

  const identity = sourceIdentity(root)
  loadArtifact(artifactDirectory(root), identity)
  const { target, directory } = resolveOutputDirectory(root, outputDir, env)
  assertPlainTree(directory)
  const version = pkg.version
  const basename = `${ARCHIVE_PREFIX}-v${version}-win32-x64`
  const archivePath = path.join(directory, `${basename}.zip`)
  const checksumPath = path.join(directory, `${basename}.sha256`)
  if (fs.existsSync(archivePath) || fs.existsSync(checksumPath)) {
    throw new Error(`SDK distribution output already exists; refusing overwrite: ${archivePath}`)
  }

  const tempRoot = path.join(target, 'tmp')
  assertPlainTree(tempRoot)
  fs.mkdirSync(tempRoot, { recursive: true })
  const staging = fs.mkdtempSync(path.join(tempRoot, 'sdk-dist-'))
  const packageRoot = path.join(staging, 'crabkit')
  const tempArchive = path.join(directory, `.${basename}-${process.pid}.zip`)
  const tempChecksum = `${checksumPath}.${process.pid}.tmp`
  fs.mkdirSync(directory, { recursive: true })
  try {
    fs.mkdirSync(packageRoot, { recursive: true })
    const packagedFiles = copySdkTree(root, packageRoot)
    const metadata = { version, gitTag: allowUnreleased ? null : tag, commit: exactCommit,
      platform: currentPlatform, identity }
    fs.writeFileSync(path.join(packageRoot, 'sdk.release.json'), `${JSON.stringify(metadata, null, 2)}\n`, { flag: 'wx' })
    packagedFiles.push('crabkit/sdk.release.json')

    const tar = tarExecutable()
    runTar(tar, ['-a', '-c', '-f', tempArchive, '-C', staging, 'crabkit'], directory)
    const archiveEntries = runTar(tar, ['-t', '-f', tempArchive], directory).split(/\r?\n/)
      .filter(Boolean).map(name => name.replace(/\\/g, '/').replace(/\/+$/, ''))
    const entrySet = new Set(archiveEntries)
    const missing = packagedFiles.find(file => !entrySet.has(file))
    if (missing) throw new Error(`SDK ZIP archive is missing packaged file ${missing}: ${tempArchive}`)
    const stray = archiveEntries.find(name => name !== 'crabkit' && !name.startsWith('crabkit/'))
    if (stray) throw new Error(`SDK ZIP archive contains an entry outside crabkit/: ${stray}`)

    const packagedSdkFile = path.join(packageRoot, 'sdk-artifact.cjs')
    let packagedSdk
    try { packagedSdk = require(packagedSdkFile) }
    catch (error) { throw new Error(`Packaged SDK artifact module is invalid: ${error.message}`) }
    if (typeof packagedSdk.sourceIdentity !== 'function' || typeof packagedSdk.artifactDirectory !== 'function' ||
        typeof packagedSdk.loadArtifact !== 'function') {
      throw new Error('Packaged SDK artifact module does not expose the required verification API')
    }
    const packagedIdentity = packagedSdk.sourceIdentity(packageRoot)
    if (packagedIdentity !== metadata.identity) throw new Error('SDK ZIP source identity changed while staging the package')
    packagedSdk.loadArtifact(packagedSdk.artifactDirectory(packageRoot), metadata.identity)
    const checksum = await sha256File(tempArchive)
    fs.writeFileSync(tempChecksum, `${checksum}  ${path.basename(archivePath)}\n`, { flag: 'wx' })
    fs.renameSync(tempArchive, archivePath)
    try { fs.renameSync(tempChecksum, checksumPath) }
    catch (error) {
      fs.rmSync(archivePath, { force: true })
      throw error
    }
    return { archivePath, checksumPath, metadata }
  } catch (error) {
    fs.rmSync(tempArchive, { force: true })
    fs.rmSync(tempChecksum, { force: true })
    throw error
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

function parseDistributionArgs(args) {
  let tag
  let allowUnreleased = false
  let outputDir
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--tag') {
      tag = args[++index]
      if (!tag) throw new Error('Usage: crabkit dist-sdk --tag <vX.Y.Z> | --unreleased [--out-dir <target-child>]')
    } else if (argument.startsWith('--tag=')) {
      tag = argument.slice('--tag='.length)
      if (!tag) throw new Error('Usage: crabkit dist-sdk --tag <vX.Y.Z> | --unreleased [--out-dir <target-child>]')
    } else if (argument === '--unreleased') {
      allowUnreleased = true
    } else if (argument === '--out-dir') {
      outputDir = args[++index]
      if (!outputDir) throw new Error('Usage: crabkit dist-sdk --tag <vX.Y.Z> | --unreleased [--out-dir <target-child>]')
    } else if (argument.startsWith('--out-dir=')) {
      outputDir = argument.slice('--out-dir='.length)
      if (!outputDir) throw new Error('Usage: crabkit dist-sdk --tag <vX.Y.Z> | --unreleased [--out-dir <target-child>]')
    } else {
      throw new Error('Usage: crabkit dist-sdk --tag <vX.Y.Z> | --unreleased [--out-dir <target-child>]')
    }
  }
  if ((allowUnreleased && tag !== undefined) || (!allowUnreleased && tag === undefined)) {
    throw new Error('Choose exactly one of --tag <vX.Y.Z> or --unreleased')
  }
  return { tag, allowUnreleased, ...(outputDir === undefined ? {} : { outputDir }) }
}

module.exports = { createSdkDistribution, parseDistributionArgs, commitFromGit }
