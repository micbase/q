/**
 * GitHub side effects of manually archiving / unarchiving a ticket.
 *
 * Operations for the same ticket are serialized, so a quick archive →
 * unarchive can't restore the branch before the archive step has saved it.
 */

import type { Ticket } from '../../shared/types'
import * as db from '../db/queries'
import { archiveBranch, closePullRequest, reopenPullRequest, restoreBranch } from './github'

const chains = new Map<string, Promise<void>>()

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
