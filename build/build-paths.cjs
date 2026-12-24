'use strict'
// Build path resolution shared by the SDK repository and by applications built with it.
// CARGO_TARGET_DIR selects the target (relative values resolve against repositoryRoot),
// refuses paths inside source directories, and keeps package output under that target.
const fs = require('node:fs')
const path = require('node:path')

const PROTECTED_SOURCE_DIRS = Object.freeze([
  'crates', 'src', 'ui', 'assets', 'docs', 'tools', 'templates',
  'vue-native', 'cli', 'project', 'build', 'check', 'testing', 'licenses', 'export', 'reference',
  'tests', '.git', '.cargo', '.tmp', '.artifacts',
])

function inside(parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
}

function buildPaths(repositoryRoot, outputDirectory, env) {
  const root = path.resolve(repositoryRoot)
  const selected = env.CARGO_TARGET_DIR || 'target'
  const target = path.resolve(root, selected)
  const targetRoot = path.parse(target).root
  if (samePath(target, targetRoot) || samePath(target, root) || inside(target, root)) {
    throw new Error(`Build target cannot be a volume/repository root or an ancestor: ${target}`)
  }
  const defaultTargetTmp = path.join(root, 'target', 'tmp')
  const isFixtureTarget = inside(defaultTargetTmp, target) && path.relative(defaultTargetTmp, target) !== ''
  if (!isFixtureTarget) {
    for (const name of PROTECTED_SOURCE_DIRS) {
      const source = path.join(root, name)
      if (inside(source, target)) {
        throw new Error(`Build target cannot be inside source directory ${name}: ${target}`)
      }
    }
  }
  const distribution = outputDirectory
    ? path.resolve(root, outputDirectory)
    : path.join(target, 'dist-app')
  if (!inside(target, distribution) || samePath(target, distribution)) {
    throw new Error(`Package output must be under selected target as a child: ${distribution}`)
  }
  for (const name of ['release', 'bundles']) {
    const input = path.join(target, name)
    if (inside(input, distribution)) {
      throw new Error(`Package output overlaps build input ${name}: ${distribution}`)
    }
  }
  return Object.freeze({
    root,
    target,
    bundles: path.join(target, 'bundles'),
    distribution,
    installer: path.join(target, 'installer'),
    deliverables: path.join(target, 'release'),
  })
}

function resolveApplicationBuildPaths(repositoryRoot, outputDirectory = '', env = process.env) {
  return buildPaths(repositoryRoot, outputDirectory, env)
}

function resolveSdkBuildPaths(sdkRoot, env = process.env) {
  return buildPaths(sdkRoot, '', env)
}

function resolveVerificationBuildPaths(repositoryRoot, env = process.env) {
  return buildPaths(repositoryRoot, '', env)
}

function assertPlainTree(directory) {
  const selected = path.resolve(directory)
  if (!fs.existsSync(selected)) return
  const visit = current => {
    const info = fs.lstatSync(current)
    if (info.isSymbolicLink()) throw new Error(`Build directory contains a link/reparse point: ${current}`)
    if (!info.isDirectory()) return
    for (const name of fs.readdirSync(current)) visit(path.join(current, name))
  }
  visit(selected)
}

module.exports = { resolveApplicationBuildPaths, resolveSdkBuildPaths, resolveVerificationBuildPaths, assertPlainTree }
