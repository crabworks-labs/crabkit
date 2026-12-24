#!/usr/bin/env node
'use strict'
// SDK 自身的构建入口：npm run build [-- --force]。
const fs = require('node:fs')
const path = require('node:path')
const { resolveSdkBuildPaths, assertPlainTree } = require('../build/build-paths.cjs')
const { createRunner } = require('../build/build-pipeline.cjs')
const { parseArgs, validateOptions, loadSdkBuildPolicy, describeConcurrency } = require('../build/build-policy.cjs')
const { prepareEnvironment, runSdkBuild } = require('../crabpad-build.cjs')
const { artifactDirectory } = require('../sdk-artifact.cjs')
const { withResourceLock } = require('../testing/resource-lock.cjs')

const SDK_ROOT = path.resolve(__dirname, '..')

async function main(args = process.argv.slice(2)) {
  const options = validateOptions(parseArgs(args))
  if (!options.sdk) throw new Error('build-sdk only builds the SDK (npm run build); an application release runs via crabpad-sdk')
  const policy = loadSdkBuildPolicy()
  const paths = resolveSdkBuildPaths(SDK_ROOT)
  const env = prepareEnvironment(paths, policy)
  const runner = createRunner(SDK_ROOT, env, null, policy.minFreeMemoryMb)
  const directory = path.dirname(artifactDirectory(SDK_ROOT))
  assertPlainTree(directory)
  fs.mkdirSync(directory, { recursive: true })
  const succeeded = await withResourceLock('workspace-build',
    () => runSdkBuild(paths, runner, { force: options.force, root: SDK_ROOT, rustTestThreads: policy.rustTestThreads, nodeTestWorkers: policy.nodeTestWorkers }),
    { directory, timeoutMs: 1 })
  if (!succeeded) throw new Error('Build stopped before completing all required stages')
  console.log(`\nBuild target: ${paths.target}`)
  console.log(`Total elapsed: ${(runner.elapsedMs() / 1000).toFixed(1)}s; SDK has no overall deadline; system RAM reserve ${policy.minFreeMemoryMb} MiB; cargo jobs ${policy.cargoJobs}, Rust test threads ${policy.rustTestThreads}, Node test workers ${policy.nodeTestWorkers} (${describeConcurrency(policy)})`)
  return 0
}

if (require.main === module) {
  main().then(code => { process.exitCode = code }).catch(error => {
    console.error(`build-sdk: ${error.message}`)
    process.exitCode = error.code === 'MEMORY_BUDGET' ? 125 : 1
  })
}

module.exports = { main }
