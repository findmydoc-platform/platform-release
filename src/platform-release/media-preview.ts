import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { inspectMediaPreviewGitHubReceipt, type MediaPreviewGitHubSource } from './media-preview-github.js'

const execFileAsync = promisify(execFile)
const preview = {
  website: {
    label: 'Website',
    host: 'preview.findmydoc.eu',
    projectId: 'prj_J8dOCr0Ft97TlCAUnbpdHG29Vtgx',
    projectName: 'findmydoc-portal',
    repository: 'website',
    workflow: '.github/workflows/deploy-preview.yml',
    workflowId: 260584484,
  },
  dashboard: {
    label: 'Clinic Dashboard',
    host: 'clinics.preview.findmydoc.eu',
    projectId: 'prj_4PP7GF9g7nS7aIZNSGzY7BEuNfI4',
    projectName: 'clinic-dashboard',
    repository: 'clinic-dashboard',
    workflow: '.github/workflows/deploy-main-preview.yml',
    workflowId: 319938160,
  },
} as const

type Component = keyof typeof preview
type DeploymentReader = (host: string) => Promise<unknown>
type CandidateDeployment = { deploymentId: string; sha: string }
type GitHubPreviewEvidence = { source: MediaPreviewGitHubSource; runIds: Record<Component, number> }
const revisionPattern = /^[0-9a-f]{40}$/
const idPattern = /^dpl_[A-Za-z0-9]+$/
const githubRunIdPattern = /^[1-9][0-9]*$/
const vercelDeploymentHostname = /^[a-z0-9][a-z0-9-]*\.vercel\.app$/

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function deploymentIdentity(value: unknown): CandidateDeployment {
  const deployment = record(value)
  if (
    !deployment ||
    Object.keys(deployment).length !== 2 ||
    typeof deployment.deploymentId !== 'string' ||
    !idPattern.test(deployment.deploymentId) ||
    typeof deployment.sha !== 'string' ||
    !revisionPattern.test(deployment.sha)
  ) {
    throw new Error('Invalid media Preview candidate.')
  }
  return { deploymentId: deployment.deploymentId, sha: deployment.sha }
}

export function mediaPreviewRunIds(website?: string, dashboard?: string) {
  if (website === undefined && dashboard === undefined) return undefined
  if (
    !website ||
    !dashboard ||
    !githubRunIdPattern.test(website) ||
    !githubRunIdPattern.test(dashboard) ||
    !Number.isSafeInteger(Number(website)) ||
    !Number.isSafeInteger(Number(dashboard))
  ) {
    throw new Error('Supply both positive GitHub Preview run IDs.')
  }
  return { website: Number(website), dashboard: Number(dashboard) }
}

export async function inspectMediaPreviewAliases(
  value: unknown,
  readDeployment: DeploymentReader,
  evidence?: GitHubPreviewEvidence,
) {
  const candidate = record(value)
  if (!candidate || candidate.schemaVersion !== 1 || Object.keys(candidate).length !== 3)
    throw new Error('Invalid media Preview candidate.')
  const website = deploymentIdentity(candidate.website)
  const dashboard = deploymentIdentity(candidate.dashboard)
  if (website.deploymentId === dashboard.deploymentId) throw new Error('Invalid media Preview candidate.')

  async function readActive(component: Component, expected: CandidateDeployment) {
    const target = preview[component]
    const deployment = record(await readDeployment(target.host))
    const metadata = record(deployment?.meta)
    if (
      deployment?.id !== expected.deploymentId ||
      deployment.projectId !== target.projectId ||
      (deployment.target !== null && deployment.target !== 'preview') ||
      deployment.readyState !== 'READY' ||
      metadata?.githubCommitOrg !== 'findmydoc-platform' ||
      metadata.githubCommitRepo !== target.repository ||
      metadata.githubCommitSha !== expected.sha
    ) {
      throw new Error(`${target.label} Preview deployment does not match the candidate.`)
    }
    return deployment
  }

  function immutableUrl(component: Component, deployment: Record<string, unknown>) {
    if (typeof deployment.url !== 'string' || !vercelDeploymentHostname.test(deployment.url)) {
      throw new Error(`${preview[component].label} Preview does not report an immutable deployment URL.`)
    }
    return `https://${deployment.url}`
  }

  const [activeWebsite, activeDashboard] = await Promise.all([
    readActive('website', website),
    readActive('dashboard', dashboard),
  ])
  const websiteAlias = { ...website, host: preview.website.host }
  const dashboardAlias = { ...dashboard, host: preview.dashboard.host }
  if (!evidence) {
    return { status: 'aliases-match', schemaVersion: 1, website: websiteAlias, dashboard: dashboardAlias } as const
  }

  const websiteUrl = immutableUrl('website', activeWebsite)
  const dashboardUrl = immutableUrl('dashboard', activeDashboard)
  const [websiteReceipt, dashboardReceipt] = await Promise.all([
    inspectMediaPreviewGitHubReceipt(
      preview.website,
      { ...website, deploymentUrl: websiteUrl },
      evidence.runIds.website,
      evidence.source,
    ),
    inspectMediaPreviewGitHubReceipt(
      preview.dashboard,
      { ...dashboard, deploymentUrl: dashboardUrl },
      evidence.runIds.dashboard,
      evidence.source,
    ),
  ])
  const [currentWebsite, currentDashboard] = await Promise.all([
    readActive('website', website),
    readActive('dashboard', dashboard),
  ])
  if (
    immutableUrl('website', currentWebsite) !== websiteUrl ||
    immutableUrl('dashboard', currentDashboard) !== dashboardUrl
  ) {
    throw new Error('Preview immutable deployment URLs changed during GitHub receipt inspection.')
  }
  return {
    status: 'ci-receipts-match',
    schemaVersion: 1,
    website: { ...websiteAlias, deploymentUrl: websiteUrl, github: websiteReceipt },
    dashboard: { ...dashboardAlias, deploymentUrl: dashboardUrl, github: dashboardReceipt },
  } as const
}

export async function readVercelPreviewDeployment(host: string, globalConfig?: string): Promise<unknown> {
  if (host !== preview.website.host && host !== preview.dashboard.host) throw new Error('Unknown media Preview host.')
  const config = globalConfig ? ['--global-config', globalConfig] : []
  try {
    const { stdout } = await execFileAsync(
      'vercel',
      [...config, 'api', `/v13/deployments/${host}`, '--scope', 'findmydoc', '--raw', '--non-interactive'],
      {
        env: { HOME: process.env.HOME, PATH: process.env.PATH, VERCEL_TOKEN: process.env.VERCEL_TOKEN },
        timeout: 15_000,
      },
    )
    return JSON.parse(stdout) as unknown
  } catch {
    throw new Error('Vercel Preview deployment metadata is unavailable.')
  }
}
