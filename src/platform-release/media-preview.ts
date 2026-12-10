import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const preview = {
  website: {
    label: 'Website',
    host: 'preview.findmydoc.eu',
    projectId: 'prj_J8dOCr0Ft97TlCAUnbpdHG29Vtgx',
    repository: 'website',
  },
  dashboard: {
    label: 'Clinic Dashboard',
    host: 'clinics.preview.findmydoc.eu',
    projectId: 'prj_4PP7GF9g7nS7aIZNSGzY7BEuNfI4',
    repository: 'clinic-dashboard',
  },
} as const

type Component = keyof typeof preview
type DeploymentReader = (host: string) => Promise<unknown>
const revisionPattern = /^[0-9a-f]{40}$/
const idPattern = /^dpl_[A-Za-z0-9]+$/

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function deploymentIdentity(value: unknown): { deploymentId: string; sha: string } {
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

export async function inspectMediaPreviewAliases(value: unknown, readDeployment: DeploymentReader) {
  const candidate = record(value)
  if (!candidate || candidate.schemaVersion !== 1 || Object.keys(candidate).length !== 3)
    throw new Error('Invalid media Preview candidate.')
  const website = deploymentIdentity(candidate.website)
  const dashboard = deploymentIdentity(candidate.dashboard)
  if (website.deploymentId === dashboard.deploymentId) throw new Error('Invalid media Preview candidate.')

  async function check(component: Component, expected: { deploymentId: string; sha: string }) {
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
    return { ...expected, host: target.host }
  }

  const [matchedWebsite, matchedDashboard] = await Promise.all([
    check('website', website),
    check('dashboard', dashboard),
  ])
  return { status: 'aliases-match', schemaVersion: 1, website: matchedWebsite, dashboard: matchedDashboard } as const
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
