'use strict'
const { sha256 } = require('./cargo-source.cjs')

const APPROVAL_PATH = 'owner-approval.json'
const SDK_LOCAL_CRATES = new Set(['crabpad-runtime', 'crabpad-assets', 'crabpad-stylec', 'crabpad-audio'])
const isProduct = packages => packages.some(pkg => pkg?.ecosystem === 'cargo' && pkg.source === null && !SDK_LOCAL_CRATES.has(pkg.name))

function ownerApproval(value, packages, buildId, runtimeSha256) {
  if (!value) throw new Error('Application owner approval evidence is required')
  let decision
  try { decision = JSON.parse(value.toString('utf8')) } catch { throw new Error('Invalid owner approval JSON') }
  const requiredStrings = ['project', 'rightsHolder', 'license', 'scope', 'basis', 'decision', 'statement']
  if (!decision || decision.schemaVersion !== 1 || decision.decision !== 'approved'
      || requiredStrings.some(key => typeof decision[key] !== 'string' || !decision[key].trim())
      || packages.some(pkg => pkg.ecosystem === 'cargo' && pkg.source === null
        && (pkg.license !== decision.license || !pkg.licenseFiles.length))) {
    throw new Error('Invalid application owner approval or application license materials')
  }
  return {
    schemaVersion: 1,
    project: decision.project,
    rightsHolder: decision.rightsHolder,
    license: decision.license,
    scope: decision.scope,
    basis: decision.basis,
    decision: decision.decision,
    ...(decision.conversation ? { conversation: decision.conversation } : {}),
    buildId,
    runtimeSha256,
    evidence: { path: APPROVAL_PATH, size: value.length, sha256: sha256(value) },
  }
}

function expressionReview(packages) {
  return packages.filter(pkg => pkg.license && /\b(?:OR|AND|WITH)\b|\//.test(pkg.license)).map(pkg => ({
    ecosystem: pkg.ecosystem, name: pkg.name, version: pkg.version, expression: pkg.license,
    texts: pkg.licenseFiles.map(file => file.path), status: 'REVIEW_REQUIRED',
  }))
}

module.exports = { APPROVAL_PATH, isProduct, ownerApproval, expressionReview }
