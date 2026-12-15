import { piClient } from '@/lib/pi/client';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { CONNECTION_PROBE_TIMEOUT_MS } from './configTypes';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `starting`: the server's Pi daemon is still on its first start (DAEMON_STARTING). */
export type PiHealthProbe = 'ready' | 'starting' | 'unavailable';

export const readPiHealth = async (): Promise<PiHealthProbe> => {
  const health = await piClient.health({ runtimeKey: getRuntimeKey() });
  if (health.state === 'ready') return 'ready';
  return health.error?.code === 'DAEMON_STARTING' ? 'starting' : 'unavailable';
};

export const checkPiHealth = async (): Promise<boolean> => (await readPiHealth()) === 'ready';

export const probePiHealth = async (
  timeoutMs = CONNECTION_PROBE_TIMEOUT_MS
): Promise<boolean> => {
  return Promise.race([
    checkPiHealth().catch(() => false),
    sleep(Math.max(1, timeoutMs)).then(() => false),
  ]);
};
