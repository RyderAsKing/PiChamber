/**
 * Page-side instrumentation, installed with
 * `Page.addScriptToEvaluateOnNewDocument` so it wraps the scheduling APIs
 * before any application module runs. It attributes time to the call site that
 * scheduled the work, which names a loop that keeps running while the app is idle.
 *
 * - The probe must not change what the page does: every wrapper forwards
 *   arguments and return values, so `clearInterval` and friends keep working.
 * - Stacks are read when work is scheduled, not when it runs, and only a
 *   bounded number of times, so the probe cannot become the cost it measures.
 */

export const IDLE_PROBE_GLOBAL = "__pichamberIdleProbe"

const probeFactory = function installPiChamberIdleProbe(globalName, stackCaptureBudget) {
  if (globalThis[globalName]) return

  const counters = {
    setTimeoutScheduled: 0,
    setIntervalScheduled: 0,
    rafScheduled: 0,
    idleCallbackScheduled: 0,
    listenersAdded: 0,
    listenersRemoved: 0,
    mutationRecords: 0,
    resizeEntries: 0,
    intersectionEntries: 0,
    fetches: 0,
    postMessages: 0,
  }
  const sites = new Map()
  const listenerTypes = new Map()
  let stackCaptures = 0
  let recording = false

  const siteFromStack = (kind) => {
    if (stackCaptures >= stackCaptureBudget) return `${kind} <stack budget exhausted>`
    stackCaptures += 1
    // The probe's own frames carry no URL, so the first one with a URL is the page's.
    const line = new Error().stack.split("\n").find((entry) => entry.includes("http"))
    if (!line) return `${kind} <unknown>`
    const location = line.match(/\(?(https?:\/\/[^\s)]+)\)?$/)?.[1] ?? line.trim()
    return `${kind} ${line.trim().replace(/^at\s+/, "").split(" (")[0]} @ ${location}`
  }

  /** The callback, timed against the call site that scheduled it. */
  const timed = (kind, callback) => {
    const site = siteFromStack(kind)
    return function instrumentedIdleProbeCallback(...args) {
      const started = performance.now()
      try {
        return callback.apply(this, args)
      } finally {
        if (recording) {
          const elapsedMs = performance.now() - started
          const entry = sites.get(site) ?? { site, calls: 0, totalMs: 0, maxMs: 0 }
          entry.calls += 1
          entry.totalMs += elapsedMs
          entry.maxMs = Math.max(entry.maxMs, elapsedMs)
          sites.set(site, entry)
        }
      }
    }
  }

  const replace = (owner, name, build) => {
    if (typeof owner[name] === "function") owner[name] = build(owner[name])
  }

  for (const [name, counter, hasDelay] of [
    ["setTimeout", "setTimeoutScheduled", true],
    ["setInterval", "setIntervalScheduled", true],
    ["requestAnimationFrame", "rafScheduled"],
    ["requestIdleCallback", "idleCallbackScheduled"],
  ]) {
    replace(globalThis, name, (native) => function schedule(callback, ...rest) {
      counters[counter] += 1
      if (typeof callback !== "function") return native.call(this, callback, ...rest)
      return native.call(this, timed(hasDelay ? `${name}(${Number(rest[0]) || 0})` : name, callback), ...rest)
    })
  }

  for (const [name, counter] of [["fetch", "fetches"], ["postMessage", "postMessages"]]) {
    replace(globalThis, name, (native) => function count(...args) {
      counters[counter] += 1
      return native.apply(this, args)
    })
  }

  // Listener accounting explains a growing "JS event listeners" curve.
  for (const [name, counter, step] of [["addEventListener", "listenersAdded", 1], ["removeEventListener", "listenersRemoved", -1]]) {
    replace(EventTarget.prototype, name, (native) => function countListener(type, ...rest) {
      counters[counter] += 1
      listenerTypes.set(String(type), (listenerTypes.get(String(type)) ?? 0) + step)
      return native.call(this, type, ...rest)
    })
  }

  for (const [name, counter] of [
    ["MutationObserver", "mutationRecords"],
    ["ResizeObserver", "resizeEntries"],
    ["IntersectionObserver", "intersectionEntries"],
  ]) {
    replace(globalThis, name, (Native) => {
      const Observer = function (callback, ...rest) {
        if (typeof callback !== "function") return new Native(callback, ...rest)
        const run = timed(name, callback)
        return new Native(function (entries, observer) {
          counters[counter] += entries.length
          return run.call(this, entries, observer)
        }, ...rest)
      }
      Observer.prototype = Native.prototype
      return Observer
    })
  }

  globalThis[globalName] = {
    start() {
      recording = true
      sites.clear()
      for (const key of Object.keys(counters)) counters[key] = 0
    },
    stop() {
      recording = false
    },
    snapshot() {
      return {
        stackCaptures,
        stackBudgetExhausted: stackCaptures >= stackCaptureBudget,
        counters: { ...counters },
        listenerTypes: [...listenerTypes]
          .map(([type, net]) => ({ type, net }))
          .filter((entry) => entry.net !== 0)
          .sort((left, right) => right.net - left.net)
          .slice(0, 25),
        sites: [...sites.values()]
          .sort((left, right) => right.totalMs - left.totalMs)
          .slice(0, 40)
          .map((entry) => ({
            ...entry,
            totalMs: Number(entry.totalMs.toFixed(2)),
            maxMs: Number(entry.maxMs.toFixed(2)),
          })),
      }
    },
  }
}

export const buildIdleProbeSource = (stackCaptureBudget = 200_000) =>
  `(${probeFactory})(${JSON.stringify(IDLE_PROBE_GLOBAL)}, ${stackCaptureBudget});`
