import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeEndpointGeneration } from '@/lib/runtime-switch';

export type WebUpdateState = 'idle' | 'updating' | 'restarting' | 'reconnecting' | 'error';

export type InstallWebUpdateResult = {
  success: boolean;
  error?: string;
  autoRestart?: boolean;
  jobId?: string;
  commands?: string[];
  channel?: 'stable' | 'rc';
  targetVersion?: string;
};

/** `stale`: the app connected to another server meanwhile, so the answer is about the wrong one. */
type UpdateOutcome = { applied: boolean; error?: string; stale?: boolean };

const POLL_INTERVAL_MS = 2000;
const POLL_ATTEMPTS = 300;
const STILL_RUNNING = 'Update is taking longer than expected. Wait a bit and refresh, or run: pichamber update';

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);

export async function installWebUpdate(): Promise<InstallWebUpdateResult> {
  try {
    const response = await runtimeFetch('/api/pi/update-install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        success: false,
        error: data.error || `Server error: ${response.status}`,
        commands: Array.isArray(data.commands) ? data.commands.filter(text) : undefined,
      };
    }
    return {
      success: true,
      autoRestart: data.autoRestart !== false,
      jobId: text(data.jobId),
      channel: data.channel === 'rc' || data.channel === 'stable' ? data.channel : undefined,
      targetVersion: text(data.targetVersion),
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : undefined };
  }
}

/**
 * Asks the server until `read` gets an outcome out of an answer. The server
 * restarts on the way, so a request that fails is asked again.
 */
async function poll(
  path: string,
  attempts: number,
  intervalMs: number,
  read: (response: Response, body: Record<string, unknown> | null) => UpdateOutcome | null,
  onUnreachable?: () => void,
): Promise<UpdateOutcome> {
  const generation = getRuntimeEndpointGeneration();
  const isStale = () => getRuntimeEndpointGeneration() !== generation;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (isStale()) return { applied: false, stale: true };
    const response = await runtimeFetch(path, { headers: { Accept: 'application/json' } }).catch(() => null);
    const body = await response?.json().catch(() => null) ?? null;
    if (isStale()) return { applied: false, stale: true };
    if (response?.status === 401 || response?.status === 403) {
      return { applied: false, error: 'Authentication was lost while following the update. Reauthenticate to check its status.' };
    }
    const outcome = response ? read(response, body) : null;
    if (outcome) return outcome;
    if (!response) onUnreachable?.();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return { applied: false, error: STILL_RUNNING };
}

/** Servers that give no job ID: the update is in once the version check says so. */
export const waitForUpdateApplied = (
  previousVersion?: string,
  attempts = POLL_ATTEMPTS,
  intervalMs = POLL_INTERVAL_MS,
): Promise<UpdateOutcome> => poll('/api/pi/update-check', attempts, intervalMs, (response, data) => {
  if (!response.ok || !data) return null;
  if (data.offline === true) return { applied: false, error: 'Offline mode is enabled.' };
  if (text(data.error)) return { applied: false, error: text(data.error) };
  const version = text(data.currentVersion);
  const changed = Boolean(version && previousVersion && version !== previousVersion);
  return data.available === false || changed ? { applied: true } : null;
});

export const waitForUpdateJob = (
  jobId: string,
  onState: (state: WebUpdateState) => void,
  attempts = POLL_ATTEMPTS,
  intervalMs = POLL_INTERVAL_MS,
): Promise<UpdateOutcome> => {
  const reconnecting = () => onState('reconnecting');
  return poll(`/api/pi/update-install/${encodeURIComponent(jobId)}`, attempts, intervalMs, (response, data) => {
    if (response.status === 404) {
      return { applied: false, error: 'The server lost the update status. Check the installed version or run: pichamber update' };
    }
    if (!response.ok) {
      if (response.status === 503 && data?.error === 'Update status is unavailable') return { applied: false, error: data.error };
      reconnecting();
      return null;
    }
    if (data?.state === 'complete') return { applied: true };
    if (data?.state === 'failed') return { applied: false, error: text(data.error) || 'Update failed' };
    if (data?.state) onState(data.state === 'restarting' ? 'restarting' : 'updating');
    return null;
  }, reconnecting);
};
