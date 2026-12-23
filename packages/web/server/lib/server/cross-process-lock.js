import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { isRecordedProcess, processWideSet, readProcessStart } from './process-identity.js';

const RETRYABLE_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'EAGAIN']);
const FRESH_LOCK_MS = 250;

export class CrossProcessLockError extends Error {
  constructor(code, message = 'The cross-process lock is unavailable.') {
    super(message);
    this.code = code;
  }
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const isPidAlive = (processLike, pid) => {
  try {
    processLike.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

// Nonces of the locks this process holds right now. A claim naming this
// process's pid is live exactly when its nonce is here; any other claim with
// this pid was left by an earlier process that had the same pid.
const heldNonces = processWideSet('crossProcessLock.heldNonces');

// Whether the process a claim names still holds it.
const isClaimLive = async (claim, { processLike, readStart }) => {
  if (claim.pid === processLike.pid) return heldNonces.has(claim.nonce);
  return isPidAlive(processLike, claim.pid)
    && await isRecordedProcess({ pid: claim.pid, startId: claim.startTime, recordedAt: claim.claimedAt }, { readStart });
};

// Callers in this process take turns per lock path, so at most one of them
// contends for the file at a time. Otherwise a caller could read another's
// claim, pause, and wake after that one released and a third took the lock:
// the old nonce is no longer held, and the third's live lock would be
// removed as stale. Shared like `heldNonces`.
const turnsKey = Symbol.for('pichamber.crossProcessLock.turns');
if (!(globalThis[turnsKey] instanceof Map)) globalThis[turnsKey] = new Map();
const turns = globalThis[turnsKey];

// Waits until every earlier caller in this process is done with the path, or
// throws LOCK_TIMEOUT at the deadline. Returns the function that ends this
// caller's turn.
const takeTurn = async (path, deadline) => {
  const previous = turns.get(path) ?? Promise.resolve();
  let endTurn;
  const ended = new Promise((resolveEnded) => { endTurn = resolveEnded; });
  const tail = previous.then(() => ended);
  turns.set(path, tail);
  void tail.then(() => {
    if (turns.get(path) === tail) turns.delete(path);
  });
  let timer;
  const late = await Promise.race([
    previous.then(() => false),
    new Promise((resolveLate) => { timer = setTimeout(() => resolveLate(true), Math.max(0, deadline - Date.now())); }),
  ]);
  clearTimeout(timer);
  if (late) {
    endTurn();
    throw new CrossProcessLockError('LOCK_TIMEOUT');
  }
  return endTurn;
};

const SMALL_FILE_MAX_BYTES = 8192;

/**
 * Read a small file other processes write, without trusting what sits at the
 * path. A lock or lease folder can be writable by code that is not trusted
 * (a sandboxed daemon shares the session lease folder), so the read never
 * follows a symlink, never waits on a FIFO or device, and never reads more
 * than a claim can hold. Anything else there throws `ENOTREGULAR`.
 */
export const readSmallRegularFile = async (file, maxBytes = SMALL_FILE_MAX_BYTES) => {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) {
      throw Object.assign(new Error('Not a small regular file.'), { code: 'ENOTREGULAR' });
    }
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
};

const readClaim = async (lockFile, readSmallFile = readSmallRegularFile) => {
  try {
    const raw = await readSmallFile(lockFile);
    const claim = JSON.parse(raw);
    if (
      Number.isInteger(claim?.pid)
      && claim.pid > 0
      && (claim.nonce === undefined || (typeof claim.nonce === 'string' && claim.nonce.length > 0))
    ) {
      return { claim, raw };
    }
    return { malformed: true, raw };
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true };
    if (error instanceof SyntaxError || error?.code === 'ENOTREGULAR' || error?.code === 'ELOOP') {
      return { malformed: true };
    }
    return { unreadable: true };
  }
};

const statLock = async (lockFile) => {
  try {
    const info = await lstat(lockFile);
    return { size: info.size, mtimeMs: info.mtimeMs };
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true };
    return null;
  }
};

const createClaimPayload = ({ pid, startTime, nonce }) => JSON.stringify({
  pid,
  ...(startTime ? { startTime } : {}),
  nonce,
  claimedAt: new Date().toISOString(),
});

const releaseOwnLockFile = async (file, { pid, nonce, readSmallFile = readSmallRegularFile }) => {
  try {
    const current = JSON.parse(await readSmallFile(file));
    if (current?.pid === pid && current?.nonce === nonce) {
      await rm(file, { force: true });
    }
  } catch {
    // A missing, replaced, or unreadable lock must never remove another owner.
  }
};

const matchesStaleObservation = async (lockFile, observed, observedStat, readSmallFile) => {
  const current = await readClaim(lockFile, readSmallFile);
  if (observed.claim) {
    return Boolean(current.claim && current.raw === observed.raw);
  }
  if (!current.malformed || !observedStat || observedStat.missing) return false;
  const currentStat = await statLock(lockFile);
  if (!currentStat || currentStat.missing) return false;
  return Date.now() - currentStat.mtimeMs >= FRESH_LOCK_MS
    && currentStat.size === observedStat.size
    && currentStat.mtimeMs === observedStat.mtimeMs;
};

const cleanupStaleReclaimGuard = async (reclaimFile, { processLike, readStart, readSmallFile }) => {
  const observed = await readClaim(reclaimFile, readSmallFile);
  if (observed.missing) return;
  if (observed.claim) {
    if (await isClaimLive(observed.claim, { processLike, readStart })) return;
    const current = await readClaim(reclaimFile, readSmallFile);
    if (!current.claim || current.raw !== observed.raw) return;
    await rm(reclaimFile, { force: true }).catch(() => {});
    return;
  }
  if (observed.malformed) {
    const info = await statLock(reclaimFile);
    if (!info || info.missing || Date.now() - info.mtimeMs < FRESH_LOCK_MS) return;
    await rm(reclaimFile, { force: true }).catch(() => {});
  }
};

// Serializes stale-lock reclamation across processes so a slow identity probe
// finishing after another process already reclaimed and replaced `lockFile`
// cannot unlink the live replacement.
const reclaimStaleLock = async (
  lockFile,
  { observed, observedStat, nonce, startTime, claimPayload, processLike, readStart, readSmallFile },
) => {
  const reclaimFile = `${lockFile}.reclaim`;
  const reclaimNonce = randomUUID();
  heldNonces.add(reclaimNonce);
  try {
    await writeFile(
      reclaimFile,
      createClaimPayload({ pid: processLike.pid, startTime, nonce: reclaimNonce }),
      { flag: 'wx', mode: 0o600 },
    );
  } catch (error) {
    heldNonces.delete(reclaimNonce);
    if (!RETRYABLE_CODES.has(error?.code)) throw new CrossProcessLockError('LOCK_UNAVAILABLE');
    await cleanupStaleReclaimGuard(reclaimFile, { processLike, readStart, readSmallFile });
    return false;
  }

  try {
    if (!(await matchesStaleObservation(lockFile, observed, observedStat, readSmallFile))) {
      return false;
    }
    try {
      await rm(lockFile, { force: true });
    } catch (error) {
      if (RETRYABLE_CODES.has(error?.code)) return false;
      throw new CrossProcessLockError('LOCK_UNAVAILABLE');
    }
    heldNonces.add(nonce);
    try {
      await writeFile(lockFile, claimPayload(), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      heldNonces.delete(nonce);
      if (RETRYABLE_CODES.has(error?.code)) return false;
      throw new CrossProcessLockError('LOCK_UNAVAILABLE');
    }
  } finally {
    await releaseOwnLockFile(reclaimFile, { pid: processLike.pid, nonce: reclaimNonce, readSmallFile });
    heldNonces.delete(reclaimNonce);
  }
};

/**
 * Serialize one critical section across processes sharing a filesystem.
 *
 * The lock file holds an owner pid, its start id where the platform keeps
 * one (`process-identity.js`), and a random nonce. Only the owner nonce may
 * release the lock. A dead owner may be stolen, including one whose pid now
 * belongs to a later process (a restarted container); a live owner never is.
 */
export const withCrossProcessLock = async (
  lockFile,
  operation,
  {
    timeoutMs = 5_000,
    retryDelayMs = 50,
    processLike = process,
    wait = delay,
    readStart = readProcessStart,
    readSmallFile = readSmallRegularFile,
  } = {},
) => {
  if (typeof lockFile !== 'string' || lockFile.length === 0) {
    throw new CrossProcessLockError('INVALID_LOCK_FILE');
  }
  if (typeof operation !== 'function') {
    throw new CrossProcessLockError('INVALID_OPERATION');
  }
  const deadline = Date.now() + timeoutMs;
  const endTurn = await takeTurn(`${processLike.pid}\0${resolve(lockFile)}`, deadline);
  try {
    return await contend(lockFile, operation, { deadline, retryDelayMs, processLike, wait, readStart, readSmallFile });
  } finally {
    endTurn();
  }
};

const contend = async (lockFile, operation, { deadline, retryDelayMs, processLike, wait, readStart, readSmallFile }) => {
  await mkdir(dirname(lockFile), { recursive: true, mode: 0o700 });
  const nonce = randomUUID();
  const startTime = (await readStart(processLike.pid))?.id;
  const claimPayload = () => createClaimPayload({ pid: processLike.pid, startTime, nonce });

  while (true) {
    let acquired = false;
    let reclaimed = false;
    // Registered before the claim exists, so no other caller in this process
    // can read the claim while its nonce is unknown and steal it.
    heldNonces.add(nonce);
    try {
      await writeFile(lockFile, claimPayload(), { flag: 'wx', mode: 0o600 });
      acquired = true;
    } catch (error) {
      heldNonces.delete(nonce);
      if (!RETRYABLE_CODES.has(error?.code)) throw new CrossProcessLockError('LOCK_UNAVAILABLE');
      const observed = await readClaim(lockFile, readSmallFile);
      if (observed.claim) {
        if (!(await isClaimLive(observed.claim, { processLike, readStart }))) {
          if (Date.now() >= deadline) throw new CrossProcessLockError('LOCK_TIMEOUT');
          acquired = await reclaimStaleLock(lockFile, {
            observed,
            nonce,
            startTime,
            claimPayload,
            processLike,
            readStart,
            readSmallFile,
          });
          reclaimed = acquired;
        }
      } else if (observed.malformed) {
        const observedStat = await statLock(lockFile);
        if (observedStat && !observedStat.missing && Date.now() - observedStat.mtimeMs >= FRESH_LOCK_MS) {
          if (Date.now() >= deadline) throw new CrossProcessLockError('LOCK_TIMEOUT');
          acquired = await reclaimStaleLock(lockFile, {
            observed,
            observedStat,
            nonce,
            startTime,
            claimPayload,
            processLike,
            readStart,
            readSmallFile,
          });
          reclaimed = acquired;
        }
      }
      if (!acquired) {
        if (Date.now() >= deadline) throw new CrossProcessLockError('LOCK_TIMEOUT');
        await wait(retryDelayMs);
        continue;
      }
    }

    try {
      if (reclaimed && Date.now() >= deadline) throw new CrossProcessLockError('LOCK_TIMEOUT');
      return await operation();
    } finally {
      await releaseOwnLockFile(lockFile, { pid: processLike.pid, nonce, readSmallFile });
      heldNonces.delete(nonce);
    }
  }
};
