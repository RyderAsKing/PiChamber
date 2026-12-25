#!/usr/bin/env node
/**
 * Records what receiving and rendering a live assistant response costs. It
 * creates a session, sends a prompt through the page's own authenticated Pi
 * API, and records until the session reports itself idle. The prompt is the
 * only stimulus: no input is synthesised.
 *
 * Streaming is judged by responsiveness, not totals: a response rendered in
 * one 4-second block and one rendered in eighty 50 ms blocks move the same
 * bytes, but only the second stays interactive. So the report leads with the
 * long tasks. See scripts/perf/DOCUMENTATION.md.
 */

import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  bypassServiceWorker, expandProjects, installIdleProbe, readStreamCounters, resetStreamCounters, settle,
  startRecording, startTracing,
} from "./perf/capture.mjs"
import { openBrowser, wait } from "./perf/cdp.mjs"
import {
  DEFAULT_PROFILE_DIR, enforceBudgets, prepareOutput, printList, printMetrics, printScheduledWork, printSelfTime,
  readBaseline, readOptions, run, writeJson,
} from "./perf/cli.mjs"
import { summarizeCpuProfile } from "./perf/cpu-profile.mjs"
import { round, summarizeLongTasks, summarizeTraceEvents } from "./perf/metrics.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const DEFAULT_PROMPT = "Write a technical explanation of how a bytecode virtual machine executes"
  + " a function call, about 800 words. Include three fenced code blocks in different languages"
  + " and a markdown table comparing stack and register machines. Do not use any tools."

const VIEWPORTS = {
  desktop: { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false },
  phone: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
  tablet: { width: 1024, height: 1366, deviceScaleFactor: 2, mobile: true },
}

const HELP = `Usage: bun run profile:session -- [options]

Records what PiChamber costs while an assistant response streams in.

Options:
  --url <url>              PiChamber URL (default: http://localhost:3000)
  --port <port>            Use this port instead of the one in --url
  --dir <path>             Session directory (default: repository root)
  --session <id>           Reuse this session instead of creating one
  --expand-projects        Expand every project in the sidebar before recording
  --expand-sessions        Click every "Show more sessions" control before
                           recording, so all session rows are mounted
  --view-session <id>      Display this session while the prompt streams into
                           another one. Measures what an idle session costs
                           while a different session is active in the
                           background.
  --prompt <text>          Prompt to send (default: a long markdown+code answer)
  --viewport <preset>      desktop, phone, or tablet (default: desktop)
  --model <provider/model> Model override (default: configured selection)
  --settle <seconds>       Wait after load before recording (default: 12)
  --timeout <seconds>      Give up waiting for idle (default: 600)
  --tail <seconds>         Keep recording after idle (default: 5)
  --output <directory>     Artifact directory
  --label <text>           Human label stored in the summary
  --chrome <path>          Chrome/Chromium executable
  --profile-dir <path>     Reusable isolated Chrome profile
  --headed                 Show the browser (default: headless)
  --sampling-interval <us> CPU sampler interval (default: 200)
  --baseline <directory>   Compare against a previous run directory
  --budget-long-tasks <n>  Fail when long tasks exceed this count
  --budget-longest <ms>    Fail when the longest task exceeds this
  --keep-session           Do not report the session as disposable
  --json                   Print the summary as JSON instead of a table
  --help                   Show this help

Exit code is non-zero when any provided budget is exceeded.`

const DEFAULTS = {
  url: "http://localhost:3000",
  port: null,
  dir: repoRoot,
  session: null,
  viewSession: null,
  expandProjects: false,
  expandSessions: false,
  prompt: DEFAULT_PROMPT,
  viewport: "desktop",
  model: null,
  settle: 12,
  timeout: 600,
  tail: 5,
  output: null,
  label: null,
  chrome: null,
  profileDir: DEFAULT_PROFILE_DIR,
  headed: false,
  samplingInterval: 200,
  baseline: null,
  budgetLongTasks: NaN,
  budgetLongest: NaN,
  keepSession: false,
  json: false,
}

/**
 * Calls the Pi API from the profiled page. The reusable profile already holds
 * the paired or signed-in session, so no credential ever enters the
 * profiler's arguments or output.
 */
const callPi = async (client, path, body) => {
  const result = await client.evaluate(`(async () => {
    const response = await fetch(${JSON.stringify(`/api/pi${path}`)}, ${JSON.stringify({
      method: body ? "POST" : "GET",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })})
    return { ok: response.ok, status: response.status, value: await response.json().catch(() => null) }
  })()`)
  if (!result.ok) {
    const code = result.value?.error?.code
    throw new Error(`Pi API ${path} failed with ${result.status}${code ? ` (${code})` : ""}`)
  }
  return result.value
}

const parseModel = (value) => {
  const [providerId, ...rest] = value.split("/")
  const modelId = rest.join("/")
  if (!providerId || !modelId) throw new Error("--model must use provider/model format")
  return { providerId, modelId }
}

/**
 * What the page shows of the session. A session in a directory the app is not
 * viewing renders nothing and gives a quiet, useless profile, so the run
 * checks that something was drawn.
 */
const countRendered = (client) => client.evaluate(`({
  messages: document.querySelectorAll("[data-message-id]").length,
  characters: document.body.innerText.length,
})`)

/**
 * Names the animations running right now. A trace shows their cost as
 * compositing work without saying what caused it.
 */
const listAnimations = (client) => client.evaluate(`(() => {
  const counts = new Map()
  for (const animation of document.getAnimations()) {
    const target = animation.effect?.target
    const classes = typeof target?.className === "string" ? target.className.trim().split(/\\s+/).filter(Boolean).slice(0, 4) : []
    const element = target ? [target.tagName.toLowerCase(), ...classes].join(".") : "(no target)"
    const description = animation.playState + " " + (animation.animationName || "transition/keyframes") + " on " + element
    counts.set(description, (counts.get(description) ?? 0) + 1)
  }
  return [...counts]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 20)
    .map(([description, count]) => ({ description, count }))
})()`)

/** Sends the prompt and samples until the session is idle again. */
const streamResponse = async (client, options, sessionId, recording) => {
  const sessionPath = `/sessions/${encodeURIComponent(sessionId)}`
  // Sends are fenced to the daemon's current stream epoch, as the UI's own are.
  const { streamEpoch } = await callPi(client, "/runtime")
  if (!streamEpoch) throw new Error("Pi runtime did not report a stream epoch")
  let sendError = null
  callPi(client, `${sessionPath}/prompt`, {
    sessionId,
    streamEpoch,
    text: options.prompt,
    directory: options.dir,
    ...(options.model ? { model: parseModel(options.model) } : {}),
  }).catch((error) => { sendError = error })

  let animations = null
  let sawBusy = false
  while (Date.now() - recording.startedAt < options.timeout * 1000) {
    await wait(1_000)
    await recording.sample()
    if (sendError) throw sendError
    // One look mid-stream names an animation that keeps running, without
    // polling inside the measured window.
    if (!animations && Date.now() - recording.startedAt > 15_000) animations = await listAnimations(client)

    // The session's own lifecycle says when it is done. Guessing from quiet
    // rendering or network would call a slow provider finished.
    const status = await callPi(client, `${sessionPath}?directory=${encodeURIComponent(options.dir)}`).catch(() => null)
    const lifecycle = status?.lifecycle ?? (status?.isStreaming ? "busy" : null)
    // A reply shorter than one poll is never seen busy.
    const answered = status?.messages?.some(({ message }) => message.role === "assistant" && message.createdAt >= recording.startedAt)
    if ((sawBusy || answered) && lifecycle === "idle") return { reachedIdle: true, animations }
    if (lifecycle && lifecycle !== "idle") sawBusy = true
  }
  console.warn(`WARNING: the session did not report idle within ${options.timeout}s; the capture is truncated.`)
  return { reachedIdle: false, animations }
}

const REPORTED_METRICS = [
  ["longTaskCount", "Long tasks (>50ms)"],
  ["longestTaskMs", "Longest task", "ms"],
  ["taskP95Ms", "Task p95", "ms"],
  ["taskP99Ms", "Task p99", "ms"],
  ["blockedPercent", "Time in long tasks", "%"],
  ["mainThreadBusyPercent", "Main-thread busy", "%"],
  ["recalcStylePerSecond", "Style recalcs/sec"],
  ["layoutsPerSecond", "Layouts/sec"],
  ["framesPerSecond", "Animation frames/sec", "", true],
  ["streamSeconds", "Stream duration", "s"],
  ["renderedCharacters", "Rendered characters", "", true],
  ["busyMsPerKilochar", "Busy per 1k chars", "ms"],
  ["recalcStylePerKilochar", "Style recalcs per 1k"],
  ["nodeGrowth", "DOM node growth"],
  ["listenerGrowth", "Listener growth"],
  ["heapGrowthMbPerSecond", "Heap growth", "MB/s"],
  ["heapMaxMb", "Heap max", "MB"],
]

const printReport = (summary, baseline) => {
  console.log(`\nStreaming profile — ${summary.metrics.streamSeconds}s response at ${summary.url}`)
  if (summary.label) console.log(`Label: ${summary.label}`)
  console.log(`Session: ${summary.sessionId}${summary.model ? `  Model: ${summary.model}` : ""}\n`)
  printMetrics(REPORTED_METRICS, summary.metrics, baseline)
  printSelfTime("Top self time while streaming:", summary.cpuProfile, 15)
  printList(`Animations running mid-stream:${summary.runningAnimations.length > 0 ? "" : " none"}`,
    summary.runningAnimations.slice(0, 12).map((entry) => [[entry.count, 4, "x"], entry.description]))

  const timeRow = (total, count, max, name) => [[round(total), 9, " ms"], [count, 6, "x"], [`max ${String(round(max)).padStart(7)}`, 0, " ms"], name]
  printList("Where recorded time went (timeline trace):",
    summary.traceBreakdown.slice(0, 14).map((entry) => timeRow(entry.totalMs, entry.count, entry.maxMs, entry.name)))
  const counters = summary.streamPerformance?.entries ?? []
  if (counters.length > 0) {
    printList("Application stream counters (total ms / count):", [...counters]
      .sort((left, right) => right.total - left.total)
      .slice(0, 12)
      .map((entry) => timeRow(entry.total, entry.count, entry.max, entry.metric)))
  }
  printScheduledWork("Top scheduled-work call sites while streaming:", summary.scheduledWork, 10)
}

run("Session profiling", async () => {
  const options = readOptions(HELP, DEFAULTS, { positive: ["timeout"] })
  const viewport = VIEWPORTS[options.viewport]
  if (!viewport) throw new Error("--viewport must be desktop, phone, or tablet")
  // Chrome on Windows can profile a server in WSL, so a POSIX path is the
  // server's own and must not be rewritten as one on this machine.
  if (!options.dir.startsWith("/")) options.dir = resolve(options.dir)
  const url = new URL(options.url)
  if (options.port) url.port = options.port

  const output = await prepareOutput(options.output, "session-profile")
  const baseline = await readBaseline(options.baseline, "session-summary.json")
  const { client, close } = await openBrowser({ ...options, headless: !options.headed })
  try {
    await bypassServiceWorker(client)
    await installIdleProbe(client)
    await client.send("Emulation.setDeviceMetricsOverride", viewport)
    await client.send("Emulation.setTouchEmulationEnabled", { enabled: viewport.mobile, maxTouchPoints: viewport.mobile ? 5 : 1 })
    await client.navigate(url.href)

    let sessionId = options.session
    if (!sessionId) {
      const created = await callPi(client, "/sessions", { cwd: options.dir, title: `perf: ${options.label ?? "streaming capture"}` })
      sessionId = created.session.id
    }
    console.log(`${options.session ? "Reusing" : "Created"} session ${sessionId}`)

    // The session on screen and the one that streams can differ: a background
    // session must not make the foreground one expensive.
    url.searchParams.set("session", options.viewSession ?? sessionId)
    // The app reads both of these as it boots; its stream counters are opt-in.
    await client.evaluate(`localStorage.setItem("pichamber_stream_perf", "1")`)
    if (options.expandProjects) await expandProjects(client)
    await client.navigate(url.href)
    console.log(`Opened the session; settling for ${options.settle}s.`)
    await settle(client, options)

    await resetStreamCounters(client)
    const tracing = await startTracing(client)
    const renderedBefore = await countRendered(client)
    const recording = await startRecording(client, options.samplingInterval)
    console.log("Dispatching the prompt and recording until the session reports idle.")
    const { reachedIdle, animations } = await streamResponse(client, options, sessionId, recording)
    const streamSeconds = round((Date.now() - recording.startedAt) / 1000)
    await wait(options.tail * 1000)

    const renderedAfter = await countRendered(client)
    const recorded = await recording.stop()
    const { events, complete: traceComplete } = await tracing.stop()
    const streamPerformance = await readStreamCounters(client)

    // A virtualized history keeps the same number of message elements while it
    // replaces rows, so growth in either counts, together with the app's own
    // message-list render counter.
    const renderedCharacterGrowth = renderedAfter.characters - renderedBefore.characters
    const messageListRendered = (streamPerformance?.entries ?? [])
      .some((entry) => entry.metric.startsWith("ui.message_list") && entry.count > 0)
    const renderedStream = Boolean(options.viewSession)
      || ((renderedAfter.messages > renderedBefore.messages || renderedCharacterGrowth > 0) && messageListRendered)
    // Responses differ in length even for one prompt, so two runs can only be
    // compared per character of rendered output.
    const perKilochar = (value) => (renderedCharacterGrowth > 0 ? round(value / (renderedCharacterGrowth / 1000)) : 0)

    const tasks = summarizeLongTasks(events)
    const summary = {
      recordedAt: new Date(recording.startedAt).toISOString(),
      label: options.label,
      url: options.url,
      viewport: { preset: options.viewport, ...viewport },
      sessionId,
      viewedSessionId: options.viewSession ?? sessionId,
      directory: options.dir,
      prompt: options.prompt,
      model: options.model,
      agent: null,
      reachedIdle,
      renderedStream,
      renderedMessagesBefore: renderedBefore.messages,
      renderedMessagesAfter: renderedAfter.messages,
      renderedCharacterGrowth,
      traceComplete,
      disposableSession: !options.keepSession && !options.session,
      metrics: {
        ...tasks,
        blockedPercent: round((tasks.longTaskTotalMs / (recorded.elapsedSeconds * 1000)) * 100),
        mainThreadBusyPercent: recorded.percent("TaskDuration"),
        recalcStylePerSecond: recorded.perSecond("RecalcStyleCount"),
        layoutsPerSecond: recorded.perSecond("LayoutCount"),
        framesPerSecond: round(recorded.probe.counters.rafScheduled / recorded.elapsedSeconds),
        renderedCharacters: renderedCharacterGrowth,
        busyMsPerKilochar: perKilochar(recorded.delta("TaskDuration") * 1000),
        recalcStylePerKilochar: perKilochar(recorded.delta("RecalcStyleCount")),
        streamSeconds,
        recordedSeconds: round(recorded.elapsedSeconds),
        ...recorded.growth,
      },
      frameLiveness: recorded.frameLiveness,
      runningAnimations: animations ?? [],
      cpuProfile: summarizeCpuProfile(recorded.profile),
      traceBreakdown: summarizeTraceEvents(events),
      streamPerformance,
      scheduledWork: recorded.probe,
      samples: recorded.samples,
    }
    await writeJson(output, "session-summary.json", summary, 2)
    await writeJson(output, "cpu-profile.cpuprofile", recorded.profile)

    if (tasks.taskCount === 0) {
      console.warn(
        "\nWARNING: the trace contained no RunTask events, so every long-task number below is a"
        + " placeholder zero rather than a measurement. Check the tracing categories before trusting them.",
      )
    }
    if (!renderedStream) {
      console.warn(
        "\nWARNING: the recorded page never rendered the streaming session"
        + ` (message elements ${renderedBefore.messages} -> ${renderedAfter.messages},`
        + ` message-list renders ${messageListRendered ? "fired" : "never fired"}).`
        + "\nThe session most likely belongs to a directory the browser is not viewing."
        + " Pass --dir for the directory the app has open. This capture measures nothing.",
      )
    }
    if (options.json) console.log(JSON.stringify(summary, null, 2))
    else printReport(summary, baseline)
    console.log(`\nSaved to ${output}`)
    if (summary.disposableSession) console.log(`Session ${sessionId} was created by this run and can be deleted.`)
    enforceBudgets([
      [options.budgetLongTasks, tasks.longTaskCount, "Long tasks"],
      [options.budgetLongest, tasks.longestTaskMs, "Longest task", "ms"],
    ])
  } finally {
    await close()
  }
})
