/** Options, artifacts, and report tables shared by the profile commands. */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import process from "node:process"
import { parseArgs } from "node:util"

import { round } from "./metrics.mjs"

export const DEFAULT_PROFILE_DIR = join(homedir(), ".pichamber", "browser-profile-google-chrome")

const flagName = (key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)

/**
 * Reads the command line against `defaults`, whose values give each option's
 * type: a boolean is a switch, a number takes a number, an array is
 * repeatable, and anything else takes text. NaN is a number that was not set.
 */
export const readOptions = (help, defaults, { positive = [] } = {}) => {
  const definitions = { help: { type: "boolean" } }
  for (const [key, value] of Object.entries(defaults)) {
    definitions[flagName(key)] = { type: typeof value === "boolean" ? "boolean" : "string", multiple: Array.isArray(value) }
  }
  const { values } = parseArgs({ options: definitions })
  if (values.help) {
    console.log(help)
    process.exit()
  }
  const options = { ...defaults }
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = values[flagName(key)]
    if (value === undefined) continue
    options[key] = typeof fallback === "number" ? Number(value) : value
    if (typeof fallback !== "number") continue
    const needsMore = positive.includes(key)
    if (!Number.isFinite(options[key]) || options[key] < 0 || (needsMore && options[key] === 0)) {
      throw new Error(`--${flagName(key)} must be ${needsMore ? "a positive number" : "zero or greater"}`)
    }
  }
  return options
}

/** Creates the run's artifact directory. */
export const prepareOutput = async (output, name) => {
  const directory = resolve(output ?? join("artifacts", `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`))
  await mkdir(directory, { recursive: true })
  return directory
}

export const writeJson = (directory, file, value, indent) =>
  writeFile(join(directory, file), JSON.stringify(value, null, indent))

/** The summary file of the run in `--baseline`, if that was given. */
export const readBaseline = async (directory, file) =>
  directory ? JSON.parse(await readFile(join(resolve(directory), file), "utf8")) : null

/** " improved" or " WORSE" for a change from an earlier run. */
export const verdict = (change, lowerIsBetter = true) => {
  if (!change) return ""
  return (change < 0) === lowerIsBetter ? "  improved" : "  WORSE"
}

export const signed = (change) => `${change > 0 ? "+" : ""}${change}`

/** One line per `[key, label, unit, higherIsBetter]`, against a baseline when there is one. */
export const printMetrics = (rows, metrics, baseline) => {
  for (const [key, label, unit = "", higherIsBetter = false] of rows) {
    const line = `${label.padEnd(22)} ${String(metrics[key]).padStart(12)} ${unit}`
    if (!baseline) {
      console.log(line)
      continue
    }
    const previous = baseline.metrics?.[key]
    const change = Number.isFinite(previous) ? round(metrics[key] - previous) : null
    console.log(`${line.padEnd(42)} was ${String(previous ?? "n/a").padStart(10)}  ${(change === null ? "n/a" : signed(change)).padStart(9)}${verdict(change, !higherIsBetter)}`)
  }
}

/** A titled list of right-aligned columns, the last one free text. */
export const printList = (title, rows) => {
  console.log(`\n${title}`)
  for (const columns of rows) {
    const text = columns.pop()
    console.log(`  ${columns.map(([value, width, unit = ""]) => `${String(value).padStart(width)}${unit}`).join("  ")}  ${text}`)
  }
}

export const printSelfTime = (title, cpuProfile, count) =>
  printList(title, cpuProfile.topSelfTime.slice(0, count).map((entry) => [[entry.selfMs, 9, " ms"], [entry.percentOfBusy, 5, "%"], entry.function]))

export const printScheduledWork = (title, probe, count) =>
  printList(title, (probe?.sites ?? []).slice(0, count).map((entry) => [[entry.totalMs, 9, " ms"], [entry.calls, 6, "x"], entry.site]))

/** Checks `[budget, value, label, unit]` rows; a budget that was not given is NaN. */
export const enforceBudgets = (budgets) => {
  const failures = budgets.filter(([budget, value]) => value > budget)
  if (failures.length === 0) return
  console.error(`\nBudget failures:\n${failures
    .map(([budget, value, label, unit = ""]) => `  - ${label} ${value}${unit} exceeds budget ${budget}${unit}`).join("\n")}`)
  process.exitCode = 1
}

export const run = (name, main) => main().catch((error) => {
  console.error(`${name} failed: ${error.message}`)
  process.exitCode = 1
})
