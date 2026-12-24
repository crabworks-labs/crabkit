'use strict'
// Cross-platform application bundler & installer manifest generator for CrabPad Native SDK.
// Consumes a verified standalone candidate directory (produced by scaffold-package.cjs)
// without mutating it, and emits platform-ready distribution bundles under target/bundle/<buildId>/:
//   - windows-inno: branded Inno Setup 6 .iss script (lzma2/fast, non-solid) + optional ISCC build
//   - macos-app: standard .app bundle skeleton with Info.plist & executable launcher
//   - linux-appimage: freedesktop AppDir (.desktop + AppRun)
// The Windows pieces are shared with products that ship their own host executable:
// `buildWindowsInstaller` renders and compiles an installer for any payload directory from the
// same declarative `installer` options, so no product keeps a hand-written .iss of its own.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { verifyStandaloneCandidate } = require('./scaffold-package.cjs')

const DEFAULT_TARGETS = Object.freeze(['windows-inno', 'macos-app', 'linux-appimage'])
const ALLOWED_TARGETS = new Set(DEFAULT_TARGETS)
const DEFAULT_HOST_EXECUTABLE = 'crabpad-native.exe'
const DEFAULT_LAUNCH_PARAMETERS = '--root "{app}"'
const DEFAULT_TASK = Object.freeze({ name: 'desktopicon', description: 'Create a desktop shortcut', groupDescription: 'Additional tasks:' })
const ISCC_TIMEOUT_MS = 600000

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function deterministicGuid(identifier) {
  const hex = sha256Hex(`crabpad-sdk-appid:${identifier}`).slice(0, 32).toUpperCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-A${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function sanitizeSlug(name, fallback = 'app') {
  const slug = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || fallback
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapeIss(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/"/g, '""')
}

function readBundleMetadata(candidateDir) {
  const configPath = path.join(candidateDir, 'native.config.json')
  const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {}
  const app = config.app && typeof config.app === 'object' ? config.app : {}
  const bundle = config.bundle && typeof config.bundle === 'object' ? config.bundle : {}
  const name = String(app.name || config.window?.title || config.title || 'Native Vue').trim() || 'Native Vue'
  const identifier = String(app.identifier || `app.${sanitizeSlug(name)}`).trim()
  const version = String(app.version || '0.1.0').trim()
  const binaryName = String(bundle.binaryName || sanitizeSlug(name)).trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(binaryName)) {
    throw new Error(`Invalid bundle binaryName: ${binaryName}`)
  }
  const publisher = String(bundle.publisher || name).trim()
  const copyright = String(bundle.copyright || '').trim()
  const targets = Array.isArray(bundle.targets) && bundle.targets.length
    ? bundle.targets
    : [...DEFAULT_TARGETS]
  for (const target of targets) {
    if (!ALLOWED_TARGETS.has(target)) throw new Error(`Unsupported bundle target: ${target}`)
  }
  const hasIcon = Boolean(config.window?.icon && fs.existsSync(path.join(candidateDir, config.window.icon)))
  return { name, identifier, version, binaryName, publisher, copyright, targets, hasIcon, iconRel: config.window?.icon || null }
}

function safeHomedir() {
  try { return os.homedir() } catch { return null }
}

// Inno Setup 6's per-user install location comes first: shells that leave LOCALAPPDATA empty
// (agent sandboxes) must not report an installed compiler as missing.
function isccCandidates(env = process.env, { homedir = safeHomedir() } = {}) {
  return [
    env.ISCC_EXE,
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe'),
    homedir && path.join(homedir, 'AppData', 'Local', 'Programs', 'Inno Setup 6', 'ISCC.exe'),
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Inno Setup 6', 'ISCC.exe'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'Inno Setup 6', 'ISCC.exe'),
  ].filter(Boolean)
}

function findIscc(env = process.env, options = {}) {
  return isccCandidates(env, options).find(file => fs.existsSync(file)) || null
}

// Every knob a product may set on its installer. Unset options keep the generated-project look,
// so the same renderer serves JS-only apps and products with their own executable.
function installerOptions(meta, installer = {}) {
  const string = (value, label) => {
    if (value === undefined || value === null) return null
    const text = String(value)
    if (/[\r\n"]/.test(text)) throw new Error(`Installer ${label} must be a single unquoted line: ${JSON.stringify(text)}`)
    return text
  }
  const list = (value, label) => {
    if (value === undefined || value === null) return []
    if (!Array.isArray(value)) throw new Error(`Installer ${label} must be an array`)
    return value.map(item => string(item, label))
  }
  const displayName = string(installer.displayName, 'displayName') || meta.name
  const appId = string(installer.appId, 'appId') || deterministicGuid(meta.identifier)
  if (!/^\{?[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}?$/.test(appId.replace(/[{}]/g, ''))) {
    throw new Error(`Installer appId must be a GUID: ${appId}`)
  }
  const privileges = installer.privileges || 'lowest'
  if (!['lowest', 'admin'].includes(privileges)) throw new Error(`Unsupported installer privileges: ${privileges}`)
  const setupIcon = installer.setupIcon ? path.resolve(String(installer.setupIcon)) : null
  if (setupIcon && !fs.existsSync(setupIcon)) throw new Error(`Setup icon is missing: ${setupIcon}`)
  const hostExecutable = installer.executable === undefined ? DEFAULT_HOST_EXECUTABLE : installer.executable
  if (hostExecutable !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]*\.exe$/.test(String(hostExecutable))) {
    throw new Error(`Installer executable must be a plain .exe file name or null: ${hostExecutable}`)
  }
  const languages = (installer.languages || []).map(entry => ({
    name: string(entry?.name, 'languages.name'),
    file: string(entry?.file, 'languages.file'),
  }))
  for (const entry of languages) {
    if (!entry.name || !entry.file) throw new Error('Installer languages need both name and file')
  }
  const tasks = (installer.tasks || [DEFAULT_TASK]).map(entry => ({
    name: string(entry?.name, 'tasks.name'),
    description: string(entry?.description, 'tasks.description'),
    groupDescription: string(entry?.groupDescription, 'tasks.groupDescription'),
  }))
  for (const entry of tasks) {
    if (!entry.name || !entry.description || !entry.groupDescription) throw new Error('Installer tasks need name, description and groupDescription')
  }
  const binaryExe = `${meta.binaryName}.exe`
  const desktopTask = tasks.find(entry => entry.name === 'desktopicon')
  return {
    appId: appId.replace(/[{}]/g, ''),
    displayName,
    appVersion: meta.version,
    publisher: string(installer.publisher, 'publisher') || meta.publisher,
    defaultDirName: string(installer.defaultDirName, 'defaultDirName') || `{autopf}\\${displayName}`,
    defaultGroupName: string(installer.defaultGroupName, 'defaultGroupName') || displayName,
    uninstallDisplayName: string(installer.uninstallDisplayName, 'uninstallDisplayName') || displayName,
    setupIcon,
    outputBaseFilename: string(installer.outputBaseFilename, 'outputBaseFilename') || `${meta.binaryName}-v${meta.version}-setup`,
    privileges,
    languages,
    tasks,
    desktopTask: desktopTask ? desktopTask.name : null,
    excludes: list(installer.excludes, 'excludes'),
    uncompressed: list(installer.uncompressed, 'uncompressed'),
    launchParameters: installer.launchParameters === undefined ? DEFAULT_LAUNCH_PARAMETERS : string(installer.launchParameters, 'launchParameters'),
    labels: {
      shortcut: string(installer.labels?.shortcut, 'labels.shortcut') || displayName,
      uninstall: string(installer.labels?.uninstall, 'labels.uninstall') || `Uninstall ${displayName}`,
      run: string(installer.labels?.run, 'labels.run') || `Launch ${displayName}`,
    },
    uninstallDelete: list(installer.uninstallDelete, 'uninstallDelete'),
    hostExecutable,
    binaryExe,
  }
}

function renderInnoScript({ meta, candidateDir, outputDir, installer = {} }) {
  const o = installerOptions(meta, installer)
  const payload = escapeIss(path.resolve(candidateDir))
  const lines = ['; Auto-generated by CrabPad Native SDK bundler (CANDIDATE_ONLY)', '[Setup]']
  const push = (...rows) => lines.push(...rows)

  push(`AppId={{${o.appId}`)
  push(`AppName=${escapeIss(o.displayName)}`)
  push(`AppVersion=${escapeIss(o.appVersion)}`)
  push(`AppPublisher=${escapeIss(o.publisher)}`)
  push(`DefaultDirName=${escapeIss(o.defaultDirName)}`)
  push(`DefaultGroupName=${escapeIss(o.defaultGroupName)}`)
  push(`UninstallDisplayIcon={app}\\${o.binaryExe}`)
  push(`UninstallDisplayName=${escapeIss(o.uninstallDisplayName)}`)
  if (o.setupIcon) push(`SetupIconFile=${escapeIss(o.setupIcon)}`)
  push(`OutputDir=${escapeIss(outputDir)}`)
  push(`OutputBaseFilename=${escapeIss(o.outputBaseFilename)}`)
  // High-entropy payloads (model weights, media) barely compress: lzma2/fast without solid
  // archives keeps ISCC's dictionary small and the build short; `uncompressed` subtrees opt out
  // of compression entirely below.
  push('Compression=lzma2/fast')
  push('SolidCompression=no')
  push('WizardStyle=modern')
  push('ArchitecturesInstallIn64BitMode=x64compatible')
  push(`PrivilegesRequired=${o.privileges}`)
  push('PrivilegesRequiredOverridesAllowed=dialog commandline')
  push('ChangesAssociations=no')

  if (o.languages.length) {
    push('', '[Languages]')
    for (const entry of o.languages) push(`Name: "${escapeIss(entry.name)}"; MessagesFile: "${escapeIss(entry.file)}"`)
  }

  push('', '[Tasks]')
  for (const entry of o.tasks) {
    push(`Name: "${escapeIss(entry.name)}"; Description: "${escapeIss(entry.description)}"; GroupDescription: "${escapeIss(entry.groupDescription)}"`)
  }

  const excludes = [...(o.hostExecutable ? [o.hostExecutable, 'run.cmd'] : []), ...o.excludes, ...o.uncompressed]
  push('', '[Files]')
  if (o.hostExecutable) {
    push(`Source: "${payload}\\${escapeIss(o.hostExecutable)}"; DestDir: "{app}"; DestName: "${o.binaryExe}"; Flags: ignoreversion`)
  }
  push(`Source: "${payload}\\*"; DestDir: "{app}"; Excludes: "${escapeIss(excludes.join(','))}"; Flags: ignoreversion recursesubdirs createallsubdirs`)
  for (const pattern of o.uncompressed) {
    const subtree = pattern.replace(/[\\/*]+$/, '')
    push(`Source: "${payload}\\${escapeIss(pattern)}"; DestDir: "{app}\\${escapeIss(subtree)}"; Flags: ignoreversion recursesubdirs createallsubdirs nocompression`)
  }

  const launch = `Filename: "{app}\\${o.binaryExe}"${o.launchParameters ? `; Parameters: "${escapeIss(o.launchParameters)}"` : ''}`
  const desktopTask = o.desktopTask ? `; Tasks: ${o.desktopTask}` : ''
  push('', '[Icons]')
  push(`Name: "{group}\\${escapeIss(o.labels.shortcut)}"; ${launch}; WorkingDir: "{app}"`)
  push(`Name: "{group}\\${escapeIss(o.labels.uninstall)}"; Filename: "{uninstallexe}"`)
  push(`Name: "{autodesktop}\\${escapeIss(o.labels.shortcut)}"; ${launch}; WorkingDir: "{app}"${desktopTask}`)

  push('', '[Run]')
  push(`${launch}; Description: "${escapeIss(o.labels.run)}"; Flags: nowait postinstall skipifsilent`)

  if (o.uninstallDelete.length) {
    push('', '[UninstallDelete]')
    for (const entry of o.uninstallDelete) push(`Type: filesandordirs; Name: "${escapeIss(entry)}"`)
  }

  lines.push('')
  return lines.join('\n')
}

function renderMacInfoPlist(meta) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${escapeXml(meta.name)}</string>
  <key>CFBundleExecutable</key>
  <string>${escapeXml(meta.binaryName)}</string>
  <key>CFBundleIdentifier</key>
  <string>${escapeXml(meta.identifier)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${escapeXml(meta.name)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${escapeXml(meta.version)}</string>
  <key>CFBundleVersion</key>
  <string>${escapeXml(meta.version)}</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSHumanReadableCopyright</key>
  <string>${escapeXml(meta.copyright || meta.publisher)}</string>
</dict>
</plist>
`
}

function renderLinuxDesktopEntry(meta) {
  return `[Desktop Entry]
Type=Application
Name=${meta.name}
Exec=${meta.binaryName}
Icon=${meta.hasIcon ? meta.binaryName : 'application-x-executable'}
Categories=Utility;
Terminal=false
StartupWMClass=${meta.identifier}
`
}

function collectFiles(directory, prefix = '', acc = []) {
  for (const entry of fs.readdirSync(path.join(directory, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) collectFiles(directory, rel, acc)
    else if (entry.isFile()) {
      const bytes = fs.readFileSync(path.join(directory, rel))
      acc.push({ path: rel, size: bytes.length, sha256: sha256Hex(bytes) })
    }
  }
  return acc.sort((a, b) => a.path.localeCompare(b.path))
}

// Compile a rendered script. A Setup left by an earlier run is removed first, so a compiler that
// reports success without producing output can never pass as a fresh build.
function compileInnoSetup({ iscc, issPath, setupPath, cwd, spawn = spawnSync, env = process.env } = {}) {
  if (fs.existsSync(setupPath)) {
    if (!fs.lstatSync(setupPath).isFile()) throw new Error(`Refusing to replace non-file installer output: ${setupPath}`)
    fs.rmSync(setupPath)
  }
  const result = spawn(iscc, [issPath], { cwd, env, windowsHide: true, timeout: ISCC_TIMEOUT_MS, stdio: 'inherit' })
  if (result.error) throw new Error(`ISCC could not start: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`ISCC failed (exit=${result.status ?? result.signal ?? 'unknown'})`)
  const setup = fs.lstatSync(setupPath, { throwIfNoEntry: false })
  if (!setup?.isFile() || setup.isSymbolicLink()) throw new Error(`Installer is missing or not a plain file: ${setupPath}`)
  return setupPath
}

// Render and compile a Windows installer for any payload directory. The caller owns payload
// verification; this only turns declarative installer options into a Setup exe. The rendered
// script is written next to the Setup so a shipped installer can always be read back.
function buildWindowsInstaller({ payloadDir, outputDir, meta, installer = {}, iscc, spawn, env = process.env } = {}) {
  if (!meta) throw new Error('buildWindowsInstaller needs application metadata')
  if (!iscc) throw new Error('ISCC.exe not found; install Inno Setup 6 or set ISCC_EXE')
  const payload = path.resolve(payloadDir)
  const out = path.resolve(outputDir)
  const options = installerOptions(meta, installer)
  fs.mkdirSync(out, { recursive: true })
  const script = path.join(out, `${options.outputBaseFilename}.iss`)
  fs.writeFileSync(script, renderInnoScript({ meta, candidateDir: payload, outputDir: out, installer }), 'utf8')
  const setupPath = path.join(out, `${options.outputBaseFilename}.exe`)
  compileInnoSetup({ iscc, issPath: script, setupPath, cwd: out, spawn, env })
  return { setup: setupPath, script }
}

function createDistributionBundles({
  projectRoot,
  candidateDir,
  outDir,
  targets,
  compileInstaller = false,
} = {}) {
  const root = path.resolve(projectRoot)
  const candidate = path.resolve(candidateDir)
  const verified = verifyStandaloneCandidate(candidate)
  const meta = readBundleMetadata(candidate)
  const selectedTargets = Array.isArray(targets) && targets.length ? targets : meta.targets
  for (const target of selectedTargets) {
    if (!ALLOWED_TARGETS.has(target)) throw new Error(`Unsupported bundle target: ${target}`)
  }

  const bundleRoot = path.join(root, 'target/bundle')
  const destination = path.resolve(outDir || path.join(bundleRoot, verified.buildId))
  const rel = path.relative(bundleRoot, destination)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Bundle output must stay inside target/bundle: ${destination}`)
  }
  if (fs.existsSync(destination)) {
    throw new Error(`Bundle output already exists; refusing overwrite: ${destination}`)
  }

  fs.mkdirSync(destination, { recursive: true })
  const emittedTargets = {}

  if (selectedTargets.includes('windows-inno')) {
    const winDir = path.join(destination, 'windows')
    fs.mkdirSync(winDir, { recursive: true })
    const issPath = path.join(winDir, `${meta.binaryName}.iss`)
    fs.writeFileSync(issPath, renderInnoScript({ meta, candidateDir: candidate, outputDir: winDir }), 'utf8')
    let compiledExe = null
    if (compileInstaller) {
      const iscc = findIscc()
      if (!iscc) throw new Error('ISCC.exe not found; install Inno Setup 6 or set ISCC_EXE')
      const expected = path.join(winDir, `${meta.binaryName}-v${meta.version}-setup.exe`)
      compileInnoSetup({ iscc, issPath, setupPath: expected, cwd: winDir })
      compiledExe = path.relative(destination, expected).split(path.sep).join('/')
    }
    emittedTargets['windows-inno'] = {
      script: path.relative(destination, issPath).split(path.sep).join('/'),
      installer: compiledExe,
      binaryName: `${meta.binaryName}.exe`,
    }
  }

  if (selectedTargets.includes('macos-app')) {
    const appDir = path.join(destination, 'macos', `${meta.name}.app`)
    const contents = path.join(appDir, 'Contents')
    fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true })
    fs.mkdirSync(path.join(contents, 'Resources'), { recursive: true })
    fs.writeFileSync(path.join(contents, 'Info.plist'), renderMacInfoPlist(meta), 'utf8')
    const launcher = `#!/bin/sh\nset -e\nDIR="$(cd "$(dirname "$0")" && pwd)"\nRES="$DIR/../Resources"\nexec "$RES/crabpad-native" --root "$RES" -- "$@"\n`
    fs.writeFileSync(path.join(contents, 'MacOS', meta.binaryName), launcher, { encoding: 'utf8', mode: 0o755 })
    if (meta.hasIcon) {
      fs.copyFileSync(path.join(candidate, meta.iconRel), path.join(contents, 'Resources', 'window-icon.png'))
    }
    emittedTargets['macos-app'] = {
      bundle: path.relative(destination, appDir).split(path.sep).join('/'),
      infoPlist: path.relative(destination, path.join(contents, 'Info.plist')).split(path.sep).join('/'),
    }
  }

  if (selectedTargets.includes('linux-appimage')) {
    const appDir = path.join(destination, 'linux', `${meta.binaryName}.AppDir`)
    fs.mkdirSync(path.join(appDir, 'usr/bin'), { recursive: true })
    fs.writeFileSync(path.join(appDir, `${meta.binaryName}.desktop`), renderLinuxDesktopEntry(meta), 'utf8')
    const appRun = `#!/bin/sh\nset -e\nHERE="$(cd "$(dirname "$0")" && pwd)"\nexec "$HERE/usr/bin/crabpad-native" --root "$HERE/usr/share/${meta.binaryName}" -- "$@"\n`
    fs.writeFileSync(path.join(appDir, 'AppRun'), appRun, { encoding: 'utf8', mode: 0o755 })
    if (meta.hasIcon) {
      fs.copyFileSync(path.join(candidate, meta.iconRel), path.join(appDir, `${meta.binaryName}.png`))
    }
    emittedTargets['linux-appimage'] = {
      appDir: path.relative(destination, appDir).split(path.sep).join('/'),
      desktopEntry: path.relative(destination, path.join(appDir, `${meta.binaryName}.desktop`)).split(path.sep).join('/'),
    }
  }

  const files = collectFiles(destination)
  const manifest = {
    schemaVersion: 1,
    status: 'CANDIDATE_ONLY',
    buildId: verified.buildId,
    app: {
      identifier: meta.identifier,
      name: meta.name,
      version: meta.version,
      binaryName: meta.binaryName,
      publisher: meta.publisher,
    },
    targets: emittedTargets,
    files,
  }
  fs.writeFileSync(path.join(destination, 'bundle.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  return { directory: destination, manifest }
}

module.exports = {
  createDistributionBundles, buildWindowsInstaller, renderInnoScript, compileInnoSetup,
  isccCandidates, findIscc, deterministicGuid, readBundleMetadata,
}
