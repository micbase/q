import type { FastifyInstance } from 'fastify'
import type { AttachmentInput, AttachmentMeta, Ticket } from '../../shared/types'
import * as db from '../db/queries'
import { withTransaction } from '../db/connection'
import { emitMessage, emitTicketStatusChange } from '../broker/emit'
import { getLogs } from '../logs/log-buffer'
import { mergeAndArchive, onTicketArchived, onTicketUnarchived } from '../worker/branch-archive'
import { MergeError } from '../worker/github'
import { normalizeEffort, normalizeModel } from './model'
import { ATTACHMENTS_BODY_LIMIT, parseAttachments } from './messages'
import { attachmentsEnabled, attachmentsDisabledReason, saveAttachment, deleteAttachments } from '../worker/attachments'

interface CreateTicketBody {
  project_id: string
  title: string
  description?: string    // may be empty if images are attached
  priority?: number
  model?: string | null
  effort?: string | null
  attachments?: AttachmentInput[]
}

interface UpdateTicketBody {
  title?: string
  priority?: number
  model?: string | null
  effort?: string | null
}

interface TicketParams {
  id: string
}

export async function ticketRoutes(app: FastifyInstance) {
  // GET /api/tickets
  app.get('/tickets', async (_req, reply) => {
    const tickets = await db.listTickets()
    return reply.send(tickets)
  })

  // POST /api/tickets
  app.post<{ Body: CreateTicketBody }>('/tickets', {
    bodyLimit: ATTACHMENTS_BODY_LIMIT,
  }, async (req, reply) => {
    const { project_id, title } = req.body
    const description = req.body.description ?? ''
    const priority = Number(req.body.priority ?? 3)
    const attachments = parseAttachments(req.body.attachments)
    if (typeof attachments === 'string') {
      return reply.status(400).send({ error: attachments })
    }
    if (!project_id || !title || (!description && !attachments.length)) {
      return reply.status(400).send({ error: 'project_id, title, and a description or attachments are required' })
    }
    if (attachments.length && !attachmentsEnabled()) {
      return reply.status(503).send({ error: `Image uploads unavailable: ${attachmentsDisabledReason()}` })
    }
    if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
      return reply.status(400).send({ error: 'priority must be an integer 1-5' })
    }
    const model = normalizeModel(req.body.model)
    if (model === undefined) {
      return reply.status(400).send({ error: 'invalid model' })
    }
    const effort = normalizeEffort(req.body.effort)
    if (effort === undefined) {
      return reply.status(400).send({ error: 'invalid effort' })
    }
    const project = await db.getProject(project_id)
    if (!project) {
      return reply.status(404).send({ error: 'Project not found' })
    }

    // Files are written inside the transaction (before the scheduler can see the ticket) and removed if it fails
    let ticketId = ''
    const saved: AttachmentMeta[] = []
    let ticket: Ticket
    try {
      ticket = await withTransaction(async (tx) => {
        const t = await db.insertTicket(project.name, project_id, title, description, priority, model, effort, tx)
        ticketId = t.id
        for (const a of attachments) {
          saved.push(await saveAttachment(t.id, a.mediaType, a.data, a.name))
        }
        await emitMessage(t.id, description, 'text', 'user', { attachments: saved }, tx)
        await emitTicketStatusChange(t.id, 'queued', undefined, tx)
        return t
      })
    } catch (err) {
      if (saved.length) await deleteAttachments(ticketId, saved)
      throw err
    }

    return reply.status(201).send(ticket)
  })

  // GET /api/tickets/:id
  app.get<{ Params: TicketParams }>('/tickets/:id', async (req, reply) => {
    const ticket = await db.getTicket(req.params.id)
    if (!ticket) return reply.status(404).send({ error: 'Not found' })
    return reply.send(ticket)
  })

  // PATCH /api/tickets/:id
  app.patch<{ Params: TicketParams; Body: UpdateTicketBody }>('/tickets/:id', async (req, reply) => {
    const { title } = req.body
    const priority = req.body.priority !== undefined ? Number(req.body.priority) : undefined
    if (priority !== undefined && (!Number.isInteger(priority) || priority < 1 || priority > 5)) {
      return reply.status(400).send({ error: 'priority must be an integer 1-5' })
    }
    const hasModel = 'model' in req.body
    const model = hasModel ? normalizeModel(req.body.model) : undefined
    if (hasModel && model === undefined) {
      return reply.status(400).send({ error: 'invalid model' })
    }
    const hasEffort = 'effort' in req.body
    const effort = hasEffort ? normalizeEffort(req.body.effort) : undefined
    if (hasEffort && effort === undefined) {
      return reply.status(400).send({ error: 'invalid effort' })
    }

    const updated = await withTransaction(async (tx) => {
      const ticket = await db.getTicket(req.params.id, tx)
      if (!ticket) return null
      // Title/priority are only editable while queued; model/effort can change whenever the ticket isn't running
      if ((title !== undefined || priority !== undefined) && ticket.status !== 'queued') {
        return { conflict: 'Can only edit title/priority of queued tickets' }
      }
      if ((hasModel || hasEffort) && ticket.status === 'running') {
        return { conflict: 'Cannot change model or effort while ticket is running' }
      }
      await db.updateTicket(req.params.id, { title, priority, model, effort }, tx)
      return await db.getTicket(req.params.id, tx)
    })

    if (updated === null) return reply.status(404).send({ error: 'Not found' })
    if ('conflict' in updated) return reply.status(409).send({ error: updated.conflict })
    return reply.send(updated)
  })

  // GET /api/tickets/:id/logs
  app.get<{ Params: TicketParams }>('/tickets/:id/logs', async (req, reply) => {
    const ticket = await db.getTicket(req.params.id)
    if (!ticket) return reply.status(404).send({ error: 'Not found' })
    return reply.send({ lines: getLogs(req.params.id) })
  })

  // POST /api/tickets/:id/archive — mark ticket as archived.  Closes the open PR
  // and deletes the branch, saving its tip so unarchive can restore it.
  app.post<{ Params: TicketParams }>('/tickets/:id/archive', async (req, reply) => {
    let archived: Ticket | null = null
    await withTransaction(async (tx) => {
      const ticket = await db.getTicket(req.params.id, tx)
      if (!ticket) { reply.status(404).send({ error: 'Not found' }); return }
      archived = ticket
      await db.archiveTicket(req.params.id, tx)
      await emitTicketStatusChange(req.params.id, 'archived', undefined, tx)
      reply.status(204).send()
    })

    const t = archived as Ticket | null
    if (t) void onTicketArchived(t)
  })

  // POST /api/tickets/:id/merge — merge the ticket's PR on GitHub, then archive the ticket
  app.post<{ Params: TicketParams }>('/tickets/:id/merge', async (req, reply) => {
    try {
      await mergeAndArchive(req.params.id)
    } catch (err) {
      if (err instanceof MergeError) return reply.status(err.statusCode).send({ error: err.message })
      console.error(`[tickets] Failed to merge PR for ${req.params.id}:`, err)
      return reply.status(502).send({ error: 'Failed to merge PR — see q logs' })
    }
    return reply.status(204).send()
  })

  // POST /api/tickets/:id/unarchive — restore an archived ticket to 'done' and
  // recreate its branch if manual archiving deleted it
  app.post<{ Params: TicketParams }>('/tickets/:id/unarchive', async (req, reply) => {
    let unarchived: Ticket | null = null
    await withTransaction(async (tx) => {
      const ticket = await db.getTicket(req.params.id, tx)
      if (!ticket) { reply.status(404).send({ error: 'Not found' }); return }
      if (ticket.status !== 'archived') {
        reply.status(409).send({ error: 'Ticket is not archived' }); return
      }
      unarchived = ticket
      await db.unarchiveTicket(req.params.id, tx)
      await emitTicketStatusChange(req.params.id, 'done', undefined, tx)
    })

    const t = unarchived as Ticket | null
    if (!t) return
    // Wait for the branch to be back before replying, so a follow-up reply
    // that re-queues the ticket builds its worktree from the restored branch
    await onTicketUnarchived(t)
    return reply.status(204).send()
  })

  // DELETE /api/tickets/:id — soft delete (sets status to cancelled)
  app.delete<{ Params: TicketParams }>('/tickets/:id', async (req, reply) => {
    await withTransaction(async (tx) => {
      const ticket = await db.getTicket(req.params.id, tx)
      if (!ticket) { reply.status(404).send({ error: 'Not found' }); return }
      if (ticket.status === 'running') {
        reply.status(409).send({ error: 'Cannot cancel a running ticket' }); return
      }
      if (ticket.status === 'deleted') {
        reply.status(409).send({ error: 'Ticket is already deleted' }); return
      }
      await db.deleteTicket(req.params.id, tx)
      await emitTicketStatusChange(req.params.id, 'deleted', undefined, tx)
      reply.status(204).send()
    })
  })
}
