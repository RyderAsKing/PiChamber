import { getDeferredSafeStorage, type SafeStorage } from "@/stores/utils/safeStorage"

// Persisted "last active session" per runtime (server instance), so a cold
// app launch can reopen the session the user had open the last time this
// instance was connected. This is startup-continuity context ONLY. Native
// mobile confirms it against an authoritative catalog snapshot; web and
// desktop rediscover the session without trusting the persisted directory.
const STORAGE_KEY = "oc.lastSession.v1"
const MAX_RUNTIME_ENTRIES = 8

export type PersistedLastSession = {
  sessionId: string
  directory: string | null
}

type PersistedEntry = PersistedLastSession & { updatedAt: number }
type PersistedRuntimes = Record<string, PersistedEntry>

const isEntry = (entry: Partial<PersistedEntry> | null): boolean =>
  Boolean(entry?.sessionId) && typeof entry?.sessionId === "string" && Number.isFinite(entry.updatedAt)

/** Damaged entries are left out: this is only a convenience, so starting fresh is the right recovery. */
const readRuntimes = (storage: SafeStorage): PersistedRuntimes => {
  try {
    const saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}") as { version?: number; runtimes?: PersistedRuntimes }
    if (saved.version !== 1) return {}
    return Object.fromEntries(Object.entries(saved.runtimes ?? {}).filter(([, entry]) => isEntry(entry)))
  } catch {
    return {}
  }
}

const writeRuntimes = (storage: SafeStorage, runtimes: PersistedRuntimes): void => {
  const newest = Object.entries(runtimes)
    .sort(([, left], [, right]) => right.updatedAt - left.updatedAt)
    .slice(0, MAX_RUNTIME_ENTRIES)
  storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, runtimes: Object.fromEntries(newest) }))
}

export function persistLastActiveSession(
  runtimeKey: string,
  entry: PersistedLastSession,
  storage: SafeStorage = getDeferredSafeStorage(),
): void {
  if (!runtimeKey || !entry.sessionId) return
  const runtimes = readRuntimes(storage)
  // Two writes in one millisecond still have an order, which decides what is dropped first.
  const newest = Math.max(0, ...Object.values(runtimes).map(({ updatedAt }) => updatedAt))
  writeRuntimes(storage, { ...runtimes, [runtimeKey]: { ...entry, updatedAt: Math.max(Date.now(), newest + 1) } })
}

export function readLastActiveSession(
  runtimeKey: string,
  storage: SafeStorage = getDeferredSafeStorage(),
): PersistedLastSession | null {
  const entry = readRuntimes(storage)[runtimeKey]
  return entry ? { sessionId: entry.sessionId, directory: entry.directory || null } : null
}

export function clearLastActiveSession(
  runtimeKey: string,
  storage: SafeStorage = getDeferredSafeStorage(),
): void {
  const runtimes = readRuntimes(storage)
  if (!runtimes[runtimeKey]) return
  delete runtimes[runtimeKey]
  writeRuntimes(storage, runtimes)
}
