/**
 * Sums a `Profiler.stop()` CPU profile into self time per function: which
 * functions burned the main thread. It adds up the sample intervals rather
 * than `hitCount`, because the intervals carry the time that really passed.
 */

import { round } from "./metrics.mjs"

const frameLabel = ({ functionName, url, lineNumber }) =>
  `${functionName || "(anonymous)"} @ ${(url || "(native)").replace(/^https?:\/\/[^/]+/, "")}:${lineNumber + 1}`

export const summarizeCpuProfile = ({ nodes, samples, timeDeltas }, topCount = 25) => {
  const frames = new Map(nodes.map((node) => [node.id, node.callFrame]))
  const selfMicros = new Map()
  let totalMicros = 0
  let idleMicros = 0
  let gcMicros = 0
  let programMicros = 0

  samples.forEach((id, index) => {
    // `timeDeltas[i]` is the interval before sample `i`.
    const delta = Math.max(0, timeDeltas[index])
    totalMicros += delta
    const frame = frames.get(id)
    if (frame.functionName === "(idle)") {
      idleMicros += delta
      return
    }
    if (frame.functionName === "(garbage collector)") gcMicros += delta
    if (frame.functionName === "(program)") programMicros += delta
    const label = frameLabel(frame)
    selfMicros.set(label, (selfMicros.get(label) ?? 0) + delta)
  })

  const busyMicros = totalMicros - idleMicros
  const toMs = (micros) => round(micros / 1000)
  const percent = (part, whole) => (whole > 0 ? round((part / whole) * 100) : 0)
  return {
    sampleCount: samples.length,
    totalMs: toMs(totalMicros),
    idleMs: toMs(idleMicros),
    busyMs: toMs(busyMicros),
    busyPercent: percent(busyMicros, totalMicros),
    garbageCollectorMs: toMs(gcMicros),
    programMs: toMs(programMicros),
    topSelfTime: [...selfMicros]
      .sort((left, right) => right[1] - left[1])
      .slice(0, topCount)
      .map(([label, micros]) => ({ function: label, selfMs: toMs(micros), percentOfBusy: percent(micros, busyMicros) })),
  }
}
