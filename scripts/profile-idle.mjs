#!/usr/bin/env node
/**
 * Records what PiChamber does while nobody interacts with it: it loads the
 * app, lets it settle, then watches a window in which no input is delivered.
 * Everything reported is work the app does while the user does nothing, which
 * users notice as fan noise, battery drain, and a permanently busy tab.
 *
 * `--baseline` compares with an earlier run and `--budget-*` makes the command
 * exit non-zero, so it serves both as an investigation and as a gate.
 * See scripts/perf/DOCUMENTATION.md.
 */

import {
  DEFAULT_PROFILE_DIR, enforceBudgets, prepareOutput, printMetrics, printScheduledWork, printSelfTime,
  readBaseline, readOptions, run, signed, verdict, writeJson,
} from "./perf/cli.mjs"
import { bypassServiceWorker, expandProjects, installIdleProbe, settle, startRecording } from "./perf/capture.mjs"
import { openBrowser, wait } from "./perf/cdp.mjs"
import { summarizeCpuProfile } from "./perf/cpu-profile.mjs"
import { growthPerSecond, round } from "./perf/metrics.mjs"
import { cyclePanels, parseCycleModes, recordNetwork } from "./perf/network.mjs"

const HELP = `Usage: bun run profile:idle -- [options]

Records what PiChamber does while nobody is interacting with it.

Options:
  --url <url>              PiChamber URL (default: http://localhost:3000)
  --session <id>           Open this session before recording (deep link)
  --expand-sessions        Click every "Show more sessions" control until the
                           sidebar has no collapsed session lists left, so all
                           session rows are mounted. Clicks happen before the
                           recording window, which stays input-free.
  --expand-projects        Expand every project in the sidebar before
                           recording, which mounts a row per worktree and
                           session directory
  --panel <mode[=target]>  Open the context panel on this surface before
                           recording (git, file, terminal, context, browser,
                           preview, pull-requests, issues, extensions).
                           Repeatable; the first entry becomes the active tab.
  --cycle-panels <a,b,c>   After the idle window, activate each context-panel
                           mode in order (e.g. git,terminal,files) to measure
                           per-switch refetches. Repeats for --cycle-rounds.
  --cycle-rounds <n>       Panel-cycle rounds (default: 3)
  --cycle-dwell-ms <ms>    Wait on each panel mode before switching (default:
                           2000). API requests between activations are
                           attributed to the switch that preceded them.
  --duration <seconds>     Idle recording window (default: 30)
  --settle <seconds>       Wait after load before recording (default: 15)
  --output <directory>     Artifact directory (default: artifacts/idle-profile-<time>)
  --label <text>           Human label stored in the summary
  --chrome <path>          Chrome/Chromium executable
  --profile-dir <path>     Reusable isolated Chrome profile
  --headed                 Show the browser (default: headless)
  --sampling-interval <us> CPU sampler interval in microseconds (default: 200)
  --baseline <directory>   Compare against a previous run directory
  --budget-cpu <percent>   Fail when idle main-thread busy time exceeds this
  --budget-listeners <n>   Fail when net listener growth exceeds this
  --budget-heap <mb>       Fail when heap growth exceeds this
  --budget-requests-per-minute <n>
                           Fail when idle API requests per minute exceeds this
  --json                   Print the summary as JSON instead of a table
  --help                   Show this help

Exit code is non-zero when any provided budget is exceeded.`

const DEFAULTS = {
  url: "http://localhost:3000",
  session: null,
  panel: [],
  expandProjects: false,
  expandSessions: false,
  duration: 30,
  settle: 15,
  output: null,
  label: null,
  chrome: null,
  profileDir: DEFAULT_PROFILE_DIR,
  headed: false,
  samplingInterval: 200,
  baseline: null,
  budgetCpu: NaN,
  budgetListeners: NaN,
  budgetHeap: NaN,
  budgetRequestsPerMinute: NaN,
  cyclePanels: "",
  cycleRounds: 3,
  cycleDwellMs: 2000,
  json: false,
}

/**
 * Opens the context panel by writing the state the app restores on boot, so
 * the recorded window stays free of work that a click would cause.
 */
const seedContextPanel = async (client, panels) => {
  const now = Date.now()
  const tabs = panels.map((panel, index) => {
    const [name, ...target] = panel.split("=")
    const mode = name.trim()
    const targetPath = target.join("=").trim() || null
    const keepsTarget = targetPath && (mode === "file" || mode === "preview")
    return { id: keepsTarget ? `${mode}:${targetPath}` : mode, mode, targetPath, dedupeKey: keepsTarget ? targetPath : mode, touchedAt: now + index }
  })
  const state = { isOpen: true, expanded: false, tabs, activeTabId: tabs[0].id, touchedAt: now }
  const readDirectory = () => client.evaluate(`localStorage.getItem("ui-store") && localStorage.getItem("lastDirectory")`)
  // A new profile has no state until the app first saves it, and opening
  // --session moves the app to that session's folder a moment after load.
  let directory
  let unchangedReads = 0
  for (let attempt = 0; unchangedReads < 6 && attempt < 40; attempt += 1) {
    await wait(250)
    const current = await readDirectory()
    unchangedReads = current && current === directory ? unchangedReads + 1 : 0
    directory = current
  }
  if (!directory) throw new Error("Could not open the context panel: the app has not saved its state in this profile")
  await client.evaluate(`(() => {
    const store = JSON.parse(localStorage.getItem("ui-store"))
    store.state.contextPanelByDirectory = { ...store.state.contextPanelByDirectory, [${JSON.stringify(directory)}]: ${JSON.stringify(state)} }
    localStorage.setItem("ui-store", JSON.stringify(store))
  })()`)
  console.log(`Context panel seeded for ${directory}: ${panels.join(", ")}`)
}

const assertPanelOpen = async (client) => {
  const open = await client.evaluate(`document.querySelector('aside[data-context-panel="true"]')?.getBoundingClientRect().width > 10`)
  if (!open) throw new Error("--panel did not open the context panel; is its mode one that --help lists?")
}

const REPORTED_METRICS = [
  ["mainThreadBusyPercent", "Main-thread busy", "%"],
  ["scriptPercent", "Script", "%"],
  ["recalcStylePercent", "Style recalc", "%"],
  ["layoutPercent", "Layout", "%"],
  ["recalcStylePerSecond", "Style recalcs/sec"],
  ["layoutsPerSecond", "Layouts/sec"],
  ["tasksPerSecond", "Tasks/sec"],
  ["listenerGrowth", "Listener growth"],
  ["nodeGrowth", "DOM node growth"],
  ["heapGrowthMbPerSecond", "Heap growth", "MB/s"],
  ["heapMaxMb", "Heap max", "MB"],
]

const requestLabel = ({ key, queryParamNames: names }) => (names.length > 0 ? `${key}{?${names.join(",")}}` : key)

const printNetworkWindow = (title, network, previous) => {
  console.log(`\n${title} (${network.durationSeconds}s):`)
  console.log(
    `  API requests: ${network.totalApi} (${network.apiPerMinute}/min)`
    + `  Static/other: ${network.totalStatic}  WS opened: ${network.wsOpened}  SSE opened: ${network.sseOpened}`,
  )
  if (network.grouped.length === 0) {
    console.log("  No API requests recorded in this window.")
    return
  }
  console.log("    Count  Distinct  Per/min  Method  Pathname (query names only, never values)")
  for (const entry of network.grouped.slice(0, 20)) {
    console.log(`  ${String(entry.count).padStart(7)}  ${String(entry.distinct).padStart(8)}  ${String(entry.perMinute).padStart(7)}  ${requestLabel(entry)}`)
  }
  if (previous) {
    const change = round(network.apiPerMinute - previous.apiPerMinute)
    console.log(`  Baseline API req/min was ${previous.apiPerMinute}; change ${signed(change)}${verdict(change)}`)
  }
}

const printPanelCycle = ({ modes, rounds, dwellMs, total, perMode, perModePerRound }) => {
  console.log(`\nPanel cycle — modes ${modes.join(", ")} x${rounds} (dwell ${dwellMs}ms):`)
  console.log(`  Total cycle API requests: ${total.totalApi}  Static/other: ${total.totalStatic}`)
  console.log("  Per-switch API requests:")
  for (const row of perModePerRound) console.log(`    ${row.map((cell) => String(cell).padStart(14)).join("")}`)
  console.log("  Per-mode totals (API requests across all rounds):")
  for (const [mode, totals] of Object.entries(perMode)) {
    console.log(`    ${mode.padEnd(14)} ${String(totals.totalApi).padStart(6)} total  ${String(totals.meanPerSwitch).padStart(6)}/switch over ${totals.switches} switches`)
  }
  console.log("    Count  Method  Pathname (query names only, never values)")
  for (const entry of total.grouped.slice(0, 15)) console.log(`  ${String(entry.count).padStart(7)}  ${requestLabel(entry)}`)
}

const printReport = (summary, baseline) => {
  console.log(`\nIdle profile — ${summary.durationSeconds}s window at ${summary.url}`)
  if (summary.label) console.log(`Label: ${summary.label}`)
  console.log("")
  printMetrics(REPORTED_METRICS, summary.metrics, baseline)
  printSelfTime("Top self time while idle:", summary.cpuProfile, 12)
  printScheduledWork("Top scheduled-work call sites while idle:", summary.scheduledWork, 12)
  const { counters } = summary.scheduledWork
  console.log(
    `\nScheduled during window: timeouts ${counters.setTimeoutScheduled}, intervals ${counters.setIntervalScheduled},`
    + ` frames ${counters.rafScheduled}, listeners +${counters.listenersAdded}/-${counters.listenersRemoved},`
    + ` mutations ${counters.mutationRecords}, resizes ${counters.resizeEntries}, fetches ${counters.fetches}`,
  )
  const { settle, idle, cycle } = summary.network
  printNetworkWindow("Network requests (settle/startup)", settle, baseline?.network?.settle)
  printNetworkWindow("Network requests (idle)", idle, baseline?.network?.idle)
  if (cycle) printPanelCycle(cycle)
}

run("Idle profiling", async () => {
  const options = readOptions(HELP, DEFAULTS, { positive: ["duration", "cycleRounds"] })
  const cycleModes = parseCycleModes(options.cyclePanels)
  const url = new URL(options.url)
  if (options.session) url.searchParams.set("session", options.session)

  const output = await prepareOutput(options.output, "idle-profile")
  const baseline = await readBaseline(options.baseline, "idle-summary.json")
  const { client, close } = await openBrowser({ ...options, headless: !options.headed })
  try {
    const network = recordNetwork(client)
    let bootedAt = Date.now()
    await bypassServiceWorker(client)
    await installIdleProbe(client)
    // A fixed viewport keeps runs comparable and guarantees a compositor in
    // headless mode, so frame-driven work is measured rather than skipped.
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false })
    await client.navigate(url.href)

    if (options.expandProjects) await expandProjects(client)
    if (options.panel.length > 0) await seedContextPanel(client, options.panel)
    if (options.expandProjects || options.panel.length > 0) {
      // The startup window covers exactly one boot: the reload that applies
      // the stored state, not the throwaway first load.
      bootedAt = Date.now()
      await client.reload()
    }

    console.log(`Loaded ${url.href}; settling for ${options.settle}s before recording.`)
    await settle(client, options)
    if (options.panel.length > 0) await assertPanelOpen(client)

    const recording = await startRecording(client, options.samplingInterval)
    console.log(`Recording ${options.duration}s of idle time. No input is delivered to the page.`)
    while (Date.now() - recording.startedAt < options.duration * 1000) {
      await wait(1_000)
      await recording.sample()
    }
    const recorded = await recording.stop()

    const summary = {
      recordedAt: new Date().toISOString(),
      label: options.label,
      url: url.href,
      durationSeconds: round(recorded.elapsedSeconds),
      settleSeconds: options.settle,
      metrics: {
        mainThreadBusyPercent: recorded.percent("TaskDuration"),
        scriptPercent: recorded.percent("ScriptDuration"),
        recalcStylePercent: recorded.percent("RecalcStyleDuration"),
        layoutPercent: recorded.percent("LayoutDuration"),
        tasksPerSecond: recorded.perSecond("TaskCount"),
        recalcStylePerSecond: recorded.perSecond("RecalcStyleCount"),
        layoutsPerSecond: recorded.perSecond("LayoutCount"),
        ...recorded.growth,
        listenerGrowthPerSecond: growthPerSecond(recorded.samples, "jsEventListeners"),
        documents: recorded.after.Documents,
        frames: recorded.after.Frames,
      },
      cpuProfile: summarizeCpuProfile(recorded.profile),
      scheduledWork: recorded.probe,
      samples: recorded.samples,
      frameLiveness: recorded.frameLiveness,
      network: {
        instrument: "cdp-Network.requestWillBeSent",
        settle: network.summarize(bootedAt, recording.startedAt),
        idle: network.summarize(recording.startedAt, recorded.endedAt),
        // Rail clicks are input, so the cycle runs after the input-free window.
        ...(cycleModes.length > 0
          ? { cycle: await cyclePanels(client, network, { modes: cycleModes, rounds: options.cycleRounds, dwellMs: options.cycleDwellMs }) }
          : {}),
      },
    }
    if (network.isEmpty()) {
      // Loading a page always makes requests, so none means the instrument was off.
      summary.network.livenessWarning = "Chrome reported no requests during load, settle, or idle, so the network"
        + " section measured nothing. Check the Chrome build before trusting it."
      console.warn(`\nWARNING: ${summary.network.livenessWarning}`)
    }

    await writeJson(output, "idle-summary.json", summary, 2)
    await writeJson(output, "cpu-profile.cpuprofile", recorded.profile)
    if (options.json) console.log(JSON.stringify(summary, null, 2))
    else printReport(summary, baseline)
    console.log(`\nSaved to ${output}`)
    enforceBudgets([
      [options.budgetCpu, summary.metrics.mainThreadBusyPercent, "Idle main-thread busy", "%"],
      [options.budgetListeners, summary.metrics.listenerGrowth, "Listener growth"],
      [options.budgetHeap, summary.metrics.heapGrowthMbPerSecond, "Heap growth", "MB/s"],
      [options.budgetRequestsPerMinute, summary.network.idle.apiPerMinute, "Idle API requests", "/min"],
    ])
  } finally {
    await close()
  }
})
