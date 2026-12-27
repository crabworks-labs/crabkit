'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = require('../helpers/repository-root.cjs')

test('workflow_dispatch uploads only the verified npm tarball and receipt', () => {
  const workflowDir = path.join(root, '.github', 'workflows')
  const workflow = fs.readFileSync(path.join(workflowDir, 'sdk-ci.yml'), 'utf8')
  const cli = fs.readFileSync(path.join(root, 'cli', 'crabkit.cjs'), 'utf8')
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const verifyIndex = workflow.indexOf('npm run verify:package')
  const cargoListIndex = workflow.indexOf('Verify Cargo package file lists')
  const uploadIndex = workflow.indexOf('actions/upload-artifact@v4')
  assert.ok(cargoListIndex >= 0 && verifyIndex > cargoListIndex && uploadIndex > verifyIndex)
  assert.match(workflow, /if: github\.event_name == 'workflow_dispatch'/)
  assert.doesNotMatch(workflow, /^\s*tags\s*:/m)
  assert.doesNotMatch(workflow, /npm publish|cargo publish/i)
  assert.match(workflow, /target\/tmp\/crabworks-labs-crabkit-\*\.tgz/)
  assert.match(workflow, /target\/tmp\/crabworks-labs-crabkit-\*\.npm\.json/)
  assert.match(workflow, /retention-days: 3/)
  for (const name of fs.readdirSync(workflowDir).filter(file => /\.ya?ml$/i.test(file))) {
    const text = fs.readFileSync(path.join(workflowDir, name), 'utf8')
    assert.doesNotMatch(text, /contents:\s*write|gh release create/i, name)
  }
  assert.doesNotMatch(cli, /mode === 'dist-sdk'/)
  assert.equal(manifest.scripts['dist-sdk'], undefined)
  for (const retired of [
    path.join(root, 'cli', 'dist-sdk.cjs'),
    path.join(root, 'tests', 'package', 'dist-sdk.test.cjs'),
    path.join(root, 'tests', 'package', 'release-workflow.test.cjs'),
    path.join(workflowDir, 'release-sdk.yml'),
  ]) assert.equal(fs.existsSync(retired), false, `retired ZIP route remains: ${retired}`)
})

test('hosted Cargo registry configuration is applied before the first fetch', () => {
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'sdk-ci.yml'), 'utf8')
  const configureIndex = workflow.indexOf('Configure hosted Cargo registry')
  const fetchIndex = workflow.indexOf('Fetch locked Cargo dependencies')
  assert.ok(configureIndex >= 0 && configureIndex < fetchIndex)
  assert.ok(workflow.includes("$sourcePattern = '(?ms)^\\[source\\.crates-io\\]"))
  assert.match(workflow, /replace-with = "rsproxy-sparse"/)
  assert.ok(workflow.includes('registry = "sparse\\+https://rsproxy\\.cn/index/"'))
  assert.ok(workflow.includes("[regex]::Replace($text, $sourcePattern, '', 1)"))
  assert.ok(workflow.includes("$text -match 'rsproxy-sparse|replace-with'"))
  assert.doesNotMatch(workflow, /CARGO_SOURCE_RSPROXY_SPARSE_REGISTRY/)
})
