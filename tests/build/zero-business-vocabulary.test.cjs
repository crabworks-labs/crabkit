'use strict'
// The SDK is a product-agnostic host: nothing it ships may name the business application that
// consumes it. This guard reads every authored text file in the repository (source, scripts,
// tests, docs, configs) and fails on the first line that carries a business-only identifier.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '../..')
const GUARD_FILE = path.resolve(__filename)

// Only the guard itself spells these out; every other file must stay free of them. The list is the
// vocabulary the application repository uses for its own packages, former stylesheet and tools.
const BUSINESS_TERMS = Object.freeze([
  'crabpad', 'crabpad-app', 'crabpad-check', 'crabpad-editor', 'crabpad-text', 'crabpad-workspace',
  'crabpad-store', 'crabpad-plugins', 'crabpad-meeting', 'crabpad-host', 'crabpad-tools',
  'native-styles', 'CrabPad-VLine', 'model_parts.py', 'check-coverage-tools.py',
])

// Generated or vendored trees are not authored by this repository. Everything else, including the
// lock files and CI configuration, is scanned.
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'target', '.artifacts', '.git', '.superpowers'])

function authoredTextFiles(directory) {
  const files = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) files.push(...authoredTextFiles(file))
    } else if (entry.isFile() && path.resolve(file) !== GUARD_FILE) {
      const bytes = fs.readFileSync(file)
      if (bytes.includes(0)) continue
      files.push({ file, relative: path.relative(ROOT, file).split(path.sep).join('/'), text: bytes.toString('utf8') })
    }
  }
  return files
}

function scan(files) {
  const hits = []
  for (const { relative, text } of files) {
    const lines = text.split(/\r?\n/)
    for (const [index, line] of lines.entries()) {
      for (const term of BUSINESS_TERMS) {
        if (line.toLowerCase().includes(term.toLowerCase())) hits.push({ file: relative, line: index + 1, term })
      }
    }
  }
  return hits
}

test('SDK source, scripts, tests and docs never mention a business-only identifier', () => {
  const files = authoredTextFiles(ROOT)
  assert.ok(files.length > 100, `the guard must inspect the whole repository, saw only ${files.length} files`)
  assert.ok(files.some(file => file.relative === 'AGENTS.md'), 'the guard must include the repository rules')
  assert.ok(files.some(file => file.relative === 'crabkit-build.cjs'), 'the guard must include root scripts')
  assert.ok(files.some(file => file.relative.startsWith('crates/')), 'the guard must include SDK Rust sources')
  assert.ok(files.some(file => file.relative.startsWith('tests/')), 'the guard must include SDK tests')
  const hits = scan(files)
  assert.deepEqual(hits, [], `business vocabulary leaked into the SDK:\n${hits.map(hit => `${hit.file}:${hit.line}: ${hit.term}`).join('\n')}`)
})

test('the guard detects a planted term and ignores lookalike product-agnostic names', () => {
  const planted = [{ relative: 'docs/planted.md', text: 'hello\nbuild with CrAbPaD-check today\n' }]
  assert.deepEqual(scan(planted), [
    { file: 'docs/planted.md', line: 2, term: 'crabpad' },
    { file: 'docs/planted.md', line: 2, term: 'crabpad-check' },
  ])
  const clean = [{ relative: 'docs/clean.md', text: 'crabkit.config.cjs\ncrabkit-native.exe\ncrabkit-stylec.exe\ncrabkit-audio\npadding pad gamepad\n' }]
  assert.deepEqual(scan(clean), [])
})
