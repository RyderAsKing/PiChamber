/**
 * Reduces the app's session-load events to approved diagnostic fields, so a
 * summary never carries session ids, paths, or text. Runs inside the page: it
 * is sent as source, so it must not use anything outside its own body.
 */
export function projectSessionLoadPerformance(events, recordingStartedAt) {
  // The one event the app records; see packages/ui/src/sync/session-load-performance.ts.
  const isApproved = (event) => event.operation === "session-messages.visible"
    && event.caller === "selected-session"
    && event.outcome === "complete"
    && Number.isFinite(event.durationMs) && event.durationMs >= 0
    && Number.isFinite(event.at)
  const project = ({ operation, caller, durationMs, outcome, recordCount, at }) => ({
    operation,
    caller,
    durationMs,
    outcome,
    offsetMs: Math.max(0, at - recordingStartedAt),
    ...(Number.isInteger(recordCount) && recordCount >= 0 ? { recordCount } : {}),
  })
  return {
    bufferAtCapacity: events.length >= 1000,
    events: Number.isFinite(recordingStartedAt) ? events.filter(isApproved).map(project) : [],
  }
}
