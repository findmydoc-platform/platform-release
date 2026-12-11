import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createProgram } from '../../src/cli.js'
import { bindMediaVerification, computePlanDigest } from '../../src/platform-release/plan.js'
import { inspectMediaPreviewAliases } from '../../src/platform-release/media-preview.js'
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
    url: 'website-deployment.vercel.app',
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
    url: 'dashboard-deployment.vercel.app',
    target: null,
    readyState: 'READY',
    meta: {
      githubCommitSha: 'b'.repeat(40),
      githubCommitOrg: 'findmydoc-platform',
      githubCommitRepo: 'clinic-dashboard',
    },
  },
}

it('matches the active Preview aliases without returning provider metadata', async () => {
  const read = vi.fn(async (host: string) => results[host as keyof typeof results])

  await expect(inspectMediaPreviewAliases(candidate, read)).resolves.toEqual({
    status: 'aliases-match',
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
    inspectMediaPreviewAliases(candidate, async (host) =>
      host === 'preview.findmydoc.eu'
        ? { ...results['preview.findmydoc.eu'], ...override }
        : results['clinics.preview.findmydoc.eu'],
    ),
  ).rejects.toThrow('Website Preview deployment does not match the candidate.')
})

it('rejects invalid input without calling the deployment provider', async () => {
  const read = vi.fn()

  await expect(
    inspectMediaPreviewAliases({ ...candidate, website: { ...candidate.website, host: 'example.test' } }, read),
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
    }).parseAsync(['node', 'runner', 'inspect-media-preview', '--candidate', path, '--json'])

    expect(JSON.parse(output.join(''))).toEqual({
      status: 'aliases-match',
      schemaVersion: 1,
      website: { ...candidate.website, host: 'preview.findmydoc.eu' },
      dashboard: { ...candidate.dashboard, host: 'clinics.preview.findmydoc.eu' },
    })
    expect(read).toHaveBeenCalledTimes(2)
    expect(process.exitCode).toBe(previousExitCode)
  } finally {
    process.exitCode = previousExitCode
    await rm(directory, { recursive: true, force: true })
  }
})

const websiteRun = {
  id: 11,
  run_attempt: 2,
  workflow_id: 260584484,
  path: '.github/workflows/deploy-preview.yml',
  head_branch: 'main',
  head_sha: candidate.website.sha,
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  repository: { full_name: 'findmydoc-platform/website', id: 932977553 },
  head_repository: { full_name: 'findmydoc-platform/website', id: 932977553 },
}
const dashboardRun = {
  ...websiteRun,
  id: 22,
  run_attempt: 1,
  workflow_id: 319938160,
  path: '.github/workflows/deploy-main-preview.yml',
  // The Dashboard workflow checks out the latest main, which can differ from the triggering commit.
  head_sha: 'd'.repeat(40),
  event: 'workflow_dispatch',
  repository: { full_name: 'findmydoc-platform/clinic-dashboard', id: 1299251477 },
  head_repository: { full_name: 'findmydoc-platform/clinic-dashboard', id: 1299251477 },
}
const artifactDigest = `sha256:${'c'.repeat(64)}`

function artifact(run: typeof websiteRun, id: number) {
  return {
    id,
    name: `main-preview-deployment-v1-attempt-${run.run_attempt}`,
    expired: false,
    digest: artifactDigest,
    size_in_bytes: 420,
    workflow_run: {
      id: run.id,
      repository_id: run.repository.id,
      head_repository_id: run.head_repository.id,
      head_branch: run.head_branch,
      head_sha: run.head_sha,
    },
  }
}

function previewReceipt(run: typeof websiteRun, component: 'website' | 'dashboard') {
  return {
    schemaVersion: 1,
    repository: run.repository.full_name,
    commitSha: candidate[component].sha,
    projectName: component === 'website' ? 'findmydoc-portal' : 'clinic-dashboard',
    teamSlug: 'findmydoc',
    deploymentId: candidate[component].deploymentId,
    deploymentUrl: `https://${component}-deployment.vercel.app`,
    environment: 'preview',
    runId: String(run.id),
    runAttempt: String(run.run_attempt),
  }
}

const dashboardTip = 'e'.repeat(40)
const dashboardRepo = 'repos/findmydoc-platform/clinic-dashboard'
const dashboardMain = `${dashboardRepo}/git/ref/heads/main`
const checkoutComparison = `${dashboardRepo}/compare/${dashboardTip}...${candidate.dashboard.sha}?per_page=1`
const runComparison = `${dashboardRepo}/compare/${dashboardTip}...${dashboardRun.head_sha}?per_page=1`
const queuedRunComparison = `${dashboardRepo}/compare/${candidate.dashboard.sha}...${dashboardRun.head_sha}?per_page=1`

function mainRef(sha: string) {
  return { ref: 'refs/heads/main', object: { type: 'commit', sha } }
}

function ancestorComparison(tip: string, ancestor: string) {
  return {
    status: 'behind',
    base_commit: { sha: tip },
    merge_base_commit: { sha: ancestor },
    ahead_by: 0,
    behind_by: 1,
  }
}

function gitHubPreviewFixture() {
  const paths = {
    'repos/findmydoc-platform/website/git/ref/heads/main': mainRef(candidate.website.sha),
    [dashboardMain]: mainRef(dashboardTip),
    [checkoutComparison]: ancestorComparison(dashboardTip, candidate.dashboard.sha),
    [runComparison]: { ...ancestorComparison(dashboardTip, dashboardRun.head_sha), behind_by: 2 },
    [queuedRunComparison]: ancestorComparison(candidate.dashboard.sha, dashboardRun.head_sha),
    'repos/findmydoc-platform/website/actions/runs/11': websiteRun,
    'repos/findmydoc-platform/clinic-dashboard/actions/runs/22': dashboardRun,
    'repos/findmydoc-platform/website/actions/runs/11/artifacts?name=main-preview-deployment-v1-attempt-2': {
      total_count: 1,
      artifacts: [artifact(websiteRun, 111)],
    },
    'repos/findmydoc-platform/clinic-dashboard/actions/runs/22/artifacts?name=main-preview-deployment-v1-attempt-1': {
      total_count: 1,
      artifacts: [artifact(dashboardRun, 222)],
    },
  } as Record<string, unknown>
  const receipts = {
    'repos/findmydoc-platform/website/actions/artifacts/111/zip': previewReceipt(websiteRun, 'website'),
    'repos/findmydoc-platform/clinic-dashboard/actions/artifacts/222/zip': previewReceipt(dashboardRun, 'dashboard'),
  } as Record<string, unknown>
  return {
    paths,
    receipts,
    request: vi.fn(async (path: string) => {
      if (!Object.hasOwn(paths, path)) throw new Error('Unexpected GitHub request')
      return paths[path]
    }),
    readReceiptArchive: vi.fn(async (path: string, digest: string) => {
      if (!Object.hasOwn(receipts, path) || digest !== artifactDigest) throw new Error('Unexpected GitHub download')
      return receipts[path]
    }),
  }
}

async function inspectWithCI(
  github: ReturnType<typeof gitHubPreviewFixture>,
  args = ['--website-run', '11', '--dashboard-run', '22'],
  readDeployment = vi.fn(async (host: string) => results[host as keyof typeof results]),
) {
  const directory = await mkdtemp(join(tmpdir(), 'media-preview-ci-'))
  const output: string[] = []
  const previousExitCode = process.exitCode
  try {
    const path = join(directory, 'candidate.json')
    await writeFile(path, JSON.stringify(candidate))
    await createProgram({
      readMediaPreviewDeployment: readDeployment,
      mediaPreviewGitHub: github,
      writeStdout: (value) => output.push(value),
    }).parseAsync(['node', 'runner', 'inspect-media-preview', '--candidate', path, ...args, '--json'])
    return JSON.parse(output.join('')) as unknown
  } finally {
    process.exitCode = previousExitCode
    await rm(directory, { recursive: true, force: true })
  }
}

it.each([
  { ...mainRef(dashboardTip), ref: 'refs/tags/main' },
  { ...mainRef(dashboardTip), object: { type: 'tag', sha: dashboardTip } },
  mainRef('main'),
  null,
])('fails closed without an exact main branch commit (%j)', async (ref) => {
  const github = gitHubPreviewFixture()
  github.paths[dashboardMain] = ref
  await expect(inspectWithCI(github)).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Clinic Dashboard Preview main branch could not be resolved.' },
  })
})

it.each([
  [runComparison, { status: 'diverged' }],
  [checkoutComparison, { status: 'ahead' }],
  [checkoutComparison, { base_commit: { sha: 'f'.repeat(40) } }],
  [runComparison, { merge_base_commit: { sha: candidate.dashboard.sha } }],
  [checkoutComparison, { ahead_by: 1 }],
  [runComparison, { behind_by: 0 }],
  [queuedRunComparison, { status: 'ahead' }],
] as const)('rejects unproven main ancestry for the run or checkout at %s (%j)', async (path, override) => {
  const github = gitHubPreviewFixture()
  Object.assign(github.paths[path] as object, override)
  await expect(inspectWithCI(github)).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Clinic Dashboard Preview commit ancestry could not be verified on main.' },
  })
})

it('requires the Website checkout to equal the triggering commit even if both are on main', async () => {
  const github = gitHubPreviewFixture()
  const run = { ...websiteRun, head_sha: 'f'.repeat(40) }
  github.paths[websiteRunPath] = run
  github.paths[websiteArtifactList] = { total_count: 1, artifacts: [artifact(run, 111)] }
  github.paths[`repos/findmydoc-platform/website/compare/${candidate.website.sha}...${run.head_sha}?per_page=1`] =
    ancestorComparison(candidate.website.sha, run.head_sha)

  await expect(inspectWithCI(github)).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Website Preview checkout does not match the workflow run.' },
  })
})

it('matches both immutable active Preview deployments to exact trusted workflow artifacts', async () => {
  await expect(inspectWithCI(gitHubPreviewFixture())).resolves.toEqual({
    status: 'ci-receipts-match',
    schemaVersion: 1,
    website: {
      ...candidate.website,
      host: 'preview.findmydoc.eu',
      deploymentUrl: 'https://website-deployment.vercel.app',
      github: { runId: 11, runAttempt: 2, artifactId: 111 },
    },
    dashboard: {
      ...candidate.dashboard,
      host: 'clinics.preview.findmydoc.eu',
      deploymentUrl: 'https://dashboard-deployment.vercel.app',
      github: { runId: 22, runAttempt: 1, artifactId: 222 },
    },
  })
})

const websiteRunPath = 'repos/findmydoc-platform/website/actions/runs/11'
const websiteArtifactList = `${websiteRunPath}/artifacts?name=main-preview-deployment-v1-attempt-2`
const websiteArchive = 'repos/findmydoc-platform/website/actions/artifacts/111/zip'

it.each([
  { head_branch: 'feature/preview' },
  { path: '.github/workflows/other.yml' },
  { workflow_id: 23 },
  { event: 'pull_request' },
  { conclusion: 'failure' },
  { status: 'in_progress' },
  { head_repository: { full_name: 'example/website', id: 8 } },
])('rejects a run outside the successful canonical main workflow (%j)', async (override) => {
  const github = gitHubPreviewFixture()
  github.paths[websiteRunPath] = { ...websiteRun, ...override }

  await expect(inspectWithCI(github)).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Website Preview GitHub run is not a successful canonical main workflow.' },
  })
  expect(github.readReceiptArchive).not.toHaveBeenCalledWith(websiteArchive, artifactDigest)
})

it.each([
  { artifacts: [] },
  { artifacts: [artifact(websiteRun, 111), artifact(websiteRun, 112)] },
  { artifacts: [{ ...artifact(websiteRun, 111), expired: true }] },
  { artifacts: [{ ...artifact(websiteRun, 111), name: 'main-preview-deployment-v1-attempt-1' }] },
  { artifacts: [{ ...artifact(websiteRun, 111), workflow_run: { id: 8 } }] },
])('rejects missing, duplicate, expired or out-of-run artifacts (%j)', async ({ artifacts }) => {
  const github = gitHubPreviewFixture()
  github.paths[websiteArtifactList] = { total_count: artifacts.length, artifacts }

  await expect(inspectWithCI(github)).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Website Preview GitHub artifact is missing, expired, or ambiguous.' },
  })
  expect(github.readReceiptArchive).not.toHaveBeenCalledWith(websiteArchive, artifactDigest)
})

it.each([
  { deploymentId: 'dpl_differentBuildOfSameCommit' },
  { deploymentUrl: 'https://other-website-deployment.vercel.app' },
  { commitSha: 'c'.repeat(40) },
  { projectName: 'other-website-project' },
  { teamSlug: 'other-team' },
  { environment: 'production' },
  { runAttempt: '1' },
  { extra: 'unexpected' },
])('rejects a receipt that does not identify the exact candidate (%j)', async (override) => {
  const github = gitHubPreviewFixture()
  github.receipts[websiteArchive] = { ...previewReceipt(websiteRun, 'website'), ...override }

  await expect(inspectWithCI(github)).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Website Preview GitHub receipt does not match the candidate.' },
  })
})

it('rejects evidence from an attempt superseded during inspection', async () => {
  const github = gitHubPreviewFixture()
  const request = github.request.getMockImplementation()!
  let websiteReads = 0
  github.request.mockImplementation(async (path) =>
    path === websiteRunPath && ++websiteReads > 1 ? { ...websiteRun, run_attempt: 3 } : request(path),
  )

  await expect(inspectWithCI(github)).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Website Preview GitHub run changed during inspection.' },
  })
})

it('requires both GitHub run IDs before looking up artifacts', async () => {
  const github = gitHubPreviewFixture()

  await expect(inspectWithCI(github, ['--website-run', '11'])).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Supply both positive GitHub Preview run IDs.' },
  })
  expect(github.request).not.toHaveBeenCalled()
})

it('does not report matching CI evidence after the active alias moves during inspection', async () => {
  const github = gitHubPreviewFixture()
  let websiteReads = 0
  const readDeployment = vi.fn(async (host: string) => {
    if (host === 'preview.findmydoc.eu' && ++websiteReads > 1) {
      return { ...results[host], id: 'dpl_newWebsite' }
    }
    return results[host as keyof typeof results]
  })

  await expect(inspectWithCI(github, undefined, readDeployment)).resolves.toMatchObject({
    status: 'failed',
    error: { message: 'Website Preview deployment does not match the candidate.' },
  })
})

it('cannot use a rebuilt Preview at the same revision as release approval evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'media-preview-plan-'))
  const output: string[] = []
  const previousExitCode = process.exitCode
  try {
    const candidatePath = join(directory, 'candidate.json')
    const planPath = join(directory, 'plan.json')
    const base = {
      schemaVersion: 2,
      repositories: {
        website: { targetSha: candidate.website.sha, pullRequests: [] },
        dashboard: { targetSha: candidate.dashboard.sha, pullRequests: [] },
      },
      version: 'v0.60.0',
    } as PlatformReleasePlan
    const plan = bindMediaVerification(
      { ...base, digest: computePlanDigest(base) },
      {
        previewWebsiteSha: candidate.website.sha,
        previewDashboardSha: candidate.dashboard.sha,
        previewWebsiteDeploymentId: candidate.website.deploymentId,
        previewDashboardDeploymentId: candidate.dashboard.deploymentId,
        scope: {
          schemaVersion: 1,
          checks: [{ slice: 'platformContentMedia', previewEvidenceDigest: 'c'.repeat(64) }],
          cleanup: [],
        },
      },
    )
    const rebuiltWebsiteId = 'dpl_rebuiltWebsite'
    await writeFile(
      candidatePath,
      JSON.stringify({ ...candidate, website: { ...candidate.website, deploymentId: rebuiltWebsiteId } }),
    )
    await writeFile(planPath, JSON.stringify(plan))
    const read = vi.fn(async (host: string) =>
      host === 'preview.findmydoc.eu'
        ? { ...results['preview.findmydoc.eu'], id: rebuiltWebsiteId }
        : results['clinics.preview.findmydoc.eu'],
    )

    const inspect = (command: string) =>
      createProgram({
        readMediaPreviewDeployment: read,
        writeStdout: (value) => output.push(value),
        writeStderr: () => undefined,
      }).parseAsync(['node', 'runner', command, '--candidate', candidatePath, '--plan', planPath, '--json'])

    await expect(inspect('verify-media-preview')).rejects.toMatchObject({ code: 'commander.unknownCommand' })
    await expect(inspect('inspect-media-preview')).rejects.toMatchObject({ code: 'commander.unknownOption' })

    expect(read).not.toHaveBeenCalled()
    expect(output).toEqual([])
  } finally {
    process.exitCode = previousExitCode
    await rm(directory, { recursive: true, force: true })
  }
})
