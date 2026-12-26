'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { resolveSdkBuildPaths, assertPlainTree } = require('../build/build-paths.cjs')

const SDK_ROOT = path.resolve(__dirname, '..')

const PACKAGE_ROOTS = Object.freeze([
  'README.md', 'crabkit-build.cjs', 'sdk-artifact.cjs', 'cli', 'project', 'build', 'testing',
  'licenses', 'export/cargo-licenses.cjs', 'vue-native', 'templates', '.artifacts/crabkit',
])
const REQUIRED = Object.freeze([
  '.artifacts/crabkit/sdk.manifest.json',
  '.artifacts/crabkit/starter.manifest.json',
  '.artifacts/crabkit/starter/native/crabkit-native.exe',
  '.artifacts/crabkit/starter/native/crabkit-stylec.exe',
  '.artifacts/crabkit/starter/native/components.tbl',
  '.artifacts/crabkit/templates/desktop-shell/crabkit.config.cjs',
  '.artifacts/crabkit/templates/desktop-shell/src/App.vue',
  'cli/crabkit.cjs', 'project/app-config.cjs', 'crabkit-build.cjs',
])
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const sri512 = bytes => `sha512-${createHash('sha512').update(bytes).digest('base64')}`

function normalizedEntry(name) {
  return String(name).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function allowedPackageEntry(name) {
  const entry = normalizedEntry(name)
  if (!entry || path.posix.isAbsolute(entry) || /^[A-Za-z]:/.test(entry)
      || entry.split('/').some(part => part === '.' || part === '..')) return false
  return entry === 'package.json' || PACKAGE_ROOTS.some(root => entry === root || entry.startsWith(`${root}/`))
}

function run(command, args, cwd, env, shell = false) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', windowsHide: true, shell, maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${result.status}): ${result.stderr}`)
  return result.stdout
}

function runNpm(args, cwd, env) {
  if (env.npm_execpath) return JSON.parse(run(process.execPath, [env.npm_execpath, ...args], cwd, env))
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  return JSON.parse(run(command, args, cwd, env, process.platform === 'win32'))
}

function runTar(args, cwd, env) {
  const command = process.platform === 'win32' && env.SystemRoot
    ? path.join(env.SystemRoot, 'System32', 'tar.exe') : 'tar'
  return run(command, args, cwd, env)
}

function verifyFileList(files) {
  if (!Array.isArray(files)) throw new Error('npm pack file list is missing')
  const entries = files.map(file => normalizedEntry(file.path))
  const seen = new Set()
  for (const entry of entries) {
    if (!allowedPackageEntry(entry)) throw new Error(`npm package contains forbidden entry: ${entry}`)
    const folded = entry.toLowerCase()
    if (seen.has(folded)) throw new Error(`npm package contains duplicate entry: ${entry}`)
    seen.add(folded)
  }
  for (const name of REQUIRED) if (!seen.has(name.toLowerCase())) throw new Error(`npm package is missing required entry: ${name}`)
  return [...entries].sort()
}

function verifyArchive(tarballPath, targetTmp, env, expectedFiles) {
  const names = runTar(['-tzf', tarballPath], targetTmp, env).split(/\r?\n/).filter(Boolean)
  const verbose = runTar(['-tvzf', tarballPath], targetTmp, env)
  if (/^[lh]/m.test(verbose) || /\s(?:link|hard link) to\s/m.test(verbose)) throw new Error('npm package archive contains a link')
  const seen = new Set()
  const actualFiles = []
  for (const raw of names) {
    const directory = /\/$/.test(raw)
    const entry = normalizedEntry(raw)
    if (path.posix.isAbsolute(entry) || /^[A-Za-z]:/.test(entry)
        || entry.split('/').some(part => part === '.' || part === '..')
        || (entry !== 'package' && !entry.startsWith('package/'))) {
      throw new Error(`npm package archive entry is unsafe: ${raw}`)
    }
    const folded = entry.toLowerCase()
    if (seen.has(folded)) throw new Error(`npm package archive entry is duplicated: ${raw}`)
    seen.add(folded)
    if (entry !== 'package' && !directory) actualFiles.push(entry.slice('package/'.length))
  }
  actualFiles.sort()
  if (JSON.stringify(actualFiles) !== JSON.stringify([...expectedFiles].sort())) throw new Error('npm tarball and npm file list differ')
}

function verifySdkPackage({ sdkRoot = SDK_ROOT, env = process.env } = {}) {
  const root = path.resolve(sdkRoot)
  const targetTmp = path.join(resolveSdkBuildPaths(root, env).target, 'tmp')
  fs.mkdirSync(targetTmp, { recursive: true })
  assertPlainTree(targetTmp)
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (manifest.name !== '@crabworks-labs/crabkit' || manifest.private !== true || manifest.version !== '0.1.0') {
    throw new Error('unexpected private CrabKit npm package metadata or version')
  }
  const expected = `crabworks-labs-crabkit-${manifest.version}.tgz`
  const tarballPath = path.join(targetTmp, expected)
  const receiptPath = path.join(targetTmp, `crabworks-labs-crabkit-${manifest.version}.npm.json`)
  fs.rmSync(tarballPath, { force: true })
  fs.rmSync(receiptPath, { force: true })
  try {
    const dry = runNpm(['pack', '--dry-run', '--json'], root, env)
    if (!Array.isArray(dry) || dry.length !== 1) throw new Error('npm pack dry-run must return one package')
    const dryFiles = verifyFileList(dry[0].files?.map(file => ({ path: file.path })))
    const packed = runNpm(['pack', '--json', '--pack-destination', targetTmp], root, env)
    if (!Array.isArray(packed) || packed.length !== 1) throw new Error('npm pack must return one package')
    const item = packed[0]
    if (item.filename !== expected || path.basename(item.filename) !== item.filename) throw new Error(`npm pack returned unexpected filename: ${item.filename}`)
    if (typeof item.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(item.integrity)) throw new Error('npm pack did not return a sha512 SRI integrity value')
    const files = dryFiles
    const info = fs.lstatSync(tarballPath)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`npm pack output is not a regular file: ${tarballPath}`)
    verifyArchive(tarballPath, targetTmp, env, files)
    const smokeRoot = fs.mkdtempSync(path.join(targetTmp, 'sdk-package-smoke-'))
    try {
      runTar(['-xzf', tarballPath, '-C', smokeRoot], targetTmp, env)
      const outputRoot = path.join(smokeRoot, 'created-app')
      const cli = path.join(smokeRoot, 'package', 'cli', 'crabkit.cjs')
      run(process.execPath, [cli, 'init', outputRoot], smokeRoot, env)
      for (const file of ['native/crabkit-native.exe', 'native/crabkit-stylec.exe', 'native/components.tbl']) {
        if (!fs.lstatSync(path.join(outputRoot, file), { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`packed blank starter is missing required file: ${file}`)
        }
      }
      if (fs.existsSync(path.join(outputRoot, 'INCOMPLETE.txt'))) throw new Error('packed npm starter retained INCOMPLETE.txt')
      const desktopRoot = path.join(smokeRoot, 'created-desktop-shell')
      run(process.execPath, [cli, 'init', desktopRoot, '--template', 'desktop-shell'], smokeRoot, env)
      for (const file of ['crabkit.config.cjs', 'src/App.vue']) {
        if (!fs.lstatSync(path.join(desktopRoot, file), { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`packed desktop-shell starter is missing required file: ${file}`)
        }
      }
    } finally {
      fs.rmSync(smokeRoot, { recursive: true, force: true })
    }
    const bytes = fs.readFileSync(tarballPath)
    if (sri512(bytes) !== item.integrity) throw new Error('npm pack SRI does not match tarball bytes')
    const receipt = { schemaVersion: 1, name: manifest.name, version: manifest.version,
      filename: item.filename, integrity: item.integrity, sha256: sha256(bytes), files }
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'w' })
    return { tarballPath, receiptPath, integrity: item.integrity, sha256: receipt.sha256, files }
  } catch (error) {
    fs.rmSync(tarballPath, { force: true })
    fs.rmSync(receiptPath, { force: true })
    throw error
  }
}

module.exports = { allowedPackageEntry, verifySdkPackage }
if (require.main === module) {
  try {
    const result = verifySdkPackage()
    console.log(`sdk: PACKAGE ${result.tarballPath}`)
    console.log(`sdk: RECEIPT ${result.receiptPath}`)
  } catch (error) {
    console.error(`sdk: FAIL ${error.message}`)
    process.exitCode = 1
  }
}
