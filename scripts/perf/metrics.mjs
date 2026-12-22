/** Numbers derived from the recordings, shared by the profile commands. */

export const round = (value, digits = 2) => Number(Number(value ?? 0).toFixed(digits))

const sum = (values) => values.reduce((total, value) => total + value, 0)

// Spreading a large array into Math.max overflows the call stack; a trace can
// carry hundreds of thousands of tasks.
const largest = (values) => values.reduce((max, value) => Math.max(max, value), 0)

/**
 * Least-squares slope of a sampled series, in units per second. A slope
 * separates a genuine upward trend from the sawtooth that garbage collection
 * produces, which start and end values alone cannot.
 */
export const growthPerSecond = (samples, key) => {
  const meanTime = sum(samples.map((sample) => sample.elapsedSeconds)) / samples.length
  const meanValue = sum(samples.map((sample) => sample[key])) / samples.length
  const covariance = sum(samples.map((sample) => (sample.elapsedSeconds - meanTime) * (sample[key] - meanValue)))
  const variance = sum(samples.map((sample) => (sample.elapsedSeconds - meanTime) ** 2))
  return variance > 0 ? round(covariance / variance, 3) : 0
}

/** Percentile of an unsorted series, using nearest-rank. */
export const percentile = (values, fraction) => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return round(sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)])
}

// Containers: their duration already includes the work below them, so
// counting them would count that work twice.
const CONTAINER_TRACE_EVENTS = new Set(["RunTask", "RunMicrotasks", "ProfileChunk", "Profile"])

/**
 * Breaks recorded time down by trace event. A CPU sampling profile puts native
 * work under `(program)`; the trace names it as parsing, style, layout or paint.
 */
export const summarizeTraceEvents = (traceEvents, topCount = 15) => {
  const totals = new Map()
  for (const event of traceEvents) {
    if (event.ph !== "X" || !(event.dur > 0) || CONTAINER_TRACE_EVENTS.has(event.name)) continue
    const entry = totals.get(event.name) ?? { name: event.name, count: 0, totalMs: 0, maxMs: 0 }
    const durationMs = event.dur / 1000
    entry.count += 1
    entry.totalMs += durationMs
    entry.maxMs = Math.max(entry.maxMs, durationMs)
    totals.set(event.name, entry)
  }
  return [...totals.values()]
    .sort((left, right) => right.totalMs - left.totalMs)
    .slice(0, topCount)
    .map((entry) => ({ ...entry, totalMs: round(entry.totalMs), maxMs: round(entry.maxMs) }))
}

/**
 * Long tasks block input and animation, so a streaming capture is judged by
 * its task durations rather than by an average frame rate.
 */
export const summarizeLongTasks = (traceEvents, thresholdMs = 50) => {
  const durations = traceEvents
    .filter((event) => event.name === "RunTask" && event.dur > 0)
    .map((event) => event.dur / 1000)
  const long = durations.filter((duration) => duration >= thresholdMs)
  return {
    taskCount: durations.length,
    longTaskCount: long.length,
    longTaskTotalMs: round(sum(long)),
    longestTaskMs: round(largest(durations)),
    taskP95Ms: percentile(durations, 0.95),
    taskP99Ms: percentile(durations, 0.99),
  }
}
