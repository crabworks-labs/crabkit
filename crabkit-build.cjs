'use strict'
// SDK 自身的构建编排：清理 → 编译三个 SDK crate → SDK Rust/Node 两组测试（可凭收据跳过）
// → 导出已验证成品 → 发布并清理缓存。这里不含任何特定业务应用知识。
const fs = require('node:fs')
const path = require('node:path')
const { assertPlainTree } = require('./build/build-paths.cjs')
const { pruneStaleCargoArtifacts } = require('./build/clean-target.cjs')
const { runBuildPipeline } = require('./build/build-pipeline.cjs')
const { MIN_FREE_MEMORY_MB } = require('./build/process-budget.cjs')
const { artifactDirectory, sourceIdentity, loadArtifact, publishArtifact } = require('./sdk-artifact.cjs')
const testState = require('./build/sdk-test-state.cjs')

const SDK_ROOT = path.resolve(__dirname, '.')
const HMR_EXE_ENV = 'CRABKIT_WORKSPACE_HMR_EXE'
const SDK_CRATES = Object.freeze(['crabkit-assets', 'crabkit-runtime', 'crabkit-stylec', 'crabkit-audio'])
const packageFlags = crates => crates.flatMap(name => ['-p', name])
// Concurrency comes from the build policy. The receipt records the exact command, so a
// thread-count change reruns that stage instead of being covered by an old receipt.
const rustTestArgs = threads => Object.freeze(['test', '--offline', '--locked', '--release', ...packageFlags(SDK_CRATES), '--all-targets',
  '--message-format=json-render-diagnostics', '--', `--test-threads=${threads}`])
// A test receipt only skips the stage whose exact command it recorded.
const testCommands = threads => Object.freeze({
  'rust-workspace-tests': Object.freeze(['cargo', ...rustTestArgs(threads)]),
  'sdk-node-tests': Object.freeze(['node', 'check/test.cjs', 'sdk']),
})
const TEST_STAGES = Object.freeze({ 'rust-workspace-tests': '3 Rust workspace tests', 'sdk-node-tests': '5 SDK Node tests' })

// The environment every formal build step runs with: strict Rust lints, the selected target,
// the policy's concurrency and one temp root under <target>/tmp.
function prepareEnvironment(paths, { minFreeMemoryMb = MIN_FREE_MEMORY_MB, cargoJobs = 2, rustTestThreads = 2, nodeTestWorkers = 2,
  sourceEnvironment = process.env } = {}) {
  const tmp = path.join(paths.target, 'tmp')
  const inherited = Object.fromEntries(Object.entries(sourceEnvironment).filter(([key]) => key.toUpperCase() !== HMR_EXE_ENV))
  const rustflags = inherited.RUSTFLAGS || ''
  const plainFlags = rustflags.trim().split(/\s+/).filter(Boolean)
  const encodedFlags = inherited.CARGO_ENCODED_RUSTFLAGS
    ? inherited.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean)
    : plainFlags
  const allFlags = [...plainFlags, ...encodedFlags]
  if (allFlags.some(flag => flag === '--cap-lints' || flag.startsWith('--cap-lints=')
      || flag === '--force-warn' || flag.startsWith('--force-warn='))) {
    throw new Error('Rust lint flags cannot include --cap-lints or --force-warn when strict warnings are required')
  }
  // Deny emitted lints while preserving scoped allowances in generated Rust code.
  const strictRustflags = [...plainFlags, '--deny', 'warnings'].join(' ')
  const strictEncodedRustflags = [...encodedFlags, '--deny', 'warnings'].join('\x1f')
  return {
    ...inherited,
    RUSTFLAGS: strictRustflags,
    CARGO_ENCODED_RUSTFLAGS: strictEncodedRustflags,
    CARGO_TARGET_DIR: paths.target,
    CARGO_BUILD_JOBS: String(cargoJobs),
    RUST_TEST_THREADS: String(rustTestThreads),
    CRABKIT_TEST_WORKERS: String(nodeTestWorkers),
    CRABKIT_MIN_FREE_MEMORY_MB: String(minFreeMemoryMb),
    CRABKIT_TEST_TMP: tmp,
    TEMP: tmp,
    TMP: tmp,
  }
}

async function runWorkspaceTests(target, runner, threads = 2, sdkRoot = SDK_ROOT) {
  const artifacts = []
  const totals = { binaries: 0, passed: 0, failed: 0, ignored: 0 }
  const manifest = path.join(sdkRoot, 'crates', 'crabkit-runtime', 'Cargo.toml')
  const deps = path.join(target, 'release', 'deps')
  await runner.run(TEST_STAGES['rust-workspace-tests'], 'cargo', [...rustTestArgs(threads)], {
    // libtest prints one summary line per test binary on stdout; those lines
    // become the receipt counts, so a run that produced none is not evidence.
    onStdoutLine(line) {
      const summary = /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;/.exec(line)
      if (summary) {
        totals.binaries += 1
        totals.passed += Number(summary[1])
        totals.failed += Number(summary[2])
        totals.ignored += Number(summary[3])
        return
      }
      if (!line.startsWith('{')) return
      let record
      try { record = JSON.parse(line) } catch { return }
      if (record.reason !== 'compiler-artifact' || typeof record.manifest_path !== 'string' ||
          path.relative(manifest, record.manifest_path) !== '' || record.target?.name !== 'starter-hmr' ||
          !record.target.kind?.includes('test') || record.profile?.test !== true) return
      artifacts.push(record.executable)
    },
  })
  if (artifacts.length !== 1) throw new Error(`Expected one Cargo starter-hmr executable, found ${artifacts.length}`)
  const [file] = artifacts
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.relative(deps, path.dirname(file)) !== '' ||
      !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || path.relative(file, fs.realpathSync(file)) !== '') {
    throw new Error(`Invalid Cargo starter-hmr executable in selected target: ${file}`)
  }
  if (totals.binaries === 0) throw new Error('Rust workspace tests printed no libtest summary; no test state recorded')
  return { executable: file, ...totals }
}

// Removes the previous build outputs of the selected target before a formal build. Shared by the
// SDK build ('sdk') and by application releases ('app'); both keep Cargo's caches.
async function clearTarget(paths, runner, scope) {
  if (!fs.existsSync(paths.target)) {
    assertPlainTree(paths.target)
    return
  }
  const mode = scope === 'sdk' ? '--fresh-sdk' : '--fresh-app'
  await runner.run('0a Clean previous build outputs', process.execPath,
    [path.join(__dirname, 'build/clean-target.cjs'), '--root', paths.root, mode], { env: { CARGO_TARGET_DIR: paths.target } })
}

function assertGeneratedTableMatches(label, checkedIn, generated) {
  const expected = fs.readFileSync(checkedIn)
  const actual = fs.readFileSync(generated)
  if (!actual.equals(expected)) {
    throw new Error(`${label} table differs: ${checkedIn}; regenerated copy: ${generated}. Regenerate the checked-in table before release.`)
  }
  console.log(`${label}: generated table matches the checked-in bytes`)
}

const sdkScript = name => path.join(__dirname, name)

// After a verified SDK artifact is published, drop disposable tmp/ fixtures and prune stale
// content-hashed artifacts in deps/. When a shared compiler cache (RUSTC_WRAPPER, e.g. sccache)
// is active, also reclaim the multi-GB tools-tests/ sub-targets since dependencies reload from
// the bounded global cache on the next rebuild.
function cleanupSdkOutputs(target, env = process.env) {
  const removed = []
  const tmpDir = path.join(target, 'tmp')
  if (fs.existsSync(tmpDir)) {
    assertPlainTree(tmpDir)
    fs.rmSync(tmpDir, { recursive: true, force: true })
    removed.push('tmp')
  }
  const hasSharedCache = Boolean((env.RUSTC_WRAPPER || '').trim())
  const toolsTests = path.join(target, 'tools-tests')
  if (hasSharedCache && fs.existsSync(toolsTests)) {
    assertPlainTree(toolsTests)
    fs.rmSync(toolsTests, { recursive: true, force: true })
    removed.push('tools-tests')
  }
  const pruned = pruneStaleCargoArtifacts(target)
  return { removed, pruned, hasSharedCache }
}

// Test stages run unless the on-disk receipt covers this exact source identity,
// toolchain and command set; only a passing stage writes one. When the receipt
// covers everything and the published artifact is still valid, nothing runs.
async function runSdkBuild(paths, runner, { force = false, root = SDK_ROOT, rustTestThreads = 2, nodeTestWorkers = 2 } = {}) {
  const { target } = paths
  const identity = sourceIdentity(root)
  const commands = testCommands(rustTestThreads)
  const current = testState.describe({ identity, toolchain: testState.toolchain(), commands })
  const stateFile = testState.stateFile(root)
  let state = force ? null : testState.load(root)
  // The previous passing run's per-file durations drive longest-first scheduling of the Node stage.
  const previousDurations = state?.families?.['sdk-node-tests']?.durations
  const verdict = testState.covers(state, current)
  if (verdict.ok && !force) {
    let artifact = null
    try { artifact = loadArtifact(artifactDirectory(root), identity) } catch (error) { console.log(`SDK artifact needs a rebuild: ${error.message}`) }
    if (artifact) {
      console.log(`\nSDK verified: up to date at ${artifact.directory}`)
      for (const family of testState.FAMILIES) {
        console.log(`  ${TEST_STAGES[family]}: skipped; verified ${verdict.families[family].verifiedAt} by ${stateFile} (${testState.summary(verdict.families[family])})`)
      }
      console.log(`  identity ${identity.slice(0, 12)}; node ${current.toolchain.node}; ${current.toolchain.rustc}; ${current.toolchain.cargo}`)
      console.log('Clean, compile, tests, export and publish skipped. Use npm run sdk:build -- --force to rebuild and rerun the tests.')
      return true
    }
  } else {
    console.log(`SDK test state not usable (${verdict.reason}); running every test stage.`)
    state = testState.begin(current)
  }
  const skipTests = verdict.ok
  let seed, hmrExe
  const testStage = async (family, run) => {
    const name = TEST_STAGES[family]
    if (skipTests) {
      const entry = verdict.families[family]
      console.log(`\n=== [${name}] ===\n--- [${name}] SKIPPED: verified ${entry.verifiedAt} by ${stateFile} (${testState.summary(entry)})`)
      return null
    }
    const result = await run()
    testState.save(root, testState.record(state, family, { command: commands[family], ...result }))
    console.log(`SDK test state recorded: ${family} -> ${stateFile}`)
    return result
  }
  return runBuildPipeline([
    () => clearTarget(paths, runner, 'sdk'),
    () => { fs.mkdirSync(path.join(target, 'tmp'), { recursive: true }) },
    { name: '2 Rust release SDK crates', command: 'cargo', args: ['build', '--offline', '--locked', '--release', ...packageFlags(SDK_CRATES)] },
    () => testStage('rust-workspace-tests', async () => {
      const { executable, ...totals } = await runWorkspaceTests(target, runner, rustTestThreads, root)
      hmrExe = executable
      return totals
    }),
    () => testStage('sdk-node-tests', async () => {
      const journal = path.join(target, 'verify', 'sdk-node-test-files.jsonl')
      const order = path.join(target, 'verify', 'node-test-order.json')
      if (previousDurations && typeof previousDurations === 'object' && !Array.isArray(previousDurations)) {
        fs.mkdirSync(path.dirname(order), { recursive: true })
        fs.writeFileSync(order, JSON.stringify(previousDurations))
      }
      await runner.run(TEST_STAGES['sdk-node-tests'], process.execPath, [sdkScript('check/test.cjs'), 'sdk'], { env: {
        [HMR_EXE_ENV]: hmrExe, CRABKIT_NODE_TEST_JOURNAL: journal,
        ...(previousDurations && typeof previousDurations === 'object' && !Array.isArray(previousDurations) ? { CRABKIT_NODE_TEST_ORDER: order } : {}),
      } })
      const summary = testState.nodeJournalSummary(journal)
      if (!summary || summary.counts.failed !== 0) throw new Error('SDK Node tests exited 0 without a passing runner summary; no test state recorded')
      return { failed: 0, passed: summary.counts.passed, files: summary.files, run: summary.run, journal: summary.sha256, durations: summary.durations }
    }),
    async () => {
      seed = path.join(target, 'tmp', 'sdk-export')
      await runner.run('6 Export verified starter', process.execPath, [sdkScript('cli/package-sdk.cjs'), seed])
      if (sourceIdentity(root) !== identity) throw new Error('SDK sources changed during verification; rerun npm run sdk:build')
    },
    () => {
      const destination = publishArtifact(root, seed, identity,
        () => runner.check('publish verified SDK'))
      console.log(`SDK verified: ${destination}`)
    },
    () => {
      const cleaned = cleanupSdkOutputs(target)
      const parts = []
      if (cleaned.removed.length) parts.push(`removed ${cleaned.removed.join('/')}`)
      if (cleaned.pruned.removed) parts.push(`pruned ${cleaned.pruned.removed} stale deps (${(cleaned.pruned.freedBytes / 1048576).toFixed(1)} MB)`)
      if (parts.length) console.log(`SDK cache hygiene: ${parts.join('; ')}`)
      if (skipTests) console.log(`SDK tests skipped by ${stateFile} for unchanged inputs; use npm run sdk:build -- --force to rerun them.`)
      else console.log(`SDK test state written: ${stateFile} (identity ${identity.slice(0, 12)})`)
    },
  ], runner)
}

module.exports = { prepareEnvironment, clearTarget, cleanupSdkOutputs, assertGeneratedTableMatches, runWorkspaceTests, runSdkBuild,
  testCommands, TEST_STAGES, rustTestArgs, SDK_CRATES }
