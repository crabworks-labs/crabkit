'use strict'
// Application build stages: the author front end, the declared style tables, the product binaries
// and the two test families. Everything product-specific arrives through the application config;
// this module only knows how to drive Cargo, the verified SDK kit and the author bundler.
const fs = require('node:fs')
const path = require('node:path')
const { NativeProject } = require('./scaffold-project.cjs')
const { OUTPUT_TOKEN } = require('./app-config.cjs')

const STYLE_TOOL = 'style-tables'

// {outDir} is the table a tool must produce; {jsonOut} is the optional side report that tools such
// as `crabkit-stylec --compile-ui` also emit. One token set keeps every declared table uniform.
function styleOutputs(app, table, directory) {
  const name = table.label.replace(/[^A-Za-z0-9._-]+/g, '-')
  const primary = path.join(directory, `${name}.${table.output === 'json' ? 'json' : 'tbl'}`)
  return { primary, json: path.join(path.dirname(primary), `${name}.json`) }
}

function styleCommand(app, table, outputs) {
  const expand = value => value === OUTPUT_TOKEN ? outputs.primary : value === '{jsonOut}' ? outputs.json : value
  const args = table.args.map(expand)
  if (table.tool === 'stylec') return { file: path.join(app.sdk.native, 'crabkit-stylec.exe'), args }
  if (table.tool === 'node') {
    if (!table.command) throw new Error(`rust.styleTables "${table.label}" uses tool node without a command script`)
    return { file: process.execPath, args: [path.join(app.root, table.command), ...args] }
  }
  if (!table.command || /[\\/]/.test(table.command)) {
    throw new Error(`rust.styleTables "${table.label}" needs a bare binary name (for example app-check.exe) for tool check`)
  }
  return { file: path.join(app.paths.target, 'release', table.command), args }
}

// A generated table is only trustworthy when it is byte-identical to the checked-in copy the Rust
// crates compile against, so a stale table is a release blocker rather than a warning.
async function checkStyleTables(app, { runner, log = console.log }) {
  const tables = app.rust.styleTables
  if (!tables.length) return []
  const directory = path.join(app.paths.target, 'tmp', STYLE_TOOL)
  fs.rmSync(directory, { recursive: true, force: true })
  fs.mkdirSync(directory, { recursive: true })
  const results = []
  for (const table of tables) {
    const outputs = styleOutputs(app, table, directory)
    const command = styleCommand(app, table, outputs)
    if (!fs.existsSync(command.file)) {
      throw new Error(`Style table tool is missing for "${table.label}": ${command.file}. Build the SDK kit and the product binaries first.`)
    }
    // 生成器非零退出即失败：比对只在真正产出了表之后才有意义（runner 无“允许失败”语义）。
    await runner.run(`${STYLE_TOOL} ${table.label}`, command.file, command.args)
    if (!fs.existsSync(outputs.primary)) throw new Error(`Style table "${table.label}" produced no output: ${outputs.primary}`)
    const expected = fs.readFileSync(table.checkedIn)
    const actual = fs.readFileSync(outputs.primary)
    if (!actual.equals(expected)) {
      throw new Error(`Style table "${table.label}" differs from the checked-in copy: ${table.checkedIn}. Regenerate it with ${path.basename(command.file)} ${command.args.join(' ')} and commit the result.`)
    }
    log(`${STYLE_TOOL}: ${table.label} matches ${path.relative(app.root, table.checkedIn).split(path.sep).join('/')}`)
    results.push({ label: table.label, checkedIn: table.checkedIn, bytes: actual.length })
  }
  return results
}

// The author bundle is compiled in process (esbuild + the SDK style compiler), so the runner is
// only asked for its deadline and memory guard before the work starts.
async function buildApplicationFrontend(app, { runner, dev = false, log = console.log } = {}) {
  runner?.check?.('author front end')
  const project = new NativeProject(app.root, { nodeModules: app.build.nodeModules, nativeDir: app.sdk.native })
  const output = await project.build(dev)
  const buildId = fs.readFileSync(path.join(output, 'build-id.txt'), 'utf8').trim()
  log(`front end: generation=${buildId} at ${path.relative(app.root, output).split(path.sep).join('/')}`)
  return { output, buildId }
}

function packageFlags(crates) {
  return crates.flatMap(name => ['-p', name])
}

// One Cargo invocation builds the shipped binary and the gate tools together: they share the
// dependency graph, and a second invocation would pay for it again inside the release deadline.
async function buildApplicationBinaries(app, runner) {
  if (!app.rust.binaries.length) throw new Error('crabkit.config.cjs rust.binaries is empty; an application release needs at least one shipped binary')
  const crates = [...app.rust.binaries, ...app.rust.tools]
  await runner.run(`2 Rust release binaries (${crates.length})`, 'cargo',
    ['build', '--offline', '--locked', '--release', ...packageFlags(crates)])
  const produced = Object.fromEntries(['binaries', 'tools'].map(kind => [kind, app.rust[kind].map(name => {
    const file = path.join(app.paths.deliverables, `${name}.exe`)
    if (!fs.existsSync(file)) throw new Error(`Cargo reported success but ${kind === 'tools' ? 'tool' : 'binary'} is missing: ${file}`)
    return file
  })]))
  return produced
}

// libtest prints one summary per binary; a run that printed none is not evidence that tests exist.
async function runApplicationRustTests(app, runner, { threads }) {
  const crates = app.rust.tests
  if (!crates.length) return { crates: [], binaries: 0, passed: 0, failed: 0, ignored: 0 }
  const totals = { binaries: 0, passed: 0, failed: 0, ignored: 0 }
  await runner.run('5 Rust tests', 'cargo',
    ['test', '--offline', '--locked', '--release', ...packageFlags(crates), '--all-targets', '--', `--test-threads=${threads}`], {
      onStdoutLine(line) {
        const summary = /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;/.exec(line)
        if (!summary) return
        totals.binaries += 1
        totals.passed += Number(summary[1])
        totals.failed += Number(summary[2])
        totals.ignored += Number(summary[3])
      },
    })
  if (totals.binaries === 0) throw new Error('Cargo printed no libtest summary line; the Rust test stage is not evidence')
  if (totals.failed !== 0) throw new Error(`Rust tests reported ${totals.failed} failure(s)`)
  return { crates, ...totals }
}

// Node tests keep the SDK's file-level receipt runner so a passing file is only accepted when the
// runner itself reported it; the application declares which directories hold its tests.
async function runApplicationNodeTests(app, { env = process.env, journal = null } = {}) {
  const { discoverTests, runTests } = require('../testing/test-runner.cjs')
  const roots = app.nodeTests.roots.map(directory => path.relative(app.root, directory).split(path.sep).join('/'))
  const files = discoverTests(app.root, roots, ['cjs', 'mjs', 'js'])
  const target = app.paths.target
  const receipt = journal || path.join(target, 'verify', 'app-node-test-files.jsonl')
  fs.mkdirSync(path.dirname(receipt), { recursive: true })
  const code = await runTests({ root: app.root, target, files, journal: receipt, sourceEnv: env, checkReceipts: true })
  if (code !== 0) {
    const error = new Error(`Application Node tests failed (exit=${code})`)
    error.code = code === 124 ? 'RUN_DEADLINE' : code === 125 ? 'MEMORY_BUDGET' : 'NODE_TEST_FAILED'
    throw error
  }
  return { files: files.length, journal: receipt }
}

module.exports = {
  buildApplicationFrontend, checkStyleTables, buildApplicationBinaries,
  runApplicationRustTests, runApplicationNodeTests, styleCommand, styleOutputs,
}
