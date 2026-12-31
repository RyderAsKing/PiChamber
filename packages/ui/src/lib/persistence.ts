import type { DesktopSettings } from '@/lib/desktop';
import { useUIStore } from '@/stores/useUIStore';
import { runtimeFetch } from '@/lib/runtime-fetch';
import {
  getRuntimeKey,
  subscribeRuntimeEndpointChanged,
  subscribeRuntimeEndpointWillChange,
} from '@/lib/runtime-switch';
import { reportSettingsSaveState } from './persistence/settingsSaveState';
import { persistToLocalStorage, dispatchSettingsSynced } from './persistence/settingsMirror';
import { areSettingsValuesEqual } from './persistence/settingsEquality';
import {
  applyDesktopUiPreferences,
  sanitizeWebSettings,
  withDefaultSettings,
} from './persistence/settingsFields';

export { applyPersistedHomeDirectoryToWindow } from './persistence/settingsMirror';
export {
  getSettingsSaveState,
  subscribeToSettingsSaveState,
  reportSettingsSaveState,
} from './persistence/settingsSaveState';

type RawDocument = Record<string, unknown>;

/** What this client knows about one server's settings document. Replaced when the server changes. */
type Owner = {
  runtimeKey: string;
  /** The last document read or returned by a save. A failed read is never kept. */
  document: { settings: DesktopSettings | null; raw: RawDocument; at: number } | null;
  loading: Promise<DesktopSettings | null> | null;
  /**
   * What the server is known to hold, so that a change which only echoes it is
   * not sent. Null until a read succeeds; unknown state never suppresses.
   */
  synced: RawDocument | null;
  /** Patches sent but not answered: `synced` does not tell yet what their fields hold. */
  patchesInFlight: Array<Partial<DesktopSettings>>;
  /** Saves answered. A read that started before one may hold the older document. */
  savesAnswered: number;
};

type PendingSave = {
  owner: Owner;
  changes: Partial<DesktopSettings>;
  timer: ReturnType<typeof setTimeout> | undefined;
  waiters: Array<() => void>;
};

const SETTINGS_PATH = '/api/pi/ui-settings';
/** Limits how stale the document can be against other clients writing the same file. */
const SETTINGS_CACHE_TTL = 30_000;
const SETTINGS_DEBOUNCE_MS = 200;
/** Between two refreshes, so a burst of focus, visibility and online signals costs one read. */
const SETTINGS_REFRESH_MIN_INTERVAL_MS = 5_000;
/** How long a save waits for the first read before it goes out unsuppressed. */
const SETTINGS_INITIAL_LOAD_TIMEOUT_MS = 3_000;

const newOwner = (runtimeKey: string): Owner => ({
  runtimeKey, document: null, loading: null, synced: null, patchesInFlight: [], savesAnswered: 0,
});

let owner = newOwner('');
let pending: PendingSave | null = null;
let flushesInFlight = 0;
/** Counts local changes, so a refresh that overlaps one never reverts it. */
let localChanges = 0;
let lifecycleStarted = false;

const isRecord = (value: unknown): value is RawDocument =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCurrent = (candidate: Owner): boolean => candidate === owner && candidate.runtimeKey === getRuntimeKey();

const currentOwner = (): Owner => {
  if (!lifecycleStarted && typeof window !== 'undefined') {
    lifecycleStarted = true;
    subscribeRuntimeEndpointWillChange((detail) => {
      // The waiting changes belong to the server being left.
      if (detail.runtimeKey !== detail.previousRuntimeKey) flushPendingSettings();
    });
    subscribeRuntimeEndpointChanged((detail) => {
      if (detail.runtimeKey !== detail.previousRuntimeKey) owner = newOwner(getRuntimeKey());
    });
  }
  if (owner.runtimeKey !== getRuntimeKey()) owner = newOwner(getRuntimeKey());
  return owner;
};

const keepDocument = (target: Owner, raw: RawDocument): DesktopSettings | null => {
  const settings = sanitizeWebSettings(raw);
  target.document = { settings, raw, at: Date.now() };
  return settings;
};

const loadSettings = (target: Owner): Promise<DesktopSettings | null> => {
  if (target.document && Date.now() - target.document.at < SETTINGS_CACHE_TTL) {
    return Promise.resolve(target.document.settings);
  }
  if (target.loading) return target.loading;

  const { savesAnswered } = target;
  const load = (async () => {
    try {
      const response = await runtimeFetch(SETTINGS_PATH, { headers: { Accept: 'application/json' } });
      if (!response.ok) return null;
      const raw: unknown = await response.json();
      if (!isCurrent(target) || !isRecord(raw)) return null;
      if (savesAnswered !== target.savesAnswered) return sanitizeWebSettings(raw);
      const settings = keepDocument(target, raw);
      target.synced = { ...settings };
      return settings;
    } catch (error) {
      if (isCurrent(target)) console.warn('Failed to load shared settings from server:', error);
      return null;
    }
  })();
  target.loading = load;
  void load.finally(() => {
    if (target.loading === load) target.loading = null;
  });
  return load;
};

/**
 * The whole settings document, from the same request `syncDesktopSettings`
 * makes. Null when it could not be read. Shared: treat it as read-only.
 */
export const loadSharedSettingsDocument = async (): Promise<Record<string, unknown> | null> => {
  const target = currentOwner();
  await loadSettings(target);
  return isCurrent(target) ? target.document?.raw ?? null : null;
};

/** Settings that began as this client's own; a document without them takes over the local choice. */
const adoptedFields = (runtimeKey: string) => (runtimeKey === 'local'
  ? ['autoSaveEnabled', 'autoDeleteEnabled', 'autoDeleteAfterDays', 'sessionRetentionAction'] as const
  : ['autoSaveEnabled'] as const);

const runSettingsSync = async (mode: 'load' | 'refresh'): Promise<void> => {
  if (typeof window === 'undefined') return;
  const target = currentOwner();
  const changesBefore = localChanges;
  try {
    const settings = await loadSettings(target);
    if (!settings || !isCurrent(target)) return;
    // The waiting save, whose answer is the whole document, wins over a refresh.
    if (mode === 'refresh' && (changesBefore !== localChanges || pending)) return;

    const local = useUIStore.getState();
    const adopted: Partial<DesktopSettings> = Object.fromEntries(adoptedFields(target.runtimeKey)
      .filter((key) => settings[key] === undefined)
      .map((key) => [key, local[key]]));
    const document = { ...withDefaultSettings(settings), ...adopted };
    if (mode === 'load') {
      try {
        persistToLocalStorage(settings);
      } catch (error) {
        console.warn('persistToLocalStorage failed:', error);
      }
    }
    // A missing starter list means a fresh install, which shows the built-in ones.
    if (settings.draftStarters === undefined) useUIStore.setState({ globalDraftStarters: null });
    try {
      applyDesktopUiPreferences(document);
    } catch (error) {
      console.warn('applyDesktopUiPreferences failed:', error);
    }

    const migrated: Partial<DesktopSettings> = settings.draftStartersScheduleTaskAdded === true
      ? adopted
      : { ...adopted, draftStartersScheduleTaskAdded: true };
    if (Object.keys(migrated).length > 0) {
      await updateDesktopSettings(migrated);
      if (!isCurrent(target)) return;
    }
    dispatchSettingsSynced(document);
  } catch (error) {
    console.warn('Failed to synchronise settings:', error);
  }
};

export const syncDesktopSettings = (): Promise<void> => runSettingsSync('load');

/**
 * Reads the settings again so that changes made by another client of the same
 * server reach this one: when the page becomes visible, the network returns or
 * the Pi connection is made again. It never reverts a local change: it does
 * not start while a save is waiting or on its way, and drops its result when a
 * change was made meanwhile. A failed read changes nothing. `isStale` says that
 * another client did change them, so a recent read does not count.
 */
export const refreshDesktopSettings = async ({ isStale = false } = {}): Promise<void> => {
  if (typeof window === 'undefined' || pending || flushesInFlight > 0) return;
  const target = currentOwner();
  if (!isStale && target.document && Date.now() - target.document.at < SETTINGS_REFRESH_MIN_INTERVAL_MS) return;
  target.document = null;
  await runSettingsSync('refresh');
};

/**
 * Drops each field the server already has. The server replaces every field it
 * receives, so one changed and changed back would otherwise ride along with
 * another change and overwrite a newer value from another client. A field
 * whose save is still on its way is always sent: changing it back is a change.
 */
const withoutSyncedFields = (target: Owner, changes: Partial<DesktopSettings>): Partial<DesktopSettings> => {
  const { synced, patchesInFlight } = target;
  if (!synced) return changes;
  return Object.fromEntries(Object.entries(changes).filter(([key, value]) => (
    patchesInFlight.some((patch) => key in patch) || !areSettingsValuesEqual(value, synced[key])
  )));
};

const save = async (target: Owner, changes: Partial<DesktopSettings>): Promise<void> => {
  try {
    const response = await runtimeFetch(SETTINGS_PATH, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(changes),
    });
    if (!response.ok) throw new Error(`Settings route returned ${response.status}`);
    const saved: unknown = await response.json().catch(() => null);
    if (!isCurrent(target)) return;
    target.savesAnswered += 1;
    if (!isRecord(saved)) {
      // Saved, but the answer is not the document: note what was sent and read again next time.
      target.synced = JSON.parse(JSON.stringify({ ...target.synced, ...changes }));
      target.document = null;
      reportSettingsSaveState('error');
      return;
    }
    keepDocument(target, saved);
    target.synced = structuredClone(saved);
    // What was changed here meanwhile is newer than the answer, and is still to be saved.
    const newer = target.patchesInFlight.slice(target.patchesInFlight.indexOf(changes) + 1);
    const document = Object.assign({}, saved, ...newer, pending?.owner === target ? pending.changes : null);
    applyDesktopUiPreferences(document);
    dispatchSettingsSynced(document);
    reportSettingsSaveState('saved');
  } catch (error) {
    if (!isCurrent(target)) return;
    console.warn('Failed to update shared settings via API:', error);
    reportSettingsSaveState('error');
  }
};

const flush = async ({ waitForFirstRead }: { waitForFirstRead: boolean }): Promise<void> => {
  flushesInFlight += 1;
  try {
    if (waitForFirstRead && pending && isCurrent(pending.owner) && !pending.owner.synced) {
      // Without a document an echo of the server's own state cannot be told
      // from a change. The changes stay queued meanwhile, so those that
      // arrive while waiting join in and a server switch strands none.
      await Promise.race([
        loadSettings(pending.owner),
        new Promise((resolve) => setTimeout(resolve, SETTINGS_INITIAL_LOAD_TIMEOUT_MS)),
      ]);
    }
    if (!pending) return;
    const { owner: target, changes: queued, timer, waiters } = pending;
    clearTimeout(timer);
    pending = null;
    const changes = isCurrent(target) ? withoutSyncedFields(target, queued) : {};
    if (Object.keys(changes).length === 0) {
      reportSettingsSaveState('saved');
    } else {
      target.patchesInFlight.push(changes);
      await save(target, changes);
      target.patchesInFlight = target.patchesInFlight.filter((patch) => patch !== changes);
    }
    waiters.forEach((resolve) => resolve());
  } finally {
    flushesInFlight -= 1;
  }
};

/** Queues a change; changes made close together are sent as one save. Resolves when it is answered. */
export const updateDesktopSettings = async (
  changes: Partial<DesktopSettings>,
  options: { immediate?: boolean } = {},
): Promise<void> => {
  if (typeof window === 'undefined') return;
  const target = currentOwner();
  if (pending && pending.owner !== target) flushPendingSettings();

  localChanges += 1;
  clearTimeout(pending?.timer);
  const queued: PendingSave = pending ?? { owner: target, changes: {}, timer: undefined, waiters: [] };
  pending = queued;
  queued.changes = { ...queued.changes, ...changes };
  reportSettingsSaveState('saving');
  const answered = new Promise<void>((resolve) => { queued.waiters.push(resolve); });
  if (options.immediate) flushPendingSettings();
  else queued.timer = setTimeout(() => void flush({ waitForFirstRead: true }), SETTINGS_DEBOUNCE_MS);
  return answered;
};

/** Sends waiting changes now, so that one made just before teardown is not left on the timer. */
export const flushPendingSettings = (): void => {
  if (pending) void flush({ waitForFirstRead: false });
};
