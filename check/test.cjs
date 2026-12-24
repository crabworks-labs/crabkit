'use strict'
// SDK 自身的测试入口：node check/test.cjs [sdk]
// 扫描 SDK 自身 tests/ 目录下的全部用例。
const path = require('node:path')
const { resolveSdkBuildPaths } = require('../build/build-paths.cjs')
const { discoverTests, runTests, safeJournal } = require('../testing/test-runner.cjs')

const sdkRoot = path.resolve(__dirname, '..')

function discoverSdkTests() {
  return discoverTests(sdkRoot, ['tests'])
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== 'sdk')) throw new Error('Usage: test.cjs [sdk]')
  const { target } = resolveSdkBuildPaths(sdkRoot)
  const journal = safeJournal(target, process.env.CRABPAD_NODE_TEST_JOURNAL)
  process.exitCode = await runTests({ root: sdkRoot, target, files: discoverSdkTests(), journal, checkReceipts: true, unlimited: true })
}

module.exports = { discoverSdkTests }
if (require.main === module) {
  main().catch(error => {
    console.error(`test: ${error.stack || error}`)
    process.exitCode = 1
  })
}
