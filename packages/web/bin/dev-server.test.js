import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';

import { attachDevServerLifecycle, startDevServerChild } from './dev-server.js';

const createChild = () => Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: vi.fn(() => true) });

test('starts the server once, with the runtime that was found', () => {
  const spawnFn = vi.fn(createChild);
  const env = { PICHAMBER_SERVER_PROFILE_KIND: 'dev' };
  const { command } = startDevServerChild({
    resolveFn: () => ({ runtime: 'bun', executable: '/mock/bun' }), spawnFn, serverArgs: ['--port', '3001'], env,
  });
  expect(spawnFn.mock.calls).toEqual([['/mock/bun', [expect.stringMatching(/server.index\.js$/), '--port', '3001'], { stdio: 'inherit', env }]]);
  expect(command.runtime).toBe('bun');
});

const exits = (code, signal = null) => ({ child }) => child.emit('exit', code, signal);
const receives = (signal) => ({ launcher }) => launcher.emit(signal);

test.each([
  ['the server\'s exit code', [exits(3)], [], [3]],
  ['the code of the signal that ended the server', [exits(null, 'SIGTERM')], [], [143]],
  // Ctrl+C reaches the server too, which may then exit with 0.
  ['130 after Ctrl+C, however the server exits', [receives('SIGINT'), exits(0)], ['SIGINT'], [130]],
  ['one code after a second Ctrl+C', [receives('SIGINT'), receives('SIGINT'), exits(0), receives('SIGINT')], ['SIGINT', 'SIGINT'], [130]],
  ['143 when it is stopped', [receives('SIGTERM'), exits(null, 'SIGTERM')], ['SIGTERM'], [143]],
  ['140 when nodemon restarts it', [receives('SIGUSR2'), exits(null, 'SIGUSR2')], ['SIGUSR2'], [140]],
  ['1, once, when the server cannot start', [({ child }) => child.emit('error', new Error('spawn ENOENT')), exits(1)], [], [1]],
  ['nothing to a server that already ended', [({ child }) => { child.exitCode = 0; }, receives('SIGHUP'), exits(0)], [], [129]],
  ['the signal\'s code when forwarding it fails',
    [({ child }) => child.kill.mockImplementation(() => { throw new Error('ESRCH'); }), receives('SIGQUIT'), exits(0)], ['SIGQUIT'], [131]],
])('passes on %s', (_name, events, forwarded, codes) => {
  const child = createChild();
  const launcher = Object.assign(new EventEmitter(), { platform: 'linux' });
  const exitFn = vi.fn();
  attachDevServerLifecycle({ child, processRef: launcher, exitFn, logger: { error() {} } });
  for (const event of events) event({ child, launcher });
  expect(child.kill.mock.calls.flat()).toEqual(forwarded);
  expect(exitFn.mock.calls.flat()).toEqual(codes);
});
