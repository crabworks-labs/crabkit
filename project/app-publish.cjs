'use strict'
// Release publication for applications built with the SDK: copy the portable archive and the Setup
// into the release directory, prove the copy byte for byte, then publish the checksum list that
// verifies the delivered files.
//
// The delivered bytes -- not the build intermediates -- are what gets hashed, because a checksum
// list is only worth something when it describes the exact files a user downloads.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const SHA256SUMS_NAME = 'SHA256SUMS.txt'
// A Setup is several hundred MB and the release step already holds three copies on disk, so the
// digest is streamed through one reusable buffer instead of reading a file into memory.
const HASH_CHUNK_BYTES = 1 << 20

const codedError = (message, code) => { const error = new Error(message); error.code = code; return error }

function absolutePath(value, label) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path, got ${JSON.stringify(value ?? null)}`)
  }
  return path.resolve(value)
}

// Directories may be junctioned by whatever prepared the release directory, so they are followed.
// lstat() never reports a link as a file, so one check covers both "exists" and "is plain": a link
// would otherwise be hashed as its own target without travelling with it.
function isPlainFile(file) {
  return Boolean(fs.lstatSync(file, { throwIfNoEntry: false })?.isFile())
}

// A zero-length archive or Setup is what an interrupted build leaves behind, and publishing it
// would hand out a download that installs nothing.
function existingSource(value, label) {
  const file = absolutePath(value, label)
  if (!isPlainFile(file)) throw new Error(`${label} is missing or not a plain file: ${file}`)
  const { size } = fs.statSync(file)
  if (!size) throw new Error(`${label} is empty, so the build that should have produced it never finished: ${file}`)
  return { label, file, size }
}

function sha256Of(file) {
  const source = absolutePath(file, 'file')
  const descriptor = fs.openSync(source, 'r')
  try {
    const hash = crypto.createHash('sha256')
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    let read = fs.readSync(descriptor, chunk, 0, chunk.length, null)
    while (read > 0) {
      hash.update(chunk.subarray(0, read))
      read = fs.readSync(descriptor, chunk, 0, chunk.length, null)
    }
    return hash.digest('hex')
  } finally {
    fs.closeSync(descriptor)
  }
}

const byName = (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)

// `sha256sum -c` reads one "<hex>  <name>" record per line and does not care about order, but a
// sorted list keeps the file stable across builds that deliver the same set of names. The two
// spaces separate the digest from the name for that tool, so they are not a formatting choice.
function renderSums(entries) {
  return `${entries.slice().sort(byName).map(entry => `${entry.sha256}  ${entry.name}`).join('\n')}\n`
}

// Both writers stage next to their destination and rename, so a reader never observes a checksum
// list that describes half a file set; the staged name carries the pid because two builds may run
// against one release directory.
function writeFileAtomic(file, content) {
  const partial = `${file}.partial-${process.pid}`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fs.writeFileSync(partial, content, 'utf8')
    fs.renameSync(partial, file)
  } finally {
    fs.rmSync(partial, { force: true })
  }
}

function writeSums(files, file) {
  if (!Array.isArray(files) || !files.length) {
    throw new Error(`writeSums needs a non-empty array of file paths, got ${JSON.stringify(files ?? null)}`)
  }
  const sumsPath = absolutePath(file, 'sumsPath')
  const names = new Set()
  const entries = files.map((value, index) => {
    const source = existingSource(value, `files[${index}]`)
    const name = path.basename(source.file)
    // A checksum record identifies a file by name alone, so two sources with one name would make
    // the list ambiguous; the release step has to deliver them under distinct names instead.
    if (names.has(name)) throw new Error(`writeSums received two files named ${name}: ${source.file}`)
    names.add(name)
    return { name, bytes: source.size, sha256: sha256Of(source.file) }
  })
  writeFileAtomic(sumsPath, renderSums(entries))
  return entries.sort(byName)
}

function mismatch(name, origin, delivered) {
  return codedError(`Delivered copy of ${name} does not match its source: source ${origin.size} bytes `
    + `sha256 ${origin.sha256}, delivered ${delivered.size} bytes sha256 ${delivered.sha256}`,
  'PUBLISH_MISMATCH')
}

// The source is digested before the copy and the copy after it: a truncated copy changes the size,
// while a copy that raced a rebuilding source changes only the digest. Both leave the download
// unverifiable, so both are fatal and neither may leave a file that looks published.
async function deliver(source, directory, log) {
  const name = path.basename(source.file)
  const target = path.join(directory, name)
  const partial = `${target}.partial-${process.pid}`
  const origin = { size: source.size, sha256: sha256Of(source.file) }
  fs.rmSync(partial, { force: true })
  try {
    await fs.promises.copyFile(source.file, partial)
    fs.renameSync(partial, target)
  } finally {
    fs.rmSync(partial, { force: true })
  }
  const delivered = { size: fs.statSync(target).size, sha256: sha256Of(target) }
  if (delivered.size !== origin.size || delivered.sha256 !== origin.sha256) {
    fs.rmSync(target, { force: true })
    throw mismatch(name, origin, delivered)
  }
  log(`delivered: ${name} ${delivered.size} bytes sha256 ${delivered.sha256}`)
  return { name, ...delivered }
}

function prepareDirectory(directory) {
  const info = fs.statSync(directory, { throwIfNoEntry: false })
  if (info && !info.isDirectory()) throw new Error(`app.paths.deliverables must be a directory: ${directory}`)
  fs.mkdirSync(directory, { recursive: true })
}

// The checksum list is the publication: it is written last, and a list from an earlier release is
// removed before the new files appear, because those names now hold new bytes. `installer.compile =
// false` is the declared way to ship a portable archive without a Setup.
async function publishRelease(app, io = {}) {
  const { log = console.log } = io
  if (typeof log !== 'function') throw new Error('io.log must be a function receiving one line of evidence')
  const paths = app?.paths
  if (!paths || typeof paths !== 'object') {
    throw new Error('publishRelease needs the loaded application config: app.paths is missing')
  }
  const installer = app?.installer
  const skipInstaller = installer?.compile === false
  if (!skipInstaller && !installer) {
    throw new Error('crabkit.config.cjs declares no installer section, so app.paths.installerFile cannot exist: '
      + 'declare an installer section, or set installer.compile = false to publish the portable archive only')
  }
  const directory = absolutePath(paths.deliverables, 'app.paths.deliverables')
  const sources = [existingSource(paths.archive, 'app.paths.archive')]
  if (!skipInstaller) sources.push(existingSource(paths.installerFile, 'app.paths.installerFile'))
  const names = new Set([SHA256SUMS_NAME])
  for (const source of sources) {
    const name = path.basename(source.file)
    if (names.has(name)) {
      throw new Error(`Two release inputs are named ${name}: the checksum list identifies files by name, `
        + `so ${source.label} collides with another delivered file`)
    }
    names.add(name)
  }
  prepareDirectory(directory)
  const sums = path.join(directory, SHA256SUMS_NAME)
  fs.rmSync(sums, { force: true })
  log(`release: ${directory} (${sources.map(source => path.basename(source.file)).join(', ')})`)
  const delivered = []
  for (const source of sources) delivered.push(await deliver(source, directory, log))
  writeFileAtomic(sums, renderSums(delivered))
  log(`sums: ${sums} (${delivered.length} entries)`)
  return { deliverables: directory, files: delivered.map(entry => entry.name), sums }
}

module.exports = { SHA256SUMS_NAME, sha256Of, writeSums, publishRelease }
