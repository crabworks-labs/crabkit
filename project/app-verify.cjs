'use strict'
// The verify gate runner: every declared gate is one child process whose command line, exit status
// and stdout land in target/verify/logs so a release can be audited after the fact. Failures are
// collected rather than thrown mid-flight, because a verdict that hides later gates hides regressions.
const fs = require('node:fs')
const path = require('node:path')

const VERIFY_DIR = 'verify'
const SKIP_MARGIN_MS = 1500
const MAX_LOG_LINES = 4000

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'gate'
}

function verifyDirectory(app) {
  return path.join(app.paths.target, VERIFY_DIR)
}

function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

function expandTokens(app, value, extra) {
  return value
    .replace(/\{target\}/g, app.paths.target)
    .replace(/\{app\}/g, app.root)
    .replace(/\{verify\}/g, verifyDirectory(app))
    .replace(/\{stamp\}/g, extra.stamp)
}

// A bare name means "the release binary beside the product", a path means "a tool in the project",
// and node means "a script of ours run by the current Node". Anything else is a configuration bug.
function resolveGateCommand(app, gate, extra) {
  const command = expandTokens(app, gate.command, extra)
  const args = gate.args.map(argument => expandTokens(app, argument, extra))
  const hasSeparator = command.includes('/') || command.includes('\\')
  if (command === 'node') {
    if (!args.length) throw new Error(`verifyGates "${gate.name}" runs node without a script argument`)
    const script = path.isAbsolute(args[0]) ? args[0] : path.join(app.root, args[0])
    if (!fs.existsSync(script)) throw new Error(`verifyGates "${gate.name}" script is missing: ${script}`)
    return { file: process.execPath, args: [script, ...args.slice(1)] }
  }
  if (path.isAbsolute(command)) return { file: command, args }
  if (hasSeparator) {
    const file = path.join(app.root, command)
    if (!fs.existsSync(file)) throw new Error(`verifyGates "${gate.name}" command is missing: ${file}`)
    return { file, args }
  }
  // A bare name with an extension is the release binary beside the product; a bare name without one
  // is a tool resolved on PATH (python, tar.exe), so a typo in a declared gate cannot silently pass.
  if (path.extname(command)) return { file: path.join(app.paths.target, 'release', command), args }
  return { file: command, args }
}

function header(app, gate, command, extra) {
  return [
    `# gate: ${gate.name}`,
    `# application: ${app.root}`,
    `# build: ${extra.buildId || 'unknown'}`,
    `# started: ${extra.stamp}`,
    `# command: ${command.file}`,
    `# args: ${command.args.join(' ') || '(none)'}`,
    ...(Object.keys(gate.env).length ? [`# env: ${Object.entries(gate.env).map(([key, value]) => `${key}=${value}`).join(' ')}`] : []),
    '',
  ]
}

function writeLog(file, lines) {
  const kept = lines.length > MAX_LOG_LINES ? [...lines.slice(0, MAX_LOG_LINES), `... ${lines.length - MAX_LOG_LINES} more line(s) omitted`] : lines
  fs.writeFileSync(file, `${kept.join('\n')}\n`)
}

function writeVerdict(app, directory, { buildId, gates, failures, elapsedMs, deadlineMs }) {
  const lines = [
    `# CrabPad verify verdict`,
    `application: ${app.root}`,
    `build: ${buildId || 'unknown'}`,
    `finished: ${new Date().toISOString()}`,
    `elapsed_ms: ${elapsedMs}`,
    `deadline_ms: ${deadlineMs === null ? 'none' : deadlineMs}`,
    '',
  ]
  gates.forEach((gate, index) => {
    lines.push(`${String(index + 1).padStart(2, '0')} ${gate.name.padEnd(28)} ${gate.status.toUpperCase().padEnd(7)} ${String(gate.ms).padStart(7)} ms  logs/${gate.log}`)
    if (gate.detail) lines.push(`   ${gate.detail.split('\n').join('\n   ')}`)
  })
  const passed = gates.filter(gate => gate.status === 'pass').length
  const skipped = gates.filter(gate => gate.status === 'skipped').length
  const verdict = failures.length === 0 && skipped === 0 ? 'PASS' : 'FAIL'
  lines.push('', `verdict: ${verdict}  gates=${gates.length} passed=${passed} failed=${failures.length} skipped=${skipped}`)
  if (skipped) lines.push(`note: ${skipped} gate(s) never ran; an unrun gate is not evidence of passing`)
  const file = path.join(directory, 'verdict.txt')
  fs.writeFileSync(file, `${lines.join('\n')}\n`)
  return { verdict, file, passed, skipped }
}

async function runVerifyGates(app, { runner, env = process.env, log = console.log, buildId = null, deadlineMs = null } = {}) {
  const directory = verifyDirectory(app)
  fs.rmSync(directory, { recursive: true, force: true })
  fs.mkdirSync(path.join(directory, 'logs'), { recursive: true })
  const extra = { stamp: stamp(), buildId }
  const gates = []
  const failures = []
  const declared = app.verifyGates
  log(`verify: ${declared.length} gate(s) declared -> ${path.relative(app.root, directory).split(path.sep).join('/')}`)
  let stopped = null
  for (const [index, gate] of declared.entries()) {
    const name = `${String(index + 1).padStart(2, '0')}-${slug(gate.name)}`
    const logFile = path.join(directory, 'logs', `${name}.txt`)
    if (stopped) {
      fs.writeFileSync(logFile, `# gate: ${gate.name}\n# skipped: ${stopped}\n`)
      gates.push({ name: gate.name, status: 'skipped', ms: 0, log: `${name}.txt`, detail: `skipped: ${stopped}` })
      continue
    }
    const remaining = runner.remainingMs?.()
    if (typeof remaining === 'number' && remaining <= SKIP_MARGIN_MS) {
      stopped = `the overall deadline left ${remaining} ms, too little to start a gate`
      fs.writeFileSync(logFile, `# gate: ${gate.name}\n# skipped: ${stopped}\n`)
      gates.push({ name: gate.name, status: 'skipped', ms: 0, log: `${name}.txt`, detail: stopped })
      continue
    }
    let command = null
    const lines = []
    const startedAt = Date.now()
    try {
      command = resolveGateCommand(app, gate, extra)
      lines.push(...header(app, gate, command, extra))
      await runner.run(gate.name, command.file, command.args, {
        env: Object.keys(gate.env).length ? gate.env : undefined,
        onStdoutLine: line => lines.push(line),
      })
      const ms = Date.now() - startedAt
      lines.push('', `# exit: 0`, `# duration_ms: ${ms}`)
      writeLog(logFile, lines)
      gates.push({ name: gate.name, status: 'pass', ms, log: `${name}.txt` })
      log(`verify: ${gate.name} PASS (${ms} ms)`)
    } catch (error) {
      const ms = Date.now() - startedAt
      if (!lines.length && command) lines.push(...header(app, gate, command, extra))
      lines.push('', `# error: ${error.message}`, `# duration_ms: ${ms}`)
      writeLog(logFile, lines)
      const entry = { name: gate.name, status: 'fail', ms, log: `${name}.txt`, detail: error.message }
      gates.push(entry)
      failures.push(entry)
      log(`verify: ${gate.name} FAIL — ${error.message}`)
      if (error.code === 'RUN_DEADLINE' || error.code === 'MEMORY_BUDGET') stopped = `${error.code}: ${error.message}`
    }
  }
  const summary = writeVerdict(app, directory, { buildId, gates, failures, elapsedMs: runner.elapsedMs?.() ?? 0, deadlineMs })
  log(`verify: verdict ${summary.verdict} at ${path.relative(app.root, summary.file).split(path.sep).join('/')}`)
  if (failures.length) {
    const error = new Error(`${failures.length} verify gate(s) failed: ${failures.map(gate => gate.name).join(', ')}. Read ${path.join(directory, 'verdict.txt')}`)
    error.code = 'VERIFY_GATES_FAILED'
    error.verdictFile = summary.file
    error.gates = gates
    throw error
  }
  if (summary.skipped) {
    throw new Error(`${summary.skipped} verify gate(s) never ran; see ${summary.file}`)
  }
  return { directory, gates, verdict: summary.verdict, verdictFile: summary.file }
}

module.exports = { runVerifyGates, verifyDirectory, resolveGateCommand, slug }
