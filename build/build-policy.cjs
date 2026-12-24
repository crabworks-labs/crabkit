'use strict'
// Build policy shared by the SDK build and by applications built on it: CLI option grammar,
// concurrency derived from the machine, and bounded run/memory budgets.
const os = require('node:os')
const path = require('node:path')
const { MIN_FREE_MEMORY_MB: DEFAULT_MIN_FREE_MEMORY_MB } = require('./process-budget.cjs')
const { loadProjectConfig } = require('../project/project-config.cjs')

const SDK_ROOT = path.resolve(__dirname, '..')
const MAX_RUN_MS = 10 * 60 * 1000

function parseArgs(args) {
  const options = { sdk: false, installer: true, installerExplicit: false, probe: false, outDir: '', force: false }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--sdk') { options.sdk = true; continue }
    if (args[i] === '--installer') { options.installer = true; options.installerExplicit = true; continue }
    if (args[i] === '--no-installer') { options.installer = false; options.installerExplicit = true; continue }
    if (args[i] === '--installer-probe') { options.probe = true; continue }
    if (args[i] === '--force') { options.force = true; continue }
    if (args[i] === '--test') continue
    if (args[i] === '--out-dir') {
      if (i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--out-dir requires a value')
      options.outDir = args[++i]
      continue
    }
    throw new Error(`Unknown option: ${args[i]}`)
  }
  return options
}

function validateOptions(options) {
  if (options.sdk && (options.installerExplicit || options.probe || options.outDir)) {
    throw new Error('--sdk uses a fixed SDK output; --installer/--no-installer/--installer-probe and --out-dir are application options')
  }
  if (options.probe && !options.installer) throw new Error('--installer-probe needs the installer; drop --no-installer')
  if (options.force && !options.sdk) throw new Error('--force rebuilds and retests the SDK; it applies to --sdk only')
  return options
}

const DERIVED = Object.freeze([['cargoJobs', 8, 8, 16], ['rustTestThreads', 5, 12, 32], ['nodeTestWorkers', 8, 8, 16]])
// 并发是机器推导的结果，不是唯一的来源：内存吃紧的机器用环境变量把 worker 数压下来，
// 免得一开编就撞进 4096 MiB 安全余量（内存余量本身不允许被配置改小）。
const ENV_OVERRIDES = Object.freeze({
  cargoJobs: 'CRABPAD_CARGO_JOBS',
  rustTestThreads: 'CRABPAD_RUST_TEST_THREADS',
  nodeTestWorkers: 'CRABPAD_NODE_TEST_WORKERS',
})

function detectMachine() {
  const logical = os.cpus().length
  const totalBytes = os.totalmem()
  if (!Number.isSafeInteger(logical) || logical < 1 || !Number.isFinite(totalBytes) || totalBytes <= 0) return null
  return { logical, totalBytes }
}

function deriveConcurrency(machine) {
  const gib = machine.totalBytes / 2 ** 30
  const coreCap = Math.max(1, machine.logical - 2)
  return Object.fromEntries(DERIVED.map(([key, gibPerUnit, max]) => [key, Math.min(max, coreCap, Math.max(1, Math.round(gib / gibPerUnit)))]))
}

function describeConcurrency(policy) {
  const sources = Object.values(policy.concurrencySources)
  if (sources.every(source => source === 'config')) return 'from the project config'
  if (sources.includes('env')) return `overridden by ${Object.values(ENV_OVERRIDES).join('/')}`
  return policy.machine ? `derived from ${policy.machine.logical} cores / ${(policy.machine.totalBytes / 2 ** 30).toFixed(1)} GiB` : 'default, machine unknown'
}

function resolveBuildPolicy(config = {}, machine = detectMachine(), env = process.env) {
  const build = config.build || {}
  const maxRunMinutes = build.maxRunMinutes ?? MAX_RUN_MS / 60000
  const minFreeMemoryMb = build.minFreeMemoryMb ?? DEFAULT_MIN_FREE_MEMORY_MB
  if (!Number.isSafeInteger(maxRunMinutes) || maxRunMinutes < 1 || maxRunMinutes > MAX_RUN_MS / 60000) {
    throw new Error(`project config build.maxRunMinutes must be an integer from 1 to ${MAX_RUN_MS / 60000}`)
  }
  if (!Number.isSafeInteger(minFreeMemoryMb) || minFreeMemoryMb < DEFAULT_MIN_FREE_MEMORY_MB) {
    throw new Error(`project config build.minFreeMemoryMb must be an integer of at least ${DEFAULT_MIN_FREE_MEMORY_MB}`)
  }
  const derived = machine ? deriveConcurrency(machine) : null
  const concurrency = {}, concurrencySources = {}
  for (const [key, , , limit] of DERIVED) {
    const pinned = build[key] !== undefined && build[key] !== null
    const fromEnv = pinned ? undefined : parseEnvOverride(env, ENV_OVERRIDES[key], key)
    const value = pinned ? build[key] : fromEnv ?? (derived ? derived[key] : 2)
    if (!Number.isSafeInteger(value) || value < 1 || value > limit) {
      throw new Error(`project config build.${key} (or ${ENV_OVERRIDES[key]}) must be an integer from 1 to ${limit}`)
    }
    concurrency[key] = value
    concurrencySources[key] = pinned ? 'config' : fromEnv !== undefined ? 'env' : derived ? 'machine' : 'default'
  }
  return { maxRunMs: maxRunMinutes * 60000, minFreeMemoryMb, ...concurrency, concurrencySources, machine }
}

function parseEnvOverride(env, name, key) {
  const raw = env?.[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer, received ${JSON.stringify(raw)} (${key})`)
  return value
}

function loadSdkBuildPolicy(config = {}) {
  return resolveBuildPolicy(config)
}

function loadBuildPolicy(projectRoot = process.cwd()) {
  const project = loadProjectConfig(projectRoot)
  return { ...project, ...resolveBuildPolicy(project.config) }
}

module.exports = {
  SDK_ROOT, MAX_RUN_MS, DEFAULT_MIN_FREE_MEMORY_MB,
  ENV_OVERRIDES,
  parseArgs, validateOptions, resolveBuildPolicy,
  deriveConcurrency, detectMachine, describeConcurrency,
  loadSdkBuildPolicy, loadBuildPolicy,
}
