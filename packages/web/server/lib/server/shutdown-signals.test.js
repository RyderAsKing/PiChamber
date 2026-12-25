import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { onShutdownSignal } from './shutdown-signals.js';

it('shuts down before a signal-exit style listener can kill the process, and lets a second signal through', async () => {
  const target = new EventEmitter();
  const shutDown = vi.fn();
  const kill = vi.fn();
  onShutdownSignal(shutDown, { target });
  // signal-exit re-raises a signal when nobody else listens for it.
  target.on('SIGTERM', () => { if (target.listenerCount('SIGTERM') === 1) kill(); });

  target.emit('SIGTERM');
  expect(shutDown).toHaveBeenCalledTimes(1);
  expect(kill).not.toHaveBeenCalled();

  await new Promise((resolve) => setImmediate(resolve));
  target.emit('SIGTERM');
  expect(shutDown).toHaveBeenCalledTimes(1);
  expect(kill).toHaveBeenCalledTimes(1);
});
