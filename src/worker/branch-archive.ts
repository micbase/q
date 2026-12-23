/**
 * GitHub side effects of manually archiving / unarchiving a ticket, and merging its PR.
 *
 * Operations for the same ticket are serialized, so a quick archive →
 * unarchive can't restore the branch before the archive step has saved it.
 */

import type { Ticket, TicketStatus } from '../../shared/types'
import * as db from '../db/queries'
import { withTransaction } from '../db/connection'
import { emitTicketStatusChange } from '../broker/emit'
import {
  archiveBranch, closePullRequest, deleteMergedBranch, mergePullRequest, MergeError, reopenPullRequest, restoreBranch,
} from './github'

const chains = new Map<string, Promise<void>>()

/** Statuses in which Claude isn't working (or about to work) on the branch. */
const MERGEABLE_STATUSES: TicketStatus[] = ['done', 'paused', 'failed']

function serialize(ticketId: string, fn: () => Promise<void>): Promise<void> {
  const prev = chains.get(ticketId) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  chains.set(ticketId, next)
  void next.finally(() => { if (chains.get(ticketId) === next) chains.delete(ticketId) }).catch(() => {})
  return next
}

/** Close the ticket's open PR (if any), then save + delete its branch. Never throws. */
export function onTicketArchived(ticket: Ticket): Promise<void> {
  return serialize(ticket.id, async () => {
    const project = await db.getProject(ticket.project_id)
    if (!project?.github_repo) return
    if (ticket.pr_url) {
      await closePullRequest(project.github_repo, ticket.id).catch(err =>
        console.warn(`[branch-archive] Failed to close PR for ${ticket.id}:`, err)
      )
    }
    await archiveBranch(project.github_repo, ticket.id).catch(err =>
      console.warn(`[branch-archive] Failed to archive branch for ${ticket.id}:`, err)
    )
  })
}

/** Recreate the ticket's branch from its archive ref (if any) and reopen its PR. Never throws. */
export function onTicketUnarchived(ticket: Ticket): Promise<void> {
  return serialize(ticket.id, async () => {
    const project = await db.getProject(ticket.project_id)
    if (!project?.github_repo) return
    try {
      await restoreBranch(project.github_repo, ticket.id)
    } catch (err) {
      console.warn(`[branch-archive] Failed to restore branch for ${ticket.id}:`, err)
      return
    }
    if (ticket.pr_url) {
      await reopenPullRequest(project.github_repo, ticket.id).catch(err =>
        console.warn(`[branch-archive] Failed to reopen PR for ${ticket.id}:`, err)
      )
    }
  })
}

/**
 * Merge the ticket's PR, archive the ticket, then delete the merged branch.
 * Throws MergeError (ticket left as is) if the PR can't be merged.
 */
export function mergeAndArchive(ticketId: string): Promise<void> {
  return serialize(ticketId, async () => {
    const ticket = await db.getTicket(ticketId)
    if (!ticket) throw new MergeError('Not found', 404)
    if (!MERGEABLE_STATUSES.includes(ticket.status)) {
      throw new MergeError(`Cannot merge while ticket is ${ticket.status}`, 409)
    }
    const project = await db.getProject(ticket.project_id)
    if (!project?.github_repo) throw new MergeError('Project has no GitHub repo', 409)

    const { headSha } = await mergePullRequest(project.github_repo, ticketId)

    await withTransaction(async (tx) => {
      // A reply may have re-queued the ticket while GitHub was merging
      const current = await db.getTicket(ticketId, tx)
      if (current?.status === 'queued' || current?.status === 'running') {
        throw new MergeError(`PR merged, but the ticket was not archived because it is ${current.status} again`, 409)
      }
      await db.archiveTicket(ticketId, tx)
      await emitTicketStatusChange(ticketId, 'archived', undefined, tx)
    })

    await deleteMergedBranch(project.github_repo, ticketId, headSha).catch(err =>
      console.warn(`[branch-archive] Failed to delete merged branch for ${ticketId}:`, err)
    )
  })
}
