'use strict'
// Windows installer step for applications built with the SDK: render the Inno Setup 6 script from
// the application config, compile it with ISCC, and prove the result by installing it silently.
//
// The script text is generated here rather than kept as a checked-in .iss template: every value
// that differs between applications (identity, display name, icon, language pack, payload
// directory) comes from the config, so two applications can never share one Setup identity and a
// stale template can never re-embed another application's files.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const ISCC_DIRECTORY = 'Inno Setup 6'
const ISCC_FILE = 'ISCC.exe'
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Both steps are dominated by unpacking a few hundred MB of payload; the timeouts exist only so a
// wedged compiler or installer cannot hang a release forever.
const COMPILE_TIMEOUT_MS = 10 * 60 * 1000
const PROBE_TIMEOUT_MS = 10 * 60 * 1000
const TAIL_LINES = 20
// A package is installable only when the compiled front end and the sealed asset manifest travel
// next to the executable; a Setup that lost one of them installs an application that fails at
// first launch, which is what the probe below exists to prevent.
const PACKAGE_FILES = Object.freeze(['app.cjs', 'author.tbl', 'assets.manifest.json'])

const codedError = (message, code) => { const error = new Error(message); error.code = code; return error }
const escapeIss = value => String(value).replace(/[\r\n]+/g, ' ').replace(/"/g, '""')
// A custom-message argument is delimited by commas, so a display name containing one would arrive
// as extra arguments instead of as one label.
const messageArgument = value => escapeIss(value).replace(/,/g, ' ')
const megabytes = bytes => `${(bytes / 1048576).toFixed(1)} MB`
// Inno addresses the payload with backslashes; the config declares package-relative directories
// with the forward slashes every other config field uses.
const issDirectory = subtree => subtree.replace(/\//g, '\\')

// Inno takes the install directory as a quoted argument value; the quotes are part of the argument
// because the process runner passes the list through unchanged.
function installDirectoryOf(args) {
  const entry = args.find(arg => arg.startsWith('/DIR='))
  const value = entry && entry.slice('/DIR='.length).replace(/^"|"$/g, '').trim()
  return value ? path.resolve(value) : null
}

function absolutePath(value, label) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path, got ${JSON.stringify(value ?? null)}`)
  }
  return path.resolve(value)
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string, got ${JSON.stringify(value ?? null)}`)
  }
  return value.trim()
}

// Directories may legitimately be junctioned (a target/ directory moved to another volume), so they
// are followed. Files must be plain: a link would travel as whatever it points at on this machine.
function existingDirectory(value, label) {
  const directory = absolutePath(value, label)
  if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${label} is not an existing directory: ${directory}`)
  }
  return directory
}

function existingFile(value, label) {
  const file = absolutePath(value, label)
  if (!isPlainFile(file)) throw new Error(`${label} is missing or not a plain file: ${file}`)
  return file
}

// lstat() never reports a link as a file, so one check covers both "exists" and "is plain".
function isPlainFile(file) {
  return Boolean(fs.lstatSync(file, { throwIfNoEntry: false })?.isFile())
}

function optionalFile(value, label) {
  return value === undefined || value === null ? null : existingFile(value, label)
}

function isccCandidates(env) {
  const installed = variable => env[variable] && path.join(env[variable], ISCC_DIRECTORY, ISCC_FILE)
  return [env.INNO_SETUP_ISCC, installed('ProgramFiles(x86)'), installed('ProgramFiles'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', ISCC_DIRECTORY, ISCC_FILE)]
    .filter(candidate => typeof candidate === 'string' && candidate)
}

function missingIscc(detail) {
  return codedError(`Inno Setup 6 ${ISCC_FILE} was not found: ${detail}. Install Inno Setup 6 (a per-user `
    + 'install lands in %LOCALAPPDATA%\\Programs\\Inno Setup 6) or set INNO_SETUP_ISCC to its ISCC.exe.',
  'INNO_SETUP_MISSING')
}

// A configured INNO_SETUP_ISCC that does not point at a file is an error, not a miss: silently
// falling back to another installation would compile the Setup with a compiler nobody pinned.
function resolveIscc(env = process.env) {
  const candidates = isccCandidates(env)
  for (const candidate of candidates) {
    if (isPlainFile(candidate)) return path.resolve(candidate)
    if (candidate === env.INNO_SETUP_ISCC) throw missingIscc(`INNO_SETUP_ISCC is set to ${candidate}, which is not a file`)
  }
  throw missingIscc(candidates.length
    ? `looked in ${candidates.join(', ')}`
    : 'no candidate location is visible in this environment')
}

// The AppId decides which installation an upgrade replaces, so it must not depend on the build
// machine or the version: it is derived from the identifier the application config declares, with
// the same derivation the SDK bundle metadata uses, so both paths name one application alike.
function deterministicAppId(identifier) {
  const hex = crypto.createHash('sha256').update(`crabkit-appid:${identifier}`).digest('hex').slice(0, 32).toUpperCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-A${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function resolveAppId(installer, identifier) {
  if (installer.appId === undefined) return deterministicAppId(identifier)
  if (typeof installer.appId !== 'string' || !GUID_PATTERN.test(installer.appId)) {
    throw new Error('Invalid installer.appId: expected a GUID in 8-4-4-4-12 hexadecimal format')
  }
  return installer.appId
}

// Inno identifies a language by the `Name` of its [Languages] entry. A declared .isl is named after
// its language, so the file name is the one stable identifier the application config can supply.
function languageName(file) {
  const name = path.basename(file, path.extname(file)).toLowerCase().replace(/[^a-z0-9]+/g, '')
  if (!name) {
    throw new Error(`Cannot derive an Inno Setup language name from ${file}; rename it after its language, `
      + 'for example ChineseSimplified.isl')
  }
  return name
}

// Everything the rendered script needs, resolved and validated once: the renderer stays a pure
// string builder, and every failure names the config field instead of an Inno script line.
function installerModel(app) {
  const paths = app?.paths
  const rust = app?.rust
  const installer = app?.installer
  if (!paths || typeof paths !== 'object' || !rust || typeof rust !== 'object') {
    throw new Error('Installer needs the loaded application config: app.paths and app.rust are missing')
  }
  if (!installer || typeof installer !== 'object') {
    throw new Error('crabkit.config.cjs declares no installer section: add installer.language pointing at an '
      + 'Inno Setup 6 .isl file, or skip the installer step')
  }
  const name = text(rust.name, 'app.rust.name')
  // app.config is optional: the crate name alone yields a usable identity, and a caller that passes
  // the whole loaded config names the Setup after the application's market name and identifier.
  const declaredName = app.config?.app?.name
  const displayName = typeof declaredName === 'string' && declaredName.trim() ? declaredName.trim() : name
  const declaredIdentity = app.config?.app?.identifier
  const identifier = typeof declaredIdentity === 'string' && declaredIdentity.trim() ? declaredIdentity.trim() : name
  const installerFile = installerOutputPath(paths.installerFile)
  const payload = existingDirectory(paths.package, 'app.paths.package')
  // The .isl is required: a Setup without [Languages] silently falls back to English, which is a
  // defect on an application whose own interface is not English, so the config has to declare one.
  const language = existingFile(installer.language, 'installer.language')
  return {
    appId: resolveAppId(installer, identifier),
    displayName,
    version: text(rust.version, 'app.rust.version'),
    // Non-ASCII letters would make the install path depend on the OS code page, so the directory
    // name keeps only the ASCII characters of the display name.
    defaultDirName: `{autopf}\\${displayName.replace(/[^A-Za-z0-9._-]+/g, '') || name}`,
    outputDir: absolutePath(paths.installer, 'app.paths.installer'),
    outputBaseFilename: path.basename(installerFile, path.extname(installerFile)),
    installerFile,
    payload,
    // High-entropy payloads (model weights, media) barely compress, so the application declares the
    // package-relative directories that are installed verbatim instead of being folded into the
    // archive dictionary. Each one must exist in the payload: a declared-but-missing subtree would
    // silently install nothing while the archive holds a compressed copy of it.
    uncompressed: uncompressedSubtrees(installer.uncompressed, payload),
    executable: `${name}.exe`,
    icon: optionalFile(installer.icon, 'installer.icon'),
    license: optionalFile(installer.readme, 'installer.readme'),
    include: optionalFile(installer.config, 'installer.config'),
    language: { name: languageName(language), file: language },
  }
}

function installerOutputPath(value) {
  const file = absolutePath(value, 'app.paths.installerFile')
  if (path.extname(file).toLowerCase() !== '.exe') {
    throw new Error(`app.paths.installerFile must name a .exe file, got ${file}`)
  }
  return file
}

function uncompressedSubtrees(declared, payload) {
  const subtrees = Array.isArray(declared) ? declared : []
  return Object.freeze(subtrees.map(subtree => {
    if (typeof subtree !== 'string' || !subtree.trim()) {
      throw new Error(`installer.uncompressed must list package-relative directories, got ${JSON.stringify(subtree)}`)
    }
    const source = path.join(payload, ...subtree.split('/'))
    if (!fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`installer.uncompressed names ${subtree}, which is not a directory in the package ${payload}`)
    }
    return subtree
  }))
}

function renderScript(model, { iscc, generatedAt, outputDir } = {}) {
  const lines = ['; Generated by the CrabKit SDK installer step from crabkit.config.cjs. Do not edit: regenerate.']
  if (iscc) lines.push(`; compiler: ${escapeIss(iscc)}`)
  if (generatedAt) lines.push(`; generated-at: ${generatedAt}`)
  const push = (...rows) => lines.push(...rows)
  push('', '[Setup]')
  // `{{` is Inno's escape for a literal `{`; the trailing brace keeps the AppId a well-formed GUID.
  push(`AppId={{${model.appId}}`)
  push(`AppName=${escapeIss(model.displayName)}`)
  push(`AppVersion=${escapeIss(model.version)}`)
  push(`DefaultDirName=${escapeIss(model.defaultDirName)}`)
  // Inno's default `DisableDirPage=auto` hides this page on upgrades with the same AppId; keep the
  // previous directory as the default, but always let the user choose another destination.
  push('DisableDirPage=no')
  push(`DefaultGroupName=${escapeIss(model.displayName)}`)
  push(`UninstallDisplayIcon={app}\\${escapeIss(model.executable)}`)
  if (model.icon) push(`SetupIconFile=${escapeIss(model.icon)}`)
  // The packaged readme doubles as the license page: it carries the redistribution terms and the
  // third-party notices, which the user has to be able to read before the installation starts.
  if (model.license) push(`LicenseFile=${escapeIss(model.license)}`)
  push(`OutputDir=${escapeIss(outputDir ?? model.outputDir)}`)
  push(`OutputBaseFilename=${escapeIss(model.outputBaseFilename)}`)
  // Non-solid lzma2 keeps the dictionary small; the uncompressed subtree is added below.
  push('Compression=lzma2/fast')
  push('SolidCompression=no')
  push('WizardStyle=modern')
  push('ArchitecturesInstallIn64BitMode=x64compatible')
  push('PrivilegesRequired=lowest')
  push('PrivilegesRequiredOverridesAllowed=dialog commandline')
  push('ChangesAssociations=no')
  push('', '[Languages]')
  push(`Name: "${escapeIss(model.language.name)}"; MessagesFile: "${escapeIss(model.language.file)}"`)
  // Task and run labels come from the language pack's own custom messages, so the script carries no
  // translated text and a different declared pack translates the same Setup.
  push('', '[Tasks]')
  push('Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"')
  push('', '[Files]')
  const uncompressed = model.uncompressed ?? []
  const excludes = uncompressed.map(subtree => ` Excludes: "${issDirectory(subtree)}\\*";`).join('')
  push(`Source: "${escapeIss(model.payload)}\\*"; DestDir: "{app}";`
    + excludes
    + ' Flags: ignoreversion recursesubdirs createallsubdirs')
  for (const subtree of uncompressed) {
    push(`Source: "${escapeIss(model.payload)}\\${issDirectory(subtree)}\\*"; DestDir: "{app}\\${issDirectory(subtree)}";`
      + ' Flags: ignoreversion recursesubdirs createallsubdirs nocompression')
  }
  const launch = `Filename: "{app}\\${escapeIss(model.executable)}"; WorkingDir: "{app}"`
  push('', '[Icons]')
  push(`Name: "{group}\\${escapeIss(model.displayName)}"; ${launch}`)
  push(`Name: "{autodesktop}\\${escapeIss(model.displayName)}"; ${launch}; Tasks: desktopicon`)
  push('', '[Run]')
  push(`${launch}; Description: "{cm:LaunchProgram,${messageArgument(model.displayName)}}";`
    + ' Flags: nowait postinstall skipifsilent')
  if (model.include) {
    // Appended last so the include can add whole sections ([Code], [Registry], [Run]) without
    // redefining the [Setup] keys rendered above; a duplicate key stays an ISCC error on purpose.
    push('', `#include "${escapeIss(model.include)}"`)
  }
  lines.push('')
  return lines.join('\n')
}

// `now` reaches these helpers either as a clock or as one instant (a Date or epoch milliseconds);
// the header only needs a stable rendering of one moment, and no moment at all is also fine.
function instant(now) {
  const value = typeof now === 'function' ? now() : now
  if (value === undefined || value === null) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function writeScript(scriptPath, content) {
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true })
  fs.writeFileSync(scriptPath, content, 'utf8')
  return scriptPath
}

function writeInstallerScript(app, { scriptPath, iscc, now } = {}) {
  const target = absolutePath(scriptPath, 'scriptPath')
  const content = renderScript(installerModel(app), { iscc, generatedAt: instant(now) })
  return { scriptPath: writeScript(target, content), content }
}

// The SDK never spawns processes itself: the CLI hands in its runner, so one place owns process
// budgets, timeouts and log capture. A missing runner is a wiring error, not a reason to guess.
function resolveIo(io) {
  const { run, log = console.log, now = Date.now, env = process.env } = io || {}
  if (typeof run !== 'function') {
    throw new Error('Installer steps need io.run(command, args, options) returning {code, stdout, stderr}; '
      + 'the CLI passes its process runner')
  }
  if (typeof log !== 'function') throw new Error('io.log must be a function receiving one line of evidence')
  if (typeof now !== 'function') throw new Error('io.now must be a function returning epoch milliseconds')
  return { run, log, now, env }
}

// Only what the Setup wrote explains a failed install, and re-running a five-minute silent install
// to read it again is not an option, so every failure quotes the tail of that output.
function tail({ stdout = '', stderr = '' } = {}) {
  const lines = `${stdout}\n${stderr}`.replace(/\r\n/g, '\n').split('\n').filter(line => line.trim())
  return lines.length ? `\n${lines.slice(-TAIL_LINES).join('\n')}` : ' (the step wrote no output)'
}

// ISCC exits 0 even when it never wrote the requested output (a [Files] pattern that matched
// nothing, an output path it refused), so a reported success is verified before it may replace the
// previously built Setup.
function stagedInstaller(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info?.isFile()) throw new Error(`ISCC reported success but produced no installer: ${file}`)
  if (!info.size) throw new Error(`ISCC produced an empty installer: ${file}`)
  return file
}

async function buildInstaller(app, io = {}) {
  const { run, log, now, env } = resolveIo(io)
  const startedAt = now()
  const iscc = resolveIscc(env)
  const model = installerModel(app)
  const scriptPath = path.join(absolutePath(app.paths.target, 'app.paths.target'), 'tmp', 'installer',
    `${text(app.paths.packageName, 'app.paths.packageName')}.iss`)
  // The Setup is compiled into a staging directory and moved into place only after the compiler
  // exited 0 and wrote a non-empty file, because ISCC truncates its output as soon as it starts
  // writing: compiling straight into the installer directory would let a failed build destroy the
  // last good Setup. The script that writeInstallerScript leaves behind targets the installer
  // directory itself, since that one is meant to be run by hand and read where it lands.
  const staging = path.join(path.dirname(scriptPath), 'output')
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true })
  writeScript(scriptPath, renderScript(model, { iscc, generatedAt: instant(now), outputDir: staging }))
  try {
    const result = await run(iscc, ['/Qp', scriptPath],
      { cwd: path.dirname(scriptPath), timeoutMs: COMPILE_TIMEOUT_MS, allowFailure: true })
    if (result?.code !== 0) {
      throw new Error(`ISCC failed (exit=${result?.code ?? 'unknown'}) compiling ${scriptPath}${tail(result)}`)
    }
    fs.mkdirSync(model.outputDir, { recursive: true })
    fs.renameSync(stagedInstaller(path.join(staging, path.basename(model.installerFile))), model.installerFile)
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
  const produced = fs.statSync(model.installerFile)
  log(`iscc: ${iscc}`)
  log(`script: ${scriptPath}`)
  log(`installer: ${model.installerFile} (${produced.size} bytes, ${megabytes(produced.size)}, `
    + `${((now() - startedAt) / 1000).toFixed(1)}s)`)
  return { installerFile: model.installerFile, bytes: produced.size }
}

function probeModel(app) {
  const paths = app?.paths
  const rust = app?.rust
  if (!paths || typeof paths !== 'object' || !rust || typeof rust !== 'object') {
    throw new Error('probeInstaller needs the loaded application config: app.paths and app.rust are missing')
  }
  const binaries = rust.binaries === undefined || rust.binaries === null ? [] : rust.binaries
  if (!Array.isArray(binaries) || binaries.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error(`app.rust.binaries must be an array of crate names, got ${JSON.stringify(binaries)}`)
  }
  return {
    setup: existingFile(paths.installerFile, 'app.paths.installerFile'),
    payload: existingDirectory(paths.package, 'app.paths.package'),
    // Installing under <target>/tmp keeps every byte the probe writes with the build output, so one
    // recursive removal cleans up even when the silent install left a half-written tree behind.
    scratch: path.join(absolutePath(paths.target, 'app.paths.target'), 'tmp', 'installer-probe'),
    expected: [...new Set([`${text(rust.name, 'app.rust.name')}.exe`,
      ...binaries.map(name => `${name.trim()}.exe`), ...PACKAGE_FILES])],
  }
}

// A missing or differently sized file means the Setup carried a stale package: Inno reports success
// for whatever its own archive held, so only the installed tree proves both were built together.
function payloadMismatch(model, directory) {
  for (const relative of model.expected) {
    const installed = fs.statSync(path.join(directory, relative), { throwIfNoEntry: false })
    if (!installed?.isFile()) return `${relative} was not installed`
    const origin = fs.statSync(path.join(model.payload, relative), { throwIfNoEntry: false })
    if (!origin?.isFile()) return `${relative} is missing from ${model.payload}`
    if (installed.size !== origin.size) return `${relative} installed ${installed.size} bytes of ${origin.size}`
  }
  return null
}

async function probeInstaller(app, io = {}) {
  const { run, log, now } = resolveIo(io)
  const model = probeModel(app)
  const override = io.installerArgs
  if (override !== undefined && (!Array.isArray(override) || override.some(arg => typeof arg !== 'string'))) {
    throw new Error('io.installerArgs must be an array of strings')
  }
  fs.mkdirSync(model.scratch, { recursive: true })
  // The probe verifies the tree the Setup wrote, so it has to know where that tree is: the default
  // arguments install into a directory the probe owns and removes afterwards, and a replacement
  // argument list has to declare its own with /DIR= (it stays in place, since the caller chose it).
  const declared = override === undefined ? null : installDirectoryOf(override)
  if (override !== undefined && !declared) {
    throw new Error('io.installerArgs replaces the silent install arguments, so it must name the install '
      + 'directory with /DIR="<path>" or the installed tree cannot be verified')
  }
  const directory = declared ?? fs.mkdtempSync(path.join(model.scratch, 'probe-'))
  const startedAt = now()
  try {
    const args = override
      ?? ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${directory}`]
    // The runner resolves when the Setup process exits, and a silent install has finished writing by
    // then: its exit code, not a timer, is what says whether the installation completed.
    const result = await run(model.setup, args, { timeoutMs: PROBE_TIMEOUT_MS, allowFailure: true })
    if (result?.code !== 0) {
      throw new Error(`Silent install failed (exit=${result?.code ?? 'unknown'}) running ${model.setup}${tail(result)}`)
    }
    const difference = payloadMismatch(model, directory)
    if (difference) {
      throw new Error(`Installed tree does not match the package payload: ${difference} (compared against ${model.payload})`)
    }
    log(`probe: PASS ${model.setup} installed ${model.expected.length} files (${model.expected.join(', ')}) `
      + `into ${directory} in ${((now() - startedAt) / 1000).toFixed(1)}s`)
    return { files: model.expected }
  } finally {
    if (!declared) fs.rmSync(directory, { recursive: true, force: true })
  }
}

module.exports = { resolveIscc, writeInstallerScript, buildInstaller, probeInstaller }
