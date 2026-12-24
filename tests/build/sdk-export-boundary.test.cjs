'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { packageSdk, assertCandidateOutput } = require('../../cli/package-sdk.cjs')

const ROOT = path.resolve(__dirname, '../..')

// Candidate exports never land in the SDK source tree. The only place inside the
// SDK checkout where they may be written is the selected Cargo target workspace
// (<sdk target>/tmp during sdk:build and the SDK suite's fixtures), which every
// sdk:build clears.
test('candidate exports are refused inside the SDK source tree outside its target', () => {
  for (const output of ['export', 'cli/sdk-export', 'crates/candidate', 'tests/fixtures/candidate',
    '.artifacts/crabpad-sdk', 'candidate-export']) {
    const directory = path.join(ROOT, output)
    assert.throws(() => assertCandidateOutput(directory), /outside the SDK source tree/, output)
    assert.throws(() => assertCandidateOutput(output, { CARGO_TARGET_DIR: '' }), /outside the SDK source tree/, output)
  }
  const refused = path.join(ROOT, 'crates/crabpad-sdk-boundary-probe')
  assert.throws(() => packageSdk(refused), /outside the SDK source tree/)
  assert.equal(fs.existsSync(refused), false, 'a refused export must not create its directory')
})

test('candidate exports may use the SDK build workspace selected for sdk:build', () => {
  const workspace = path.join(ROOT, 'target')
  for (const output of ['target/tmp/sdk-export', 'target/tmp/starter-e2e-abc123/local sdk']) {
    assert.equal(assertCandidateOutput(path.join(ROOT, output)), path.join(ROOT, output))
  }
  assert.equal(assertCandidateOutput(path.join(workspace, 'tmp', 'sdk-export'), { CARGO_TARGET_DIR: 'target' }),
    path.join(workspace, 'tmp', 'sdk-export'))
  assert.equal(assertCandidateOutput('target/tmp/sdk-export', { CARGO_TARGET_DIR: path.join(ROOT, 'target') }),
    path.join(workspace, 'tmp', 'sdk-export'))
  // The workspace root itself is the Cargo target, not an export location.
  assert.throws(() => assertCandidateOutput(workspace), /outside the SDK source tree/)
  // Outside the SDK checkout nothing changes: sibling scratch directories stay allowed.
  const isolated = path.join(path.dirname(ROOT), 'test-build-target', 'tmp', 'sdk-export')
  assert.equal(assertCandidateOutput(isolated), isolated)
  assert.equal(assertCandidateOutput(isolated, { CARGO_TARGET_DIR: path.join(path.dirname(ROOT), 'test-build-target') }), isolated)
})
