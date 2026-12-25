#!/usr/bin/env node
/**
 * Records a session driven by hand: a Chrome performance trace, a redacted
 * HAR, and the app's own counters. See scripts/profile-browser.md.
 */

import { createWriteStream } from "node:fs"
import { join } from "node:path"
import process from "node:process"
import { createInterface } from "node:readline/promises"
import { pipeline } from "node:stream/promises"

import { bypassServiceWorker, readMetrics, readStreamCounters, resetStreamCounters, startTracing } from "./perf/capture.mjs"
import { openBrowser, wait } from "./perf/cdp.mjs"
import { DEFAULT_PROFILE_DIR, prepareOutput, readOptions, run, writeJson } from "./perf/cli.mjs"
import { round } from "./perf/metrics.mjs"
import { projectSessionLoadPerformance } from "./profile-browser-session-load.mjs"

const HELP = `Usage: bun run profile:browser -- [options]

Options:
  --url <url>             PiChamber URL (default: http://localhost:3000)
  --duration <seconds>    Recording duration after Enter (default: 60)
  --output <directory>    Artifact directory (default: artifacts/browser-profile-<time>)
  --chrome <path>         Chrome/Chromium executable
  --profile-dir <path>    Reusable isolated Chrome profile
  --headless              Run without a visible browser
  --no-prompt             Start after a 5 second preparation delay
  --reload                Reload after recording starts to capture startup
  --help                  Show this help

The command records a Chrome performance trace, a redacted HAR, browser metrics,
and PiChamber's numeric render and load counters. It never records response bodies.`

const DEFAULTS = {
  url: "http://localhost:3000",
  duration: 60,
  output: null,
  chrome: null,
  profileDir: DEFAULT_PROFILE_DIR,
  headless: false,
  noPrompt: false,
  reload: false,
}

const SENSITIVE_HEADER = /authorization|cookie|token|secret|password|api[-_]?key|x-pichamber/i
const SENSITIVE_QUERY = /token|secret|password|auth|key|code|credential/i

const redactHeaders = (headers = {}) => Object.entries(headers).map(([name, value]) => ({
  name,
  value: SENSITIVE_HEADER.test(name) ? "[REDACTED]" : String(value),
}))

const redactUrl = (value) => {
  if (!URL.canParse(value)) return value
  const url = new URL(value)
  for (const name of [...url.searchParams.keys()]) {
    if (SENSITIVE_QUERY.test(name)) url.searchParams.set(name, "[REDACTED]")
  }
  return url.href
}

const redactTraceField = (key, value) => {
  if (SENSITIVE_HEADER.test(key)) return "[REDACTED]"
  return typeof value === "string" && /^https?:\/\//i.test(value) ? redactUrl(value) : value
}

/** Written in pieces: a long trace is larger than the longest string. */
const writeTrace = (path, events) => pipeline(function* () {
  yield '{"traceEvents":['
  for (const [index, event] of events.entries()) yield `${index > 0 ? "," : ""}${JSON.stringify(event, redactTraceField)}`
  yield "]}"
}, createWriteStream(path))

/** Collects each request, its response headers, and how it ended. Bodies are never read. */
const recordRequests = (client) => {
  const records = new Map()
  const update = (method, read) => client.on(method, (event) => {
    const record = records.get(event.requestId)
    if (record) Object.assign(record, read(event))
  })
  const unsubscribers = [
    client.on("Network.requestWillBeSent", ({ requestId, request, type, timestamp, wallTime }) => {
      records.set(requestId, { request, type, startedAt: timestamp, wallTime })
    }),
    update("Network.responseReceived", ({ response }) => ({ response })),
    update("Network.loadingFinished", ({ timestamp, encodedDataLength }) => ({ finishedAt: timestamp, encodedDataLength })),
    update("Network.loadingFailed", ({ timestamp, errorText }) => ({ finishedAt: timestamp, failed: errorText })),
  ]
  return {
    stop: () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
      return [...records.values()]
    },
  }
}

const harEntry = ({ request, response = {}, type, wallTime, startedAt, finishedAt, encodedDataLength, failed }) => {
  const duration = finishedAt ? Math.max(0, (finishedAt - startedAt) * 1000) : 0
  return {
    pageref: "page_1",
    startedDateTime: new Date(wallTime * 1000).toISOString(),
    time: duration,
    request: {
      method: request.method,
      url: redactUrl(request.url),
      httpVersion: "HTTP/1.1",
      headers: redactHeaders(request.headers),
      queryString: [],
      cookies: [],
      headersSize: -1,
      bodySize: Buffer.byteLength(request.postData ?? ""),
    },
    response: {
      status: response.status ?? 0,
      statusText: response.statusText ?? (failed ? "Failed" : ""),
      httpVersion: response.protocol ?? "",
      headers: redactHeaders(response.headers),
      cookies: [],
      content: { size: encodedDataLength ?? 0, mimeType: response.mimeType ?? "" },
      redirectURL: "",
      headersSize: -1,
      bodySize: encodedDataLength ?? -1,
    },
    cache: {},
    timings: { blocked: -1, dns: -1, connect: -1, send: 0, wait: duration, receive: 0, ssl: -1 },
    _resourceType: type ?? null,
    _failed: failed ?? null,
  }
}

const createHar = (records, startedAt) => ({
  log: {
    version: "1.2",
    creator: { name: "PiChamber browser profiler", version: "1" },
    pages: [{ startedDateTime: startedAt, id: "page_1", title: "PiChamber profile", pageTimings: {} }],
    entries: records.map(harEntry),
  },
})

const ATTRIBUTION_MARKS = [
  "pichamber.global_sessions.event_update_flush",
  "pichamber.navigation.session_select",
  "pichamber.navigation.session_state_set",
  "pichamber.react.session_sidebar_render",
  "pichamber.react.message_list_render",
]

/** The long tasks in which the app set each of its marks. */
const attributeLongTasks = (events, longTasks) => Object.fromEntries(ATTRIBUTION_MARKS.map((name) => {
  const marks = events.filter((event) => event.name === name)
  const durations = longTasks
    .filter((task) => marks.some((mark) => mark.pid === task.pid && mark.tid === task.tid
      && mark.ts >= task.ts && mark.ts <= task.ts + task.dur))
    .map((task) => task.dur / 1000)
  return [name, {
    marks: marks.length,
    longTasks: durations.length,
    totalLongTaskMs: round(durations.reduce((total, duration) => total + duration, 0), 3),
    longestTaskMs: round(Math.max(0, ...durations), 3),
  }]
}))

const waitUntilReady = async (options) => {
  if (options.noPrompt || options.headless || !process.stdin.isTTY) {
    console.log("Waiting 5 seconds before recording...")
    await wait(5_000)
    return
  }
  console.log(`\nChrome opened ${options.url}. Prepare the sessions and screen you want to measure.`)
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  await readline.question("Press Enter to start recording... ")
  readline.close()
}

run("Browser profiling", async () => {
  const options = readOptions(HELP, DEFAULTS, { positive: ["duration"] })
  const output = await prepareOutput(options.output, "browser-profile")
  const { client, executable, close } = await openBrowser(options)
  try {
    console.log(`Using browser: ${executable}`)
    await bypassServiceWorker(client)
    await client.navigate(options.url)
    // The app reads both as it boots.
    await client.evaluate(`
      localStorage.setItem("pichamber_stream_perf", "1")
      localStorage.setItem("pichamber_session_load_perf", "1")
    `)
    await client.reload(true)
    await waitUntilReady(options)

    await resetStreamCounters(client)
    await client.evaluate("if (window.__pichamberSessionLoadPerformance) window.__pichamberSessionLoadPerformance.events = []")
    const requests = recordRequests(client)
    const performanceMetricsBefore = await readMetrics(client)
    const heapBefore = await client.send("Runtime.getHeapUsage")
    const tracing = await startTracing(client, ["v8.execute", "loading"])

    console.log(`Recording for ${options.duration} seconds. Use PiChamber normally during this window.`)
    const startedAt = Date.now()
    const recordedAt = new Date(startedAt).toISOString()
    if (options.reload) await client.reload(true)
    await wait(options.duration * 1000 - (Date.now() - startedAt))

    const performanceMetricsAfter = await readMetrics(client)
    const heapAfter = await client.send("Runtime.getHeapUsage")
    const streamPerformance = await readStreamCounters(client)
    const sessionLoadPerformance = await client.evaluate(
      `(${projectSessionLoadPerformance})(window.__pichamberSessionLoadPerformance?.events ?? [], ${startedAt})`,
    )
    const { events, complete: traceComplete } = await tracing.stop()
    const records = requests.stop()

    const longTasks = events.filter((event) => event.name === "RunTask" && event.dur >= 50_000)
    const httpErrors = records.filter((record) => record.response?.status >= 400)
    const summary = {
      recordedAt,
      url: redactUrl(options.url),
      durationSeconds: options.duration,
      requests: records.length,
      failedRequests: records.filter((record) => record.failed || httpErrors.includes(record)).length,
      httpErrorResponses: httpErrors.length,
      transferredBytes: records.reduce((total, record) => total + (record.encodedDataLength ?? 0), 0),
      longTasksOver50ms: longTasks.length,
      longestTaskMs: Math.max(0, ...longTasks.map((task) => task.dur / 1000)),
      longTaskAttribution: attributeLongTasks(events, longTasks),
      performanceMetricsBefore,
      performanceMetricsAfter,
      heapBefore,
      heapAfter,
      streamPerformance,
      sessionLoadPerformance,
      includesRecordedReload: options.reload,
      traceComplete,
      traceFileComplete: false,
      privacy: "Headers and sensitive URL parameters are redacted. Response bodies are not captured.",
    }

    // The trace is large, so save everything else before trying to write it.
    await writeJson(output, "network.har", createHar(records, recordedAt), 2)
    await writeJson(output, "summary.json", summary, 2)
    try {
      await writeTrace(join(output, "trace.json"), events)
      summary.traceFileComplete = true
      await writeJson(output, "summary.json", summary, 2)
    } catch (error) {
      console.warn(`The trace file is incomplete; the summary and HAR are saved: ${error.message}`)
    }
    console.log(`\nProfile saved to ${output}`)
    console.log(`Long tasks over 50 ms: ${summary.longTasksOver50ms}; requests: ${summary.requests}`)
  } finally {
    await close()
  }
})
