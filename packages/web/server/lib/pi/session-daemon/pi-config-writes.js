// Writes to Pi's own files (settings, trust, prompts, packages), which other
// daemons and the Pi CLI use too.
import { join } from 'node:path';

import { withCrossProcessLock } from '../../server/cross-process-lock.js';
import { createSerialQueue } from './ipc-protocol.js';

export const createPiConfigWrites = ({ agentDir }) => ({
  /**
   * Run a read-modify-write no other daemon can interleave with. One lock for
   * every file is enough: these are rare changes a user makes by hand.
   */
  withLock: (operation) => withCrossProcessLock(join(agentDir, '.pichamber', 'locks', 'pi-config.lock'), operation),
  /** Run a whole change, up to the answer that lists its result, after the ones before it. */
  inOrder: createSerialQueue(),
});
