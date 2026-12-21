#!/usr/bin/env node
/**
 * Fully automated interaction capture for PiChamber: what the user waits for.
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

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import process from "node:process"

import { CdpClient, createPageTarget, evaluateValue, launchChrome, reservePort, resolveChrome, wait } from "./perf/cdp.mjs"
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

const parseArgs = (argv) => {
  const options = { url: "http://localhost:3000", sessions: [], rounds: 5, throttle: 4, only: null, output: null, baseline: null, chrome: null }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === "--help") return { ...options, help: true }
    const value = argv[index += 1]
    if (value === undefined) throw new Error(`${flag} needs a value`)
    if (flag === "--url") options.url = value.replace(/\/$/, "")
    else if (flag === "--sessions") options.sessions = value.split(",").filter(Boolean)
    else if (flag === "--rounds") options.rounds = Math.max(1, Number(value) || 1)
    else if (flag === "--throttle") options.throttle = Math.max(1, Number(value) || 1)
    else if (flag === "--only") options.only = new Set(value.split(","))
    else if (flag === "--output") options.output = resolve(value)
    else if (flag === "--baseline") options.baseline = resolve(value)
    else if (flag === "--chrome") options.chrome = value
    else throw new Error(`Unknown option: ${flag}`)
  }
  if (options.sessions.length < 2) throw new Error("--sessions needs at least two session ids")
  return options
}

// Runs before application code: long tasks and a frame clock.
const PROBE = `(() => {
  const probe = { tasks: [], frames: [], recording: false }
  window.__interactionProbe = probe
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) probe.tasks.push([entry.startTime, entry.duration])
  }).observe({ type: 'longtask', buffered: true })
  const tick = (at) => {
    if (!probe.recording) return
    probe.frames.push(at)
    requestAnimationFrame(tick)
  }
  probe.start = () => { probe.tasks = []; probe.frames = []; probe.recording = true; probe.startedAt = performance.now(); requestAnimationFrame(tick) }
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
  probe.stop = () => {
    probe.recording = false
    let worst = 0
    let slow = 0
    for (let index = 1; index < probe.frames.length; index += 1) {
      const gap = probe.frames[index] - probe.frames[index - 1]
      worst = Math.max(worst, gap)
      if (gap > 25) slow += 1
    }
    return {
      frames: probe.frames.length,
      worst,
      slow,
      blocked: probe.tasks.reduce((sum, [, duration]) => sum + Math.max(0, duration - 50), 0),
    }
  }
})()`

const METRICS = ["ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "LayoutCount", "RecalcStyleCount"]

const main = async () => {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) return void console.log(HELP)

  const profileDir = await mkdtemp(join(tmpdir(), "pichamber-interactions-"))
  const port = await reservePort()
  const chrome = launchChrome({
    chrome: resolveChrome(options.chrome ?? process.env.CHROME), profileDir, port, headless: true,
    extraArgs: ["--window-size=1440,900", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : [])],
  })
  const results = {}
  try {
    const target = await createPageTarget(port)
    const client = new CdpClient(target.webSocketDebuggerUrl)
    await client.connect()
    for (const domain of ["Page", "Runtime", "Performance", "Network"]) await client.send(`${domain}.enable`)
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await client.send("Emulation.setCPUThrottlingRate", { rate: options.throttle })
    await client.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE })

    const readMetrics = async () => {
      const { metrics } = await client.send("Performance.getMetrics")
      return Object.fromEntries(metrics.filter((entry) => METRICS.includes(entry.name)).map((entry) => [entry.name, entry.value]))
    }
    const center = async (selector) => {
      const point = await evaluateValue(client, `(() => {
        const element = ${selector}
        if (!element) return null
        const box = element.getBoundingClientRect()
        return { x: box.x + Math.min(box.width / 2, 60), y: box.y + box.height / 2 }
      })()`)
      if (!point) throw new Error(`Nothing on screen matches ${selector}`)
      return point
    }
    const click = async (selector) => {
      const point = await center(selector)
      await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point })
      await client.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point })
      await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point })
    }
    const key = async (name, code, keyCode, modifiers = 0) => {
      await client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code, windowsVirtualKeyCode: keyCode, modifiers })
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: keyCode, modifiers })
    }

    const record = async (name, { act, until, tailMs = 400 }) => {
      const before = await readMetrics()
      await evaluateValue(client, "window.__interactionProbe.start()")
      await act()
      const ready = until ? await evaluateValue(client, `window.__interactionProbe.until(() => (${until}), 20000)`) : null
      if (until && ready === null) throw new Error(`${name}: its DOM signal never arrived (${until})`)
      await wait(tailMs)
      const probe = await evaluateValue(client, "window.__interactionProbe.stop()")
      if (probe.frames < 2) throw new Error(`${name}: the renderer produced no frames`)
      const after = await readMetrics()
      const sample = {
        ...(ready === null ? {} : { ready }),
        blocked: probe.blocked, worstFrame: probe.worst, slowFrames: probe.slow,
        script: (after.ScriptDuration - before.ScriptDuration) * 1000,
        layout: (after.LayoutDuration - before.LayoutDuration) * 1000,
        style: (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000,
        layouts: after.LayoutCount - before.LayoutCount,
        styles: after.RecalcStyleCount - before.RecalcStyleCount,
      }
      ;(results[name] ??= []).push(sample)
    }
    const wants = (name) => !options.only || options.only.has(name)

    const row = (id) => `document.querySelector('[data-session-row="${id}"] button')`
    const transcript = "(() => { for (let element = [...document.querySelectorAll('[data-message-id]')].at(-1); element; element = element.parentElement) { if (element.scrollHeight > element.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(element).overflowY)) return element } })()"
    const [first, second, third] = options.sessions
    const opened = (id) => `new URL(location.href).searchParams.get('session') === '${id}' || document.querySelector('[data-session-row="${id}"]')?.className.includes('bg-interactive-selection')`
    const shown = (id) => `(${opened(id)}) && [...document.querySelectorAll('[data-message-id]')].some((element) => { const box = element.getBoundingClientRect(); return box.height > 0 && box.bottom > 0 && box.top < innerHeight && element.checkVisibility({ opacityProperty: true }) })`

    const load = async (cacheDisabled) => {
      await client.send("Network.setCacheDisabled", { cacheDisabled })
      let bytes = 0
      const off = client.on("Network.loadingFinished", (event) => { bytes += event.encodedDataLength })
      const loaded = client.once("Page.loadEventFired", 60_000)
      await client.send("Page.navigate", { url: options.url })
      await loaded
      const readySource = "document.querySelector('[data-session-row]') && document.querySelector('[data-chat-input]')"
      const ready = await evaluateValue(client, `(window.__interactionProbe.startedAt = 0, window.__interactionProbe.until(() => ${readySource}, 60000))`)
      if (ready === null) throw new Error("The app never showed its session list and composer")
      await wait(2500)
      off()
      const extra = await evaluateValue(client, `(() => {
        const probe = window.__interactionProbe
        return {
          paint: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0,
          blocked: probe.tasks.reduce((sum, [, duration]) => sum + Math.max(0, duration - 50), 0),
          scriptKb: performance.getEntriesByType('resource').filter((entry) => /\\.js(\\?|$)/.test(entry.name)).reduce((sum, entry) => sum + entry.decodedBodySize, 0) / 1024,
        }
      })()`)
      const metrics = await readMetrics()
      return { ready, firstPaint: extra.paint, blocked: extra.blocked, transferKb: bytes / 1024, scriptKb: extra.scriptKb, script: metrics.ScriptDuration * 1000 }
    }

    if (wants("load-cold")) for (let index = 0; index < options.rounds; index += 1) (results["load-cold"] ??= []).push(await load(true))
    await load(false)

    for (let index = 0; index < options.rounds; index += 1) {
      if (wants("switch-first-open")) {
        await load(false)
        await record("switch-first-open", { act: () => click(row(first)), until: shown(first), tailMs: 1200 })
      }
      await click(row(second)); await wait(1500)
      await click(row(first)); await wait(1500)
      if (wants("switch-back")) await record("switch-back", { act: () => click(row(second)), until: shown(second), tailMs: 800 })
      if (wants("switch-short") && third) {
        await record("switch-short", { act: () => click(row(third)), until: shown(third), tailMs: 600 })
      }
      await click(row(first)); await wait(1200)

      if (wants("scroll")) {
        const point = await center(transcript)
        await record("scroll", {
          act: async () => {
            for (let step = 0; step < 40; step += 1) {
              await client.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: point.x + 200, y: point.y, deltaX: 0, deltaY: step < 28 ? -500 : 500 })
              await wait(30)
            }
          },
        })
      }
      if (wants("type")) {
        await click("document.querySelector('[data-chat-input] [contenteditable=\"true\"], [data-chat-input] textarea')")
        await wait(200)
        await record("type", {
          act: async () => { for (const letter of "please check the retry helper again") { await client.send("Input.insertText", { text: letter }); await wait(25) } },
          until: "document.querySelector('[data-chat-input]').textContent.includes('retry helper again')",
        })
        await key("a", "KeyA", 65, 2); await key("Backspace", "Backspace", 8); await wait(200)
      }
      if (wants("sidebar-toggle")) {
        await record("sidebar-toggle", { act: () => click("document.querySelector('[aria-label=\"Hide sessions\"]')"), until: "document.querySelector('[aria-label=\"Open sessions\"]')", tailMs: 600 })
        await click("document.querySelector('[aria-label=\"Open sessions\"]')"); await wait(600)
      }
      if (wants("panel-open")) {
        const changes = "document.querySelector('button[aria-label^=\"Git,\"], button[aria-label=\"Changes\"]')"
        const open = "document.querySelector('aside[data-context-panel]')?.getBoundingClientRect().width > 100"
        if (await evaluateValue(client, open)) { await click(changes); await wait(700) }
        if (await evaluateValue(client, open)) { await click(changes); await wait(700) }
        // The box animates open on its own; what the user waits for is its content.
        const content = `${open} && document.querySelector('aside[data-context-panel] [aria-label="Select change mode"]')`
        await record("panel-open", { act: () => click(changes), until: content, tailMs: 900 })
        await click(changes); await wait(700)
      }
      if (wants("settings-open")) {
        await record("settings-open", { act: () => click("document.querySelector('button[aria-label=\"Settings\"]')"), until: "document.querySelector('[data-settings-view], [role=\"dialog\"]')", tailMs: 900 })
        await key("Escape", "Escape", 27); await wait(700)
      }
    }
    client.close()
  } finally {
    chrome.kill("SIGKILL")
    await wait(200)
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined)
  }

  const summary = Object.fromEntries(Object.entries(results).map(([name, samples]) => [name,
    Object.fromEntries(Object.keys(samples[0]).map((metric) => [metric, round(percentile(samples.map((sample) => sample[metric]), 0.5), 1)]))]))
  if (options.output) {
    await mkdir(options.output, { recursive: true })
    await writeFile(join(options.output, "interactions-summary.json"), `${JSON.stringify({ throttle: options.throttle, rounds: options.rounds, summary, results }, null, 2)}\n`)
  }
  const baseline = options.baseline
    ? JSON.parse(await readFile(join(options.baseline, "interactions-summary.json"), "utf8")).summary
    : null
  for (const [name, metrics] of Object.entries(summary)) {
    console.log(`\n${name}`)
    for (const [metric, value] of Object.entries(metrics)) {
      const previous = baseline?.[name]?.[metric]
      const delta = previous === undefined ? "" : `  was ${previous}${previous ? ` (${value > previous ? "+" : ""}${Math.round((value / previous - 1) * 100)}%)` : ""}`
      console.log(`  ${metric.padEnd(12)} ${String(value).padStart(9)}${delta}`)
    }
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
