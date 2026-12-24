const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '../..')
// Shared crates that have no business dependency may never reach the renderer.
const domains = ['crabkit-assets', 'crabkit-audio']

function graph() {
  const result = spawnSync('cargo', ['metadata', '--offline', '--locked', '--format-version', '1', '--filter-platform', 'x86_64-pc-windows-msvc'], {
    cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function assertDomainGraph(data, name) {
  const packages = new Map(data.packages.map(item => [item.id, item]))
  const nodes = new Map(data.resolve.nodes.map(item => [item.id, item]))
  const start = data.packages.find(item => item.name === name)
  assert.ok(start, `missing independent shared crate: ${name}`)
  const seen = new Set()
  const pending = [start.id]
  while (pending.length) {
    const id = pending.pop()
    if (seen.has(id)) continue
    seen.add(id)
    const item = packages.get(id)
    assert.ok(item, `missing resolved package: ${id}`)
    assert.equal(/^(?:crabkit|crabkit-runtime|wgpu(?:-.*)?|winit|rquickjs(?:-.*)?)$/.test(item.name), false,
      `${name} pulls host/rendering dependency: ${item.name}`)
    const node = nodes.get(id)
    assert.ok(node, `missing resolved node: ${item.name}`)
    pending.push(...node.dependencies)
  }
  return seen
}

for (const name of domains) {
  test(`${name} is a real independent shared crate without a host/rendering dependency`, () => {
    assertDomainGraph(graph(), name)
  })
}

test('shared dependency oracle rejects a real renderer edge even when the manifest remains valid', () => {
  const data = graph()
  const assets = data.packages.find(item => item.name === 'crabkit-assets')
  const renderer = data.packages.find(item => item.name === 'crabkit-runtime')
  assert.ok(assets, 'missing independent shared crate: crabkit-assets')
  assert.ok(renderer)
  data.resolve.nodes.find(item => item.id === assets.id).dependencies.push(renderer.id)
  assert.throws(() => assertDomainGraph(data, 'crabkit-assets'), /pulls host\/rendering dependency: crabkit-runtime/)
})

module.exports = { assertDomainGraph }
