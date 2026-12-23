import crypto from 'crypto'
import { config } from '../config'
import { execInContainer } from './docker'

// ─── JWT ─────────────────────────────────────────────────────────────────────

function createAppJWT(): string {
  if (!config.githubAppId || !config.githubPrivateKey) {
    throw new Error('GITHUB_APP_ID and GITHUB_PRIVATE_KEY are required')
  }

  const privateKey = config.githubPrivateKey
  const now = Math.floor(Date.now() / 1000)

  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({
    iat: now - 60,
    exp: now + 600, // 10 minutes max
    iss: config.githubAppId,
  })).toString('base64url')

  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), privateKey)
  return `${header}.${payload}.${signature.toString('base64url')}`
}

// ─── Installation token ──────────────────────────────────────────────────────

/**
 * Get a short-lived installation access token for a repo (owner/repo format).
 * Pass `permissions` to downscope the token (e.g. `{ contents: 'write' }`).
 * Tokens without a permissions override inherit all app permissions — always
 * pass an explicit scope so container tokens cannot create PRs.
 */
export async function getInstallationToken(repo: string, permissions?: Record<string, string>): Promise<string> {
  const jwt = createAppJWT()

  // Look up installation ID for this repo
  const installRes = await fetch(`https://api.github.com/repos/${repo}/installation`, {
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (!installRes.ok) {
    const body = await installRes.text()
    throw new Error(`Failed to get installation for ${repo}: ${installRes.status} ${body}`)
  }
  const { id: installationId } = await installRes.json() as { id: number }

  // Create access token scoped to this installation (and optionally to specific permissions)
  const tokenRes = await fetch(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: permissions ? JSON.stringify({ permissions }) : undefined,
  })
  if (!tokenRes.ok) {
    const body = await tokenRes.text()
    throw new Error(`Failed to create installation token: ${tokenRes.status} ${body}`)
  }
  const { token } = await tokenRes.json() as { token: string }

  console.log(`[github] Generated installation token for ${repo}`)
  return token
}

// ─── Container credential setup ─────────────────────────────────────────────

/** Configure git credentials in a running container using a GitHub installation token */
export async function setupGitCredentials(containerId: string, token: string, logTag: string, log?: (line: string) => void): Promise<void> {
  await execInContainer(containerId, [
    'sh', '-c',
    `git config --global credential.helper '!f() { echo "username=x-access-token"; echo "password=${token}"; }; f'`,
  ], logTag)
  const msg = `[git ${logTag}] Credentials configured`
  console.log(msg)
  log?.('git credentials configured')
}

/** Clone a GitHub repo into /workspace if not already cloned (uses credentials already configured in container) */
export async function cloneRepoIfNeeded(containerId: string, repo: string, logTag: string, log?: (line: string) => void): Promise<void> {
  const t = `[git ${logTag}]`
  const hasRepo = await execInContainer(containerId, ['test', '-d', '/workspace/.git'], logTag).then(() => true, () => false)
  if (hasRepo) {
    console.log(`${t} Repo already present in /workspace, skipping clone`)
    log?.(`repo ${repo} already present, skipping clone`)
    return
  }
  await execInContainer(containerId, [
    'git', 'clone', `https://github.com/${repo}.git`, '/workspace',
  ], logTag)
  console.log(`${t} Cloned ${repo} into /workspace`)
  log?.(`cloned ${repo}`)
}

/** Configure git user.name and user.email in a running container */
export async function setupGitIdentity(containerId: string, logTag: string, log?: (line: string) => void): Promise<void> {
  await execInContainer(containerId, ['git', 'config', '--global', 'user.name', config.githubCommitName], logTag)
  await execInContainer(containerId, ['git', 'config', '--global', 'user.email', config.githubCommitEmail], logTag)
  console.log(`[git ${logTag}] Identity configured`)
  log?.('git identity configured')
}

// ─── Worktree management ─────────────────────────────────────────────────────

const WORKTREE_BASE = '/workspace/.worktrees'

/** Return the worktree path for a ticket */
export function worktreePath(ticketId: string): string {
  return `${WORKTREE_BASE}/q/${ticketId}`
}

/**
 * Ensure a worktree exists for this ticket, creating one if needed.
 * - New ticket: fetch latest, create worktree from origin default branch
 * - Re-opened ticket (branch exists on remote): fetch + recreate worktree from remote branch
 * - Paused ticket (worktree still exists): no-op
 */
export async function ensureWorktree(containerId: string, ticketId: string, logTag: string, log?: (line: string) => void): Promise<string> {
  const t = `[git ${logTag}]`
  const wt = worktreePath(ticketId)
  const branch = `q/${ticketId}`

  // If worktree already exists (paused ticket), just return the path
  const exists = await execInContainer(containerId, ['test', '-d', wt], logTag).then(() => true, () => false)
  if (exists) {
    console.log(`${t} Worktree already exists at ${wt}`)
    log?.(`worktree already exists at ${wt}`)
    return wt
  }

  // Fetch latest from origin
  log?.('fetching from origin...')
  await execInContainer(containerId, ['git', '-C', '/workspace', 'fetch', 'origin'], logTag)

  // Check if the branch exists on remote (re-opened ticket)
  const remoteBranchExists = await execInContainer(containerId, [
    'git', '-C', '/workspace', 'rev-parse', '--verify', `refs/remotes/origin/${branch}`,
  ], logTag).then(() => true, () => false)

  // Ensure parent directory exists
  await execInContainer(containerId, ['mkdir', '-p', `${WORKTREE_BASE}/q`], logTag)

  if (remoteBranchExists) {
    // Re-opened / container restart: create worktree tracking the existing remote branch.
    // Prune stale worktree metadata, then delete local branch if it exists (ignore error),
    // and create a fresh worktree from the remote branch.  This handles both the "paused
    // ticket where only the worktree dir is missing" and the "fresh container after restart"
    // cases without a fragile try/catch cascade.
    await execInContainer(containerId, [
      'git', '-C', '/workspace', 'worktree', 'prune',
    ], logTag)
    // Delete local branch if present so worktree add -b doesn't complain
    await execInContainer(containerId, [
      'git', '-C', '/workspace', 'branch', '-D', branch,
    ], logTag).catch(() => { /* branch may not exist locally — that's fine */ })
    await execInContainer(containerId, [
      'git', '-C', '/workspace', 'worktree', 'add', '-b', branch, wt, `origin/${branch}`,
    ], logTag)
    console.log(`${t} Recreated worktree for ${branch} from remote`)
    log?.(`recreated worktree for ${branch} from remote`)
  } else {
    // New ticket (or restarted container where branch was never pushed):
    // prune stale worktree metadata and delete local branch if present,
    // then create worktree from default branch.
    await execInContainer(containerId, [
      'git', '-C', '/workspace', 'worktree', 'prune',
    ], logTag)
    await execInContainer(containerId, [
      'git', '-C', '/workspace', 'branch', '-D', branch,
    ], logTag).catch(() => { /* branch may not exist yet — that's fine */ })
    const defaultBranch = await execInContainer(containerId, [
      'git', '-C', '/workspace', 'symbolic-ref', 'refs/remotes/origin/HEAD',
    ], logTag).then(
      ref => ref.trim().replace('refs/remotes/origin/', ''),
      () => 'master',
    )
    await execInContainer(containerId, [
      'git', '-C', '/workspace', 'worktree', 'add', '-b', branch, wt, `origin/${defaultBranch}`,
    ], logTag)
    console.log(`${t} Created worktree for ${branch} from ${defaultBranch}`)
    log?.(`created worktree for ${branch} from ${defaultBranch}`)
  }

  return wt
}

/** Commit any dirty state and push the ticket's worktree before container teardown */
export async function pushWorktree(containerId: string, ticketId: string, logTag: string, log?: (line: string) => void): Promise<void> {
  const wt = worktreePath(ticketId)
  const branch = `q/${ticketId}`
  const t = `[git ${logTag}]`

  const exists = await execInContainer(containerId, ['test', '-d', wt], logTag).then(() => true, () => false)
  if (!exists) return

  // Commit any uncommitted changes
  const status = await execInContainer(containerId, ['git', '-C', wt, 'status', '--porcelain'], logTag)
  if (status.trim().length > 0) {
    await execInContainer(containerId, ['git', '-C', wt, 'add', '-A'], logTag)
    await execInContainer(containerId, [
      'git', '-C', wt, 'commit', '-m', 'wip: auto-save before container stop',
    ], logTag)
    console.log(`${t} Auto-committed dirty worktree`)
    log?.('auto-committed dirty worktree')
  }

  // Check if there's anything to push
  const localHead = await execInContainer(containerId, [
    'git', '-C', wt, 'rev-parse', 'HEAD',
  ], logTag).catch(() => '')
  if (!localHead.trim()) return // no commits at all

  const remoteHead = await execInContainer(containerId, [
    'git', '-C', wt, 'rev-parse', `origin/${branch}`,
  ], logTag).catch(() => '')

  if (localHead.trim() === remoteHead.trim()) return // already up to date

  log?.(`pushing ${branch}...`)
  await execInContainer(containerId, [
    'git', '-C', wt, 'push', '-u', 'origin', branch,
  ], logTag)
  console.log(`${t} Pushed worktree branch ${branch}`)
  log?.(`pushed ${branch}`)
}

// ─── Pull request creation ────────────────────────────────────────────────────

/**
 * Check if the ticket's branch has commits ahead of the repo default branch,
 * and if so create a pull request via GitHub API (run by q, never inside a container).
 *
 * The token used here is scoped to `pull_requests: write` only — it is never
 * passed to a container, so Claude cannot use it.
 *
 * Returns the PR html_url if a PR was created/found, null if there was nothing to do.
 */
export async function maybeCreatePullRequest(
  repo: string,
  ticketId: string,
  body: string,
): Promise<string | null> {
  if (!config.githubAppId || !config.githubPrivateKey) return null

  const branch = `q/${ticketId}`
  // q creates PRs — scope to pull_requests only (never goes to container)
  const token = await getInstallationToken(repo, { pull_requests: 'write', contents: 'read' })

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  }

  // Get default branch
  const repoRes = await fetch(`https://api.github.com/repos/${repo}`, { headers })
  if (!repoRes.ok) throw new Error(`Failed to get repo info: ${repoRes.status}`)
  const { default_branch: defaultBranch } = await repoRes.json() as { default_branch: string }

  // Compare branch against default — gives us ahead_by (guard) + commits (for title)
  const compareRes = await fetch(
    `https://api.github.com/repos/${repo}/compare/${defaultBranch}...${branch}`,
    { headers },
  )
  if (!compareRes.ok) {
    if (compareRes.status === 404) return null // branch doesn't exist on remote
    throw new Error(`Failed to compare branches: ${compareRes.status}`)
  }
  const compare = await compareRes.json() as { ahead_by: number; commits: Array<{ commit: { message: string } }> }
  if (compare.ahead_by === 0 || compare.commits.length === 0) return null

  // PR title = first line of the first commit on this branch
  const title = compare.commits[0].commit.message.split('\n')[0].trim()

  // Try to create the PR; if one already exists GitHub returns 422
  const prRes = await fetch(`https://api.github.com/repos/${repo}/pulls`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title, body, head: branch, base: defaultBranch }),
  })

  if (prRes.status === 422) {
    // PR already exists — find and return it
    const [owner] = repo.split('/')
    const existingRes = await fetch(
      `https://api.github.com/repos/${repo}/pulls?head=${owner}:${branch}&state=open`,
      { headers },
    )
    if (existingRes.ok) {
      const existing = await existingRes.json() as Array<{ html_url: string }>
      if (existing.length > 0) {
        console.log(`[github] PR already exists for ${branch}: ${existing[0].html_url}`)
        return existing[0].html_url
      }
    }
    return null
  }

  if (!prRes.ok) {
    const errBody = await prRes.text()
    throw new Error(`Failed to create PR: ${prRes.status} ${errBody}`)
  }

  const pr = await prRes.json() as { html_url: string }
  console.log(`[github] Created PR for ${branch}: ${pr.html_url}`)
  return pr.html_url
}

// ─── PR merge detection ──────────────────────────────────────────────────────

/**
 * If the latest closed PR for the ticket's branch (q/{ticketId}) was merged,
 * returns that PR's head commit SHA.  Returns null if no merged PR is found,
 * or if GitHub App credentials are not configured.
 */
export async function checkPRMerged(repo: string, ticketId: string): Promise<{ headSha: string } | null> {
  if (!config.githubAppId || !config.githubPrivateKey) return null

  let token: string
  try {
    token = await getInstallationToken(repo, { pull_requests: 'read' })
  } catch {
    return null // GitHub App not configured or installation not found
  }

  const branch = `q/${ticketId}`
  const [owner] = repo.split('/')
  const url = `https://api.github.com/repos/${repo}/pulls?state=closed&head=${owner}:${branch}&per_page=1`

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`GitHub API error ${res.status} for ${repo}: ${body}`)
  }

  const pulls = await res.json() as Array<{ merged_at: string | null; head: { sha: string } }>
  if (pulls.length === 0 || pulls[0].merged_at === null) return null
  return { headSha: pulls[0].head.sha }
}

/**
 * Delete the ticket's remote branch (q/{ticketId}) after its PR was merged.
 *
 * Only deletes if the branch tip still equals `mergedSha` (the merged PR's
 * head), so commits pushed after the merge are never lost.  No-op if the
 * branch is already gone (e.g. GitHub's "automatically delete head branches")
 * or GitHub App credentials are not configured.
 */
export async function deleteMergedBranch(repo: string, ticketId: string, mergedSha: string): Promise<void> {
  if (!config.githubAppId || !config.githubPrivateKey) return

  const token = await getInstallationToken(repo, { contents: 'write' })
  const branch = `q/${ticketId}`
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }

  // Singular /git/ref/ is an exact match (/git/refs/ prefix-matches)
  const getRes = await fetch(`https://api.github.com/repos/${repo}/git/ref/heads/${branch}`, { headers })
  if (getRes.status === 404) {
    console.log(`[github] Branch ${branch} already deleted`)
    return
  }
  if (!getRes.ok) {
    const body = await getRes.text()
    throw new Error(`Failed to look up branch ${branch}: ${getRes.status} ${body}`)
  }
  const ref = await getRes.json() as { object: { sha: string } }
  if (ref.object.sha !== mergedSha) {
    console.log(`[github] Branch ${branch} has commits after the merged PR (${ref.object.sha} != ${mergedSha}) — not deleting`)
    return
  }

  const delRes = await fetch(`https://api.github.com/repos/${repo}/git/refs/heads/${branch}`, { method: 'DELETE', headers })
  // 422 = ref no longer exists (deleted concurrently)
  if (delRes.ok || delRes.status === 422 || delRes.status === 404) {
    console.log(`[github] Deleted merged branch ${branch}`)
    return
  }
  const body = await delRes.text()
  throw new Error(`Failed to delete branch ${branch}: ${delRes.status} ${body}`)
}

/**
 * Close an open pull request for the ticket's branch (q/{ticketId}) if one exists.
 * No-op if no open PR is found or GitHub App credentials are not configured.
 */
export async function closePullRequest(repo: string, ticketId: string): Promise<void> {
  if (!config.githubAppId || !config.githubPrivateKey) return

  let token: string
  try {
    token = await getInstallationToken(repo, { pull_requests: 'write' })
  } catch {
    return
  }

  const branch = `q/${ticketId}`
  const [owner] = repo.split('/')
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  }

  // Find open PR for this branch
  const listRes = await fetch(
    `https://api.github.com/repos/${repo}/pulls?state=open&head=${owner}:${branch}&per_page=1`,
    { headers },
  )
  if (!listRes.ok) return

  const pulls = await listRes.json() as Array<{ number: number }>
  if (pulls.length === 0) return

  const prNumber = pulls[0].number

  // Close the PR
  const closeRes = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ state: 'closed' }),
  })

  if (closeRes.ok) {
    console.log(`[github] Closed PR #${prNumber} for ${branch}`)
  } else {
    const errBody = await closeRes.text()
    console.warn(`[github] Failed to close PR #${prNumber}: ${closeRes.status} ${errBody}`)
  }
}

/** Merge failure with a message fit for the UI and the HTTP status q should reply with. */
export class MergeError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message)
  }
}

/**
 * Merge the open PR for the ticket's branch (q/{ticketId}) and return the merged
 * head SHA.  Prefers a squash merge, falling back to whichever method the repo
 * allows.  If there is no open PR but the latest one was already merged, returns
 * that PR's head SHA.  Throws MergeError if the PR can't be merged.
 */
export async function mergePullRequest(repo: string, ticketId: string): Promise<{ headSha: string }> {
  if (!config.githubAppId || !config.githubPrivateKey) {
    throw new MergeError('GitHub App is not configured', 503)
  }
  // Merging needs contents: write (never goes to a container)
  const api = repoApi(repo, await getInstallationToken(repo, { pull_requests: 'write', contents: 'write' }))
  const [owner] = repo.split('/')

  const listRes = await api(`/pulls?state=open&head=${owner}:q/${ticketId}&per_page=1`)
  if (!listRes.ok) throw new Error(`Failed to list PRs for q/${ticketId}: ${listRes.status} ${await listRes.text()}`)
  const pulls = await listRes.json() as Array<{ number: number; head: { sha: string } }>
  if (pulls.length === 0) {
    const merged = await checkPRMerged(repo, ticketId)
    if (merged) return merged
    throw new MergeError('No open pull request found for this ticket', 409)
  }

  const { number: prNumber, head: { sha } } = pulls[0]
  let message = ''
  for (const method of ['squash', 'merge', 'rebase']) {
    // `sha` makes GitHub refuse if the branch moved since we looked it up
    const res = await api(`/pulls/${prNumber}/merge`, { method: 'PUT', body: { merge_method: method, sha } })
    if (res.ok) {
      console.log(`[github] Merged PR #${prNumber} for q/${ticketId} (${method})`)
      return { headSha: sha }
    }
    const text = await res.text()
    try { message = (JSON.parse(text) as { message?: string }).message ?? text } catch { message = text }
    console.warn(`[github] Failed to merge PR #${prNumber} (${method}): ${res.status} ${message}`)
    // 405 covers both "merge method disabled" (try the next one) and "not mergeable"
    if (res.status === 405 && /(merges|merge commits) are not allowed/i.test(message)) continue
    // 4xx: conflicts, failing checks, missing reviews, … — GitHub's message says which
    throw new MergeError(`GitHub refused to merge PR #${prNumber}: ${message}`, res.status < 500 ? 409 : 502)
  }
  throw new MergeError(`GitHub refused to merge PR #${prNumber}: ${message}`, 409)
}

/** Remove a ticket's worktree */
export async function removeWorktree(containerId: string, ticketId: string, logTag: string, log?: (line: string) => void): Promise<void> {
  const wt = worktreePath(ticketId)
  const exists = await execInContainer(containerId, ['test', '-d', wt], logTag).then(() => true, () => false)
  if (!exists) return

  await execInContainer(containerId, ['rm', '-rf', wt], logTag)
  await execInContainer(containerId, ['git', '-C', '/workspace', 'worktree', 'prune'], logTag)
  console.log(`[git ${logTag}] Removed worktree ${wt}`)
  log?.(`removed worktree ${wt}`)
}

// ─── Branch archive / restore (manual archive) ──────────────────────────────
//
// Manually archiving a ticket deletes its branch, but first saves the tip in a
// hidden ref `refs/q-archive/{ticketId}` (not shown in GitHub's branch/tag
// lists, but it keeps the commits reachable).  Unarchiving recreates the
// branch from that ref.

function archiveRefName(ticketId: string): string {
  return `q-archive/${ticketId}`
}

/** GitHub API helper scoped to one repo + token. Returns the raw Response. */
function repoApi(repo: string, token: string) {
  return (path: string, init?: { method?: string; body?: unknown }) => fetch(`https://api.github.com/repos/${repo}${path}`, {
    method: init?.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  })
}

/** Returns the SHA a ref (e.g. `heads/q/abc`) points to, or null if it doesn't exist. */
async function getRefSha(api: ReturnType<typeof repoApi>, ref: string): Promise<string | null> {
  // Singular /git/ref/ is an exact match (/git/refs/ prefix-matches)
  const res = await api(`/git/ref/${ref}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Failed to look up ref ${ref}: ${res.status} ${await res.text()}`)
  const body = await res.json() as { object: { sha: string } }
  return body.object.sha
}

/** Create `refs/{ref}` at `sha`, overwriting it if it already exists. */
async function setRef(api: ReturnType<typeof repoApi>, ref: string, sha: string): Promise<void> {
  const create = await api('/git/refs', { method: 'POST', body: { ref: `refs/${ref}`, sha } })
  if (create.ok) return
  if (create.status !== 422) throw new Error(`Failed to create ref ${ref}: ${create.status} ${await create.text()}`)
  // 422 = already exists → force-update it
  const update = await api(`/git/refs/${ref}`, { method: 'PATCH', body: { sha, force: true } })
  if (!update.ok) throw new Error(`Failed to update ref ${ref}: ${update.status} ${await update.text()}`)
}

async function deleteRef(api: ReturnType<typeof repoApi>, ref: string): Promise<void> {
  const res = await api(`/git/refs/${ref}`, { method: 'DELETE' })
  // 422/404 = ref no longer exists
  if (!res.ok && res.status !== 422 && res.status !== 404) {
    throw new Error(`Failed to delete ref ${ref}: ${res.status} ${await res.text()}`)
  }
}

/**
 * Save the ticket's branch tip to `refs/q-archive/{ticketId}`, then delete the
 * branch.  The branch is only deleted after the archive ref is confirmed to
 * point at the same commit.  No-op if the branch doesn't exist or GitHub App
 * credentials are not configured.
 */
export async function archiveBranch(repo: string, ticketId: string): Promise<void> {
  if (!config.githubAppId || !config.githubPrivateKey) return
  const api = repoApi(repo, await getInstallationToken(repo, { contents: 'write' }))
  const branchRef = `heads/q/${ticketId}`
  const archiveRef = archiveRefName(ticketId)

  const sha = await getRefSha(api, branchRef)
  if (!sha) {
    console.log(`[github] Branch q/${ticketId} not found — nothing to archive`)
    return
  }
  await setRef(api, archiveRef, sha)
  const saved = await getRefSha(api, archiveRef)
  if (saved !== sha) throw new Error(`Archive ref ${archiveRef} is ${saved}, expected ${sha} — keeping branch`)

  await deleteRef(api, branchRef)
  console.log(`[github] Archived branch q/${ticketId} (${sha}) to refs/${archiveRef}`)
}

/**
 * Recreate the ticket's branch from `refs/q-archive/{ticketId}` and drop the
 * archive ref.  If the branch already exists it is left untouched (and so is
 * the archive ref).  No-op if there is no archive ref.
 */
export async function restoreBranch(repo: string, ticketId: string): Promise<void> {
  if (!config.githubAppId || !config.githubPrivateKey) return
  const api = repoApi(repo, await getInstallationToken(repo, { contents: 'write' }))
  const branchRef = `heads/q/${ticketId}`
  const archiveRef = archiveRefName(ticketId)

  const sha = await getRefSha(api, archiveRef)
  if (!sha) return

  const existing = await getRefSha(api, branchRef)
  if (existing) {
    console.log(`[github] Branch q/${ticketId} already exists (${existing}) — not restoring from refs/${archiveRef} (${sha})`)
    return
  }
  const create = await api('/git/refs', { method: 'POST', body: { ref: `refs/${branchRef}`, sha } })
  if (!create.ok) throw new Error(`Failed to restore branch q/${ticketId}: ${create.status} ${await create.text()}`)
  await deleteRef(api, archiveRef)
  console.log(`[github] Restored branch q/${ticketId} (${sha}) from refs/${archiveRef}`)
}

/**
 * Reopen the most recent closed, unmerged PR for the ticket's branch (used
 * after unarchive restores the branch).  No-op if there is none.
 */
export async function reopenPullRequest(repo: string, ticketId: string): Promise<void> {
  if (!config.githubAppId || !config.githubPrivateKey) return
  const api = repoApi(repo, await getInstallationToken(repo, { pull_requests: 'write' }))
  const [owner] = repo.split('/')

  const listRes = await api(`/pulls?state=closed&head=${owner}:q/${ticketId}&per_page=1`)
  if (!listRes.ok) throw new Error(`Failed to list PRs for q/${ticketId}: ${listRes.status} ${await listRes.text()}`)
  const pulls = await listRes.json() as Array<{ number: number; merged_at: string | null }>
  if (pulls.length === 0 || pulls[0].merged_at !== null) return

  const prNumber = pulls[0].number
  const res = await api(`/pulls/${prNumber}`, { method: 'PATCH', body: { state: 'open' } })
  if (!res.ok) throw new Error(`Failed to reopen PR #${prNumber}: ${res.status} ${await res.text()}`)
  console.log(`[github] Reopened PR #${prNumber} for q/${ticketId}`)
}
