import { describe, expect, test } from 'bun:test';

import { PiRequestError } from '@/lib/pi/client';
import { hydrateSessionFromDetail } from '@/lib/pi/event-reducer';

import { initialCatalog, upsertRecord, upsertStubRecord } from './pi-session-catalog';
import {
  applyDetailMessageCount,
  asError,
  catalogLifecycleFromReducer,
  createRecordFromPiSession,
  lifecycleFromEvent,
  mergeHydratedSession,
} from './pi-session-store-helpers';

test('an interrupted session is a row that is no longer running', () => {
  expect((['busy', 'retry', 'error', 'idle', 'interrupted'] as const).map(catalogLifecycleFromReducer))
    .toEqual(['busy', 'retry', 'error', 'idle', 'idle']);
});

test('only events that say what a session is doing give an unknown one a lifecycle', () => {
  const lifecycleOf = (name: string, payload: unknown = {}) => lifecycleFromEvent({ name, payload });
  for (const state of ['busy', 'retry', 'error', 'idle'] as const) {
    expect(lifecycleOf('session.lifecycle', { state })).toBe(state);
  }
  expect(lifecycleOf('session.lifecycle', { state: 'future' })).toBeUndefined();
  expect(lifecycleOf('assistant.message.start')).toBe('busy');
  expect(lifecycleOf('session.error')).toBe('error');
  expect(lifecycleOf('assistant.message.delta')).toBeUndefined();
});

test('an error keeps the code it came with', () => {
  const known = new PiRequestError('INVALID_SESSION');
  expect(asError(known)).toBe(known);
  expect(asError({ code: 'DAEMON_PROTOCOL_MISMATCH', message: 'Update' })).toMatchObject({ code: 'DAEMON_PROTOCOL_MISMATCH', message: 'Update' });
  // A platform error's own code means nothing here.
  expect(asError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toMatchObject({ code: 'DAEMON_REQUEST_FAILED', message: 'refused' });
  expect(asError(undefined).code).toBe('DAEMON_REQUEST_FAILED');
});

test('a missing or unusable message count is unknown and never clears a known one', () => {
  const row = (messageCount?: number) => createRecordFromPiSession(
    { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1, ...(messageCount === undefined ? {} : { messageCount }) },
    catalog,
  );
  let catalog = upsertStubRecord(initialCatalog(), 's1', '/repo', 'idle');
  const count = (value: unknown) => applyDetailMessageCount(catalog, 's1', '/repo', value);
  for (const unusable of [undefined, 'zero', -1]) expect(count(unusable)).toBe(catalog);
  catalog = count(0);
  expect(catalog.byId.get('s1')?.messageCount).toBe(0);
  for (const same of [undefined, 0]) expect(count(same)).toBe(catalog);
  catalog = upsertRecord(catalog, row());
  expect(catalog.byId.get('s1')?.messageCount).toBe(0);
  expect(row(2).messageCount).toBe(2);
});

describe('a session read from the server while it is already here', () => {
  type Detail = Parameters<typeof hydrateSessionFromDetail>[0];
  const session = (fields: Partial<Detail> = {}) => hydrateSessionFromDetail({
    session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 },
    lastSequence: 5,
    messages: [],
    ...fields,
  } as Detail).session;
  const message = (id: string, createdAt: number, part: Record<string, unknown> = {}) => ({
    message: { id, sessionId: 's1', directory: '/repo', role: 'assistant' as const, text: '', createdAt },
    parts: [{ id: `${id}:part`, index: 0, type: 'text' as const, text: id, ...part }],
  }) as NonNullable<Detail['messages']>[number];

  test('keeps the older pages, with their tool results, that were loaded before', () => {
    const here = session({
      hasMoreBefore: false,
      messages: [message('old', 1, { type: 'tool', toolCallId: 'call-1', name: 'read', output: 'complete', state: 'completed' })],
    });
    const merged = mergeHydratedSession(
      session({ lastSequence: 6, hasMoreBefore: true, beforeCursor: 'new', messages: [message('new', 2)] }),
      here,
    );
    expect([...merged.messages.keys()].sort()).toEqual(['new', 'old']);
    expect(merged.parts.get('old:part')?.tool?.output).toBe('complete');
    expect(merged.toolsByCallId.get('call-1')).toBe('old');
    expect(merged.hasMoreBefore).toBe(false);
    expect(merged.beforeCursor).toBeUndefined();
  });

  test('keeps notices, which only exist here, even before the first message', () => {
    const notice = { id: 'n1', message: 'Mode switched', level: 'info' as const, createdAt: 1 };
    const merged = mergeHydratedSession(session(), { ...session(), extensionNotices: [notice] });
    expect(merged.extensionNotices).toEqual([notice]);
  });

  test('takes what the session is doing, its command and its status line from whichever is newer', () => {
    const doing = (merged: ReturnType<typeof mergeHydratedSession>) => [
      merged.lastSequence, merged.lifecycle, merged.runningCommand, merged.extensionStatuses.get('mode'),
    ];
    const command = session({
      lastSequence: 7, lifecycle: 'busy', command: '/panel', extensionStatuses: [{ key: 'mode', text: 'max' }],
    } as Partial<Detail>);
    // An older read must not turn the command into a model turn.
    expect(doing(mergeHydratedSession(session({ lifecycle: 'busy' }), command))).toEqual([7, 'busy', '/panel', 'max']);
    expect(doing(mergeHydratedSession(session(), command))).toEqual([7, 'busy', '/panel', 'max']);
    expect(doing(mergeHydratedSession(session({ lastSequence: 9 }), command))).toEqual([9, 'idle', undefined, undefined]);
    expect(doing(mergeHydratedSession(command, session({ lastSequence: 11 })))).toEqual([11, 'idle', undefined, undefined]);
  });
});
