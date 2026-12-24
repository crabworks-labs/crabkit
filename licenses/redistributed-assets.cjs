'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const indexName = 'asset-license-sources.json'
const hex = /^[a-f0-9]{64}$/
const safe = name => typeof name === 'string' && /^[A-Za-z0-9._/-]{1,240}$/.test(name)
  && name.split('/').every(part => part && part !== '.' && part !== '..')
const assertPath = name => {
  if (!safe(name)) throw new Error(`Invalid redistribution asset path: ${name}`)
  return name
}
const digest = value => createHash('sha256').update(value).digest('hex')
function observed(directory, row, material = false) {
  const name = assertPath(row.path)
  if (!hex.test(row.sha256) || !Number.isSafeInteger(row.size) || row.size < 1) throw new Error(`Invalid redistribution asset identity: ${name}`)
  const file = path.join(directory, name)
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== row.size || material && stat.size > 1024 * 1024) {
      throw new Error(`expected a plain ${row.size}-byte file; found ${stat.size} bytes`)
    }
    const fd = fs.openSync(file, 'r')
    try {
      const hash = createHash('sha256')
      const data = Buffer.allocUnsafe(material ? stat.size : Math.min(stat.size, 1024 * 1024))
      let total = 0, n
      while (total < stat.size && (n = fs.readSync(fd, data, material ? total : 0,
        Math.min(stat.size - total, material ? stat.size - total : data.length), null))) {
        hash.update(material ? data.subarray(total, total + n) : data.subarray(0, n))
        total += n
      }
      if (total !== stat.size || fs.fstatSync(fd).size !== stat.size || hash.digest('hex') !== row.sha256) throw new Error('size/SHA-256 mismatch')
      return material ? data : undefined
    } finally { fs.closeSync(fd) }
  } catch (error) { throw new Error(`Redistribution asset ${name}: ${error.message}`) }
}
// Which directories hold third-party bytes is a property of the application, not of the SDK: the
// index declares the subtrees it ships them under and how a file inside one is recognised. Only the
// font case is universal enough to be a default, and a declared scope of the same directory replaces
// that default rather than adding to it.
const defaultScopes = Object.freeze([
  Object.freeze({ directory: 'fonts', extensions: Object.freeze(['.ttf', '.otf', '.ttc', '.woff', '.woff2']), pathContains: Object.freeze([]) }),
])
const SCOPE_FIELDS = Object.freeze(['directory', 'extensions', 'pathContains'])
const extensionPattern = /^\.[A-Za-z0-9_][A-Za-z0-9._-]{0,31}$/
const fragmentPattern = /^[A-Za-z0-9._\-/]{1,160}$/

function coverageScopes(value) {
  if (value === undefined) return defaultScopes
  if (!Array.isArray(value) || value.length > 16) throw new Error('Invalid redistribution coverage scopes')
  const scopes = new Map(defaultScopes.map(scope => [scope.directory, scope]))
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid redistribution coverage scope')
    for (const key of Object.keys(row)) if (!SCOPE_FIELDS.includes(key)) throw new Error(`Invalid redistribution coverage scope field: ${key}`)
    if (typeof row.directory !== 'string' || /[\\/]$/.test(row.directory)) {
      throw new Error(`Invalid redistribution coverage scope directory: ${row.directory}`)
    }
    const directory = assertPath(row.directory)
    const extensions = row.extensions === undefined ? [] : row.extensions
    const pathContains = row.pathContains === undefined ? [] : row.pathContains
    if (!Array.isArray(extensions) || !Array.isArray(pathContains) || extensions.length > 16 || pathContains.length > 16) {
      throw new Error(`Invalid redistribution coverage scope selectors: ${directory}`)
    }
    for (const extension of extensions) if (typeof extension !== 'string' || !extensionPattern.test(extension)) {
      throw new Error(`Invalid redistribution coverage scope extension: ${directory} ${extension}`)
    }
    for (const fragment of pathContains) if (typeof fragment !== 'string' || !fragmentPattern.test(fragment)) {
      throw new Error(`Invalid redistribution coverage scope fragment: ${directory} ${fragment}`)
    }
    scopes.set(directory, Object.freeze({ directory,
      extensions: Object.freeze(extensions.map(extension => extension.toLowerCase())),
      pathContains: Object.freeze(pathContains.map(fragment => fragment.toLowerCase())) }))
  }
  return Object.freeze([...scopes.values()])
}

// A scope with no selector at all covers every file under its directory, so declaring a directory
// is already an assertion that everything inside it is a redistribution asset.
function inScope(scope, name) {
  const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase()
  const lower = name.toLowerCase()
  if (!scope.extensions.length && !scope.pathContains.length) return true
  return scope.extensions.some(extension => base.endsWith(extension))
    || scope.pathContains.some(fragment => lower.includes(fragment))
}

const underScope = (scopes, name) => scopes.some(scope => name.startsWith(`${scope.directory}/`))

function parse(bytes) {
  const index = JSON.parse(bytes.toString('utf8'))
  if (index?.schemaVersion !== 1 || !Array.isArray(index.groups) || !index.groups.length || index.groups.length > 32) {
    throw new Error('Invalid redistribution asset license index')
  }
  const scopes = coverageScopes(index.coverageScopes)
  const seen = new Set(), inputs = new Set()
  for (const group of index.groups) {
    if (!/^[a-z0-9-]+$/.test(group.id) || seen.has(group.id) || !group.license || !group.evidence
        || !Array.isArray(group.files) || !group.files.length || !Array.isArray(group.materials) || !group.materials.length) {
      throw new Error('Invalid redistribution asset license group')
    }
    seen.add(group.id)
    for (const row of group.files) {
      if (!underScope(scopes, assertPath(row.path)) || inputs.has(row.path)) throw new Error(`Invalid or duplicate redistribution asset: ${row.path}`)
      inputs.add(row.path)
    }
    for (const row of group.materials) {
      assertPath(row.path)
      if (!['shipped', 'original'].includes(row.origin) || !/^https:\/\//.test(row.source) || !hex.test(row.sha256)) {
        throw new Error(`Invalid redistribution license material: ${row.path}`)
      }
    }
  }
  return Object.freeze({ groups: index.groups, scopes })
}
const materialName = row => `asset-texts/${row.sha256}.txt`
function checkCoverage(source, groups, scopes) {
  const covered = new Set(groups.flatMap(group => [...group.files, ...group.materials.filter(row => row.origin === 'shipped')]).map(row => row.path))
  for (const scope of scopes) {
    if (!fs.existsSync(path.join(source, scope.directory))) continue
    const pending = [scope.directory]
    while (pending.length) {
      const relative = pending.pop()
      for (const entry of fs.readdirSync(path.join(source, relative), { withFileTypes: true })) {
        const name = `${relative}/${entry.name}`
        if (entry.isDirectory()) pending.push(name)
        else if (inScope(scope, name) && (!entry.isFile() || !covered.has(name))) throw new Error(`Unregistered redistribution asset: ${name}`)
      }
    }
  }
}
function captureAssets(source, indexFile, contents) {
  const stat = fs.lstatSync(indexFile)
  if (!stat.isFile() || !stat.size || stat.size > 1024 * 1024) throw new Error('Required bounded redistribution asset license index')
  const bytes = fs.readFileSync(indexFile)
  const { groups, scopes } = parse(bytes)
  checkCoverage(source, groups, scopes)
  contents.set(indexName, bytes)
  for (const group of groups) {
    for (const row of group.files) observed(source, row)
    for (const row of group.materials) {
      const value = observed(row.origin === 'shipped' ? source : path.dirname(indexFile), row, true)
      contents.set(materialName(row), value)
    }
  }
  return { path: indexName, sha256: digest(bytes), groups: groups.map(group => group.id) }
}
function verifyAssets(reference, contents, source) {
  const bytes = contents.get(indexName)
  if (!bytes || reference?.path !== indexName || digest(bytes) !== reference.sha256) throw new Error('Redistribution asset license index mismatch')
  const { groups, scopes } = parse(bytes)
  if (JSON.stringify(groups.map(group => group.id)) !== JSON.stringify(reference.groups)) throw new Error('Redistribution asset license group set mismatch')
  if (source) checkCoverage(source, groups, scopes)
  for (const group of groups) {
    if (source) for (const row of group.files) observed(source, row)
    for (const row of group.materials) {
      const value = contents.get(materialName(row))
      if (!value || value.length !== row.size || digest(value) !== row.sha256) throw new Error(`Redistribution license text mismatch: ${row.path}`)
      if (source && row.origin === 'shipped') observed(source, row)
    }
  }
  return groups
}
module.exports = { captureAssets, verifyAssets }
