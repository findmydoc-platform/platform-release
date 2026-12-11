import { canonicalJson, sha256 } from './canonical.js'
import type { PlatformReleaseApplyResult, PlatformReleasePlan } from './types.js'

const slices = [
  'platformContentMedia',
  'clinicMedia',
  'doctorMedia',
  'userProfileMedia',
  'clinicGalleryMedia',
  'inquiryAttachments',
] as const
type Slice = (typeof slices)[number]
const digestPattern = /^[0-9a-f]{64}$/
const revisionPattern = /^[0-9a-f]{40}$/

export function isPreviewDeploymentId(value: unknown): value is string {
  return typeof value === 'string' && /^dpl_[A-Za-z0-9]+$/.test(value)
}

export type MediaVerificationScope = {
  schemaVersion: 1
  checks: { slice: Slice; previewEvidenceDigest: string }[]
  cleanup: []
}

type Selection = {
  previewWebsiteSha: string
  previewDashboardSha: string
  previewWebsiteDeploymentId: string
  previewDashboardDeploymentId: string
  scope: MediaVerificationScope
}

export type MediaVerificationBinding = Selection & { scopeDigest: string }

type ReleaseIdentity = {
  environment: 'production'
  version: string
  planDigest: string
  contentDigest: string
  websiteSha: string
  dashboardSha: string
}

type VerificationStage =
  { phase: 'preflight' } | { phase: 'verify'; workflows: PlatformReleaseApplyResult['workflows'] }

export type MediaVerificationRequest = VerificationStage & {
  release: ReleaseIdentity
  binding: MediaVerificationBinding
}

/**
 * Supplied by the protected production caller. Both phases are read-only.
 * The implementation authenticates and checks the freshness of its evidence.
 * The request digest only correlates the result with this release and phase.
 */
export type ProtectedMediaVerifier = {
  environment: string
  run(input: MediaVerificationRequest): Promise<{ status: string; scopeDigest: string; requestDigest: string }>
}

function exactObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error('Invalid frozen media verification scope.')
  }
  return value as Record<string, unknown>
}

function parseSelection(value: unknown, plan: PlatformReleasePlan, withDigest = false): MediaVerificationBinding {
  const fields = [
    'previewWebsiteSha',
    'previewDashboardSha',
    'previewWebsiteDeploymentId',
    'previewDashboardDeploymentId',
    'scope',
  ]
  const selection = exactObject(value, withDigest ? [...fields, 'scopeDigest'] : fields)
  const { previewWebsiteSha, previewDashboardSha } = selection
  if (
    typeof previewWebsiteSha !== 'string' ||
    typeof previewDashboardSha !== 'string' ||
    !revisionPattern.test(previewWebsiteSha) ||
    !revisionPattern.test(previewDashboardSha) ||
    previewWebsiteSha !== plan.repositories.website.targetSha ||
    previewDashboardSha !== plan.repositories.dashboard.targetSha
  ) {
    throw new Error('Media Preview revisions must exactly match the frozen Website and Dashboard revisions.')
  }
  const { previewWebsiteDeploymentId, previewDashboardDeploymentId } = selection
  if (
    !isPreviewDeploymentId(previewWebsiteDeploymentId) ||
    !isPreviewDeploymentId(previewDashboardDeploymentId) ||
    previewWebsiteDeploymentId === previewDashboardDeploymentId
  ) {
    throw new Error('Invalid media Preview deployment IDs.')
  }
  const { schemaVersion, checks, cleanup } = exactObject(selection.scope, ['schemaVersion', 'checks', 'cleanup'])
  if (
    schemaVersion !== 1 ||
    !Array.isArray(checks) ||
    checks.length < 1 ||
    checks.length > slices.length ||
    !Array.isArray(cleanup) ||
    cleanup.length !== 0
  ) {
    throw new Error('Media verification requires checked slices and an empty cleanup scope.')
  }
  let previous = -1
  const verifiedChecks = checks.map((check) => {
    const { slice, previewEvidenceDigest } = exactObject(check, ['slice', 'previewEvidenceDigest'])
    const position = slices.findIndex((entry) => entry === slice)
    if (
      position <= previous ||
      typeof previewEvidenceDigest !== 'string' ||
      !digestPattern.test(previewEvidenceDigest)
    ) {
      throw new Error('Invalid media verification slice or Preview evidence.')
    }
    previous = position
    return { slice: slices[position]!, previewEvidenceDigest }
  })
  const scope: MediaVerificationScope = { schemaVersion: 1, checks: verifiedChecks, cleanup: [] }
  const scopeDigest = sha256(JSON.stringify(scope))
  if (withDigest && selection.scopeDigest !== scopeDigest)
    throw new Error('Frozen media verification scope digest mismatch.')
  return {
    previewWebsiteSha,
    previewDashboardSha,
    previewWebsiteDeploymentId,
    previewDashboardDeploymentId,
    scope,
    scopeDigest,
  }
}

export function createMediaVerificationBinding(value: unknown, plan: PlatformReleasePlan) {
  return parseSelection(value, plan)
}

export function validateMediaVerificationBinding(value: unknown, plan: PlatformReleasePlan) {
  return parseSelection(value, plan, true)
}

export function prepareMediaReleaseChecks(
  plan: PlatformReleasePlan,
  contentDigest: string,
  confirmScopeDigest: string | undefined,
  verifier: ProtectedMediaVerifier | undefined,
) {
  if (!plan.mediaVerification) {
    if (confirmScopeDigest !== undefined) throw new Error('A media scope confirmation requires a media release plan.')
    return undefined
  }
  const binding = validateMediaVerificationBinding(plan.mediaVerification, plan)
  if (confirmScopeDigest !== binding.scopeDigest)
    throw new Error('The media scope confirmation must exactly match the approved scope.')
  if (verifier?.environment !== 'production')
    throw new Error('The approved media plan requires a protected production media verifier.')
  const release: ReleaseIdentity = {
    environment: 'production',
    version: plan.version,
    planDigest: plan.digest,
    contentDigest,
    websiteSha: plan.repositories.website.targetSha,
    dashboardSha: plan.repositories.dashboard.targetSha,
  }
  return async (stage: VerificationStage): Promise<void> => {
    const request = structuredClone({ ...stage, binding, release })
    const requestDigest = sha256(canonicalJson(request))
    const result = await verifier.run(request)
    if (
      result.status !== 'verified' ||
      result.scopeDigest !== binding.scopeDigest ||
      result.requestDigest !== requestDigest
    ) {
      throw new Error(`The approved ${stage.phase} media verification did not pass.`)
    }
  }
}
