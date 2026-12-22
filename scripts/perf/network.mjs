/**
 * Request volume for `profile:idle`: which requests keep a tab busy.
 *
 * Query string values are never printed or written, because they hold local
 * paths and pairing tokens. Reports keep the pathname and the sorted parameter
 * names, e.g. `/api/git/check{?directory}`.
 */

import { wait } from "./cdp.mjs"
import { round } from "./metrics.mjs"

/**
 * The right-rail buttons `--cycle-panels` can press, by panel mode. Git reads
 * "Changes" outside a repository, and a dirty one adds ", N changed files".
 */
const RAIL_LABELS = {
  git: ["Git", "Changes"],
  terminal: ["Terminal"],
  file: ["Files"],
  context: ["Context"],
  browser: ["Browser"],
  preview: ["Preview"],
  "pull-requests": ["Pull requests"],
  issues: ["Issues"],
}

const MODE_ALIASES = { files: "file", diff: "git", pr: "pull-requests" }

export const parseCycleModes = (list) => list.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean).map((name) => {
  const mode = MODE_ALIASES[name] ?? name
  if (!Object.hasOwn(RAIL_LABELS, mode)) {
    throw new Error(`--cycle-panels mode "${name}" is unknown. Expected one of: ${[...Object.keys(RAIL_LABELS), ...Object.keys(MODE_ALIASES)].sort().join(", ")}`)
  }
  return mode
})

/** Records every request and WebSocket from now on. */
export const recordNetwork = (client) => {
  const requests = []
  const sockets = []
  client.on("Network.requestWillBeSent", ({ request, type }) => {
    // data: and blob: URLs parse too; their whole body would be the pathname.
    const { pathname, search, searchParams } = new URL(request.url)
    requests.push({
      at: Date.now(),
      method: request.method,
      pathname: pathname.slice(0, 200),
      names: [...searchParams.keys()],
      // In memory only: tells a repeated request from one per directory.
      search,
      isApi: pathname.startsWith("/api/"),
      isSse: type === "EventSource",
    })
  })
  client.on("Network.webSocketCreated", () => sockets.push(Date.now()))

  /** What happened from `startMs` up to `endMs`. */
  const summarize = (startMs, endMs) => {
    const seconds = Math.max(0, (endMs - startMs) / 1000)
    const perMinute = (count) => (seconds > 0 ? round((count / seconds) * 60, 1) : 0)
    const during = (at) => at >= startMs && at < endMs
    const inWindow = requests.filter((request) => during(request.at))
    const api = inWindow.filter((request) => request.isApi)
    const groups = Map.groupBy(api, (request) => `${request.method} ${request.pathname}`)
    return {
      durationSeconds: round(seconds),
      totalApi: api.length,
      apiPerMinute: perMinute(api.length),
      totalStatic: inWindow.length - api.length,
      totalRequests: inWindow.length,
      wsOpened: sockets.filter(during).length,
      sseOpened: inWindow.filter((request) => request.isSse).length,
      grouped: [...groups]
        .map(([key, group]) => ({
          key,
          method: group[0].method,
          pathname: group[0].pathname,
          queryParamNames: [...new Set(group.flatMap((request) => request.names))].sort(),
          count: group.length,
          distinct: new Set(group.map((request) => request.search)).size,
          perMinute: perMinute(group.length),
        }))
        .sort((left, right) => right.count - left.count || (left.key < right.key ? -1 : 1)),
    }
  }
  return { summarize, isEmpty: () => requests.length === 0 && sockets.length === 0 }
}

/**
 * Presses a right-rail button the way a user does, then checks that the panel
 * opened, so a click that missed cannot pass as a quiet measurement. A pressed
 * button is left alone: pressing it again would close the panel.
 */
const switchPanel = async (client, mode) => {
  const findButton = `
    const buttons = [...document.querySelectorAll('nav[aria-label="Panel surfaces"] button')]
    const nameOf = (button) => button.getAttribute("aria-label") ?? ""
    const button = buttons.find((entry) => ${JSON.stringify(RAIL_LABELS[mode])}
      .some((label) => new RegExp("^" + label + "([, ]|$)", "i").test(nameOf(entry))))
  `
  const pressed = await client.evaluate(`(() => {
    ${findButton}
    if (!button) return { missing: buttons.map(nameOf).join(", ") }
    const clicked = button.getAttribute("aria-pressed") !== "true"
    if (clicked) button.click()
    return { clicked, railLabel: nameOf(button) }
  })()`)
  if (pressed.missing !== undefined) {
    throw new Error(`No rail button opens the ${mode} panel. The rail offers: ${pressed.missing || "nothing"}`)
  }
  await wait(600)
  const opened = await client.evaluate(`(() => {
    ${findButton}
    const panel = document.querySelector('aside[data-context-panel="true"]')
    return button?.getAttribute("aria-pressed") === "true"
      && Boolean(panel) && !panel.hasAttribute("inert") && panel.getBoundingClientRect().width > 10
  })()`)
  if (!opened) throw new Error(`The ${mode} panel did not open, so the panel cycle measured nothing.`)
  return pressed
}

/** Switches through the panels and counts the requests each switch caused. */
export const cyclePanels = async (client, network, { modes, rounds, dwellMs }) => {
  console.log(`Cycling context-panel modes ${modes.join(", ")} x${rounds} with ${dwellMs}ms dwell per switch.`)
  const marks = []
  for (let current = 1; current <= rounds; current += 1) {
    for (const mode of modes) {
      // Taken before the click, so the requests it fires belong to this switch.
      const startedAt = Date.now()
      const { clicked } = await switchPanel(client, mode)
      marks.push({ round: current, mode, clicked, startedAt })
      console.log(`  round ${current}/${rounds}: ${mode}${clicked ? "" : " (already active)"}`)
      await wait(dwellMs)
    }
  }
  const endedAt = Date.now()

  const switches = marks.map(({ startedAt, ...mark }, index) => {
    const during = network.summarize(startedAt, marks[index + 1]?.startedAt ?? endedAt)
    return {
      index,
      ...mark,
      startedAt: new Date(startedAt).toISOString(),
      apiRequests: during.totalApi,
      totalRequests: during.totalRequests,
      wsOpened: during.wsOpened,
    }
  })
  const requestsIn = (entries) => entries.reduce((total, entry) => total + entry.apiRequests, 0)
  const roundNumbers = Array.from({ length: rounds }, (_, index) => index + 1)
  const perMode = Object.fromEntries(modes.map((mode) => {
    const own = switches.filter((entry) => entry.mode === mode)
    return [mode, {
      switches: own.length,
      totalApi: requestsIn(own),
      meanPerSwitch: round(requestsIn(own) / own.length, 1),
      perRound: roundNumbers.map((number) => requestsIn(own.filter((entry) => entry.round === number))),
    }]
  }))
  return {
    modes,
    rounds,
    dwellMs,
    switches,
    perMode,
    perModePerRound: [
      ["Round", ...modes],
      ...roundNumbers.map((number) => [number, ...modes.map((mode) => perMode[mode].perRound[number - 1])]),
    ],
    total: network.summarize(marks[0].startedAt, endedAt),
  }
}
