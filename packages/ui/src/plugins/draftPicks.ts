import { getPiSessionStore } from '@/apps/pi-session-store';
import { piClient } from '@/lib/pi/client';
import type { PiComposerControl } from '@/lib/pi/protocol';
import { getTabClientId } from '@/lib/pi/tab-client-id';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getEntry, isSessionGone, useDraftRuntimeStore, type DraftPick, type DraftPicks, type OnDraftGone } from './draftRuntimeState';
import { controlHasValue, type ControlValue } from './extensionControls';

/** The clicks on composer controls made in a new-session draft (`DraftPick`). */

/** A sent click is shown this long at most before the extension must have confirmed it. */
const PICK_PENDING_MS = 8_000;
/** A send waits at most this long for clicks still running on the draft session. */
const PICK_SETTLE_MS = 1_500;

const NO_PICKS: DraftPicks = {};
const pickTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** The specific sent click bound to the draft command currently running on the daemon. */
let runningCommandPick: { draftId: string; id: string; command: string; pick: DraftPick } | null = null;

const commandNameOf = (raw: string | undefined): string | undefined => {
  const trimmed = raw?.trim().replace(/^\/+/, '');
  const head = trimmed ? trimmed.split(/\s+/, 1)[0] : '';
  return head ? `/${head}` : undefined;
};

const pickCommand = (control: PiComposerControl, value: ControlValue): string | undefined => {
  if (control.kind === 'toggle' || control.kind === 'action') return commandNameOf(control.command);
  if (control.kind === 'cycle') return commandNameOf(control.options.find((option) => option.value === value)?.command);
  const item = control.items.find((entry) => !entry.separator && entry.id === value);
  return item && !item.separator ? commandNameOf(item.command) : undefined;
};

const timerKey = (draftId: string, id: string) => `${draftId}\0${id}`;

const clearPickTimer = (draftId: string, id: string) => {
  const key = timerKey(draftId, id);
  const timer = pickTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    pickTimers.delete(key);
  }
};

const clearAllPickTimers = () => {
  for (const timer of pickTimers.values()) clearTimeout(timer);
  pickTimers.clear();
};

export const picksOf = (draftId: string): DraftPicks => {
  const { picks } = useDraftRuntimeStore.getState();
  return picks?.draftId === draftId ? picks.values : NO_PICKS;
};

/** Replace each click, or drop it where `change` gives null. */
const changePicks = (draftId: string, change: (id: string, pick: DraftPick) => DraftPick | null) => {
  const before = Object.entries(picksOf(draftId));
  const after = before.flatMap(([id, pick]): Array<[string, DraftPick]> => {
    const next = change(id, pick);
    if (pick.sentAt && (!next || !next.sentAt || next !== pick)) clearPickTimer(draftId, id);
    return next ? [[id, next]] : [];
  });
  if (after.length === before.length && after.every(([, pick], index) => pick === before[index][1])) return;
  useDraftRuntimeStore.setState({ picks: { draftId, values: Object.fromEntries(after) } });
};

export const putPick = (draftId: string, id: string, pick: DraftPick) => {
  const existing = useDraftRuntimeStore.getState().picks;
  if (existing && existing.draftId !== draftId) clearAllPickTimers();
  else clearPickTimer(draftId, id);
  if (runningCommandPick && (runningCommandPick.draftId !== draftId || (runningCommandPick.id === id && runningCommandPick.pick !== pick))) {
    runningCommandPick = null;
  }
  useDraftRuntimeStore.setState({ picks: { draftId, values: { ...picksOf(draftId), [id]: pick } } });
};

/** The value a list of controls shows for `id`; undefined for a control without one. */
export const valueIn = (controls: readonly PiComposerControl[] | null | undefined, id: string): ControlValue => {
  const control = controls?.find((candidate) => candidate.id === id);
  return control && controlHasValue(control) ? control.value : undefined;
};

const settled = (pick: DraftPick, value: ControlValue): DraftPick | null => (
  pick.once || value === undefined ? null : { value, settled: true }
);

/**
 * End a click unless a newer one took its place. One the draft session never
 * confirmed (`took` false) leaves the value the session shows again.
 */
const endPick = (draftId: string, id: string, pick: DraftPick, took: boolean) => {
  changePicks(draftId, (candidate, current) => (
    candidate === id && current === pick ? settled(pick, took ? pick.value : valueIn(getEntry()?.controls, id)) : current
  ));
};

/** The draft session is gone: its clicks go to the next one. */
export const unsendPicks = (draftId: string) => {
  if (runningCommandPick?.draftId === draftId) runningCommandPick = null;
  changePicks(draftId, (_, pick) => (
    pick.sentAt ? { value: pick.value, ...(pick.once ? { once: true } : {}) } : pick
  ));
};

/**
 * The draft session became an ordinary one or was discarded while blocked on a
 * dialog: clicks sent there (including one whose control report already settled
 * while its command is still running) are dropped so they do not replay on a
 * fresh session, while earlier completed picks and newer unsent clicks remain.
 */
export const dropSentPicks = (draftId: string) => {
  const active = runningCommandPick?.draftId === draftId ? runningCommandPick : null;
  if (active) runningCommandPick = null;
  changePicks(draftId, (id, pick) => (
    pick.sentAt || (active && id === active.id && pick === active.pick) ? null : pick
  ));
};

/** Bind a draft `busy` command lifecycle event to the specific sent click that started it. */
export const noteDraftCommandStarted = (draftId: string, command: string) => {
  const normalized = commandNameOf(command);
  if (!normalized) {
    if (runningCommandPick?.draftId === draftId) runningCommandPick = null;
    return;
  }
  const picks = picksOf(draftId);
  const match = Object.entries(picks).find(([, pick]) => Boolean(pick.sentAt) && pick.command === normalized);
  if (match) {
    runningCommandPick = { draftId, id: match[0], command: normalized, pick: match[1] };
    return;
  }
  // Preserve an already-bound pick (including after an early control report settled it)
  // when a reconnect snapshot re-announces the same running command.
  if (
    runningCommandPick?.draftId === draftId
    && runningCommandPick.command === normalized
    && picks[runningCommandPick.id] === runningCommandPick.pick
  ) {
    return;
  }
  runningCommandPick = null;
};

/**
 * The running draft command ended (`idle`) without changing its click's control:
 * settle only the specific pick bound to that command so a newer click sent
 * before the earlier command finished stays pending.
 */
export const settleIdlePicks = (draftId: string) => {
  const active = runningCommandPick?.draftId === draftId ? runningCommandPick : null;
  if (active) runningCommandPick = null;
  const entry = getEntry();
  if (!active || !entry || entry.draftId !== draftId || entry.dialogs.length > 0) return;
  changePicks(draftId, (id, pick) => (
    id === active.id && pick === active.pick && pick.sentAt ? settled(pick, valueIn(entry.controls, id)) : pick
  ));
};

const armPickTimeout = (draftId: string, id: string, pick: DraftPick) => {
  clearPickTimer(draftId, id);
  const key = timerKey(draftId, id);
  const timer = setTimeout(() => {
    if (pickTimers.get(key) === timer) pickTimers.delete(key);
    const entry = getEntry();
    // Keep a pending click alive while the user is actively answering a dialog it opened.
    if (entry?.draftId === draftId && entry.dialogs.length > 0) return;
    endPick(draftId, id, pick, false);
  }, PICK_PENDING_MS);
  pickTimers.set(key, timer);
};

/** Re-arm the pending safety timeout once the last draft dialog closes. */
export const rearmPendingPickTimeouts = (draftId: string) => {
  for (const [id, pick] of Object.entries(picksOf(draftId))) {
    if (pick.sentAt) armPickTimeout(draftId, id, pick);
  }
};

/**
 * The draft session reported its controls. A sent click it now shows is
 * settled. A control it changed on its own is what the draft now has, and one
 * it removed is no longer chosen. One it did not have before (it just
 * started, or declared the control late) gets the chosen value as a new click.
 */
export const followControls = (
  draftId: string,
  previous: readonly PiComposerControl[],
  controls: readonly PiComposerControl[],
) => changePicks(draftId, (id, pick) => {
  const track = (next: DraftPick | null) => {
    if (runningCommandPick?.draftId === draftId && runningCommandPick.id === id && runningCommandPick.pick === pick) {
      runningCommandPick = next ? { draftId, id, command: runningCommandPick.command, pick: next } : null;
    }
    return next;
  };
  const value = valueIn(controls, id);
  if (pick.sentAt) {
    const gone = !controls.some((control) => control.id === id);
    return gone || (!pick.once && value === pick.value) ? track(settled(pick, pick.value)) : pick;
  }
  if (!pick.settled || value === pick.value) return pick;
  if (previous.some((control) => control.id === id)) return track(settled(pick, value));
  return value === undefined ? pick : { value: pick.value };
});

let sending = false;

/** Send the waiting clicks to the ready draft session, one at a time: it refuses a command while another runs. */
export const sendPicks = async (onGone: OnDraftGone): Promise<void> => {
  if (sending) return;
  sending = true;
  try {
    for (;;) {
      const entry = getEntry();
      if (entry?.status !== 'ready' || !entry.sessionId) return;
      const waiting = Object.entries(picksOf(entry.draftId)).find(([, pick]) => !pick.sentAt && !pick.settled);
      if (!waiting) return;
      if (await sendPick(entry.draftId, entry.sessionId, ...waiting) === 'gone') {
        onGone(entry.sessionId);
        return;
      }
    }
  } finally {
    sending = false;
  }
};

const sendPick = async (draftId: string, sessionId: string, id: string, pick: DraftPick): Promise<'done' | 'gone'> => {
  const entry = getEntry();
  const control = entry?.controls?.find((candidate) => candidate.id === id);
  // Gone from this folder's extensions, or already what was asked for.
  if (!entry || !control || (!pick.once && valueIn([control], id) === pick.value)) {
    endPick(draftId, id, pick, true);
    return 'done';
  }
  const command = pickCommand(control, pick.value);
  const sent: DraftPick = { ...pick, sentAt: Date.now(), ...(command ? { command } : {}) };
  putPick(draftId, id, sent);
  armPickTimeout(draftId, id, sent);
  try {
    const { ran } = await piClient.runExtensionControl(
      { sessionId, id, ...(pick.value !== undefined ? { value: pick.value } : {}), clientId: getTabClientId() },
      { directory: entry.directory, runtimeKey: entry.runtimeKey },
    );
    // The extension's report settles it.
    if (ran && !pick.once) return 'done';
    const now = getEntry();
    const reported = now?.sessionId === sessionId ? valueIn(now.controls, id) : undefined;
    // Not run, yet the runtime shows another value: the session is gone on the daemon.
    if (!pick.once && reported !== undefined && reported !== pick.value) return 'gone';
    endPick(draftId, id, sent, true);
  } catch (error) {
    if (isSessionGone(error)) return 'gone';
    endPick(draftId, id, sent, false);
    void import('@/components/ui').then(({ toast }) => toast.error(`Could not change ${control.label}`));
  }
  return 'done';
};

/**
 * Wait (at most `PICK_SETTLE_MS`) for the draft's clicks still running on its
 * draft session, so their events land before a send adopts it.
 */
export const settleDraftPicks = async (draftId: string): Promise<void> => {
  const entry = getEntry();
  if (entry?.draftId !== draftId || entry.status !== 'ready' || entry.dialogs.length > 0) return;
  const deadline = Date.now() + PICK_SETTLE_MS;
  while ((sending || Object.values(picksOf(draftId)).some((pick) => pick.sentAt)) && Date.now() < deadline) {
    const current = getEntry();
    if (current?.draftId !== draftId || current.dialogs.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const sessionValue = (sessionId: string, id: string): ControlValue => {
  const control = getPiSessionStore().getState().reducer.bySession.get(sessionId)?.extensionControls?.get(id);
  return control && valueIn([control], id);
};

/**
 * Run the draft's clicks on the session created from it, one at a time,
 * before its first prompt. When the send adopted the draft session
 * (`adoptedSessionId` is the created id), only clicks that never reached it
 * run. Otherwise (no draft session, or the daemon created a new one because
 * it was gone) every value chosen in the draft runs where the new session
 * reports another. A click that did not run while the session still shows
 * another value counts as not applied and is reported.
 */
export const applyDraftControlPicks = async (
  draftId: string,
  sessionId: string,
  adoptedSessionId: string | null = null,
  directory?: string,
): Promise<void> => {
  const adopted = adoptedSessionId === sessionId;
  const wanted = Object.entries(picksOf(draftId)).filter(([, pick]) => !adopted || (!pick.sentAt && !pick.settled));
  changePicks(draftId, () => null);
  let failed = 0;
  for (const [id, { value }] of wanted) {
    if (value !== undefined && sessionValue(sessionId, id) === value) continue;
    try {
      const { ran } = await piClient.runExtensionControl(
        { sessionId, id, ...(value !== undefined ? { value } : {}), clientId: getTabClientId() },
        { ...(directory ? { directory } : {}), runtimeKey: getRuntimeKey() },
      );
      if (!ran && (value === undefined || sessionValue(sessionId, id) !== value)) failed += 1;
    } catch {
      failed += 1;
    }
  }
  if (failed === 0) return;
  const { toast } = await import('@/components/ui');
  toast.error(failed === 1 ? 'Could not apply a composer control to this session' : 'Could not apply some composer controls to this session');
};

export const forgetPicks = () => {
  sending = false;
  runningCommandPick = null;
  clearAllPickTimers();
  useDraftRuntimeStore.setState({ picks: null });
};
