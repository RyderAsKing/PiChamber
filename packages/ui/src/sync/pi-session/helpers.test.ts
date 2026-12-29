import { describe, expect, test } from 'bun:test';

import { PiRequestError } from '@/lib/pi/client';
import { hydrateSessionFromDetail, uniqueSessionMessages } from '@/lib/pi/event-reducer';

import {
  asError,
  catalogLifecycleFromReducer,
  lifecycleFromEvent,
  mergeHydratedSession,
} from './helpers';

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

describe('a session read from the server while it is already here', () => {
  type Detail = Parameters<typeof hydrateSessionFromDetail>[0];
  const session = (fields: Partial<Detail> = {}) => hydrateSessionFromDetail({
    session: { id: 's1', directory: '/repo', createdAt: 1, updatedAt: 1 },
    lastSequence: 5,
    messages: [],
    ...fields,
  } as Detail);
  const message = (id: string, createdAt: number, part: Record<string, unknown> = {}) => ({
    message: { id, sessionId: 's1', directory: '/repo', role: 'assistant' as const, text: '', createdAt },
    parts: [{ id: `${id}:part`, index: 0, type: 'text' as const, text: id, ...part }],
  }) as NonNullable<Detail['messages']>[number];

  test('keeps the older pages, with their tool results, that were loaded before', () => {
    const here = session({
      hasMoreBefore: false,
      messages: [
        message('old', 1, { type: 'tool', toolCallId: 'call-1', name: 'read', output: 'complete', state: 'completed' }),
        message('new', 2),
      ],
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

  test('keeps the earlier steps of a turn that is longer than the page', () => {
    // A page that starts inside a turn also carries the prompt of that turn.
    const [older, prompt, step, last] = ['older', 'prompt', 'step', 'last'].map((id, index) => message(id, index));
    const merged = mergeHydratedSession(
      session({ lastSequence: 6, hasMoreBefore: true, beforeCursor: 'last', messages: [prompt, last] }),
      session({ hasMoreBefore: false, messages: [older, prompt, step, last] }),
    );
    expect(uniqueSessionMessages(merged).map(({ id }) => id)).toEqual(['older', 'prompt', 'step', 'last']);
    expect(merged.parts.get('step:part')?.text).toBe('step');
    expect(merged.hasMoreBefore).toBe(false);
  });

  test('drops the older pages when messages between them and the read are missing', () => {
    const merged = mergeHydratedSession(
      session({ lastSequence: 6, hasMoreBefore: true, beforeCursor: 'new', messages: [message('new', 2)] }),
      session({ hasMoreBefore: false, messages: [message('old', 1)] }),
    );
    expect([[...merged.messages.keys()], merged.hasMoreBefore, merged.beforeCursor]).toEqual([['new'], true, 'new']);
  });

  test('keeps notices, which only exist here, even before the first message', () => {
    const notice = { id: 'n1', message: 'Mode switched', level: 'info' as const, createdAt: 1 };
    const merged = mergeHydratedSession(session(), { ...session(), extensionNotices: [notice] });
    expect(merged.extensionNotices).toEqual([notice]);
  });

  test('an older read does not bring back a working line or a retry that has ended', () => {
    const older = session({ extensionWorking: { message: 'Indexing' }, lifecycle: 'retry', retry: { attempt: 1, message: 'overloaded' } } as Partial<Detail>);
    const merged = mergeHydratedSession(older, session({ lastSequence: 7 }));
    expect(merged.extensionWorking).toBeUndefined();
    expect([merged.lifecycle, merged.retry]).toEqual(['idle', undefined]);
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
