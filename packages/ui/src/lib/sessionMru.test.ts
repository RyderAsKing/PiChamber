import '@/test-kit/page';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useSessionShelfStore } from '@/stores/useSessionShelfStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import {
  commitRecentSessionWalk,
  handleRecentSessionKeyUp,
  listRecentCandidateSessions,
  recordSessionVisit,
  resetSessionMru,
  shouldYieldRecentSessionKey,
  stepRecentSession,
} from './sessionMru';

const initialStores = [
  useUIStore,
  useSessionUIStore,
  useDirectoryStore,
  useSessionShelfStore,
].map((store) => [store, store.getState()] as const);

let pi: FakePi;
const NOW = Date.UTC(2027, 0, 1, 18, 30, 0);

beforeEach(() => {
  pi = new FakePi();
  resetSessionMru();
  getPiSessionStore().clear();
  for (const [store, state] of initialStores) {
    (store.setState as (next: unknown, replace: true) => void)(state, true);
  }
  useDirectoryStore.setState({ currentDirectory: '/work/alpha', homeDirectory: '/home/me' });
});

afterEach(() => {
  resetSessionMru();
  pi.dispose();
});

const seed = async () => {
  pi.add('a', { title: 'A', directory: '/work/alpha', createdAt: NOW - 40_000, updatedAt: NOW - 40_000 });
  pi.add('b', { title: 'B', directory: '/work/alpha', createdAt: NOW - 30_000, updatedAt: NOW - 30_000 });
  pi.add('c', { title: 'C', directory: '/work/beta', createdAt: NOW - 20_000, updatedAt: NOW - 20_000 });
  pi.add('snoozed', { title: 'Snoozed', directory: '/work/alpha', createdAt: NOW - 10_000, updatedAt: NOW - 10_000 });
  pi.add('archived', { title: 'Archived', directory: '/work/alpha', createdAt: NOW - 5_000, updatedAt: NOW - 5_000, archived: true, timeArchived: NOW - 4_000 });
  await getPiSessionStore().refreshAllDirectoryCatalogs(['/work/alpha', '/work/beta']);
  useSessionShelfStore.setState({
    entries: { snoozed: { snoozedUntil: NOW + 3_600_000 } },
  });
};

const current = () => useSessionUIStore.getState().currentSessionId;
const releaseKey = (key: string) => handleRecentSessionKeyUp({ key } as KeyboardEvent);

describe('sessionMru', () => {
  test('quick Ctrl+Tab bounces between the last two visited sessions and commits on Ctrl release', async () => {
    await seed();
    recordSessionVisit('a');
    recordSessionVisit('b');
    recordSessionVisit('c');
    useSessionUIStore.setState({ currentSessionId: 'c', currentSessionDirectory: '/work/beta' });

    // Tap Ctrl+Tab -> switches c -> b, release Ctrl -> commits [b, c, a].
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('b');
    recordSessionVisit('b'); // store subscription echo mid-walk must not mutate stack
    releaseKey('Control');

    // Second quick tap bounces right back b -> c.
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('c');
    releaseKey('Control');
    expect(listRecentCandidateSessions(undefined, NOW).map((s) => s.id)).toEqual(['c', 'b', 'a']);
  });

  test('holding Ctrl walks deeper across taps, reverses on Shift+Tab without committing on Shift release, and commits on Ctrl release', async () => {
    await seed();
    recordSessionVisit('a');
    recordSessionVisit('b');
    recordSessionVisit('c');
    useSessionUIStore.setState({ currentSessionId: 'c', currentSessionDirectory: '/work/beta' });

    // Stack is [c, b, a]. Hold Ctrl: Tab -> b, Tab -> a, Shift+Tab -> b, release Shift (still walking!), Tab -> a, release Ctrl.
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('b');
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('a');
    expect(stepRecentSession(-1, 'ctrl+shift+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('b');
    releaseKey('Shift'); // Shift release must NOT commit!
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('a');
    releaseKey('Control');

    // Now stack is [a, c, b]; next quick tap bounces to c.
    expect(listRecentCandidateSessions(undefined, NOW).map((s) => s.id)).toEqual(['a', 'c', 'b']);
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('c');
    commitRecentSessionWalk();
  });

  test('jumps from a new-session draft to the top recent session, skips archived/deleted sessions, and falls back to non-snoozed recency', async () => {
    await seed();
    // Cold boot: only 'a' explicitly visited; fallback appends unarchived non-snoozed sessions [c, b] (skipping archived & snoozed).
    recordSessionVisit('archived');
    recordSessionVisit('deleted-id');
    recordSessionVisit('a');
    expect(listRecentCandidateSessions(undefined, NOW).map((s) => s.id)).toEqual(['a', 'c', 'b']);

    // From a draft (currentSessionId === null), Ctrl+Tab jumps to top recent ('a') and closes ArchiveView.
    useUIStore.setState({ isArchivePageOpen: true });
    useSessionUIStore.setState({ currentSessionId: null, currentSessionDirectory: null });
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('a');
    expect(useUIStore.getState().isArchivePageOpen).toBe(false);
    releaseKey('Control');
  });

  test('isolates stacks per runtime and supports custom hold modifiers (e.g. Alt+]) as well as external-navigation cancellation', async () => {
    await seed();
    recordSessionVisit('a', 'runtime-a');
    recordSessionVisit('b', 'runtime-b');
    expect(listRecentCandidateSessions('runtime-a', NOW)[0]?.id).toBe('a');
    expect(listRecentCandidateSessions('runtime-b', NOW)[0]?.id).toBe('b');

    recordSessionVisit('a');
    recordSessionVisit('c');
    useSessionUIStore.setState({ currentSessionId: 'c', currentSessionDirectory: '/work/beta' });

    // Custom Alt+] commits on Alt release.
    expect(stepRecentSession(1, 'alt+]', { now: NOW })).toBe(true);
    expect(current()).toBe('a');
    releaseKey('Control'); // Wrong modifier does not commit.
    // An unrelated external visit cancels the walk and promotes 'b' to the top.
    recordSessionVisit('b');
    expect(listRecentCandidateSessions(undefined, NOW)[0]?.id).toBe('b');

    // Navigating to a draft (null) mid-walk commits the landed session and clears the walk.
    useSessionUIStore.setState({ currentSessionId: 'b', currentSessionDirectory: '/work/alpha' });
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('c');
    recordSessionVisit(null);
    useSessionUIStore.setState({ currentSessionId: null, currentSessionDirectory: null });
    expect(stepRecentSession(1, 'ctrl+tab', { now: NOW })).toBe(true);
    expect(current()).toBe('c');
    commitRecentSessionWalk();
  });

  test('shouldYieldRecentSessionKey yields to terminal, dialogs, overlays, and defaultPrevented, but works in composer', () => {
    const composer = document.createElement('div');
    composer.setAttribute('data-chat-input', 'true');
    const content = document.createElement('div');
    content.className = 'cm-content';
    composer.appendChild(content);

    const makeEvent = (target: EventTarget | null, init: Partial<KeyboardEvent> = {}) =>
      ({ key: 'Tab', ctrlKey: true, defaultPrevented: false, target, ...init }) as KeyboardEvent;

    expect(shouldYieldRecentSessionKey(makeEvent(content))).toBe(false);
    expect(shouldYieldRecentSessionKey(makeEvent(content, { defaultPrevented: true }))).toBe(true);

    const terminal = document.createElement('div');
    terminal.setAttribute('data-terminal-owner', 'dock');
    const termInput = document.createElement('textarea');
    terminal.appendChild(termInput);
    document.body.appendChild(terminal);
    expect(shouldYieldRecentSessionKey(makeEvent(termInput))).toBe(true);
    terminal.remove();

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const btn = document.createElement('button');
    dialog.appendChild(btn);
    expect(shouldYieldRecentSessionKey(makeEvent(btn))).toBe(true);

    useUIStore.setState({ isSettingsDialogOpen: true });
    expect(shouldYieldRecentSessionKey(makeEvent(content))).toBe(true);
  });
});
