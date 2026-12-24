'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadApplicationFixture, write } = require('../helpers/app-pipeline.cjs')
const { runVerifyGates, verifyDirectory, resolveGateCommand, slug } = require('../../project/app-verify.cjs')

function gate(name, command, args = [], env = {}) {
  return { name, command, args, env }
}

test('slug and verifyDirectory produce stable, filesystem-safe names', () => {
  assert.equal(slug('Hello World!! Gate 2'), 'hello-world-gate-2')
  assert.equal(slug('  --  '), 'gate')
  assert.equal(slug('Rust workspace tests'), 'rust-workspace-tests')
  const app = { paths: { target: path.resolve('fixture-target') } }
  assert.equal(verifyDirectory(app), path.join(app.paths.target, 'verify'))
})

test('resolveGateCommand expands tokens and classifies node, project, release and PATH commands', t => {
  const { app, root, target } = loadApplicationFixture(t, { verifyGates: [] })
  write(path.join(root, 'tests', 'gate.cjs'), 'fixture\n')
  write(path.join(root, 'tools', 'fixture-gate.exe'), 'MZ fixture')
  const extra = { stamp: '2026-12-23T00-00-00-000Z' }
  assert.deepEqual(resolveGateCommand(app, gate('node gate', 'node',
    ['tests/gate.cjs', '--app', '{app}', '--out', '{verify}', '--stamp', '{stamp}'], {}), extra), {
    file: process.execPath,
    args: [path.join(root, 'tests', 'gate.cjs'), '--app', app.root, '--out', path.join(target, 'verify'), '--stamp', extra.stamp],
  })
  assert.deepEqual(resolveGateCommand(app, gate('project tool', 'tools/fixture-gate.exe', ['--root', '{target}']), extra),
    { file: path.join(root, 'tools', 'fixture-gate.exe'), args: ['--root', target] })
  assert.deepEqual(resolveGateCommand(app, gate('absolute', path.join(root, 'tools', 'fixture-gate.exe')), extra),
    { file: path.join(root, 'tools', 'fixture-gate.exe'), args: [] })
  assert.deepEqual(resolveGateCommand(app, gate('release binary', 'fixture-check.exe', ['--root', '{app}']), extra),
    { file: path.join(target, 'release', 'fixture-check.exe'), args: ['--root', app.root] })
  assert.deepEqual(resolveGateCommand(app, gate('path tool', 'python', ['-V']), extra), { file: 'python', args: ['-V'] })

  assert.throws(() => resolveGateCommand(app, gate('node gate', 'node'), extra), /runs node without a script argument/)
  assert.throws(() => resolveGateCommand(app, gate('node gate', 'node', ['tests/missing.cjs']), extra),
    /verifyGates "node gate" script is missing: .*missing\.cjs/)
  assert.throws(() => resolveGateCommand(app, gate('project tool', 'tools/missing.exe'), extra),
    /verifyGates "project tool" command is missing: .*missing\.exe/)
})

test('runVerifyGates writes per-gate logs and a PASS verdict when every gate succeeds', async t => {
  const { app, root, target } = loadApplicationFixture(t, {
    verifyGates: [
      { name: 'alpha gate', command: 'node', args: ['tests/gate.cjs'], env: { FIXTURE: '1' } },
      { name: 'beta gate', command: 'node', args: ['tests/gate.cjs'] },
    ],
  })
  write(path.join(root, 'tests', 'gate.cjs'), 'fixture\n')
  const calls = []
  const runner = {
    remainingMs: () => 60000,
    elapsedMs: () => 1234,
    async run(name, file, args, options) {
      calls.push({ name, file, args, options })
      options.onStdoutLine(`ran ${name}`)
    },
  }
  const logs = []
  const result = await runVerifyGates(app, { runner, log: line => logs.push(line), buildId: 'gen-1', deadlineMs: 600000 })
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.directory, path.join(target, 'verify'))
  assert.equal(result.verdictFile, path.join(target, 'verify', 'verdict.txt'))
  assert.equal(calls.length, 2)
  assert.equal(calls[0].name, 'alpha gate')
  assert.equal(calls[0].file, process.execPath)
  assert.deepEqual(calls[0].args, [path.join(root, 'tests', 'gate.cjs')])
  assert.deepEqual(calls[0].options.env, { FIXTURE: '1' })
  assert.equal(calls[1].options.env, undefined)
  assert.equal(typeof calls[0].options.onStdoutLine, 'function')

  const verdict = fs.readFileSync(result.verdictFile, 'utf8')
  assert.match(verdict, /^# CrabKit verify verdict/m)
  assert.ok(verdict.includes(`application: ${app.root}`))
  assert.ok(verdict.includes('build: gen-1'))
  assert.ok(verdict.includes('elapsed_ms: 1234'))
  assert.ok(verdict.includes('deadline_ms: 600000'))
  assert.ok(verdict.includes('01-alpha-gate'))
  assert.ok(verdict.includes('02-beta-gate'))
  assert.ok(verdict.includes('logs/01-alpha-gate.txt'))
  assert.ok(verdict.includes('verdict: PASS  gates=2 passed=2 failed=0 skipped=0'))
  assert.equal(verdict.includes('note:'), false)

  const log = fs.readFileSync(path.join(result.directory, 'logs', '01-alpha-gate.txt'), 'utf8')
  assert.ok(log.includes('# gate: alpha gate'))
  assert.ok(log.includes(`# command: ${process.execPath}`))
  assert.ok(log.includes('# env: FIXTURE=1'))
  assert.ok(log.includes('ran alpha gate'))
  assert.ok(log.includes('# exit: 0'))
  assert.ok(log.includes('# duration_ms: '))
  assert.ok(logs.some(line => line.includes('verify: 2 gate(s) declared')))
  assert.ok(logs.some(line => line.includes('verify: alpha gate PASS')))
  assert.ok(logs.some(line => line.includes('verify: verdict PASS')))
  assert.equal(result.gates.every(entry => entry.status === 'pass' && entry.log.endsWith('.txt')), true)
})

test('runVerifyGates collects failures, keeps running later gates and throws VERIFY_GATES_FAILED', async t => {
  const { app, root } = loadApplicationFixture(t, {
    verifyGates: [
      { name: 'first', command: 'node', args: ['tests/gate.cjs'] },
      { name: 'second', command: 'node', args: ['tests/gate.cjs'] },
      { name: 'third', command: 'node', args: ['tests/gate.cjs'] },
    ],
  })
  write(path.join(root, 'tests', 'gate.cjs'), 'fixture\n')
  const calls = []
  const runner = {
    elapsedMs: () => 99,
    async run(name, file, args, options) {
      calls.push(name)
      if (name === 'second') throw new Error('boom from the second gate')
      options.onStdoutLine(`ok ${name}`)
    },
  }
  let captured
  await assert.rejects(runVerifyGates(app, { runner, log() {}, buildId: 'gen-2' }), error => {
    captured = error
    assert.equal(error.code, 'VERIFY_GATES_FAILED')
    assert.match(error.message, /1 verify gate\(s\) failed: second\. Read .*verdict\.txt/)
    return true
  })
  assert.deepEqual(calls, ['first', 'second', 'third'])
  assert.equal(captured.gates.length, 3)
  assert.deepEqual(captured.gates.map(entry => entry.status), ['pass', 'fail', 'pass'])
  assert.match(captured.gates[1].detail, /boom from the second gate/)
  const verdict = fs.readFileSync(captured.verdictFile, 'utf8')
  assert.ok(verdict.includes('verdict: FAIL  gates=3 passed=2 failed=1 skipped=0'))
  assert.ok(verdict.includes('boom from the second gate'))
  const failedLog = fs.readFileSync(path.join(path.dirname(captured.verdictFile), 'logs', '02-second.txt'), 'utf8')
  assert.ok(failedLog.includes('# error: boom from the second gate'))
  assert.ok(failedLog.includes('# duration_ms: '))
})

test('runVerifyGates skips gates when the deadline is too close and records that they never ran', async t => {
  const { app, root, target } = loadApplicationFixture(t, {
    verifyGates: [
      { name: 'first', command: 'node', args: ['tests/gate.cjs'] },
      { name: 'second', command: 'node', args: ['tests/gate.cjs'] },
    ],
  })
  write(path.join(root, 'tests', 'gate.cjs'), 'fixture\n')
  let calls = 0
  const runner = { remainingMs: () => 1000, elapsedMs: () => 5, async run() { calls += 1 } }
  await assert.rejects(runVerifyGates(app, { runner, log() {} }), /2 verify gate\(s\) never ran; see .*verdict\.txt/)
  assert.equal(calls, 0)
  const verdict = fs.readFileSync(path.join(target, 'verify', 'verdict.txt'), 'utf8')
  assert.ok(verdict.includes('verdict: FAIL  gates=2 passed=0 failed=0 skipped=2'))
  assert.ok(verdict.includes('note: 2 gate(s) never ran; an unrun gate is not evidence of passing'))
  const skipped = fs.readFileSync(path.join(target, 'verify', 'logs', '01-first.txt'), 'utf8')
  assert.ok(skipped.includes('# skipped: the overall deadline left 1000 ms, too little to start a gate'))
})

test('runVerifyGates stops starting gates after RUN_DEADLINE and marks the rest skipped', async t => {
  const { app, root, target } = loadApplicationFixture(t, {
    verifyGates: [
      { name: 'first', command: 'node', args: ['tests/gate.cjs'] },
      { name: 'second', command: 'node', args: ['tests/gate.cjs'] },
    ],
  })
  write(path.join(root, 'tests', 'gate.cjs'), 'fixture\n')
  const calls = []
  const runner = {
    elapsedMs: () => 10,
    async run(name) {
      calls.push(name)
      const error = new Error('the overall deadline expired')
      error.code = 'RUN_DEADLINE'
      throw error
    },
  }
  let captured
  await assert.rejects(runVerifyGates(app, { runner, log() {} }), error => {
    captured = error
    return error.code === 'VERIFY_GATES_FAILED'
  })
  assert.deepEqual(calls, ['first'])
  assert.deepEqual(captured.gates.map(entry => entry.status), ['fail', 'skipped'])
  const verdict = fs.readFileSync(path.join(target, 'verify', 'verdict.txt'), 'utf8')
  assert.ok(verdict.includes('verdict: FAIL  gates=2 passed=0 failed=1 skipped=1'))
  assert.ok(verdict.includes('note: 1 gate(s) never ran; an unrun gate is not evidence of passing'))
  const skipped = fs.readFileSync(path.join(target, 'verify', 'logs', '02-second.txt'), 'utf8')
  assert.ok(skipped.includes('# skipped: RUN_DEADLINE: the overall deadline expired'))
})
