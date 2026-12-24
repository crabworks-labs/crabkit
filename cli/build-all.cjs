#!/usr/bin/env node
'use strict'
// 应用仓库唯一的构建入口：`npm run build` / `npm test` / `npm run verify` / `npm run release` 与
// `crabpad-sdk <动词>` 全部落到这里，批次标签（mode）决定跑哪些阶段。整条流水线共享一个 runner，
// 因此 10 分钟总限时与 4096 MiB 内存红线覆盖全流程，而不是每个脚本各算各的。
//
// 阶段顺序即设计文档的顺序：SDK 成品校验 → Cargo Release → 单一 app.cjs + author.tbl 编译与
// 样式表核验（封印在编译内完成）→ Rust 测试 → verify 通用门禁 → Node 测试 → 打解压目录与 zip
// → Inno Setup → SHA256SUMS.txt。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { createRunner, runBuildPipeline } = require('../build/build-pipeline.cjs')
const { parseArgs, validateOptions, resolveBuildPolicy, describeConcurrency } = require('../build/build-policy.cjs')
const { prepareEnvironment, clearTarget } = require('../crabpad-build.cjs')
const { watchProcessBudget } = require('../build/process-budget.cjs')
const { withResourceLock } = require('../testing/resource-lock.cjs')
const { SDK_ROOT, loadApplicationConfig } = require('../project/app-config.cjs')
const {
  buildApplicationFrontend, checkStyleTables, buildApplicationBinaries,
  runApplicationRustTests, runApplicationNodeTests,
} = require('../project/app-build.cjs')
const { runVerifyGates } = require('../project/app-verify.cjs')
const { packageApplication } = require('../project/app-package.cjs')
const { buildInstaller, probeInstaller } = require('../project/app-installer.cjs')
const { publishRelease, SHA256SUMS_NAME } = require('../project/app-publish.cjs')

const MODES = ['build', 'test', 'verify', 'package', 'bundle', 'release']

function codedError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

// 构建批次由位置参数给出；`--test` 是 `crabpad-sdk test` 之外的等价写法，只切换批次，不改变
// 任何交付物选项（因此出现在 release/build 上会被拒绝，见 validateMode）。
function splitMode(args) {
  if (args.length && MODES.includes(args[0])) return { mode: args[0], rest: args.slice(1) }
  return { mode: args.includes('--test') ? 'test' : 'release', rest: args.filter(arg => arg !== '--test') }
}

function validateMode(mode, options) {
  if (options.sdk) {
    throw new Error('--sdk 只构建 SDK 自身（npm --prefix ../crabpad-sdk run build，即 cli/build-sdk.cjs）；'
      + '应用发布请用 build/test/verify/package/bundle/release 批次')
  }
  if (mode === 'build' || mode === 'test' || mode === 'verify') {
    if (options.installerExplicit || options.probe || options.outDir) {
      throw new Error(`${mode} 不产出交付物，--installer/--no-installer/--installer-probe/--out-dir 只适用于 package、bundle 与 release`)
    }
  }
  if (mode === 'package' && options.probe) throw new Error('--installer-probe 需要安装器阶段；请用 bundle 或 release 批次')
}

// 需要回收子进程 stdout 的阶段（tar.exe、ISCC）不能用 runner.run：它要么直接继承 stdio，要么把
// 输出改写成行流。此处复用同一套限时/内存审计，只额外抓取输出。
function capture(command, args, { cwd, env, timeoutMs, minimumFreeMb }) {
  const freeBefore = os.freemem()
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    const err = []
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', chunk => err.push(chunk))
    const budget = watchProcessBudget(child.pid, { timeoutMs, minimumFreeMb, freeBefore })
    let spawnError = null
    child.once('error', error => { spawnError = error })
    child.once('close', (code, signal) => {
      const { reason, minimumFree } = budget.stop()
      if (reason === 'deadline') return reject(codedError(`${command} reached the overall deadline`, 'RUN_DEADLINE'))
      if (reason === 'memory') {
        return reject(codedError(`${command} stopped to protect system memory: available ${Math.round(minimumFree / 1048576)} MiB < reserve ${minimumFreeMb} MiB`, 'MEMORY_BUDGET'))
      }
      if (spawnError) return reject(new Error(`${command} could not start: ${spawnError.message}`))
      resolve({ code: code ?? 1, signal, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })
  })
}

// 与 verify 门禁同一条命令解析规则：裸名带扩展名 = 产物目录里的 release 二进制，含分隔符 = 仓库内
// 工具，其余交给 PATH（tar.exe、python、ISCC 由调用方给绝对路径）。
function resolveCommand(command, { root, target }) {
  if (path.isAbsolute(command)) return command
  if (command.includes('/') || command.includes('\\')) return path.join(root, command)
  return path.extname(command) ? path.join(target, 'release', command) : command
}

// 打包与安装器模块约定 io.run(command, args, options) → {code, stdout, stderr}：非零退出默认抛错，
// 只有显式 allowFailure 才交给调用方自己判定（ISCC 用它报编译器输出）。
function createCommandIo({ runner, env, root, target, policy, log }) {
  return async function run(command, args, options = {}) {
    const file = resolveCommand(command, { root, target })
    const name = options.name || path.basename(file)
    runner.check(name)
    const remaining = runner.remainingMs()
    const declared = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : null
    const limit = remaining === null ? declared : declared === null ? remaining : Math.min(declared, remaining)
    log(`\n--- ${name}: ${file} ${args.join(' ')}`)
    const result = await capture(file, args, {
      cwd: options.cwd || root,
      env: options.env ? { ...env, ...options.env } : env,
      timeoutMs: limit,
      minimumFreeMb: policy.minFreeMemoryMb,
    })
    if (result.code !== 0 && !options.allowFailure) {
      throw new Error(`${name} failed (exit=${result.code})${result.stderr ? `: ${result.stderr.trim().split('\n').slice(-5).join(' | ')}` : ''}`)
    }
    return result
  }
}

// 十步流水线：每个阶段在开跑前先过一遍总限时与内存红线（runner.check），失败即停后续阶段。
function createStages({ app, runner, env, policy, io, log }) {
  const state = { buildId: null, package: null, installer: null, verdict: null }
  return {
    clean: async () => {
      await clearTarget(app.paths, runner, 'app')
      // 清理会移除整个 target/tmp；链接器与后续测试都把临时文件写在这里。
      fs.mkdirSync(path.join(app.paths.target, 'tmp'), { recursive: true })
    },
    binaries: async () => buildApplicationBinaries(app, runner),
    frontend: async () => {
      const built = await buildApplicationFrontend(app, { runner, log })
      state.buildId = built.buildId
      return built
    },
    styles: async () => checkStyleTables(app, { runner, log }),
    rustTests: async () => runApplicationRustTests(app, runner, { threads: policy.rustTestThreads }),
    nodeTests: async () => runApplicationNodeTests(app, { env }),
    gates: async () => { state.verdict = await runVerifyGates(app, { runner, env, log, buildId: state.buildId }) },
    package: async () => { state.package = await packageApplication(app, { run: io.run, log, now: () => new Date().toISOString() }) },
    installer: async () => { state.installer = await buildInstaller(app, { run: io.run, log, now: () => Date.now() }) },
    probe: async () => probeInstaller(app, { run: io.run, log, now: () => Date.now() }),
    publish: async () => { state.publish = await publishRelease(app, { log }) },
    state,
  }
}

async function main(argv = process.argv.slice(2)) {
  const { mode, rest } = splitMode(argv)
  const options = validateOptions(parseArgs(rest))
  validateMode(mode, options)
  const root = process.cwd()
  const sdkRoot = process.env.CRABPAD_SDK_DIR ? path.resolve(process.env.CRABPAD_SDK_DIR) : SDK_ROOT
  // 成品校验先于任何删除：SDK 未就绪时不能先把上一代产物清掉。
  const app = loadApplicationConfig(root, { outputDirectory: options.outDir, sdkRoot, verifySdk: true })
  const policy = resolveBuildPolicy(app.config)
  const env = prepareEnvironment(app.paths, { ...policy, sourceEnvironment: process.env })
  const runner = createRunner(app.root, env, policy.maxRunMs, policy.minFreeMemoryMb)
  const log = message => console.log(message)
  const io = { run: createCommandIo({ runner, env, root: app.root, target: app.paths.target, policy, log }), log }
  const stages = createStages({ app, runner, env, policy, io, log })

  log(`crabpad-sdk ${mode}: ${app.root}`)
  log(`  entry   ${path.relative(app.root, app.entryFile).split(path.sep).join('/')} -> ${app.paths.packageName}`)
  log(`  SDK kit ${app.sdk.artifact}`)
  log(`  target  ${app.paths.target}`)
  log(`  budget  ${policy.maxRunMs / 60000} min, RAM reserve ${policy.minFreeMemoryMb} MiB, ${describeConcurrency(policy)}`)
  runner.check(`${mode} batch`)

  const bundleStages = [stages.frontend, stages.package, stages.installer]
  if (options.probe) bundleStages.push(stages.probe)
  bundleStages.push(stages.publish)
  const pipelines = {
    build: [stages.binaries, stages.frontend, stages.styles],
    test: [stages.rustTests, stages.nodeTests],
    verify: [stages.gates],
    package: [stages.frontend, stages.package],
    bundle: bundleStages,
    release: [stages.clean, stages.binaries, stages.frontend, stages.styles, stages.rustTests,
      stages.gates, stages.nodeTests, stages.package,
      ...(options.installer ? [stages.installer] : []), ...(options.probe ? [stages.probe] : []),
      ...(options.installer ? [stages.publish] : [])],
  }

  // 构建批次在同一时刻只允许一个：Cargo 与 tar/ISCC 会互相踩 target 与 dist-app。
  const lockDirectory = path.join(app.root, '.tmp', 'build-locks')
  fs.mkdirSync(lockDirectory, { recursive: true })
  const completed = await withResourceLock('workspace-build',
    () => runBuildPipeline(pipelines[mode], runner), { directory: lockDirectory, timeoutMs: 1 })
  if (!completed) throw new Error(`${mode} batch stopped before completing its stages`)

  const finished = []
  finished.push(`front end   ${path.relative(app.root, app.paths.bundles).split(path.sep).join('/')}`)
  if (stages.state.package) finished.push(`package     ${app.paths.package}`)
  if (stages.state.installer) finished.push(`installer   ${app.paths.installer}`)
  if (stages.state.publish) finished.push(`sums        ${path.join(app.paths.deliverables, SHA256SUMS_NAME)}`)
  if (stages.state.verdict) finished.push(`verify      ${stages.state.verdict.verdict} (${stages.state.verdict.gates.length} gates)`)
  log(['', `${mode}: PASS`, ...finished.map(line => `  ${line}`)].join('\n'))
  log(`Total elapsed: ${(runner.elapsedMs() / 1000).toFixed(1)}s of ${policy.maxRunMs / 60000} min`)
  return 0
}

if (require.main === module) {
  main().then(code => { process.exitCode = code }).catch(error => {
    console.error(`build-all: FAIL ${error.stack || error.message}`)
    if (error.code === 'RUN_DEADLINE') process.exitCode = 124
    else if (error.code === 'MEMORY_BUDGET') process.exitCode = 125
    else process.exitCode = 1
  })
}

module.exports = { main, MODES, splitMode, validateMode }
