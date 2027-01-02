import { getPiSessionStore } from '@/apps/pi-session-store';
import { hasBlockingChatOverlay } from '@/components/chat/chatContainerNavigation';
import { hasOpenDropdown } from '@/hooks/keyboard-shortcut-dom';
import { resolveGlobalSessionDirectory } from '@/lib/chat/sessionDirectory';
import type { Session } from '@/lib/chat/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getShortcutHoldModifiers, type ShortcutCombo } from '@/lib/shortcuts';
import { isTerminalEventTarget } from '@/lib/terminalFocus';
import { useSessionShelfStore } from '@/stores/useSessionShelfStore';
import { useUIStore } from '@/stores/useUIStore';
import { liveSessionRecordToUiSession } from '@/sync/pi-session-catalog';
import { useSessionUIStore } from '@/sync/session-ui-store';

const MAX_MRU_ENTRIES = 50;

const DROPDOWN_SELECTOR = [
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="select-content"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="option"]',
].join(',');

interface ActiveMruWalk {
  runtimeKey: string;
  candidates: Session[];
  cursor: number;
  expectedSessionId: string;
  holdKeys: ReadonlySet<string>;
}

const stacksByRuntime = new Map<string, string[]>();
let activeWalk: ActiveMruWalk | null = null;

const promoteInStack = (runtimeKey: string, sessionId: string): void => {
  const previous = stacksByRuntime.get(runtimeKey) ?? [];
  const next = [sessionId, ...previous.filter((id) => id !== sessionId)].slice(0, MAX_MRU_ENTRIES);
  stacksByRuntime.set(runtimeKey, next);
};

/**
 * Records a session visit for the active runtime. Mid-walk switches triggered
 * by `stepRecentSession` are ignored until the modifier is released so holding
 * `Ctrl` and tapping `Tab` walks deeper instead of bouncing between two rows.
 */
export function recordSessionVisit(
  sessionId: string | null | undefined,
  runtimeKey = getRuntimeKey(),
): void {
  if (!sessionId) {
    commitRecentSessionWalk();
    return;
  }
  if (activeWalk) {
    if (activeWalk.runtimeKey === runtimeKey && activeWalk.expectedSessionId === sessionId) {
      return;
    }
    // An unrelated navigation (click, notification, folder switch) ended the walk.
    commitRecentSessionWalk();
  }
  promoteInStack(runtimeKey, sessionId);
}

/** Commits the session currently landed on during a hold-walk to the top of the MRU stack. */
export function commitRecentSessionWalk(): void {
  if (!activeWalk) return;
  const { runtimeKey, expectedSessionId } = activeWalk;
  activeWalk = null;
  promoteInStack(runtimeKey, expectedSessionId);
}

/** Commits an active hold-walk when one of its non-Shift hold modifiers is released. */
export function handleRecentSessionKeyUp(event: KeyboardEvent): void {
  if (!activeWalk) return;
  if (activeWalk.holdKeys.has(event.key.toLowerCase())) {
    commitRecentSessionWalk();
  }
}

/** Resets all in-memory MRU state (for tests). */
export function resetSessionMru(): void {
  stacksByRuntime.clear();
  activeWalk = null;
}

const isCurrentlySnoozed = (sessionId: string, now: number, needsInput: boolean): boolean => {
  const entry = useSessionShelfStore.getState().entries[sessionId];
  return typeof entry?.snoozedUntil === 'number' && entry.snoozedUntil > now && !needsInput;
};

/**
 * Ordered MRU candidates for `runtimeKey`: explicitly visited non-archived
 * sessions first (most recent first), followed by remaining unarchived,
 * non-snoozed catalog sessions sorted by recency so switching works right
 * after launch as well.
 */
export function listRecentCandidateSessions(
  runtimeKey = getRuntimeKey(),
  now = Date.now(),
): Session[] {
  const catalog = getPiSessionStore().getState().catalog;
  const visited = stacksByRuntime.get(runtimeKey) ?? [];
  const seen = new Set<string>();
  const ordered: Session[] = [];

  for (const id of visited) {
    const record = catalog.byId.get(id);
    if (!record || record.archived || seen.has(id)) continue;
    seen.add(id);
    ordered.push(liveSessionRecordToUiSession(record));
  }

  const fallback: Array<{ session: Session; updatedAt: number }> = [];
  for (const record of catalog.byId.values()) {
    if (record.archived || seen.has(record.id)) continue;
    if (isCurrentlySnoozed(record.id, now, record.pendingInput != null)) continue;
    seen.add(record.id);
    const session = liveSessionRecordToUiSession(record);
    fallback.push({
      session,
      updatedAt: session.time?.updated || session.time?.created || 0,
    });
  }
  fallback.sort((left, right) => right.updatedAt - left.updatedAt || left.session.id.localeCompare(right.session.id));
  for (const item of fallback) ordered.push(item.session);

  return ordered;
}

const scrollSidebarRowIntoView = (sessionId: string): void => {
  if (typeof document === 'undefined' || !useUIStore.getState().isSidebarOpen) return;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(sessionId)
    : sessionId.replaceAll('"', '\\"');
  const row = document.querySelector<HTMLElement>(`[data-session-row="${escaped}"]`);
  row?.scrollIntoView?.({ block: 'nearest' });
};

/**
 * Steps through this window's recent sessions (`direction = 1` goes further
 * back in MRU order, `-1` reverses). Releasing the combo's hold modifier
 * commits the target to the top of the stack so quick taps bounce `A ⇄ B`.
 */
export function stepRecentSession(
  direction: 1 | -1,
  combo: ShortcutCombo,
  options: { now?: number } = {},
): boolean {
  const runtimeKey = getRuntimeKey();
  const now = options.now ?? Date.now();
  const catalog = getPiSessionStore().getState().catalog;

  if (activeWalk && activeWalk.runtimeKey !== runtimeKey) {
    commitRecentSessionWalk();
  }

  if (!activeWalk) {
    const candidates = listRecentCandidateSessions(runtimeKey, now);
    if (candidates.length === 0) return false;

    const currentId = useSessionUIStore.getState().currentSessionId;
    const startIndex = currentId ? candidates.findIndex((session) => session.id === currentId) : -1;
    if (candidates.length === 1 && startIndex === 0) return false;

    const nextIndex = currentId === null
      ? 0
      : startIndex < 0
        ? (direction === 1 ? 0 : candidates.length - 1)
        : (startIndex + direction + candidates.length) % candidates.length;
    const next = candidates[nextIndex];
    if (!next) return false;

    activeWalk = {
      runtimeKey,
      candidates,
      cursor: nextIndex,
      expectedSessionId: next.id,
      holdKeys: getShortcutHoldModifiers(combo),
    };
  } else {
    const currentId = activeWalk.expectedSessionId;
    const liveCandidates: Session[] = [];
    let precedingLiveCount = 0;
    for (let index = 0; index < activeWalk.candidates.length; index += 1) {
      const session = activeWalk.candidates[index];
      const record = catalog.byId.get(session.id);
      if (!record || record.archived) continue;
      if (index < activeWalk.cursor) precedingLiveCount += 1;
      liveCandidates.push(session);
    }
    if (liveCandidates.length === 0) {
      activeWalk = null;
      return false;
    }
    const currentIndex = liveCandidates.findIndex((session) => session.id === currentId);
    if (liveCandidates.length === 1 && currentIndex === 0) return false;

    const nextIndex = currentIndex >= 0
      ? (currentIndex + direction + liveCandidates.length) % liveCandidates.length
      : direction === 1
        ? precedingLiveCount % liveCandidates.length
        : (precedingLiveCount - 1 + liveCandidates.length) % liveCandidates.length;
    const next = liveCandidates[nextIndex];
    if (!next) return false;

    activeWalk = {
      ...activeWalk,
      candidates: liveCandidates,
      cursor: nextIndex,
      expectedSessionId: next.id,
    };
  }

  const target = activeWalk.candidates[activeWalk.cursor];
  if (!target) {
    activeWalk = null;
    return false;
  }

  useUIStore.getState().closeMainSurfaces();
  useSessionUIStore.getState().setCurrentSession(target.id, resolveGlobalSessionDirectory(target));
  scrollSidebarRowIntoView(target.id);

  if (activeWalk.holdKeys.size === 0) {
    commitRecentSessionWalk();
  }
  return true;
}

/**
 * True when MRU session switching should yield to the active control:
 * embedded terminal (keeps `Ctrl+Tab`), already-handled events, modal dialogs,
 * blocking overlays, and open dropdowns. Chat composer and file viewer stay
 * eligible so `Ctrl+Tab` works from anywhere in the workspace.
 */
export function shouldYieldRecentSessionKey(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || isTerminalEventTarget(event.target)) return true;
  if (hasBlockingChatOverlay() || hasOpenDropdown()) return true;

  const target = event.target instanceof Element ? event.target : null;
  if (target) {
    if (target.closest('[role="dialog"]') !== null) return true;
    if (target.closest(DROPDOWN_SELECTOR) !== null) return true;
  }

  return false;
}
