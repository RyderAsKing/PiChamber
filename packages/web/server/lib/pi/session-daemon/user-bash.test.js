import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createUserBash, projectBashExecutionEntry, validateUserBashRequest } from './user-bash.js';

// real-pi-turns.e2e.test.js runs commands through Pi, with extensions, during
// a turn and out of the model's context. These are the bounds on live output
// and the ends a real shell does not reach on demand.

const NOW = Date.parse('2026-11-06T10:00:00.000Z');
const redact = (text) => text.replaceAll('/secret/', '[hidden]/');

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

/** A Pi session whose shell does what the test says. */
const createSession = () => {
  const entries = [];
  const session = {
    sessionManager: {
      appendMessage: (message) => {
        entries.push({ type: 'message', id: `entry-${entries.length + 1}`, timestamp: new Date().toISOString(), message });
        return entries.at(-1).id;
      },
      getEntry: (id) => entries.find((entry) => entry.id === id),
    },
    executeBash: (command, print) => new Promise((resolve, reject) => {
      session.print = print;
      session.fail = reject;
      session.exit = (result) => {
        if (!session.isStreaming) session.record(command, result);
        resolve(result);
      };
    }),
    record: (command, result) => session.sessionManager.appendMessage({ role: 'bashExecution', command, ...result }),
    abortBash: () => session.exit({ output: 'partial', cancelled: true }),
  };
  return session;
};

/** User shells with one command already running in session `s1`. */
const run = async (command) => {
  const published = [];
  const settled = [];
  const session = createSession();
  const bash = createUserBash({
    redact,
    publish: (event, payload) => published.push([event, payload]),
    onSettled: (sessionId) => settled.push(sessionId),
  });
  const start = (next, target = session, sessionId = 's1') => bash.start({ sessionId, directory: '/work', session: target, command: next });
  const { id } = start(command);
  await vi.advanceTimersByTimeAsync(0);
  return { bash, session, published, settled, start, id, settle: () => vi.advanceTimersByTimeAsync(0) };
};

it.each([
  [{ command: '  ls -la  ' }, { command: 'ls -la', excludeFromContext: false }],
  [{ command: 'ls', excludeFromContext: true }, { command: 'ls', excludeFromContext: true }],
  [{ command: '   ' }],
  [{ command: 'x'.repeat(100_001) }],
  [{ command: 'ls', excludeFromContext: 'yes' }],
  [undefined],
])('checks a request %#', (payload, request) => {
  if (request) expect(validateUserBashRequest(payload)).toEqual(request);
  else expect(() => validateUserBashRequest(payload)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
});

it('gathers output into one event per tenth of a second, then publishes the recorded entry', async () => {
  const { bash, session, published, settled, settle, id } = await run('cat /secret/a');
  for (const chunk of ['a\n', 'b\n', '/secret/c\n']) session.print(chunk);
  expect(published).toHaveLength(1);
  vi.advanceTimersByTime(100);
  expect(published).toEqual([
    ['session.bash', { bash: { id, command: 'cat [hidden]/a', phase: 'running', startedAt: NOW } }],
    ['session.bash.output', { id, delta: 'a\nb\n[hidden]/c\n' }],
  ]);
  expect(bash.snapshot('s1')).toMatchObject([{ id, phase: 'running', output: 'a\nb\n[hidden]/c\n' }]);
  expect(bash.isActive('s1')).toBe(true);

  session.exit({ output: 'all of /secret/c', exitCode: 0 });
  await settle();
  // Pi recorded it at once, so no finished state is published in between.
  expect(published.slice(2)).toEqual([['session.bash.recorded', { id, message: {
    id: 'entry-1', createdAt: NOW + 100, customType: 'pichamber.bash', details: { command: 'cat [hidden]/a', output: 'all of [hidden]/c', exitCode: 0 },
  } }]]);
  expect([bash.snapshot('s1'), bash.isActive('s1'), settled]).toEqual([undefined, false, ['s1']]);
});

it('keeps the last 64 KB live and sends at most 16 KB at once', async () => {
  const { bash, session, published, id } = await run('yes');
  for (let line = 0; line < 50; line += 1) session.print(`${line}${'y'.repeat(4_000)}\n`);
  vi.advanceTimersByTime(100);
  expect(published).toHaveLength(2);
  const { output, ...rest } = published[1][1];
  expect(rest).toEqual({ id, reset: true });
  expect(output).toHaveLength(16 * 1024);
  expect(output.endsWith(`49${'y'.repeat(4_000)}\n`)).toBe(true);
  expect(bash.snapshot('s1')[0].output).toHaveLength(64 * 1024);
  session.print('tail\n');
  vi.advanceTimersByTime(100);
  expect(published[2]).toEqual(['session.bash.output', { id, delta: 'tail\n' }]);
});

it('shows a finished command after its last output until Pi records it', async () => {
  const { bash, session, published, settle, id } = await run('make');
  session.isStreaming = true;
  session.print('building\n');
  const result = { output: 'building\n', exitCode: 2, truncated: true, fullOutputPath: '/tmp/full.log' };
  session.exit(result);
  await settle();
  const finished = { id, command: 'make', phase: 'completed', startedAt: NOW, completedAt: NOW, ...result };
  expect(published.slice(1)).toEqual([['session.bash.output', { id, delta: 'building\n' }], ['session.bash', { bash: finished }]]);
  expect(vi.getTimerCount()).toBe(0);
  expect(bash.snapshot('s1')).toEqual([finished]);
  expect(bash.isActive('s1')).toBe(false);
  session.record('make', result);
  expect(published.at(-1)).toMatchObject(['session.bash.recorded', { id, message: { details: result } }]);
  expect(bash.snapshot('s1')).toBeUndefined();
});

it('keeps a failure until the next command', async () => {
  const { bash, session, published, settled, settle, start, id } = await run('ls');
  session.fail(new Error('spawn /secret/bash ENOENT'));
  await settle();
  expect(published.at(-1)).toMatchObject(['session.bash', { bash: { id, phase: 'failed', error: 'spawn [hidden]/bash ENOENT' } }]);
  expect(bash.snapshot('s1')).toMatchObject([{ id, phase: 'failed' }]);
  expect(settled).toEqual(['s1']);
  start('pwd');
  expect(bash.snapshot('s1')).toMatchObject([{ command: 'pwd', phase: 'running' }]);
});

it('records a cancelled command', async () => {
  const { bash, session, published, settle, id } = await run('sleep 10');
  bash.abort(session);
  await settle();
  expect(published.at(-1)).toMatchObject(['session.bash.recorded', { id, message: { details: { output: 'partial', cancelled: true } } }]);
});

it('runs one command per session, and none where Pi has no shell', async () => {
  const { bash, session, published, start } = await run('sleep 10');
  expect(() => start('ls')).toThrow(expect.objectContaining({ code: 'SESSION_BUSY' }));
  expect(() => start('ls', { ...createSession(), isBashRunning: true }, 's2')).toThrow(expect.objectContaining({ code: 'SESSION_BUSY' }));
  expect(() => start('ls', {}, 's2')).toThrow(expect.objectContaining({ code: 'INVALID_SESSION' }));
  start('ls', createSession(), 's2');
  // A closed session publishes nothing more.
  session.print('late');
  bash.clearSession('s1');
  const before = published.length;
  vi.advanceTimersByTime(1_000);
  expect(published).toHaveLength(before);
  expect([bash.snapshot('s1'), bash.isActive('s1'), bash.isActive('s2')]).toEqual([undefined, false, true]);
});

it('projects a stored command, and no other entry', () => {
  const where = { sessionId: 's1', directory: '/work', redact };
  const message = {
    role: 'bashExecution', command: 'cat /secret/a', output: 'x'.repeat(70_000), exitCode: 1, cancelled: false,
    truncated: true, fullOutputPath: '/tmp/pi-bash-1.log', excludeFromContext: false,
  };
  const entry = { type: 'message', id: 'entry-9', timestamp: new Date(NOW).toISOString(), message };
  const details = { command: 'cat [hidden]/a', output: 'x'.repeat(64 * 1024), exitCode: 1, truncated: true, fullOutputPath: '/tmp/pi-bash-1.log' };
  const shown = { id: 'entry-9', sessionId: 's1', directory: '/work', role: 'extension', customType: 'pichamber.bash', createdAt: NOW, details };
  expect(projectBashExecutionEntry(entry, where)).toEqual({ message: shown, parts: [] });
  const hidden = projectBashExecutionEntry({ ...entry, message: { ...message, excludeFromContext: true } }, where);
  expect(hidden.message.details).toEqual({ ...details, excludeFromContext: true });
  expect(projectBashExecutionEntry({ ...entry, message: { role: 'user', content: 'hi' } }, where)).toBeUndefined();
  expect(projectBashExecutionEntry({ type: 'custom', id: 'c' }, where)).toBeUndefined();
});
