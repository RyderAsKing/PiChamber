#!/usr/bin/env node
/**
 * Measures what the user waits for.
 *
 * `profile:idle` covers an app nobody touches and `profile:session` a streaming
 * reply. This command covers the rest of a normal minute: opening the app,
 * switching sessions, scrolling a transcript, typing, and opening surfaces.
 * Each scenario dispatches real input over CDP and reports the median across
 * `--rounds` of:
 *
 * - ready: input until the scenario's own DOM signal was painted;
 * - blocked: main-thread time past 50 ms per task (the part input waits on);
 * - worst frame: the longest gap between two frames;
 * - script, layout and style time inside the window.
 *
 * A scenario whose DOM signal never arrives throws. A quiet number must be a
 * measurement, never a click that missed.
 */

import { readMetrics } from "./perf/capture.mjs"
import { openBrowser, wait } from "./perf/cdp.mjs"
import { prepareOutput, readBaseline, readOptions, run, signed, writeJson } from "./perf/cli.mjs"
import { percentile, round } from "./perf/metrics.mjs"

const HELP = `Usage: bun run profile:interactions -- [options]

Measures cold load, session switching, scrolling, typing and opening surfaces.

Options:
  --url <url>             PiChamber URL (default: http://localhost:3000)
  --sessions <a,b,c>      Session ids to switch between. The first two are used
                          for the long-transcript scenarios (required).
  --rounds <n>            Rounds per scenario (default: 5)
  --throttle <n>          CPU slowdown factor (default: 4, a mid-range laptop)
  --only <a,b>            Run only these scenarios
  --output <directory>    Write interactions-summary.json here
  --baseline <directory>  Print the change against a previous --output
  --chrome <path>         Chrome/Chromium executable
  --help                  Show this help`

const DEFAULTS = {
  url: "http://localhost:3000",
  sessions: "",
  rounds: 5,
  throttle: 4,
  only: "",
  output: null,
  baseline: null,
  chrome: null,
}

// Runs in the page before application code: long tasks and a frame clock.
const installProbe = () => {
  const probe = { tasks: [], frames: [], recording: false, startedAt: 0 }
  window.__interactionProbe = probe
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) probe.tasks.push(entry.duration)
  }).observe({ type: "longtask", buffered: true })

  const tick = (at) => {
    if (!probe.recording) return
    probe.frames.push(at)
    requestAnimationFrame(tick)
  }
  probe.start = () => {
    Object.assign(probe, { tasks: [], frames: [], recording: true, startedAt: performance.now() })
    requestAnimationFrame(tick)
  }
  // Resolves with the time of the first frame in which the condition holds.
  probe.until = (condition, timeoutMs) => new Promise((resolve) => {
    const deadline = performance.now() + timeoutMs
    const check = () => {
      if (condition()) requestAnimationFrame(() => resolve(performance.now() - probe.startedAt))
      else if (performance.now() > deadline) resolve(null)
      else requestAnimationFrame(check)
    }
    check()
  })
  // Time past 50 ms in each long task, the part that input waits on.
  probe.blocked = () => probe.tasks.reduce((total, duration) => total + Math.max(0, duration - 50), 0)
  probe.stop = () => {
    probe.recording = false
    const gaps = probe.frames.slice(1).map((at, index) => at - probe.frames[index])
    return {
      frames: probe.frames.length,
      worst: Math.max(0, ...gaps),
      slow: gaps.filter((gap) => gap > 25).length,
      blocked: probe.blocked(),
    }
  }
}

const byLabel = (label) => `document.querySelector('[aria-label="${label}"]')`
const sessionRow = (id) => `document.querySelector('[data-session-row="${id}"] button')`
const COMPOSER = `document.querySelector('[data-chat-input] [contenteditable="true"], [data-chat-input] textarea')`
const CHANGES_BUTTON = `document.querySelector('button[aria-label^="Git,"], button[aria-label="Changes"]')`
const PANEL_OPEN = "document.querySelector('aside[data-context-panel]')?.getBoundingClientRect().width > 100"

const sessionShown = (id) => `(() => {
  const isOpen = new URL(location.href).searchParams.get("session") === "${id}"
    || document.querySelector('[data-session-row="${id}"]')?.className.includes("bg-interactive-selection")
  return isOpen && [...document.querySelectorAll("[data-message-id]")].some((element) => {
    const box = element.getBoundingClientRect()
    return box.height > 0 && box.bottom > 0 && box.top < innerHeight && element.checkVisibility({ opacityProperty: true })
  })
})()`

/** The element that scrolls the transcript. */
const TRANSCRIPT = `(() => {
  let element = [...document.querySelectorAll("[data-message-id]")].at(-1)
  while (element && !(element.scrollHeight > element.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(element).overflowY))) {
    element = element.parentElement
  }
  return element
})()`

/** Real input over CDP. */
const createInput = (client) => {
  const mouse = (type, params) => client.send("Input.dispatchMouseEvent", { type, ...params })
  const center = async (element) => {
    const point = await client.evaluate(`(() => {
      const element = ${element}
      // A row below the fold would otherwise take a click that lands on nothing.
      element?.scrollIntoView({ block: "nearest" })
      const box = element?.getBoundingClientRect()
      return box && { x: box.x + Math.min(box.width / 2, 60), y: box.y + box.height / 2 }
    })()`)
    if (!point) throw new Error(`Nothing on screen matches ${element}`)
    return point
  }
  return {
    click: async (element) => {
      const point = await center(element)
      await mouse("mouseMoved", point)
      await mouse("mousePressed", { button: "left", clickCount: 1, ...point })
      await mouse("mouseReleased", { button: "left", clickCount: 1, ...point })
    },
    key: async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
      for (const type of ["rawKeyDown", "keyUp"]) {
        await client.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode, modifiers })
      }
    },
    type: async (text) => {
      for (const letter of text) {
        await client.send("Input.insertText", { text: letter })
        await wait(25)
      }
    },
    /** Scrolls up through the transcript, then part of the way back. */
    scroll: async (element) => {
      const { x, y } = await center(element)
      for (let step = 0; step < 40; step += 1) {
        await mouse("mouseWheel", { x: x + 200, y, deltaX: 0, deltaY: step < 28 ? -500 : 500 })
        await wait(30)
      }
    },
  }
}

/** Runs `act`, waits for the DOM signal, and measures until `tailMs` later. */
const measure = async (client, { act, until, tailMs = 400 }) => {
  const before = await readMetrics(client)
  await client.evaluate("window.__interactionProbe.start()")
  await act()
  const ready = until ? await client.evaluate(`window.__interactionProbe.until(() => (${until}), 20000)`) : null
  if (until && ready === null) throw new Error(`its DOM signal never arrived (${until})`)
  await wait(tailMs)
  const probe = await client.evaluate("window.__interactionProbe.stop()")
  if (probe.frames < 2) throw new Error("the renderer produced no frames")
  const after = await readMetrics(client)
  const delta = (name) => after[name] - before[name]
  return {
    ...(until ? { ready } : {}),
    blocked: probe.blocked,
    worstFrame: probe.worst,
    slowFrames: probe.slow,
    script: delta("ScriptDuration") * 1000,
    layout: delta("LayoutDuration") * 1000,
    style: delta("RecalcStyleDuration") * 1000,
    layouts: delta("LayoutCount"),
    styles: delta("RecalcStyleCount"),
  }
}

/** Opens the app and measures from navigation until its session list and composer are drawn. */
const loadApp = async (client, url, cacheDisabled) => {
  await client.send("Network.setCacheDisabled", { cacheDisabled })
  let bytes = 0
  const unsubscribe = client.on("Network.loadingFinished", (event) => { bytes += event.encodedDataLength })
  await client.navigate(url)
  const ready = await client.evaluate(`window.__interactionProbe.until(
    () => document.querySelector("[data-session-row]") && document.querySelector("[data-chat-input]"), 60000)`)
  if (ready === null) throw new Error("The app never showed its session list and composer")
  await wait(2500)
  unsubscribe()
  const page = await client.evaluate(`({
    firstPaint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0,
    blocked: window.__interactionProbe.blocked(),
    scriptKb: performance.getEntriesByType("resource")
      .filter((entry) => /\\.js(\\?|$)/.test(entry.name))
      .reduce((total, entry) => total + entry.decodedBodySize, 0) / 1024,
  })`)
  const { ScriptDuration } = await readMetrics(client)
  return { ready, firstPaint: page.firstPaint, blocked: page.blocked, transferKb: bytes / 1024, scriptKb: page.scriptKb, script: ScriptDuration * 1000 }
}

const measureScenarios = async (client, options, sessions) => {
  const input = createInput(client)
  const only = options.only.split(",").filter(Boolean)
  const wants = (name) => only.length === 0 || only.includes(name)
  const results = {}
  const record = async (name, scenario) => {
    const sample = await measure(client, scenario).catch((error) => { throw new Error(`${name}: ${error.message}`) })
    ;(results[name] ??= []).push(sample)
  }
  const clickAndWait = async (element, milliseconds) => {
    await input.click(element)
    await wait(milliseconds)
  }
  const [first, second, third] = sessions
  const recordSwitch = (name, id, tailMs) =>
    record(name, { act: () => input.click(sessionRow(id)), until: sessionShown(id), tailMs })

  if (wants("load-cold")) {
    results["load-cold"] = []
    for (let index = 0; index < options.rounds; index += 1) results["load-cold"].push(await loadApp(client, options.url, true))
  }
  await loadApp(client, options.url, false)

  for (let index = 0; index < options.rounds; index += 1) {
    if (wants("switch-first-open")) {
      await loadApp(client, options.url, false)
      await recordSwitch("switch-first-open", first, 1200)
    }
    await clickAndWait(sessionRow(second), 1500)
    await clickAndWait(sessionRow(first), 1500)
    if (wants("switch-back")) await recordSwitch("switch-back", second, 800)
    if (wants("switch-short") && third) await recordSwitch("switch-short", third, 600)
    await clickAndWait(sessionRow(first), 1200)

    if (wants("scroll")) await record("scroll", { act: () => input.scroll(TRANSCRIPT) })
    if (wants("type")) {
      await clickAndWait(COMPOSER, 200)
      await record("type", {
        act: () => input.type("please check the retry helper again"),
        until: "document.querySelector('[data-chat-input]').textContent.includes('retry helper again')",
      })
      await input.key("a", "KeyA", 65, 2)
      await input.key("Backspace", "Backspace", 8)
      await wait(200)
    }
    if (wants("sidebar-toggle")) {
      await record("sidebar-toggle", { act: () => input.click(byLabel("Hide sessions")), until: byLabel("Open sessions"), tailMs: 600 })
      await clickAndWait(byLabel("Open sessions"), 600)
    }
    if (wants("panel-open")) {
      // The first click may only bring Git to the front of an open panel; the next one closes it.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (await client.evaluate(PANEL_OPEN)) await clickAndWait(CHANGES_BUTTON, 700)
      }
      await record("panel-open", {
        act: () => input.click(CHANGES_BUTTON),
        // The box animates open on its own; what the user waits for is its content.
        until: `${PANEL_OPEN} && document.querySelector('aside[data-context-panel] [aria-label="Select change mode"]')`,
        tailMs: 900,
      })
      await clickAndWait(CHANGES_BUTTON, 700)
    }
    if (wants("settings-open")) {
      await record("settings-open", {
        act: () => input.click(byLabel("Settings")),
        until: "document.querySelector('[data-settings-view], [role=\"dialog\"]')",
        tailMs: 900,
      })
      await input.key("Escape", "Escape", 27)
      await wait(700)
    }
  }
  return results
}

/** The median of each metric across the rounds. */
const summarizeSamples = (samples) => Object.fromEntries(Object.keys(samples[0])
  .map((metric) => [metric, round(percentile(samples.map((sample) => sample[metric]), 0.5), 1)]))

run("Interaction profiling", async () => {
  const options = readOptions(HELP, DEFAULTS, { positive: ["rounds", "throttle"] })
  const sessions = options.sessions.split(",").filter(Boolean)
  if (sessions.length < 2) throw new Error("--sessions needs at least two session ids")
  const baseline = await readBaseline(options.baseline, "interactions-summary.json")

  const { client, close } = await openBrowser({ chrome: options.chrome })
  let results
  try {
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await client.send("Emulation.setCPUThrottlingRate", { rate: options.throttle })
    await client.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${installProbe})()` })
    results = await measureScenarios(client, options, sessions)
  } finally {
    await close()
  }

  const summary = Object.fromEntries(Object.entries(results).map(([name, samples]) => [name, summarizeSamples(samples)]))
  if (options.output) {
    const { throttle, rounds } = options
    await writeJson(await prepareOutput(options.output), "interactions-summary.json", { throttle, rounds, summary, results }, 2)
  }
  for (const [name, metrics] of Object.entries(summary)) {
    console.log(`\n${name}`)
    for (const [metric, value] of Object.entries(metrics)) {
      const previous = baseline?.summary[name]?.[metric]
      const change = previous ? ` (${signed(Math.round((value / previous - 1) * 100))}%)` : ""
      console.log(`  ${metric.padEnd(12)} ${String(value).padStart(9)}${previous === undefined ? "" : `  was ${previous}${change}`}`)
    }
  }
})
