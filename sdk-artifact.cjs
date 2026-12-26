'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { inventoryStarter } = require('./cli/starter.cjs')
const { assertPlainTree } = require('./build/build-paths.cjs')

const SDK_ROOT = path.resolve(__dirname, '.')
const MANIFEST = 'sdk.manifest.json'
const SDK_REQUIRED_FILES = Object.freeze(['starter/native/crabkit-native.exe', 'starter/native/crabkit-stylec.exe'])
const INPUTS = Object.freeze([
  'crabkit-build.cjs',
  'Cargo.toml', 'Cargo.lock', '.cargo',
  'package.json', 'package-lock.json',
  'assets', 'crates', 'vue-native',
  'cli', 'project', 'build', 'check', 'testing',
  'licenses', 'export', 'tools', 'templates',
])

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const platform = () => `${process.platform}-${process.arch}`
const artifactDirectory = (sdkRoot = SDK_ROOT) => path.join(sdkRoot, '.artifacts', 'crabkit')

function sourceIdentity(sdkRoot = SDK_ROOT, inputs = INPUTS) {
  const files = []
  for (const input of inputs) {
    const file = path.join(sdkRoot, input)
    const info = fs.lstatSync(file)
    if (info.isFile()) {
      files.push({ path: input, sha256: hash(fs.readFileSync(file)) })
    } else if (info.isDirectory()) {
      for (const entry of inventoryStarter(file)) {
        files.push({ ...entry, path: `${input}/${entry.path}` })
      }
    } else {
      throw new Error(`SDK source input must be a plain file or directory: ${file}`)
    }
  }
  return hash(JSON.stringify(files))
}

function payload(directory) {
  return inventoryStarter(directory).filter(file => file.path !== MANIFEST)
}

function writeReceipt(directory, identity) {
  const files = payload(directory)
  fs.writeFileSync(path.join(directory, MANIFEST), JSON.stringify({ version: 1, platform: platform(), identity, files }, null, 2) + '\n', { flag: 'wx' })
}

function loadArtifact(directory, identity) {
  try {
    assertPlainTree(directory)
    const receipt = path.join(directory, MANIFEST)
    if (!fs.lstatSync(receipt, { throwIfNoEntry: false })?.isFile()) throw new Error('verified SDK receipt is missing')
    const manifest = JSON.parse(fs.readFileSync(receipt, 'utf8'))
    if (manifest.version !== 1 || manifest.platform !== platform()) throw new Error('SDK receipt version or platform mismatch')
    if (manifest.identity !== identity) throw new Error('SDK artifact is stale (source inputs changed)')
    const files = payload(directory)
    if (JSON.stringify(files) !== JSON.stringify(manifest.files) ||
        SDK_REQUIRED_FILES.some(name => !files.some(file => file.path === name))) {
      throw new Error('SDK payload integrity mismatch')
    }
    return { directory, files }
  } catch (error) {
    throw new Error(`SDK unavailable at ${directory}: ${error.message}. Rebuild with npm run build in crabkit.`, { cause: error })
  }
}

function loadPackagedArtifact(sdkRoot) {
  const directory = artifactDirectory(sdkRoot)
  const receipt = path.join(directory, MANIFEST)
  let identity
  try {
    assertPlainTree(directory)
    const manifest = JSON.parse(fs.readFileSync(receipt, 'utf8'))
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
        || typeof manifest.identity !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.identity)) {
      throw new Error('packaged SDK receipt identity must be lowercase SHA-256')
    }
    identity = manifest.identity
  } catch (error) {
    throw new Error(`Packaged SDK receipt is invalid at ${receipt}: ${error.message}`, { cause: error })
  }
  try {
    return loadArtifact(directory, identity)
  } catch (error) {
    throw new Error(`Packaged SDK artifact is invalid at ${directory}: ${error.message}. Reinstall or rebuild the CrabKit npm package.`, { cause: error })
  }
}

function publishArtifact(sdkRoot, seed, identity, beforeCommit) {
  const destination = artifactDirectory(sdkRoot)
  const parent = path.dirname(destination)
  assertPlainTree(destination)
  fs.mkdirSync(parent, { recursive: true })
  const transaction = path.join(parent, '.sdk-publish')
  const previous = path.join(transaction, 'previous')
  const staged = path.join(transaction, 'ready')
  if (fs.lstatSync(transaction, { throwIfNoEntry: false })) {
    assertPlainTree(transaction)
    if (!fs.existsSync(destination) && fs.existsSync(previous)) fs.renameSync(previous, destination)
    fs.rmSync(transaction, { recursive: true })
  }
  const hadCurrent = fs.existsSync(destination)
  fs.mkdirSync(transaction)
  fs.cpSync(seed, staged, { recursive: true, errorOnExist: true, force: false })
  writeReceipt(staged, identity)
  loadArtifact(staged, identity)
  if (hadCurrent) fs.renameSync(destination, previous)
  try {
    beforeCommit?.()
    fs.renameSync(staged, destination)
  } catch (error) {
    if (!fs.existsSync(destination) && fs.existsSync(previous)) fs.renameSync(previous, destination)
    fs.rmSync(transaction, { recursive: true, force: true })
    throw error
  }
  fs.rmSync(transaction, { recursive: true })
  return loadArtifact(destination, identity).directory
}

module.exports = { SDK_ROOT, SDK_REQUIRED_FILES, INPUTS, artifactDirectory, sourceIdentity, writeReceipt, loadArtifact, loadPackagedArtifact, publishArtifact }
