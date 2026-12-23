import { config } from '../config'
import * as db from '../db/queries'
import { withTransaction } from '../db/connection'
import type { ClaudeEvent } from '../../shared/types'
import { callClaude, type ClaudeImage } from './claude-client'
import { readAttachment, withAttachmentPaths } from './attachments'
import type { AttachmentMeta } from '../../shared/types'
import { runDrySession, buildInitialPrompt } from './session'
import { ensureWorktree, maybeCreatePullRequest } from './github'
import * as provisioner from './provisioner'
import { startDevServer } from './dev-server'
import * as notify from './notify'
import { emitMessage, emitTicketStatusChange, emitTicketModelChange } from '../broker/emit'
import { appendLog } from '../logs/log-buffer'
import ms from 'ms'

function ticketLog(ticketId: string, msg: string): void {
  console.log(`[scheduler][${ticketId.slice(0, 8)}] ${msg}`)
  appendLog(ticketId, msg)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isQuotaError(err: unknown): boolean {
  const msg = String(err).toLowerCase()
  return msg.includes('rate_limit') || msg.includes('429') ||
    msg.includes('quota') || msg.includes('overloaded')
}

function parseResetDelay(err: unknown): number | null {
  const msg = String(err)
  const match = msg.match(/retry.after[:\s]+(\d+)/i)
  if (match) return parseInt(match[1], 10) * 1000
  return null
}

const runningTickets = new Set<string>()

export function getRunningTicketIds(): string[] {
  return Array.from(runningTickets)
}

class Scheduler {
  private intervalHandle: ReturnType<typeof setInterval> | null = null

  start(): void {
    console.log(`[scheduler] Starting, polling every ${config.pollIntervalMs}ms (max concurrent: ${config.maxConcurrentTickets})`)
    this.intervalHandle = setInterval(() => void this.tick(), config.pollIntervalMs)
    void this.tick()
  }

  stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle)
      this.intervalHandle = null
    }
  }

  private async tick(): Promise<void> {
    while (runningTickets.size < config.maxConcurrentTickets) {
      const ticket = await db.nextQueuedTicket()
      if (!ticket) break

      console.log(`[scheduler] Picked ticket ${ticket.id} "${ticket.title}" (P${ticket.priority}) [${runningTickets.size + 1}/${config.maxConcurrentTickets}]`)
      runningTickets.add(ticket.id)
      await emitTicketStatusChange(ticket.id, 'running')

      // Fire-and-forget — don't await so we can fill remaining slots
      this.process(ticket.id).finally(() => {
        runningTickets.delete(ticket.id)
      })
    }
  }

  private async process(ticketId: string): Promise<void> {
    const ticket = await db.getTicket(ticketId)
    if (!ticket) return

    const sessionId = await db.getLastClaudeSessionId(ticket.id)
    const isResume = !!sessionId
    let prompt: string
    let attachments: AttachmentMeta[]
    const images: ClaudeImage[] = []

    if (isResume) {
      const lastMsg = await db.getLastUserMessage(ticket.id)
      prompt = lastMsg?.content ?? ''
      attachments = lastMsg?.attachments ?? []
    } else {
      prompt = buildInitialPrompt(ticket)
      attachments = await db.getInitialAttachments(ticket.id)
    }

    const found: AttachmentMeta[] = []
    for (const meta of attachments) {
      const att = await readAttachment(ticket.id, meta.file)
      if (!att) { ticketLog(ticket.id, `attachment missing on disk: ${meta.file}`); continue }
      images.push({ media_type: att.mediaType, data: att.data.toString('base64') })
      found.push(meta)
    }
    // Tell Claude where the files are so it can use them, not just look at them
    if (found.length && !config.dryRun) prompt = withAttachmentPaths(prompt, found)
    ticketLog(ticket.id, (isResume ? `resuming session ${sessionId}` : `starting: "${ticket.title}"`) +
      (images.length ? ` with ${images.length} image(s)` : ''))

    const log = (line: string) => appendLog(ticket.id, line)

    let containerId: string | undefined
    let logTag: string | undefined
    let project: Awaited<ReturnType<typeof db.getProject>> | undefined

    try {
      let eventSource: AsyncGenerator<ClaudeEvent>

      if (config.dryRun) {
        ticketLog(ticket.id, 'dry run mode — skipping Docker + Claude')
        eventSource = runDrySession(ticket, isResume, log)
      } else {
        project = await db.getProject(ticket.project_id)
        if (!project) throw new Error(`Project ${ticket.project_id} not found`)
        const { id: cid, isNew: isNewContainer } = await provisioner.ensureRunning(project, ticket.id)
        containerId = cid
        logTag = provisioner.getContainerTag(ticket.id)
        ticketLog(ticket.id, `container ready: ${containerId.slice(0, 12)}`)
        let workDir: string | undefined
        if (project.github_repo) {
          try {
            workDir = await ensureWorktree(containerId, ticket.id, logTag, (line) => appendLog(ticket.id, line))
            ticketLog(ticket.id, `worktree: ${workDir}`)
          } catch (err) {
            console.error(`[scheduler] Failed to create worktree for ${ticket.id}:`, err)
            throw err
          }
        }
        if (project.dev_command && isNewContainer) {
          try {
            await startDevServer(containerId, ticket.id, project.dev_command, workDir ?? '/workspace', logTag, project.dev_envs)
            ticketLog(ticket.id, 'dev server started')
          } catch (err) {
            console.error(`[scheduler] Failed to start dev server for ${ticket.id}:`, err)
            throw err
          }
        }
        if (ticket.model) ticketLog(ticket.id, `model: ${ticket.model}`)
        if (ticket.effort) ticketLog(ticket.id, `effort: ${ticket.effort}`)
        const onModel = (model: string) => {
          emitTicketModelChange(ticket.id, model).catch(err =>
            console.warn(`[scheduler] Failed to record model for ${ticket.id}:`, err)
          )
        }
        eventSource = callClaude(containerId, prompt, logTag, sessionId ?? undefined, workDir, log, ticket.model, onModel, ticket.effort, images)
      }

      for await (const event of eventSource) {
        if (event.type === 'done') {
          // Try to open a PR before emitting done status so the UI gets pr_url on re-fetch
          let prUrl: string | null = null
          if (!config.dryRun && project?.github_repo) {
            try {
              prUrl = await maybeCreatePullRequest(project.github_repo, ticket.id, event.content)
              if (prUrl) ticketLog(ticket.id, `PR: ${prUrl}`)
            } catch (err) {
              console.warn(`[scheduler] Failed to create PR for ${ticket.id}:`, err)
            }
          }

          await withTransaction(async (tx) => {
            if (prUrl) await db.setTicketPrUrl(ticket.id, prUrl!, tx)
            await emitMessage(ticket.id, event.content, 'done', event.role, { claudeSessionId: event.claude_session_id }, tx)
            await emitTicketStatusChange(ticket.id, 'done', undefined, tx, prUrl ?? undefined)
          })
          ticketLog(ticket.id, 'completed')
          await notify.send(`✅ Done: ${ticket.title}`)
          if (!config.dryRun) provisioner.scheduleIdleStop(ticket.id)
          break
        }

        if (event.type === 'paused') {
          await withTransaction(async (tx) => {
            await emitMessage(ticket.id, '', 'paused', event.role, { claudeSessionId: event.claude_session_id }, tx)
            await emitTicketStatusChange(ticket.id, 'paused', undefined, tx)
          })
          ticketLog(ticket.id, 'paused — waiting for input')
          await notify.send(`💬 Input needed: ${ticket.title}`, event.content)
          if (!config.dryRun) provisioner.scheduleIdleStop(ticket.id)
          break
        }

        if (event.type === 'error') {
          await withTransaction(async (tx) => {
            await emitMessage(ticket.id, event.content, 'error', event.role, { claudeSessionId: event.claude_session_id }, tx)
            await emitTicketStatusChange(ticket.id, 'failed', event.content, tx)
          })
          ticketLog(ticket.id, `error: ${event.content}`)
          await notify.send(`❌ Failed: ${ticket.title}`, event.content)
          if (!config.dryRun) provisioner.scheduleIdleStop(ticket.id)
          break
        }

        // Normal message events (text, thinking, tool_use, tool_result)
        await emitMessage(ticket.id, event.content, event.type, event.role, {
          toolName: event.tool_name,
          toolUseId: event.tool_use_id,
          toolInput: event.tool_input,
          toolResultContent: event.tool_result_content,
          toolResultForId: event.tool_result_for_id,
          isError: event.is_error,
          parentToolUseId: event.parent_tool_use_id,
        })
      }
    } catch (err) {
      if (isQuotaError(err)) {
        await emitTicketStatusChange(ticket.id, 'queued')
        const delay = parseResetDelay(err) ?? config.retryDelayMs
        await notify.send(`⏳ Quota exceeded`, `Retrying in ${ms(delay)}`)
        const msg = `quota error — retrying in ${ms(delay)}`
        console.warn(`[scheduler] ${msg}`)
        appendLog(ticket.id, msg)
        await sleep(delay)
      } else {
        const errMsg = err instanceof Error ? err.message : String(err)
        console.error(`[scheduler] Ticket ${ticket.id} failed:`, err)
        appendLog(ticket.id, `failed: ${errMsg}`)
        await withTransaction(async (tx) => {
          await emitMessage(ticket.id, errMsg, 'error', 'system', {}, tx)
          await emitTicketStatusChange(ticket.id, 'failed', errMsg, tx)
        })
        await notify.send(`❌ Failed: ${ticket.title}`, errMsg)
      }
      if (!config.dryRun) provisioner.scheduleIdleStop(ticket.id)
    }
  }
}

export const scheduler = new Scheduler()
