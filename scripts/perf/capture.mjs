/** The recording steps shared by the profile commands. */

import { wait } from "./cdp.mjs"
import { buildIdleProbeSource, IDLE_PROBE_GLOBAL } from "./idle-probe.mjs"
import { growthPerSecond, round } from "./metrics.mjs"

/** Chrome's own counters by name. */
export const readMetrics = async (client) => {
  const { metrics } = await client.send("Performance.getMetrics")
  return Object.fromEntries(metrics.map(({ name, value }) => [name, value]))
}

/** Measure the current build, never a bundle an earlier run's service worker cached. */
export const bypassServiceWorker = (client) => client.send("Network.setBypassServiceWorker", { bypass: true })

export const installIdleProbe = (client) =>
  client.send("Page.addScriptToEvaluateOnNewDocument", { source: buildIdleProbeSource() })

/**
 * Expands every project. The sidebar persists the ids of collapsed projects,
 * so an empty list expands everything. Requires a reload to take effect.
 */
export const expandProjects = async (client) => {
  await client.evaluate(`localStorage.setItem("oc.sessions.projectCollapse", "[]")`)
  console.log("Expanded every project in the sidebar.")
}

/**
 * Clicks every "Show more sessions" control until none remain. Their paging is
 * component state, so storage cannot seed it, and they exist only once the
 * sidebar has populated: call this after the page has settled. It matches the
 * English label; in another language it expands nothing and reports zero.
 */
const expandSessionLists = async (client) => {
  let total = 0
  for (let pass = 0; pass < 40; pass += 1) {
    const clicked = await client.evaluate(`(() => {
      const controls = [...document.querySelectorAll("button")]
        .filter((button) => button.textContent.toLowerCase().includes("show more"))
      for (const control of controls) control.click()
      return controls.length
    })()`)
    if (!clicked) break
    total += clicked
    await wait(400)
  }
  return total
}

/** Waits out startup work, and again after expanding the session lists. */
export const settle = async (client, { settle: seconds, expandSessions }) => {
  await wait(seconds * 1000)
  if (!expandSessions) return
  console.log(`Expanded ${await expandSessionLists(client)} collapsed session lists; settling ${seconds}s again.`)
  await wait(seconds * 1000)
}

/** Starts the call-site probe, the CPU sampler and the counters together. */
export const startRecording = async (client, samplingInterval) => {
  await client.evaluate(`globalThis.${IDLE_PROBE_GLOBAL}.start()`)
  await client.send("Profiler.setSamplingInterval", { interval: samplingInterval })
  await client.send("Profiler.start")
  const before = await readMetrics(client)
  const startedAt = Date.now()
  const samples = []

  return {
    startedAt,
    sample: async () => {
      const current = await readMetrics(client)
      samples.push({
        elapsedSeconds: round((Date.now() - startedAt) / 1000),
        jsHeapUsedMb: round(current.JSHeapUsedSize / (1024 * 1024)),
        jsEventListeners: current.JSEventListeners,
        nodes: current.Nodes,
        taskDuration: round(current.TaskDuration, 3),
      })
    },
    stop: async () => {
      const frameLiveness = await measureFrames(client)
      const elapsedSeconds = (Date.now() - startedAt) / 1000
      const endedAt = Date.now()
      const after = await readMetrics(client)
      const { profile } = await client.send("Profiler.stop")
      await client.evaluate(`globalThis.${IDLE_PROBE_GLOBAL}.stop()`)
      const probe = await client.evaluate(`globalThis.${IDLE_PROBE_GLOBAL}.snapshot()`)
      return { ...compareCounters(before, after, elapsedSeconds, samples), endedAt, elapsedSeconds, frameLiveness, profile, probe, samples }
    },
  }
}

/**
 * A throttled or occluded renderer reports almost no rendering work whatever
 * the page does, so say so instead of printing a falsely clean report.
 */
const measureFrames = async (client) => {
  const liveness = await client.evaluate(`new Promise((resolve) => {
    let frames = 0
    const startedAt = performance.now()
    const finish = () => resolve({ framesPerSecond: frames, visibilityState: document.visibilityState })
    const tick = () => {
      frames += 1
      if (performance.now() - startedAt < 1000) requestAnimationFrame(tick)
      else finish()
    }
    requestAnimationFrame(tick)
    setTimeout(finish, 2000)
  })`)
  if (liveness.framesPerSecond < 10) {
    console.warn(
      `\nWARNING: the renderer produced ${liveness.framesPerSecond} frames per second`
      + ` (visibility: ${liveness.visibilityState}). Rendering metrics from this run understate real work.`,
    )
  }
  return liveness
}

/** How the counters moved, plus the growth metrics every summary reports. */
const compareCounters = (before, after, elapsedSeconds, samples) => {
  const delta = (name) => after[name] - before[name]
  const heap = samples.map((sample) => sample.jsHeapUsedMb)
  return {
    delta,
    perSecond: (name) => round(delta(name) / elapsedSeconds),
    percent: (name) => round((delta(name) / elapsedSeconds) * 100),
    after,
    growth: {
      nodeStart: before.Nodes,
      nodeEnd: after.Nodes,
      nodeGrowth: delta("Nodes"),
      listenerStart: before.JSEventListeners,
      listenerEnd: after.JSEventListeners,
      listenerGrowth: delta("JSEventListeners"),
      heapStartMb: heap.at(0) ?? 0,
      heapEndMb: heap.at(-1) ?? 0,
      heapMaxMb: Math.max(0, ...heap),
      heapGrowthMbPerSecond: growthPerSecond(samples, "jsHeapUsedMb"),
    },
  }
}

/** Collects trace events until `stop()`, which returns what arrived and whether Chrome confirmed the end. */
export const startTracing = async (client, extraCategories = []) => {
  const events = []
  // A spread push overflows the call stack: one chunk can carry hundreds of thousands of events.
  const unsubscribe = client.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value ?? []) events.push(event)
  })
  await client.send("Tracing.start", {
    transferMode: "ReportEvents",
    // `RunTask` is only emitted under the disabled-by-default timeline
    // category. Without it the capture silently reports zero long tasks.
    categories: [
      "devtools.timeline",
      "disabled-by-default-devtools.timeline",
      "disabled-by-default-devtools.timeline.frame",
      "blink.user_timing",
      ...extraCategories,
    ].join(","),
  })
  return {
    stop: async () => {
      let complete = true
      try {
        await Promise.all([client.once("Tracing.tracingComplete", 120_000), client.send("Tracing.end")])
      } catch (error) {
        complete = false
        console.warn(`Chrome did not confirm trace completion; keeping the partial trace: ${error.message}`)
        // Give events Chrome already buffered a last turn.
        await wait(2_000)
      }
      unsubscribe()
      return { events, complete }
    },
  }
}

/** Turns on the application's own stream counters, which are opt-in, and clears them. */
export const resetStreamCounters = (client) => client.evaluate(`
  window.__pichamberStreamPerformance?.setEnabled(true)
  window.__pichamberStreamPerformance?.reset()
`)

export const readStreamCounters = (client) => client.evaluate(`window.__pichamberStreamPerformance?.getSnapshot()`)
