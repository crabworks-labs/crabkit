'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadApplicationFixture, write } = require('../helpers/app-pipeline.cjs')
const {
  styleOutputs, styleCommand, checkStyleTables, buildApplicationBinaries, runApplicationRustTests,
} = require('../../project/app-build.cjs')

function runnerReturning(...results) {
  const calls = []
  return {
    calls,
    run: async (name, file, args, options) => {
      calls.push({ name, file, args, options })
      return results[calls.length - 1]
    },
  }
}

test('styleOutputs sanitizes labels and styleCommand expands {outDir}/{jsonOut}', t => {
  const { app, root, target } = loadApplicationFixture(t, {
    rust: {
      binaries: ['fixture-app'],
      styleTables: [
        { label: 'Author Styles v2', checkedIn: 'ui/author.tbl', tool: 'stylec', args: ['--compile-ui', 'ui/src', '--out', '{outDir}', '--json', '{jsonOut}'] },
        { label: 'report', checkedIn: 'ui/report.json', tool: 'node', command: 'tools/report.cjs', args: ['--out', '{outDir}'], output: 'json' },
        { label: 'extra', checkedIn: 'ui/extra.tbl', tool: 'check', command: 'fixture-check.exe', args: ['--out', '{outDir}'] },
      ],
    },
  })
  const directory = path.join(target, 'tmp', 'style-tables')
  const [author, report, extra] = app.rust.styleTables

  const authorOutputs = styleOutputs(app, author, directory)
  assert.deepEqual(authorOutputs, {
    primary: path.join(directory, 'Author-Styles-v2.tbl'), json: `${path.join(directory, 'Author-Styles-v2')}.json`,
  })
  assert.deepEqual(styleCommand(app, author, authorOutputs), {
    file: path.join(app.sdk.native, 'crabkit-stylec.exe'),
    args: ['--compile-ui', 'ui/src', '--out', authorOutputs.primary, '--json', authorOutputs.json],
  })

  const reportOutputs = styleOutputs(app, report, directory)
  assert.equal(reportOutputs.primary, path.join(directory, 'report.json'))
  assert.equal(reportOutputs.json, reportOutputs.primary)
  assert.deepEqual(styleCommand(app, report, reportOutputs), {
    file: process.execPath,
    args: [path.join(root, 'tools', 'report.cjs'), '--out', reportOutputs.primary],
  })

  const extraOutputs = styleOutputs(app, extra, directory)
  assert.deepEqual(styleCommand(app, extra, extraOutputs), {
    file: path.join(target, 'release', 'fixture-check.exe'), args: ['--out', extraOutputs.primary],
  })

  assert.throws(() => styleCommand(app, { ...report, command: undefined }, reportOutputs),
    /rust\.styleTables "report" uses tool node without a command script/)
  assert.throws(() => styleCommand(app, { ...extra, command: 'tools/fixture-check.exe' }, extraOutputs),
    /rust\.styleTables "extra" needs a bare binary name \(for example app-check\.exe\) for tool check/)
  assert.throws(() => styleCommand(app, { ...extra, command: undefined }, extraOutputs),
    /rust\.styleTables "extra" needs a bare binary name/)
})

test('checkStyleTables is a no-op when the application declares no style table', async t => {
  const { app, target } = loadApplicationFixture(t, { rust: { binaries: ['fixture-app'] } })
  const runner = runnerReturning()
  assert.deepEqual(await checkStyleTables(app, { runner }), [])
  assert.equal(runner.calls.length, 0)
  assert.equal(fs.existsSync(path.join(target, 'tmp', 'style-tables')), false)
})

test('checkStyleTables runs the declared generator, compares bytes and reports the match', async t => {
  const { app, root } = loadApplicationFixture(t, {
    rust: {
      binaries: ['fixture-app'],
      styleTables: [{ label: 'author', checkedIn: 'ui/author.tbl', tool: 'stylec', args: ['--out', '{outDir}', '--json', '{jsonOut}'] }],
    },
  })
  write(path.join(app.sdk.native, 'crabkit-stylec.exe'), 'MIT fixture')
  write(path.join(root, 'ui', 'author.tbl'), 'author-table-bytes')
  const logs = []
  const runner = {
    calls: [],
    async run(name, file, args) {
      this.calls.push({ name, file, args })
      fs.writeFileSync(args[1], 'author-table-bytes')
      fs.writeFileSync(args[3], '{"sheets":1}')
    },
  }
  const results = await checkStyleTables(app, { runner, log: line => logs.push(line) })
  assert.equal(runner.calls.length, 1)
  assert.equal(runner.calls[0].name, 'style-tables author')
  assert.equal(runner.calls[0].file, path.join(app.sdk.native, 'crabkit-stylec.exe'))
  assert.equal(runner.calls[0].args[0], '--out')
  assert.deepEqual(results, [{ label: 'author', checkedIn: path.join(root, 'ui', 'author.tbl'), bytes: 18 }])
  assert.deepEqual(logs, ['style-tables: author matches ui/author.tbl'])
})

test('checkStyleTables fails on a stale table, a missing output, a missing tool and a failed generator', async t => {
  const config = {
    rust: {
      binaries: ['fixture-app'],
      styleTables: [{ label: 'author', checkedIn: 'ui/author.tbl', tool: 'stylec', args: ['--out', '{outDir}'] }],
    },
  }
  // stale table
  {
    const { app, root } = loadApplicationFixture(t, config)
    write(path.join(app.sdk.native, 'crabkit-stylec.exe'), 'MIT fixture')
    write(path.join(root, 'ui', 'author.tbl'), 'checked-in-bytes')
    const runner = { async run(name, file, args) { fs.writeFileSync(args[1], 'fresh-but-different') } }
    await assert.rejects(checkStyleTables(app, { runner }),
      /Style table "author" differs from the checked-in copy: .*Regenerate it with crabkit-stylec\.exe --out /)
  }
  // generator exits zero without writing its output
  {
    const { app, root } = loadApplicationFixture(t, config)
    write(path.join(app.sdk.native, 'crabkit-stylec.exe'), 'MIT fixture')
    write(path.join(root, 'ui', 'author.tbl'), 'checked-in-bytes')
    await assert.rejects(checkStyleTables(app, { runner: { async run() {} } }),
      /Style table "author" produced no output: /)
  }
  // generator is not built
  {
    const { app } = loadApplicationFixture(t, config)
    await assert.rejects(checkStyleTables(app, { runner: { async run() {} } }),
      /Style table tool is missing for "author": .*crabkit-stylec\.exe/)
  }
  // generator fails: the runner error is not swallowed
  {
    const { app, root } = loadApplicationFixture(t, config)
    write(path.join(app.sdk.native, 'crabkit-stylec.exe'), 'MIT fixture')
    write(path.join(root, 'ui', 'author.tbl'), 'checked-in-bytes')
    await assert.rejects(checkStyleTables(app, { runner: { async run() { throw new Error('generator exit 2') } } }),
      /generator exit 2/)
  }
})

test('buildApplicationBinaries builds the shipped binaries and tools in one Cargo call', async t => {
  const { app, target } = loadApplicationFixture(t, {
    rust: { binaries: ['fixture-app'], tools: ['fixture-tool', 'fixture-extra'] },
  })
  const deliverables = app.paths.deliverables
  const built = [path.join(deliverables, 'fixture-app.exe'), path.join(deliverables, 'fixture-tool.exe'), path.join(deliverables, 'fixture-extra.exe')]
  for (const file of built) write(file, 'MZ fixture')
  const runner = runnerReturning()
  const result = await buildApplicationBinaries(app, runner)
  assert.equal(runner.calls[0].name, '2 Rust release binaries (3)')
  assert.equal(runner.calls[0].file, 'cargo')
  assert.deepEqual(runner.calls[0].args,
    ['build', '--offline', '--locked', '--release', '-p', 'fixture-app', '-p', 'fixture-tool', '-p', 'fixture-extra'])
  assert.deepEqual(result, { binaries: [built[0]], tools: [built[1], built[2]] })
  assert.equal(runner.calls[0].args.includes('--target-dir'), false)
  assert.ok(target)
})

test('buildApplicationBinaries is fail-closed for empty declarations and missing outputs', async t => {
  {
    const { app } = loadApplicationFixture(t, { rust: { binaries: [] } })
    await assert.rejects(buildApplicationBinaries(app, runnerReturning()), /rust\.binaries is empty/)
  }
  {
    const { app } = loadApplicationFixture(t, { rust: { binaries: ['fixture-app'] } })
    await assert.rejects(buildApplicationBinaries(app, runnerReturning()), /Cargo reported success but binary is missing: /)
  }
  {
    const { app } = loadApplicationFixture(t, { rust: { binaries: ['fixture-app'], tools: ['fixture-tool'] } })
    write(path.join(app.paths.deliverables, 'fixture-app.exe'), 'MZ fixture')
    await assert.rejects(buildApplicationBinaries(app, runnerReturning()), /Cargo reported success but tool is missing: /)
  }
})

test('runApplicationRustTests sums libtest summaries across test binaries', async t => {
  const { app } = loadApplicationFixture(t, { rust: { binaries: ['fixture-app'], tests: ['fixture-app'] } })
  const runner = {
    calls: [],
    async run(name, file, args, options) {
      this.calls.push({ name, file, args, options })
      options.onStdoutLine('running 12 tests')
      options.onStdoutLine('test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s')
      options.onStdoutLine('test result: ok. 5 passed; 0 failed; 2 ignored; 0 measured; 0 filtered out; finished in 0.02s')
      options.onStdoutLine('not a summary line')
    },
  }
  const result = await runApplicationRustTests(app, runner, { threads: 4 })
  assert.deepEqual(result, { crates: ['fixture-app'], binaries: 2, passed: 17, failed: 0, ignored: 2 })
  assert.equal(runner.calls[0].name, '5 Rust tests')
  assert.deepEqual(runner.calls[0].args, ['test', '--offline', '--locked', '--release', '-p', 'fixture-app', '--all-targets', '--', '--test-threads=4'])
})

test('runApplicationRustTests refuses runs without evidence and fails on failed summaries', async t => {
  {
    const { app } = loadApplicationFixture(t, { rust: { binaries: ['fixture-app'], tests: [] } })
    assert.deepEqual(await runApplicationRustTests(app, runnerReturning(), { threads: 2 }),
      { crates: [], binaries: 0, passed: 0, failed: 0, ignored: 0 })
  }
  {
    const { app } = loadApplicationFixture(t, { rust: { binaries: ['fixture-app'] } })
    await assert.rejects(runApplicationRustTests(app, runnerReturning(), { threads: 2 }),
      /Cargo printed no libtest summary line; the Rust test stage is not evidence/)
  }
  {
    const { app } = loadApplicationFixture(t, { rust: { binaries: ['fixture-app'] } })
    const runner = {
      async run(name, file, args, options) {
        options.onStdoutLine('test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s')
      },
    }
    await assert.rejects(runApplicationRustTests(app, runner, { threads: 2 }), /Rust tests reported 2 failure\(s\)/)
  }
})
