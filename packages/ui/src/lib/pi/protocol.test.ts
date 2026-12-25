import { describe, expect, test } from 'bun:test';

import { isPiEvent } from './protocol';

// The reducer tests' feed passes every event through this guard, so only the
// kinds the store handles without the reducer are named here.
describe('isPiEvent', () => {
  const event = {
    protocolVersion: 1, kind: 'event', name: 'session.updated', sequence: 0, sessionId: 's1', directory: '/work', payload: {},
  };

  for (const name of [
    'session.archive', 'session.deleted', 'session.input', 'session.moved', 'session.openUrl', 'session.title',
  ]) {
    test(`accepts ${name}`, () => {
      expect(isPiEvent({ ...event, name })).toBe(true);
    });
  }

  for (const [what, value] of [
    ['nothing', null],
    ['text', 'event'],
    ['another protocol version', { ...event, protocolVersion: 2 }],
    ['another kind of message', { ...event, kind: 'response' }],
    ['a name this client does not know', { ...event, name: 'unknown' }],
    ['a negative sequence', { ...event, sequence: -1 }],
    ['a fractional sequence', { ...event, sequence: 1.5 }],
    ['no session', { ...event, sessionId: '' }],
    ['no folder', { ...event, directory: '' }],
    ['a payload that is a list', { ...event, payload: [] }],
  ] as const) {
    test(`refuses ${what}`, () => {
      expect(isPiEvent(value)).toBe(false);
    });
  }
});
