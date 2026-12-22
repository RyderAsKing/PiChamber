import { describe, expect, it } from 'vitest';

import { normalizeOpenRequestUrl, resolveOpenRequestSession } from './open-request.js';

it.each([
  [' http://localhost:3000/review ', 'http://localhost:3000/review'],
  ['https://example.com', 'https://example.com/'],
  ['file:///etc/passwd', null],
  ['javascript:alert(1)', null],
  ['/relative', null],
  [42, null],
  [`http://a.test/${'x'.repeat(4096)}`, null],
])('opens web pages only (%#)', (value, expected) => {
  expect(normalizeOpenRequestUrl(value)).toBe(expected);
});

describe('the session a page is shown in', () => {
  const rows = (...busy) => ['a', 'b', 'c'].map((id) => ({ sessionId: id, directory: `/${id}`, busy: busy.includes(id) }));
  it.each([
    ['the one that asked', { requestedSessionId: 'c', residents: rows('b') }, 'c', true],
    ['the only busy one, when the one that asked is gone', { requestedSessionId: 'gone', residents: rows('b') }, 'b', true],
    ['the latest one, as a guess, when several are busy', { residents: rows('a', 'b', 'c'), recent: { sessionId: 'c' } }, 'c', false],
    ['the first one, as a guess, when nothing is known', { residents: rows(), recent: { sessionId: 'gone' } }, 'a', false],
  ])('is %s', (_name, input, sessionId, attributed) => {
    expect(resolveOpenRequestSession(input)).toEqual({ sessionId, directory: `/${sessionId}`, attributed });
  });

  it('is none without sessions', () => {
    expect(resolveOpenRequestSession({ requestedSessionId: 'a', residents: undefined })).toBeNull();
  });
});
