#!/usr/bin/env node
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { initProject } = require('./starter.cjs')

function parseInitArgs(args, usage) {
  let directory = null
  let template = 'blank'
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--template' || arg === '-t') {
      const value = args[++i]
      if (!value) throw new Error(usage)
      template = value
    } else if (arg.startsWith('--template=')) {
      template = arg.slice('--template='.length)
      if (!template) throw new Error(usage)
    } else if (arg.startsWith('-')) {
      throw new Error(usage)
    } else if (directory === null) {
      directory = arg
    } else {
      throw new Error(usage)
    }
  }
  if (!directory) throw new Error(usage)
  return { directory, template }
}

// 脚手架（INCOMPLETE.txt + native/cli.cjs）与业务应用（crabkit.config.cjs）共用一套动词；两者都
// 存在时以脚手架为准，因为它自带的 cli.cjs 才是那次导出的运行时契约。
const STARTER_MODES = ['dev', 'test', 'build', 'run', 'package', 'bundle']
const APP_MODES = ['build', 'test', 'verify', 'package', 'bundle', 'release']
const USAGE = 'Usage: crabkit init <directory> [--template blank|desktop-shell] '
  + '| dist-sdk --tag <vX.Y.Z> | --unreleased [--out-dir <target-child>] '
  + '| dev | test | build | run | package | bundle (starter) '
  + '| test | build | verify | package | bundle | release [--installer|--no-installer] [--installer-probe] [--out-dir <dir>] (application)'

async function main([mode, ...args] = []) {
  const sdk = path.resolve(__dirname, '..')
  if (fs.existsSync(path.join(sdk, 'INCOMPLETE.txt'))) throw new Error('SDK kit is incomplete; export it again')
  if (mode === 'init') {
    const { directory, template } = parseInitArgs(args, USAGE)
    console.log(`starter: created ${initProject(sdk, directory, { template })}`)
    return
  }
  if (mode === 'dist-sdk') {
    const { createSdkDistribution, parseDistributionArgs, commitFromGit } = require('./dist-sdk.cjs')
    const options = parseDistributionArgs(args)
    const result = await createSdkDistribution({ ...options, commit: commitFromGit(sdk) })
    console.log(`sdk: DIST ${result.archivePath}`)
    console.log(`sdk: SHA256 ${result.checksumPath}`)
    return
  }
  const root = process.cwd()
  if (fs.existsSync(path.join(root, 'INCOMPLETE.txt'))) throw new Error('STARTER_INCOMPLETE: finish creating the project before running commands')
  const starter = path.join(root, 'native', 'cli.cjs')
  if (fs.existsSync(starter)) {
    if (!STARTER_MODES.includes(mode) || args.length) throw new Error(USAGE)
    await require(starter).main(mode)
    return
  }
  if (!fs.existsSync(path.join(root, 'crabkit.config.cjs'))) {
    throw new Error(`Not a native Vue starter project or a CrabKit application: ${root} (expected native/cli.cjs or crabkit.config.cjs)`)
  }
  if (!APP_MODES.includes(mode)) {
    if (STARTER_MODES.includes(mode)) {
      throw new Error(`${mode} 只用于脚手架工程的开发循环；应用工程的成品在 target/release 下，可用 release 批次构建`)
    }
    throw new Error(USAGE)
  }
  await require('./build-all.cjs').main([mode, ...args])
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`crabkit: FAIL ${error.stack || error}`)
    if (error.code === 'RUN_DEADLINE') process.exitCode = 124
    else if (error.code === 'MEMORY_BUDGET') process.exitCode = 125
    else process.exitCode = 1
  })
}

module.exports = { main, STARTER_MODES, APP_MODES }
