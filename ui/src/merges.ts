/**
 * PR merges in progress, keyed by ticket ID. Kept outside TicketDetail so the
 * state survives switching to other tickets and pages.
 */
import { reactive } from 'vue'
import { api, errorMessage } from './api'
import { bus } from './bus'

const merging = reactive(new Set<string>())
/** Failed merges by ticket ID, shown by App.vue until dismissed or retried */
export const mergeFailures = reactive(new Map<string, { title: string; message: string }>())

export const isMerging = (id: string): boolean => merging.has(id)

/** Merge the ticket's PR and archive the ticket. Resolves to whether it succeeded; never throws. */
export async function mergeTicket(id: string, title: string): Promise<boolean> {
  if (merging.has(id)) return false
  merging.add(id)
  mergeFailures.delete(id)
  try {
    await api.mergeTicket(id)
    bus.refresh()
    return true
  } catch (err) {
    mergeFailures.set(id, { title, message: errorMessage(err) })
    return false
  } finally {
    merging.delete(id)
  }
}
