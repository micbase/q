/**
 * Plays a short chime when a ticket finishes or needs input.
 * The sound is synthesized with Web Audio, so there is no audio file to load.
 */
import { ref } from 'vue'
import type { TicketStatus } from '../../shared/types'

const MUTED_KEY = 'q:chime-muted'
/** Skip the sound if the browser only unblocks audio this long after the event */
const MAX_DELAY_MS = 1000

function readMuted(): boolean {
  try {
    return localStorage.getItem(MUTED_KEY) === '1'
  } catch {
    return false
  }
}

export const chimeMuted = ref(readMuted())

let ctx: AudioContext | undefined

function audioContext(): AudioContext {
  return (ctx ??= new AudioContext())
}

/** Browsers block audio until the user interacts with the page, so unlock it on clicks and key presses. */
function unlock() {
  if (chimeMuted.value) return
  try {
    const audio = audioContext()
    if (audio.state !== 'running') audio.resume().catch(() => {})
  } catch { /* Web Audio unavailable */ }
}

export function installChimeUnlock(): () => void {
  window.addEventListener('click', unlock, true)
  window.addEventListener('keydown', unlock, true)
  return () => {
    window.removeEventListener('click', unlock, true)
    window.removeEventListener('keydown', unlock, true)
  }
}

function playNote(audio: AudioContext, frequency: number, start: number) {
  const osc = audio.createOscillator()
  const gain = audio.createGain()
  osc.frequency.value = frequency
  gain.gain.setValueAtTime(0, start)
  gain.gain.linearRampToValueAtTime(0.2, start + 0.01)
  gain.gain.exponentialRampToValueAtTime(0.001, start + 0.6)
  osc.connect(gain).connect(audio.destination)
  osc.start(start)
  osc.stop(start + 0.6)
}

async function play(notes: number[]) {
  if (chimeMuted.value) return
  try {
    const audio = audioContext()
    if (audio.state !== 'running') {
      const requestedAt = Date.now()
      await audio.resume() // stays pending while the browser blocks audio
      if (Date.now() - requestedAt > MAX_DELAY_MS) return
    }
    notes.forEach((f, i) => playNote(audio, f, audio.currentTime + i * 0.15))
  } catch { /* the chime is best-effort */ }
}

const playDone = () => play([659.25, 880])            // E5 A5, rising
const playNeedsInput = () => play([880, 659.25, 880]) // A5 E5 A5

export function toggleChime() {
  chimeMuted.value = !chimeMuted.value
  try {
    localStorage.setItem(MUTED_KEY, chimeMuted.value ? '1' : '0')
  } catch { /* storage unavailable: applies to this page only */ }
  void playDone() // preview when turned on; no-op when muted
}

const lastStatus = new Map<string, TicketStatus>()

/**
 * Chime when a ticket goes from queued/running to done/paused. Statuses are
 * also re-emitted on every list reload and by each mounted ProjectTree, and
 * unarchiving sets a ticket to done, so only that transition counts.
 */
export function chimeOnStatus(ticketId: string, status: TicketStatus) {
  const prev = lastStatus.get(ticketId)
  lastStatus.set(ticketId, status)
  if (prev !== 'queued' && prev !== 'running') return
  if (status === 'done') void playDone()
  else if (status === 'paused') void playNeedsInput()
}
