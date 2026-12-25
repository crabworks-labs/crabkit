'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = require('../helpers/repository-root.cjs')

const file = path.join(root, '.github', 'workflows', 'release-sdk.yml')
const source = () => fs.readFileSync(file, 'utf8')

test('SDK release workflow supports only v-tags and manual candidate runs', () => {
  const yaml = source()
  assert.match(yaml, /^on:\r?\n  push:\r?\n    tags:\r?\n      - ['"]v\*['"]\r?\n  workflow_dispatch:/m)
})

test('release build runs locked SDK checks before creating distribution assets', () => {
  const yaml = source()
  const build = yaml.split(/^  publish-release:/m)[0]
  const npmCi = build.indexOf('run: npm ci')
  const cargoFetch = build.indexOf('run: cargo fetch --locked --target x86_64-pc-windows-msvc')
  const buildSdk = build.indexOf('run: npm run build')
  const nodeTests = build.indexOf('run: npm test')
  const packageSdk = build.indexOf('node cli/crabkit.cjs dist-sdk')
  assert.ok(npmCi >= 0, 'npm ci must run')
  assert.ok(cargoFetch > npmCi, 'Cargo fetch must follow npm ci')
  assert.ok(buildSdk > cargoFetch, 'SDK build must follow dependency fetch')
  assert.ok(nodeTests > buildSdk, 'Node tests must follow SDK build')
  assert.ok(packageSdk > nodeTests, 'SDK archive must be created only after tests')
})

test('manual workflow runs create only short-lived candidate artifacts and cannot publish a Release', () => {
  const yaml = source()
  const build = yaml.split(/^  publish-release:/m)[0]
  const uploadAt = build.indexOf('uses: actions/upload-artifact@v4')
  assert.ok(uploadAt >= 0, 'manual run must upload the candidate package')
  assert.match(build, /if \('\$\{\{ github\.event_name \}\}' -eq 'workflow_dispatch'\)/)
  assert.match(build, /node cli\/crabkit\.cjs dist-sdk --unreleased/)
  assert.match(build, /retention-days: 3/)
  assert.match(build, /--unreleased/)
  assert.doesNotMatch(build, /gh release create|softprops\/action-gh-release/i)
})

test('only tag-triggered publish job receives write permission and release creation', () => {
  const yaml = source()
  assert.match(yaml, /^permissions:\r?\n  contents: read/m)
  const publish = yaml.split(/^  publish-release:/m)[1]
  assert.ok(publish, 'publish-release job must exist')
  assert.match(publish, /if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/)
  assert.match(publish, /permissions:\r?\n      contents: write/)
  assert.match(publish, /Verify tag still points to built commit/)
  assert.match(publish, /git ls-remote origin/)
  assert.match(publish, /GITHUB_SHA/)
  assert.match(publish, /--verify-tag/)
  assert.match(publish, /gh release create/)
  assert.ok(publish.indexOf('Verify tag still points to built commit') < publish.indexOf('gh release create'),
    'publish must verify the exact built commit before Release creation')
})
