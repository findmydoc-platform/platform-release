import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createProgram } from '../../src/cli.js'
import { bindMediaVerification, computePlanDigest } from '../../src/platform-release/plan.js'
import { verifyMediaPreviewCandidate } from '../../src/platform-release/media-preview.js'
import type { PlatformReleasePlan } from '../../src/platform-release/types.js'

const candidate = {
  schemaVersion: 1,
  website: { deploymentId: 'dpl_previewWebsite', sha: 'a'.repeat(40) },
  dashboard: { deploymentId: 'dpl_previewDashboard', sha: 'b'.repeat(40) },
}

const results = {
  'preview.findmydoc.eu': {
    id: 'dpl_previewWebsite',
    projectId: 'prj_J8dOCr0Ft97TlCAUnbpdHG29Vtgx',
    target: null,
    readyState: 'READY',
    meta: {
      githubCommitSha: 'a'.repeat(40),
      githubCommitOrg: 'findmydoc-platform',
      githubCommitRepo: 'website',
      githubCommitAuthorEmail: 'synthetic@example.test',
    },
  },
  'clinics.preview.findmydoc.eu': {
    id: 'dpl_previewDashboard',
    projectId: 'prj_4PP7GF9g7nS7aIZNSGzY7BEuNfI4',
    target: null,
    readyState: 'READY',
    meta: {
      githubCommitSha: 'b'.repeat(40),
      githubCommitOrg: 'findmydoc-platform',
      githubCommitRepo: 'clinic-dashboard',
    },
  },
}

it('verifies the active immutable Preview pair without returning provider metadata', async () => {
  const read = vi.fn(async (host: string) => results[host as keyof typeof results])

  await expect(verifyMediaPreviewCandidate(candidate, read)).resolves.toEqual({
    status: 'verified',
    schemaVersion: 1,
    website: { ...candidate.website, host: 'preview.findmydoc.eu' },
    dashboard: { ...candidate.dashboard, host: 'clinics.preview.findmydoc.eu' },
  })
  expect(read.mock.calls.map(([host]) => host).sort()).toEqual(['clinics.preview.findmydoc.eu', 'preview.findmydoc.eu'])
})

it.each([
  { id: 'dpl_otherWebsiteBuild' },
  { target: 'production' },
  { readyState: 'BUILDING' },
  { projectId: 'prj_wrong' },
  { meta: { ...results['preview.findmydoc.eu'].meta, githubCommitSha: 'c'.repeat(40) } },
])('rejects Website alias drift or incorrect deployment metadata (%j)', async (override) => {
  await expect(
    verifyMediaPreviewCandidate(candidate, async (host) =>
      host === 'preview.findmydoc.eu'
        ? { ...results['preview.findmydoc.eu'], ...override }
        : results['clinics.preview.findmydoc.eu'],
    ),
  ).rejects.toThrow('Website Preview deployment does not match the candidate.')
})

it('rejects invalid input without calling the deployment provider', async () => {
  const read = vi.fn()

  await expect(
    verifyMediaPreviewCandidate({ ...candidate, website: { ...candidate.website, host: 'example.test' } }, read),
  ).rejects.toThrow('Invalid media Preview candidate.')
  expect(read).not.toHaveBeenCalled()
})

it('provides a read-only candidate check through the release CLI', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'media-preview-cli-'))
  const output: string[] = []
  const previousExitCode = process.exitCode
  try {
    const path = join(directory, 'candidate.json')
    await writeFile(path, JSON.stringify(candidate))
    const read = vi.fn(async (host: string) => results[host as keyof typeof results])
    await createProgram({
      readMediaPreviewDeployment: read,
      writeStdout: (value) => output.push(value),
    }).parseAsync(['node', 'runner', 'verify-media-preview', '--candidate', path, '--json'])

    expect(JSON.parse(output.join(''))).toMatchObject({ status: 'verified', website: candidate.website })
    expect(read).toHaveBeenCalledTimes(2)
    expect(process.exitCode).toBe(previousExitCode)
  } finally {
    process.exitCode = previousExitCode
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([true, false])(
  'accepts a frozen media release plan only when both Preview revisions match (%s)',
  async (match) => {
    const directory = await mkdtemp(join(tmpdir(), 'media-preview-plan-'))
    const output: string[] = []
    const previousExitCode = process.exitCode
    try {
      const candidatePath = join(directory, 'candidate.json')
      const planPath = join(directory, 'plan.json')
      const plannedWebsiteSha = match ? candidate.website.sha : 'd'.repeat(40)
      const base = {
        schemaVersion: 2,
        repositories: {
          website: { targetSha: plannedWebsiteSha, pullRequests: [] },
          dashboard: { targetSha: candidate.dashboard.sha, pullRequests: [] },
        },
        version: 'v0.60.0',
      } as PlatformReleasePlan
      const plan = bindMediaVerification(
        { ...base, digest: computePlanDigest(base) },
        {
          previewWebsiteSha: plannedWebsiteSha,
          previewDashboardSha: candidate.dashboard.sha,
          scope: {
            schemaVersion: 1,
            checks: [{ slice: 'platformContentMedia', previewEvidenceDigest: 'c'.repeat(64) }],
            cleanup: [],
          },
        },
      )
      await writeFile(candidatePath, JSON.stringify(candidate))
      await writeFile(planPath, JSON.stringify(plan))

      await createProgram({
        readMediaPreviewDeployment: async (host) => results[host as keyof typeof results],
        writeStdout: (value) => output.push(value),
      }).parseAsync([
        'node',
        'runner',
        'verify-media-preview',
        '--candidate',
        candidatePath,
        '--plan',
        planPath,
        '--json',
      ])

      const report = JSON.parse(output.join(''))
      if (match) {
        expect(report).toMatchObject({
          status: 'verified',
          planDigest: plan.digest,
          mediaScopeDigest: plan.mediaVerification!.scopeDigest,
        })
        expect(process.exitCode).toBe(previousExitCode)
      } else {
        expect(report).toEqual({
          status: 'failed',
          error: { message: 'The active Preview pair does not match the frozen media release plan.' },
        })
        expect(process.exitCode).toBe(1)
      }
    } finally {
      process.exitCode = previousExitCode
      await rm(directory, { recursive: true, force: true })
    }
  },
)
