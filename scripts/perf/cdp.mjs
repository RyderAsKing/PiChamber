/**
 * Chrome over the DevTools Protocol, for every script here that drives a
 * browser: launching, finding the page, and a minimal protocol client.
 */

import { spawn } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import process from "node:process"

export const wait = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds))

const SYSTEM_CHROME = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  win32: ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]
    .map((name) => join(process.env[name] ?? "", "Google/Chrome/Application/chrome.exe")),
  linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"],
}

/** Playwright's downloaded browsers, newest first. */
const playwrightChrome = () => {
  const cache = join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright")
  if (!existsSync(cache)) return []
  return readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]))
    .flatMap((name) => ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]
      .map((path) => join(cache, name, path)))
}

const findChrome = (explicit) => {
  if (explicit) {
    const path = resolve(explicit)
    if (!existsSync(path)) throw new Error(`Chrome executable not found: ${path}`)
    return path
  }
  const found = [...(SYSTEM_CHROME[process.platform] ?? SYSTEM_CHROME.linux), ...playwrightChrome()].find((path) => existsSync(path))
  if (!found) throw new Error("Chrome/Chromium was not found. Set CHROME to its path, or pass --chrome where the command has it.")
  return found
}

const reservePort = () => new Promise((done, fail) => {
  const server = createServer()
  server.on("error", fail)
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address()
    server.close(() => done(port))
  })
})

/**
 * Chrome throttles timers and stops producing frames for windows it considers
 * backgrounded or occluded. A profiling run must never silently measure a
 * throttled renderer, so every launch disables that: without these the idle
 * report shows zero layouts per second whatever the page schedules.
 */
const ANTI_THROTTLING_ARGS = [
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
]

const findPage = async (browser, port) => {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    // Chrome also exits at once when its profile is open in another window.
    if (browser.exitCode !== null) throw new Error(`Chrome exited while starting (code ${browser.exitCode}); its profile may be in use`)
    const targets = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json()).catch(() => [])
    const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl)
    if (page) return page
    await wait(100)
  }
  throw new Error("Chrome did not expose a page to debug")
}

const stopChrome = async (browser) => {
  if (browser.exitCode !== null || browser.signalCode !== null) return
  const exited = new Promise((done) => browser.once("exit", done))
  browser.kill("SIGTERM")
  await Promise.race([exited, wait(5_000)])
  browser.kill("SIGKILL")
}

/**
 * Starts Chrome and connects to its page. `close()` stops it again. Without a
 * `profileDir` it uses a throwaway profile, removed on close.
 */
export const openBrowser = async ({ chrome, profileDir, headless = true, extraArgs = [] } = {}) => {
  const executable = findChrome(chrome || process.env.CHROME)
  const profile = profileDir ? resolve(profileDir) : await mkdtemp(join(tmpdir(), "pichamber-chrome-"))
  await mkdir(profile, { recursive: true })
  const port = await reservePort()
  const browser = spawn(executable, [
    ...(headless ? ["--headless=new", "--disable-gpu"] : []),
    // Chrome refuses to start as root with its sandbox on.
    ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    ...ANTI_THROTTLING_ARGS,
    ...extraArgs,
    "about:blank",
  ], {
    stdio: "ignore",
    // A session bus that hangs holds a headless Chrome's first request for 25 s.
    env: headless ? { ...process.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" } : process.env,
  })

  let client
  const close = async () => {
    client?.close()
    await stopChrome(browser)
    if (!profileDir) await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
  }
  try {
    client = new CdpClient((await findPage(browser, port)).webSocketDebuggerUrl)
    await client.connect()
    for (const domain of ["Page", "Runtime", "Performance", "Profiler"]) await client.send(`${domain}.enable`)
    // Response bodies are never read, so Chrome need not keep them.
    await client.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })
    return { client, executable, close }
  } catch (error) {
    await close()
    throw error
  }
}

class CdpClient {
  constructor(url) {
    this.socket = new WebSocket(url)
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
  }

  async connect() {
    await new Promise((done, fail) => {
      this.socket.addEventListener("open", done, { once: true })
      this.socket.addEventListener("error", fail, { once: true })
    })
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data))
      if (!message.id) {
        for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {})
        return
      }
      const pending = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) pending?.fail(new Error(message.error.message))
      else pending?.done(message.result ?? {})
    })
    // If Chrome exits mid-command, fail the run instead of waiting for a reply that never comes.
    this.socket.addEventListener("close", () => {
      for (const { fail } of this.pending.values()) fail(new Error("DevTools socket closed"))
      this.pending.clear()
    })
  }

  send(method, params = {}) {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("DevTools socket is not open"))
    const id = this.nextId++
    return new Promise((done, fail) => {
      this.pending.set(id, { done, fail })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /** Runs an expression in the page and returns its value; throws what it throws. */
  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result?.value ?? null
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) ?? new Set()
    listeners.add(listener)
    this.listeners.set(method, listeners)
    return () => listeners.delete(listener)
  }

  once(method, timeoutMs = 15_000) {
    return new Promise((done, fail) => {
      const timeout = setTimeout(() => {
        unsubscribe()
        fail(new Error(`Timed out waiting for ${method}`))
      }, timeoutMs)
      const unsubscribe = this.on(method, (params) => {
        clearTimeout(timeout)
        unsubscribe()
        done(params)
      })
    })
  }

  /** Sends a navigation or reload command and waits for the page's load event. */
  async load(method, params, timeoutMs = 60_000) {
    const [{ errorText }] = await Promise.all([this.send(method, params), this.once("Page.loadEventFired", timeoutMs)])
    if (errorText) throw new Error(`${params.url}: ${errorText}`)
  }

  navigate(url) {
    return this.load("Page.navigate", { url })
  }

  reload(ignoreCache = false) {
    return this.load("Page.reload", { ignoreCache })
  }

  close() {
    this.socket.close()
  }
}
