import { describe, expect, it } from 'vitest';

import { createPendingInputIndex, normalizePendingInputSummary } from './pending-input.js';

describe('what an engine says about waiting for the user', () => {
  it.each([
    ['nothing waits', null, null],
    ['a zero count', { count: 0, kind: 'input', since: 5 }, null],
    ['a summary', { count: 2, kind: 'approval', since: 7, extra: true }, { count: 2, kind: 'approval', since: 7 }],
    ['a huge count', { count: 500, kind: 'approval', since: 7 }, { count: 99, kind: 'approval', since: 7 }],
    ['an unknown kind', { count: 2, kind: 'question', since: 9 }, { count: 2, kind: 'input', since: 9 }],
    ['no kind', { count: 2, since: 9 }, { count: 2, kind: 'input', since: 9 }],
    // Unknown is not the same as nothing waiting.
    ['nothing', undefined, undefined],
    ['a text', 'pending', undefined],
    ['a list', [], undefined],
    ['a count that is no number', { count: '1', since: 5 }, undefined],
    ['half a request', { count: 1.5, since: 5 }, undefined],
    ['a negative count', { count: -1, since: 5 }, undefined],
    ['no time', { count: 1 }, undefined],
    ['a zero time', { count: 1, since: 0 }, undefined],
    ['a time that is no number', { count: 1, since: Number.NaN }, undefined],
  ])('reads %s', (_name, value, expected) => {
    expect(normalizePendingInputSummary(value)).toEqual(expected);
  });
});

describe('the index of sessions that wait for the user', () => {
  // Every reading of the clock is one second later.
  const setup = (options = {}) => {
    const log = [];
    let time = 0;
    const index = createPendingInputIndex({
      now: () => { time += 1; return time; },
      publish: (event, { pending }, sessionId, directory) => log.push([event, sessionId, directory, pending]),
      onHostedSessionSettled: (sessionId) => log.push(['settled', sessionId]),
      ...options,
    });
    const ask = (sessionId, requestId, fields = {}) => index.open({ sessionId, requestId, directory: '/repo', ...fields });
    const taken = () => log.splice(0);
    return { index, ask, taken };
  };

  it('publishes each change with the oldest request first, and settles once with the last answer', () => {
    const { index, ask, taken } = setup();
    ask('chat', 'first', { kind: 'approval' });
    const one = { count: 1, kind: 'approval', since: 1 };
    expect(taken()).toEqual([['session.input', 'chat', '/repo', one]]);
    ask('chat', 'first');
    expect(taken()).toEqual([]);
    ask('chat', 'second');
    expect(taken()).toEqual([['session.input', 'chat', '/repo', { ...one, count: 2 }]]);

    index.close('chat', 'first');
    const [[, , , left]] = taken();
    expect(left).toMatchObject({ count: 1, kind: 'input' });
    expect(index.summaryFor('chat')).toEqual(left);
    index.close('chat', 'first');
    expect(taken()).toEqual([]);
    expect(index.hasHostedRequests('chat')).toBe(true);
    index.close('chat', 'second');
    expect(taken()).toEqual([['session.input', 'chat', '/repo', null], ['settled', 'chat']]);
    expect([index.hasHostedRequests('chat'), index.summaryFor('chat'), index.list()]).toEqual([false, null, []]);
  });

  it.each([{ sessionId: '' }, { requestId: '' }, { directory: '' }])('ignores a request without %j', (fields) => {
    const { index, ask, taken } = setup();
    ask('chat', 'request', fields);
    expect([taken(), index.list()]).toEqual([[], []]);
  });

  it('shows an engine\'s own summary unless the daemon itself asks something, oldest session first', () => {
    const { index, ask, taken } = setup();
    const summary = { count: 3, kind: 'approval', since: 50 };
    index.applyEngineSummary('engine', '/elsewhere', summary);
    index.applyEngineSummary('engine', '/elsewhere', { ...summary });
    expect(taken()).toEqual([['session.input', 'engine', '/elsewhere', summary]]);
    ask('chat', 'request');
    expect(index.list().map((row) => [row.sessionId, row.directory])).toEqual([['chat', '/repo'], ['engine', '/elsewhere']]);

    ask('engine', 'request');
    expect(index.summaryFor('engine')).toMatchObject({ count: 1, kind: 'input' });
    index.close('engine', 'request');
    expect(index.summaryFor('engine')).toEqual(summary);
    taken();
    index.applyEngineSummary('engine', '/elsewhere', null);
    expect(taken()).toEqual([['session.input', 'engine', '/elsewhere', null]]);
  });

  it('forgets a deleted session without a word, and says so for each when it is cleared', () => {
    const { index, ask, taken } = setup();
    ask('deleted', 'request');
    ask('chat', 'request');
    taken();
    index.forgetSession('deleted');
    index.clear();
    expect(taken()).toEqual([['session.input', 'chat', '/repo', null]]);
    expect(index.list()).toEqual([]);
  });

  it('tells whoever waits for a session\'s next request, unless they stopped waiting', async () => {
    const { index, ask } = setup();
    const heard = [];
    const wait = (name) => {
      const question = index.nextHostedRequest('chat');
      void question.asked.then(() => heard.push(name));
      return question;
    };
    wait('waiting');
    wait('stopped').cancel();
    ask('other', 'request');
    await Promise.resolve();
    expect(heard).toEqual([]);
    ask('chat', 'request');
    wait('late');
    await Promise.resolve();
    expect(heard).toEqual(['waiting', 'late']);
  });
});
