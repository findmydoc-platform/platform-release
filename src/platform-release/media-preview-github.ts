import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { api, githubChildEnvironment } from './github.js'

const execFileAsync = promisify(execFile)
const receiptFilename = 'main-preview-deployment.json'
const archiveLimit = 16_384
const receiptLimit = 8_192
const receiptKeys = [
  'schemaVersion',
  'repository',
  'commitSha',
  'projectName',
  'teamSlug',
  'deploymentId',
  'deploymentUrl',
  'environment',
  'runId',
  'runAttempt',
]

export type MediaPreviewGitHubSource = {
  request: (path: string) => Promise<unknown>
  readReceiptArchive: (path: string, digest: string) => Promise<unknown>
}

type PreviewTarget = { label: string; repository: string; projectName: string; workflow: string; workflowId: number }
type PreviewDeployment = { deploymentId: string; deploymentUrl: string; sha: string }

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function trustedRun(value: unknown, target: PreviewTarget, repositoryName: string, runId: number) {
  const run = record(value)
  const repository = record(run?.repository)
  const headRepository = record(run?.head_repository)
  if (
    run?.id !== runId ||
    !positiveInteger(run.run_attempt) ||
    run.path !== target.workflow ||
    run.workflow_id !== target.workflowId ||
    run.head_branch !== 'main' ||
    typeof run.head_sha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(run.head_sha) ||
    (run.event !== 'push' && run.event !== 'workflow_dispatch') ||
    run.status !== 'completed' ||
    run.conclusion !== 'success' ||
    repository?.full_name !== repositoryName ||
    !positiveInteger(repository.id) ||
    headRepository?.full_name !== repositoryName ||
    headRepository.id !== repository.id
  ) {
    throw new Error(`${target.label} Preview GitHub run is not a successful canonical main workflow.`)
  }
  return { attempt: run.run_attempt, headSha: run.head_sha, repositoryId: repository.id }
}

async function verifyMainHistory(
  target: PreviewTarget,
  repository: string,
  runSha: string,
  checkoutSha: string,
  source: MediaPreviewGitHubSource,
) {
  // Only Dashboard checks out the latest main when a queued deployment starts.
  if (!/^[0-9a-f]{40}$/.test(checkoutSha) || (runSha !== checkoutSha && target.repository !== 'clinic-dashboard')) {
    throw new Error(`${target.label} Preview checkout does not match the workflow run.`)
  }
  const branch = record(await source.request(`repos/${repository}/git/ref/heads/main`))
  const tip = record(branch?.object)
  if (
    branch?.ref !== 'refs/heads/main' ||
    tip?.type !== 'commit' ||
    typeof tip.sha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(tip.sha)
  ) {
    throw new Error(`${target.label} Preview main branch could not be resolved.`)
  }

  async function requireAncestor(sha: string, base: string) {
    if (sha === base) return
    const comparison = record(await source.request(`repos/${repository}/compare/${base}...${sha}?per_page=1`))
    if (
      comparison?.status !== 'behind' ||
      comparison.ahead_by !== 0 ||
      !positiveInteger(comparison.behind_by) ||
      record(comparison.base_commit)?.sha !== base ||
      record(comparison.merge_base_commit)?.sha !== sha
    ) {
      throw new Error(`${target.label} Preview commit ancestry could not be verified on main.`)
    }
  }

  await requireAncestor(runSha, tip.sha)
  if (checkoutSha !== runSha && checkoutSha !== tip.sha) {
    await requireAncestor(checkoutSha, tip.sha)
    await requireAncestor(runSha, checkoutSha)
  }
}

export async function inspectMediaPreviewGitHubReceipt(
  target: PreviewTarget,
  expected: PreviewDeployment,
  runId: number,
  source: MediaPreviewGitHubSource,
) {
  if (!positiveInteger(runId)) throw new Error('Invalid GitHub Preview run ID.')
  const repository = `findmydoc-platform/${target.repository}`
  const runPath = `repos/${repository}/actions/runs/${runId}`
  const run = trustedRun(await source.request(runPath), target, repository, runId)
  await verifyMainHistory(target, repository, run.headSha, expected.sha, source)
  const name = `main-preview-deployment-v1-attempt-${run.attempt}`
  const listing = record(await source.request(`${runPath}/artifacts?name=${name}`))
  const artifacts = listing?.artifacts
  const artifact = Array.isArray(artifacts) && artifacts.length === 1 ? record(artifacts[0]) : undefined
  const artifactRun = record(artifact?.workflow_run)
  if (
    listing?.total_count !== 1 ||
    artifact?.name !== name ||
    !positiveInteger(artifact.id) ||
    !positiveInteger(artifact.size_in_bytes) ||
    artifact.size_in_bytes > archiveLimit ||
    typeof artifact.digest !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(artifact.digest) ||
    artifact.expired !== false ||
    artifactRun?.id !== runId ||
    artifactRun.repository_id !== run.repositoryId ||
    artifactRun.head_repository_id !== run.repositoryId ||
    artifactRun.head_branch !== 'main' ||
    artifactRun.head_sha !== run.headSha
  ) {
    throw new Error(`${target.label} Preview GitHub artifact is missing, expired, or ambiguous.`)
  }
  const archivePath = `repos/${repository}/actions/artifacts/${artifact.id}/zip`
  const receipt = record(await source.readReceiptArchive(archivePath, artifact.digest))
  if (
    !receipt ||
    Object.keys(receipt).length !== receiptKeys.length ||
    !receiptKeys.every((key) => Object.hasOwn(receipt, key)) ||
    receipt.schemaVersion !== 1 ||
    receipt.repository !== repository ||
    receipt.commitSha !== expected.sha ||
    receipt.projectName !== target.projectName ||
    receipt.teamSlug !== 'findmydoc' ||
    receipt.deploymentId !== expected.deploymentId ||
    receipt.deploymentUrl !== expected.deploymentUrl ||
    receipt.environment !== 'preview' ||
    receipt.runId !== String(runId) ||
    receipt.runAttempt !== String(run.attempt)
  ) {
    throw new Error(`${target.label} Preview GitHub receipt does not match the candidate.`)
  }
  const current = trustedRun(await source.request(runPath), target, repository, runId)
  if (current.attempt !== run.attempt || current.headSha !== run.headSha || current.repositoryId !== run.repositoryId) {
    throw new Error(`${target.label} Preview GitHub run changed during inspection.`)
  }
  return { runId, runAttempt: run.attempt, artifactId: artifact.id }
}

export const nativeMediaPreviewGitHubSource: MediaPreviewGitHubSource = {
  async request(path) {
    try {
      return await api<unknown>(path)
    } catch {
      throw new Error('GitHub Preview workflow metadata is unavailable.')
    }
  },
  async readReceiptArchive(path, digest) {
    const directory = await mkdtemp(join(tmpdir(), 'fmd-preview-receipt-'))
    try {
      const { stdout: bytes } = await execFileAsync('gh', ['api', '--hostname', 'github.com', path], {
        encoding: 'buffer',
        env: githubChildEnvironment(),
        maxBuffer: archiveLimit,
        timeout: 15_000,
      })
      if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) {
        throw new Error('GitHub Preview receipt archive digest does not match.')
      }
      const archive = join(directory, 'receipt.zip')
      await writeFile(archive, bytes, { mode: 0o600 })
      const options = {
        encoding: 'utf8' as const,
        env: { PATH: process.env.PATH, LC_ALL: 'C' },
        maxBuffer: receiptLimit,
        timeout: 5_000,
      }
      const { stdout: members } = await execFileAsync('unzip', ['-Z', '-1', archive], options)
      if (members !== `${receiptFilename}\n`) throw new Error('Expected exactly one GitHub Preview receipt.')
      const { stdout } = await execFileAsync('unzip', ['-p', archive, receiptFilename], options)
      return JSON.parse(stdout) as unknown
    } catch {
      throw new Error('GitHub Preview receipt archive could not be verified.')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
}
