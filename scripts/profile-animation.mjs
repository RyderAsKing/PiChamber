#!/usr/bin/env node
/**
 * Measures what a CSS animation costs, on an isolated fixture page: which
 * properties are cheap to animate, and whether the cost grows with the number
 * of animated elements (`--count`).
 *
 * The price of an animation an idle interface keeps running depends on whether
 * the compositor can drive the property. If it can, the cost is a small
 * constant; if not, style is recalculated on every frame.
 */

import { readFile } from "node:fs/promises"
import { createServer } from "node:http"

import { readMetrics } from "./perf/capture.mjs"
import { openBrowser, wait } from "./perf/cdp.mjs"
import { DEFAULT_PROFILE_DIR, readOptions, run } from "./perf/cli.mjs"
import { round } from "./perf/metrics.mjs"

const DEFAULT_VARIANTS = [
  "none",
  "transform-rotate",
  "transform-rotate-willchange",
  "transform-rotate-steps",
  "transform-rotate-wrapper",
  "rotate-property",
  "opacity",
  "translate",
  "scale",
  "background-position",
  "border-color",
  "box-shadow",
  "filter",
  "width",
  "ctx-button",
  "ctx-sibling-translatez",
  "ctx-filter",
  "ctx-overflow",
  "ctx-backdrop",
  "ctx-opacity",
  "ctx-transformed-parent",
  "ctx-currentcolor",
]

const HELP = `Usage: bun run profile:animation -- [options]

Measures the idle cost of CSS animations using an isolated fixture page.

Options:
  --variant <name>     Measure only this variant (repeatable)
  --count <n>          Animated elements per variant (default: 2)
  --duration <seconds> Measurement window per variant (default: 10)
  --settle <seconds>   Wait before measuring each variant (default: 3)
  --filler <n>         Static elements added to the page, to measure a variant
                       against a realistically sized document (default: 0)
  --chrome <path>      Chrome/Chromium executable
  --profile-dir <path> Reusable isolated Chrome profile
  --headed             Show the browser (default: headless)
  --json               Print results as JSON
  --help               Show this help

Variants live in scripts/perf/animation-fixture.html. Add one there to measure
a property or technique that is not covered.`

const DEFAULTS = {
  variant: [],
  count: 2,
  duration: 10,
  settle: 3,
  filler: 0,
  chrome: null,
  profileDir: DEFAULT_PROFILE_DIR,
  headed: false,
  json: false,
}

/** Serves only the fixture, on an ephemeral loopback port. */
const startFixtureServer = async () => {
  const fixture = await readFile(new URL("./perf/animation-fixture.html", import.meta.url))
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(fixture)
  })
  await new Promise((done, fail) => server.on("error", fail).listen(0, "127.0.0.1", done))
  return server
}

const measureVariant = async (client, url, options) => {
  await client.navigate(url)
  await wait(options.settle * 1000)

  const before = await readMetrics(client)
  const startedAt = Date.now()
  await wait(options.duration * 1000)
  const elapsedSeconds = (Date.now() - startedAt) / 1000
  const after = await readMetrics(client)

  const perSecond = (name) => (after[name] - before[name]) / elapsedSeconds
  return {
    recalcStylePerSecond: round(perSecond("RecalcStyleCount")),
    layoutsPerSecond: round(perSecond("LayoutCount")),
    mainThreadBusyPercent: round(perSecond("TaskDuration") * 100),
    recalcStyleMsPerSecond: round(perSecond("RecalcStyleDuration") * 1000),
  }
}

run("Animation profiling", async () => {
  const options = readOptions(HELP, DEFAULTS, { positive: ["duration", "count"] })
  const variants = options.variant.length > 0 ? options.variant : DEFAULT_VARIANTS
  const { client, close } = await openBrowser({ ...options, headless: !options.headed })
  const server = await startFixtureServer()
  try {
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false })
    // With --json, standard output is only the JSON.
    if (!options.json) console.log(`Measuring ${variants.length} variants, ${options.count} element(s) each, ${options.duration}s per variant.\n`)
    const results = []
    for (const variant of variants) {
      const query = new URLSearchParams({ variant, count: options.count, filler: options.filler })
      const measured = await measureVariant(client, `http://127.0.0.1:${server.address().port}/?${query}`, options)
      results.push({ variant, ...measured })
      if (options.json) continue
      console.log(
        `${variant.padEnd(30)} recalc/s ${String(measured.recalcStylePerSecond).padStart(8)}`
        + `   layout/s ${String(measured.layoutsPerSecond).padStart(6)}`
        + `   busy% ${String(measured.mainThreadBusyPercent).padStart(6)}`,
      )
    }

    if (options.json) {
      console.log(JSON.stringify({ count: options.count, durationSeconds: options.duration, results }, null, 2))
      return
    }
    const still = results.find((entry) => entry.variant === "none")
    if (still) {
      console.log(
        `\nA still page costs ${still.recalcStylePerSecond} style recalculations per second.`
        + " Compositor-driven properties add a small constant; anything far above that recalculates every frame.",
      )
    }
  } finally {
    server.close()
    server.closeAllConnections()
    await close()
  }
})
