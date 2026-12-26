'use strict'
// Application build surfaces declared by the application's own crabkit.config.cjs.
//
// The SDK stays product-agnostic: crate lists, asset trees, style tables, verification gates and
// installer parameters all come from the application config, and this module is the single place
// that validates them. Nothing here knows a product name.
const fs = require('node:fs')
const path = require('node:path')
const { loadProjectConfig } = require('./project-config.cjs')
const { resolveApplicationBuildPaths } = require('../build/build-paths.cjs')
const { artifactDirectory, sourceIdentity, loadArtifact, loadPackagedArtifact } = require('../sdk-artifact.cjs')

const SDK_ROOT = path.resolve(__dirname, '..')
const DEFAULT_MANIFEST = 'Cargo.toml'
const CRATE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// A generator writes its table into the scratch directory; the token is replaced per run so two
// style tables can be checked in one build without sharing a path.
const OUTPUT_TOKEN = '{outDir}'
// Host path separators are normalized so a config written on Windows still matches on posix and
// the config stays a plain relative path that cannot escape the application root.
const SEPARATORS = /[\\/]+/g

const invalid = (section, message) => {
  const error = new Error(`Invalid ${section} in crabkit.config.cjs: ${message}`)
  error.code = 'INVALID_APP_CONFIG'
  return error
}

function relativePath(root, value, section) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.includes('\0')
      || path.isAbsolute(value) || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value)) {
    throw invalid(section, `expected a relative path, got ${JSON.stringify(value)}`)
  }
  const parts = value.split(SEPARATORS)
  if (parts.includes('..') || parts.includes('.')) throw invalid(section, `path may not contain . or ..: ${value}`)
  const absolute = path.resolve(root, value)
  const relative = path.relative(path.resolve(root), absolute)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw invalid(section, `path escapes the application root: ${value}`)
  return absolute
}

// A destination inside the package is relative to the package root, not to the repository, so it is
// validated on its own instead of being resolved against the application root.
function packageRelativePath(value, section) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.includes('\0')
      || path.isAbsolute(value) || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value)) {
    throw invalid(section, `expected a relative package path, got ${JSON.stringify(value)}`)
  }
  const parts = value.split(SEPARATORS)
  if (parts.includes('..') || parts.includes('.')) throw invalid(section, `path may not contain . or ..: ${value}`)
  return parts.join('/')
}

function optionalRelativePath(root, value, section) {
  return value === undefined || value === null ? null : relativePath(root, value, section)
}

function stringList(value, section, { allowEmpty = false } = {}) {
  if (!Array.isArray(value)) throw invalid(section, 'expected an array of strings')
  if (!allowEmpty && !value.length) throw invalid(section, 'expected at least one entry')
  const seen = new Set()
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry !== entry.trim()) throw invalid(section, `expected a non-empty string, got ${JSON.stringify(entry)}`)
    if (seen.has(entry)) throw invalid(section, `duplicate entry ${entry}`)
    seen.add(entry)
  }
  return Object.freeze([...value])
}

function crateList(value, section, fallback) {
  if (value === undefined) return fallback
  const crates = stringList(value, section, { allowEmpty: true })
  for (const name of crates) if (!CRATE_NAME.test(name)) throw invalid(section, `invalid crate name ${name}`)
  return crates
}

// {name, command, args} — the shape every declared step uses, so one runner executes all of them.
function commandStep(entry, section, { allowMissing }) {
  if (entry === undefined || entry === null) {
    if (allowMissing) return null
    throw invalid(section, 'expected a {name, command, args} object')
  }
  if (typeof entry !== 'object' || Array.isArray(entry)) throw invalid(section, 'expected an object')
  const known = ['name', 'command', 'args', 'env', 'timeoutMs']
  for (const key of Object.keys(entry)) if (!known.includes(key)) throw invalid(section, `unknown field ${key}`)
  const name = typeof entry.name === 'string' && entry.name.trim() && entry.name === entry.name.trim()
    ? entry.name : (() => { throw invalid(section, 'expected a non-empty name') })()
  if (typeof entry.command !== 'string' || !entry.command.trim()) throw invalid(`${section}.${name}`, 'expected a command')
  const args = entry.args === undefined ? [] : stringList(entry.args, `${section}.${name}.args`, { allowEmpty: true })
  const env = entry.env === undefined ? {} : entry.env
  if (!env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some(value => typeof value !== 'string')) {
    throw invalid(`${section}.${name}.env`, 'expected an object of strings')
  }
  if (entry.timeoutMs !== undefined && !(Number.isSafeInteger(entry.timeoutMs) && entry.timeoutMs > 0)) {
    throw invalid(`${section}.${name}.timeoutMs`, 'expected a positive integer')
  }
  return Object.freeze({ name, command: entry.command.trim(), args, env: Object.freeze({ ...env }), ...(entry.timeoutMs ? { timeoutMs: entry.timeoutMs } : {}) })
}

function stepList(value, section) {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value)) throw invalid(section, 'expected an array')
  const steps = value.map(entry => commandStep(entry, section, { allowMissing: false }))
  const seen = new Set()
  for (const step of steps) {
    if (seen.has(step.name)) throw invalid(section, `duplicate step ${step.name}`)
    seen.add(step.name)
  }
  return Object.freeze(steps)
}

// [package] name/version are the only two manifest fields the release needs: the version names the
// archive and the installer, the name names the package directory.
function readCargoManifest(file) {
  if (!fs.existsSync(file)) throw new Error(`Rust manifest is missing: ${file}`)
  let section = ''
  let name = null
  let version = null
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim()
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) { section = header[1].trim(); continue }
    if (section !== 'package') continue
    const field = /^(name|version)\s*=\s*"([^"]*)"$/.exec(line)
    if (!field) continue
    if (field[1] === 'name') name = field[2]
    else version = field[2]
  }
  if (!name || !CRATE_NAME.test(name)) throw new Error(`Rust manifest package name is missing or invalid: ${file}`)
  if (!version || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) throw new Error(`Rust manifest package version is missing or invalid: ${file}`)
  return { name, version }
}

function loadRustSection(root, config) {
  const declared = config.rust === undefined ? {} : config.rust
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) throw invalid('rust', 'expected an object')
  const known = ['manifest', 'binaries', 'tools', 'tests', 'styleTables', 'runArgs']
  for (const key of Object.keys(declared)) if (!known.includes(key)) throw invalid('rust', `unknown field ${key}`)
  const manifestFile = relativePath(root, declared.manifest === undefined ? DEFAULT_MANIFEST : declared.manifest, 'rust.manifest')
  const manifest = readCargoManifest(manifestFile)
  const binaries = crateList(declared.binaries, 'rust.binaries', Object.freeze([]))
  // Tools are compiled beside the shipped binaries and drive the product gates, but they never
  // travel inside the package: `binaries` is exactly what ships, and its first entry names the exe.
  const tools = crateList(declared.tools, 'rust.tools', Object.freeze([]))
  const tests = crateList(declared.tests, 'rust.tests', binaries)
  const runArgs = declared.runArgs === undefined ? Object.freeze(['--root']) : stringList(declared.runArgs, 'rust.runArgs', { allowEmpty: true })
  const tables = declared.styleTables === undefined ? [] : declared.styleTables
  if (!Array.isArray(tables)) throw invalid('rust.styleTables', 'expected an array')
  const styleTables = tables.map((entry, index) => {
    const section = `rust.styleTables[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid(section, 'expected an object')
    for (const key of Object.keys(entry)) if (!['label', 'checkedIn', 'tool', 'command', 'args', 'output'].includes(key)) throw invalid(section, `unknown field ${key}`)
    if (typeof entry.label !== 'string' || !entry.label.trim()) throw invalid(section, 'expected a label')
    const checkedIn = relativePath(root, entry.checkedIn, `${section}.checkedIn`)
    const output = entry.output === undefined ? 'table' : entry.output
    if (!['table', 'json'].includes(output)) throw invalid(`${section}.output`, 'expected table or json')
    if (typeof entry.tool !== 'string' || !['stylec', 'check', 'node'].includes(entry.tool)) throw invalid(`${section}.tool`, 'expected stylec, check or node')
    const args = stringList(entry.args === undefined ? [] : entry.args, `${section}.args`, { allowEmpty: true })
    if (entry.command !== undefined && (typeof entry.command !== 'string' || !entry.command.trim())) throw invalid(`${section}.command`, 'expected a command')
    return Object.freeze({ label: entry.label.trim(), checkedIn, output, tool: entry.tool, args, ...(entry.command ? { command: entry.command.trim() } : {}) })
  })
  return Object.freeze({ manifestFile, name: manifest.name, version: manifest.version, binaries, tools, tests, runArgs, styleTables: Object.freeze(styleTables) })
}

// Optional asset trees/files/texts plus the fail-closed plugin directory check. An entry declares
// what must exist before it is copied, so a missing product asset stops the release by name.
function loadAssetsSection(root, config) {
  const declared = config.assets === undefined ? {} : config.assets
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) throw invalid('assets', 'expected an object')
  const known = ['steps', 'trees', 'files', 'texts', 'plugins']
  for (const key of Object.keys(declared)) if (!known.includes(key)) throw invalid('assets', `unknown field ${key}`)
  const trees = declared.trees === undefined ? [] : declared.trees
  if (!Array.isArray(trees)) throw invalid('assets.trees', 'expected an array')
  const normalizedTrees = trees.map((entry, index) => {
    const section = `assets.trees[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid(section, 'expected an object')
    for (const key of Object.keys(entry)) if (!['source', 'destination', 'skip', 'require'].includes(key)) throw invalid(section, `unknown field ${key}`)
    const source = relativePath(root, entry.source, `${section}.source`)
    const destination = packageRelativePath(entry.destination, `${section}.destination`)
    const skip = entry.skip === undefined ? Object.freeze([]) : stringList(entry.skip, `${section}.skip`, { allowEmpty: true })
    for (const name of skip) if (name.includes('/') || name.includes('\\')) throw invalid(`${section}.skip`, `expected a bare name, got ${name}`)
    const require = entry.require === undefined ? Object.freeze([]) : stringList(entry.require, `${section}.require`, { allowEmpty: true })
    return Object.freeze({ source, destination, skip, require })
  })
  const files = declared.files === undefined ? [] : declared.files
  if (!Array.isArray(files)) throw invalid('assets.files', 'expected an array')
  const normalizedFiles = files.map((entry, index) => {
    const section = `assets.files[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid(section, 'expected an object')
    for (const key of Object.keys(entry)) if (!['source', 'destination'].includes(key)) throw invalid(section, `unknown field ${key}`)
    return Object.freeze({ source: relativePath(root, entry.source, `${section}.source`), destination: packageRelativePath(entry.destination, `${section}.destination`) })
  })
  const texts = declared.texts === undefined ? [] : declared.texts
  if (!Array.isArray(texts)) throw invalid('assets.texts', 'expected an array')
  const normalizedTexts = texts.map((entry, index) => {
    const section = `assets.texts[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid(section, 'expected an object')
    for (const key of Object.keys(entry)) if (!['destination', 'content'].includes(key)) throw invalid(section, `unknown field ${key}`)
    if (typeof entry.content !== 'string' || !entry.content.length) throw invalid(`${section}.content`, 'expected a non-empty string')
    return Object.freeze({ destination: packageRelativePath(entry.destination, `${section}.destination`), content: entry.content })
  })
  const plugins = declared.plugins === undefined ? [] : declared.plugins
  if (!Array.isArray(plugins)) throw invalid('assets.plugins', 'expected an array')
  const normalizedPlugins = plugins.map((entry, index) => {
    const section = `assets.plugins[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid(section, 'expected an object')
    for (const key of Object.keys(entry)) if (!['source', 'destination', 'manifest'].includes(key)) throw invalid(section, `unknown field ${key}`)
    const manifest = entry.manifest === undefined ? 'plugin.json' : entry.manifest
    if (typeof manifest !== 'string' || !manifest || manifest.includes('/') || manifest.includes('\\')) throw invalid(`${section}.manifest`, 'expected a bare file name')
    return Object.freeze({ source: relativePath(root, entry.source, `${section}.source`),
      destination: packageRelativePath(entry.destination || path.posix.basename(entry.source.replace(SEPARATORS, '/')), `${section}.destination`), manifest })
  })
  return Object.freeze({ steps: stepList(declared.steps, 'assets.steps'), trees: Object.freeze(normalizedTrees),
    files: Object.freeze(normalizedFiles), texts: Object.freeze(normalizedTexts), plugins: Object.freeze(normalizedPlugins) })
}

function loadGateSection(config) {
  const declared = config.verifyGates === undefined ? [] : config.verifyGates
  if (!Array.isArray(declared)) throw invalid('verifyGates', 'expected an array')
  const gates = declared.map((entry, index) => commandStep(entry, `verifyGates[${index}]`, { allowMissing: false }))
  const seen = new Set()
  for (const gate of gates) {
    if (seen.has(gate.name)) throw invalid('verifyGates', `duplicate gate ${gate.name}`)
    seen.add(gate.name)
  }
  return Object.freeze(gates)
}

function loadNodeTestSection(root, config) {
  const declared = config.nodeTests === undefined ? {} : config.nodeTests
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) throw invalid('nodeTests', 'expected an object')
  for (const key of Object.keys(declared)) if (!['roots', 'timeoutMs'].includes(key)) throw invalid('nodeTests', `unknown field ${key}`)
  const roots = declared.roots === undefined ? Object.freeze(['tests']) : stringList(declared.roots, 'nodeTests.roots')
  if (declared.timeoutMs !== undefined && !(Number.isSafeInteger(declared.timeoutMs) && declared.timeoutMs > 0)) throw invalid('nodeTests.timeoutMs', 'expected a positive integer')
  return Object.freeze({ roots: Object.freeze(roots.map(root_ => relativePath(root, root_, 'nodeTests.roots'))),
    ...(declared.timeoutMs ? { timeoutMs: declared.timeoutMs } : {}) })
}

function loadLicensesSection(root, config) {
  const declared = config.licenses === undefined ? {} : config.licenses
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) throw invalid('licenses', 'expected an object')
  for (const key of Object.keys(declared)) if (!['approval', 'sources', 'assetIndex', 'declared'].includes(key)) throw invalid('licenses', `unknown field ${key}`)
  return Object.freeze({
    approval: optionalRelativePath(root, declared.approval, 'licenses.approval'),
    // Supplemental original-license inventory for npm / Cargo packages whose installed files do
    // not carry their own license text; separate from the redistribution asset index below.
    sources: optionalRelativePath(root, declared.sources, 'licenses.sources'),
    assetIndex: optionalRelativePath(root, declared.assetIndex, 'licenses.assetIndex'),
    declared: declared.declared === undefined ? Object.freeze([]) : stringList(declared.declared, 'licenses.declared', { allowEmpty: true }),
  })
}

// Bytes that are already compressed (model weights, media) should not be re-compressed into the
// Setup archive: they are installed from their own [Files] entry with `nocompression`. The SDK has
// no default of its own — an application names the package-relative directories that qualify — so
// this stage never assumes a product layout. Entries must be directories inside the payload, which
// the installer stage proves before it renders the script.
function uncompressedSubtrees(value) {
  if (value === undefined || value === null) return Object.freeze([])
  if (!Array.isArray(value)) throw invalid('installer.uncompressed', 'expected an array of package-relative directories')
  const seen = new Set()
  const subtrees = value.map(entry => {
    if (typeof entry !== 'string' || !entry.trim() || /[\\/]$/.test(entry)) {
      throw invalid('installer.uncompressed', `expected a package-relative directory without a trailing separator, got ${JSON.stringify(entry)}`)
    }
    const subtree = packageRelativePath(entry, 'installer.uncompressed')
    if (seen.has(subtree)) throw invalid('installer.uncompressed', `duplicate directory ${subtree}`)
    seen.add(subtree)
    return subtree
  })
  return Object.freeze(subtrees)
}

function loadInstallerSection(root, config) {
  if (config.installer === undefined || config.installer === null) return null
  const declared = config.installer
  if (typeof declared !== 'object' || Array.isArray(declared)) throw invalid('installer', 'expected an object')
  const known = ['appId', 'language', 'readme', 'icon', 'config', 'compile', 'uncompressed']
  for (const key of Object.keys(declared)) if (!known.includes(key)) throw invalid('installer', `unknown field ${key}`)
  if (declared.appId !== undefined && (typeof declared.appId !== 'string' || !GUID_PATTERN.test(declared.appId))) {
    throw invalid('installer.appId', 'expected a GUID in 8-4-4-4-12 hexadecimal format')
  }
  const language = optionalRelativePath(root, declared.language, 'installer.language')
  const readme = optionalRelativePath(root, declared.readme, 'installer.readme')
  const icon = optionalRelativePath(root, declared.icon, 'installer.icon')
  const config_ = optionalRelativePath(root, declared.config, 'installer.config')
  if (declared.compile !== undefined && typeof declared.compile !== 'boolean') throw invalid('installer.compile', 'expected a boolean')
  return Object.freeze({ ...(declared.appId === undefined ? {} : { appId: declared.appId }),
    language, readme, icon, config: config_, compile: declared.compile !== false,
    uncompressed: uncompressedSubtrees(declared.uncompressed) })
}

function packageNames(rust) {
  return Object.freeze({
    package: `${rust.name}-app-v${rust.version}`,
    archive: `${rust.name}-app-v${rust.version}.zip`,
    installer: `${rust.name}-app-v${rust.version}.exe`,
  })
}

function resolveNativeKit(sdkRoot, { verify }) {
  const artifact = artifactDirectory(sdkRoot)
  if (verify) {
    const cargoFile = path.join(sdkRoot, 'Cargo.toml')
    const cargo = fs.lstatSync(cargoFile, { throwIfNoEntry: false })
    if (cargo && !cargo.isFile()) throw new Error(`SDK source Cargo.toml is not a regular file: ${cargoFile}`)
    if (cargo) loadArtifact(artifact, sourceIdentity(sdkRoot))
    else loadPackagedArtifact(sdkRoot)
  }
  const native = path.join(artifact, 'starter', 'native')
  if (!fs.existsSync(native)) {
    throw new Error(`Verified SDK kit is missing: ${native}. Build the SDK first (node cli/build-sdk.cjs --sdk in crabkit).`)
  }
  return { root: sdkRoot, artifact, native }
}

function loadApplicationConfig(root, { outputDirectory = '', env = process.env, sdkRoot = SDK_ROOT, verifySdk = false } = {}) {
  const project = loadProjectConfig(root)
  const { config } = project
  const rust = loadRustSection(root, config)
  const paths = resolveApplicationBuildPaths(root, outputDirectory, env)
  const names = packageNames(rust)
  const build = config.build || {}
  const nodeModules = relativePath(root, build.nodeModules === undefined ? 'node_modules' : build.nodeModules, 'build.nodeModules')
  return Object.freeze({
    root: path.resolve(root), config, configFile: project.configFile, entryFile: project.entryFile, iconFile: project.iconFile,
    rust,
    assets: loadAssetsSection(root, config),
    verifyGates: loadGateSection(config),
    nodeTests: loadNodeTestSection(root, config),
    licenses: loadLicensesSection(root, config),
    installer: loadInstallerSection(root, config),
    build: Object.freeze({ maxRunMinutes: build.maxRunMinutes, minFreeMemoryMb: build.minFreeMemoryMb, nodeModules,
      forbidInputs: build.forbidInputs }),
    sdk: resolveNativeKit(sdkRoot, { verify: verifySdk }),
    paths: Object.freeze({ ...paths, version: rust.version, packageName: names.package,
      package: path.join(paths.distribution, names.package), archive: path.join(paths.distribution, names.archive),
      installerDir: paths.installer, installerFile: path.join(paths.installer, names.installer) }),
  })
}

module.exports = { SDK_ROOT, OUTPUT_TOKEN, loadApplicationConfig, readCargoManifest, packageNames, relativePath, packageRelativePath }
