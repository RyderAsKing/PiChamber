import { isPerfHudEnabled } from "@/lib/perf/perfFlags"

const STORAGE_KEY = "pichamber_session_load_perf"
const MAX_EVENTS = 1_000
const FIRST_VISIBLE_MARK = "pichamber.chat.first_message_visible"

type SessionLoadPerformanceEvent = {
  operation: "session-messages.visible"
  caller: "selected-session"
  outcome: "complete"
  durationMs: number
  recordCount: number
  at: number
}

declare global {
  interface Window {
    /** Read by the browser profiler, which checks each field before export. */
    __pichamberSessionLoadPerformance?: { events: SessionLoadPerformanceEvent[] }
  }
}

const isEnabled = (): boolean => {
  if (isPerfHudEnabled()) return true
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1"
  } catch {
    return false
  }
}

export const getSessionLoadPerformanceEventCount = (): number =>
  window.__pichamberSessionLoadPerformance?.events.length ?? 0

export function resetSessionLoadPerformanceEvents(): void {
  if (window.__pichamberSessionLoadPerformance) window.__pichamberSessionLoadPerformance.events = []
}

/** Records how long a selected session took to paint its first messages, once per session. */
export function createFirstVisibleSessionPerformanceTracker() {
  const measuredKeys = new Set<string>()

  return {
    /** Returns a cancel function; a cancelled session is measured on its next visit. */
    schedule(key: string, recordCount: number): () => void {
      if (!isEnabled() || measuredKeys.has(key)) return () => undefined
      const startedAt = performance.now()
      const frame = window.requestAnimationFrame(() => {
        measuredKeys.add(key)
        if (measuredKeys.size > MAX_EVENTS) measuredKeys.delete(measuredKeys.values().next().value!)
        performance.mark(FIRST_VISIBLE_MARK)
        performance.clearMarks(FIRST_VISIBLE_MARK)
        const { events } = window.__pichamberSessionLoadPerformance ??= { events: [] }
        events.push({
          operation: "session-messages.visible",
          caller: "selected-session",
          outcome: "complete",
          durationMs: performance.now() - startedAt,
          recordCount,
          at: Date.now(),
        })
        if (events.length > MAX_EVENTS) events.shift()
      })
      return () => window.cancelAnimationFrame(frame)
    },
  }
}
