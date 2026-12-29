import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '../fs/atomic-write.js';
import { resolvePiChamberDataDir } from '../pichamber-data-dir.js';
import { withCrossProcessLock } from '../server/cross-process-lock.js';
import { isRecordedProcess, readProcessStart } from '../server/process-identity.js';

const ACTIVE_STATES = ['queued', 'installing', 'verifying', 'restarting'];
const STATES = [...ACTIVE_STATES, 'complete', 'failed'];
const CHANGEABLE = ['state', 'previousVersion', 'targetVersion', 'currentVersion', 'packageManager', 'channel'];
const WORKER_START_GRACE_MS = 30_000;
const MAX_ERROR_CHARS = 2_000;
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const jobError = (code, message) => Object.assign(new Error(message), { code });
const invalidJob = () => jobError('UPDATE_JOB_INVALID', 'Update status is invalid.');

const isActive = (job) => ACTIVE_STATES.includes(job?.state);
const isValidJob = (job) => (
  JOB_ID.test(job?.id) && STATES.includes(job.state) && Number.isFinite(job.startedAt) && Number.isFinite(job.updatedAt)
  && [undefined, 'stable', 'rc'].includes(job.channel)
);

/**
 * The one update of this machine's PiChamber, in a file: the server starts it,
 * a worker process runs it, and the server that comes back reports on it.
 */
export const createUpdateJobStore = ({
  file = join(resolvePiChamberDataDir(), 'run', 'update-job.json'),
  now = Date.now,
  createId = randomUUID,
  processLike = process,
  readStart = readProcessStart,
} = {}) => {
  const locked = (run) => withCrossProcessLock(`${file}.lock`, run);

  const readJob = async () => {
    let job;
    try {
      job = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw invalidJob();
    }
    if (!isValidJob(job)) throw invalidJob();
    return job;
  };

  const writeJob = async (job) => {
    await writeFileAtomic(file, JSON.stringify(job));
    return job;
  };

  // The job file outlives the worker (it sits in the data folder, a volume
  // in a container), and a later process can get the worker's pid, so the
  // pid must still belong to the worker that recorded it.
  const isWorkerRunning = async ({ workerPid, workerStart, updatedAt }) => {
    try {
      processLike.kill(workerPid, 0);
    } catch (error) {
      if (error?.code !== 'EPERM') return false;
    }
    return isRecordedProcess({ pid: workerPid, startId: workerStart, recordedAt: updatedAt }, { readStart });
  };

  /** The job as it stands: failed when nobody works on it any more. */
  const settle = async (job) => {
    if (!isActive(job)) return job;
    const failed = (error) => writeJob({ ...job, state: 'failed', updatedAt: now(), error: `${error} Run: pichamber update` });
    if (job.workerPid) return await isWorkerRunning(job) ? job : failed('The update worker exited before the update completed.');
    const age = now() - job.updatedAt;
    return age >= 0 && age <= WORKER_START_GRACE_MS ? job : failed('The update worker did not start within the allowed time.');
  };

  return {
    /** Starts a job, unless one runs already. */
    claim: (details) => locked(async () => {
      const current = await readJob().catch((error) => {
        // A broken file must not end updates for good.
        if (error?.code === 'UPDATE_JOB_INVALID') return null;
        throw error;
      }).then(settle);
      if (isActive(current)) return { job: current, created: false };
      const { previousVersion, targetVersion, packageManager, channel = 'stable' } = details ?? {};
      const at = now();
      const job = { id: createId(), state: 'queued', previousVersion, targetVersion, packageManager, channel, startedAt: at, updatedAt: at };
      return { job: await writeJob(job), created: true };
    }),

    update: (id, changes) => locked(async () => {
      const current = await readJob();
      if (current?.id !== id) throw jobError('UPDATE_JOB_NOT_FOUND', 'Update job was not found.');
      if (!isActive(current) && changes.state && changes.state !== current.state) {
        throw jobError('UPDATE_JOB_NOT_ACTIVE', 'Update job is already in a terminal state.');
      }
      const next = { ...current, updatedAt: now() };
      for (const key of CHANGEABLE) {
        if (changes[key]) next[key] = changes[key];
      }
      if (changes.workerPid) Object.assign(next, { workerPid: changes.workerPid, workerStart: (await readStart(changes.workerPid))?.id });
      if ('error' in changes) next.error = changes.error?.trim().slice(0, MAX_ERROR_CHARS) || undefined;
      return writeJob(next);
    }),

    read: (id) => locked(async () => {
      const job = await readJob();
      return job?.id === id ? settle(job) : null;
    }),
  };
};
