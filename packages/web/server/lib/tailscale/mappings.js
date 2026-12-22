import fs from 'node:fs';
import path from 'node:path';

import { readJson, writeJson } from './config.js';
import { classifyServeMapping, findServeMappingForPort } from './tailscale.js';

const STATUS_TIMEOUT_MS = 10_000;
const REMOVE_TIMEOUT_MS = 15_000;

/** What removing a port that has no mapping prints. */
const ALREADY_GONE = /handler does not exist|no .* handler|not configured|no such/i;

const surfaceOf = (mode) => (mode === 'public' ? 'funnel' : 'serve');

export const STATUS_QUERY_FAILED = {
  state: 'error',
  errorCode: 'status_query_failed',
  errorMessage: 'Could not read the current Tailscale serve status, so nothing was changed. Try again.',
};

/**
 * The `tailscale serve` and `tailscale funnel` mappings on this machine, and
 * the record on disk of the one PiChamber made. Tailscale keeps a mapping
 * when PiChamber crashes, so the record is how the next start finds it again.
 * One that PiChamber did not make is never removed or replaced.
 */
export const createTailscaleMappings = ({ run, dataDir, logWarn }) => {
  const recordFile = path.join(dataDir, 'tailscale-mapping.json');
  let hasRecord = false;

  const readRecord = async () => {
    const { httpsPort, mode, localPort } = await readJson(recordFile) ?? {};
    const isUsable = Number.isInteger(httpsPort) && typeof mode === 'string' && Number.isInteger(localPort);
    hasRecord = isUsable;
    return isUsable ? { httpsPort, mode, localPort } : null;
  };

  /** Whose mapping is on that HTTPS port: `ours`, `foreign`, `absent`, or `unknown` when Tailscale does not say. */
  const findOwner = async ({ mode, httpsPort, localPort }, timeoutMs = STATUS_TIMEOUT_MS) => {
    const { ok, stdout } = await run([surfaceOf(mode), 'status', '--json'], { timeoutMs });
    if (!ok) return 'unknown';
    try {
      return classifyServeMapping(findServeMappingForPort(JSON.parse(stdout), httpsPort), localPort);
    } catch {
      return 'unknown';
    }
  };

  const remove = async ({ mode, httpsPort }, timeoutMs = REMOVE_TIMEOUT_MS) => {
    const { ok, output, reason, code } = await run([surfaceOf(mode), `--https=${httpsPort}`, 'off'], { timeoutMs });
    if (ok || ALREADY_GONE.test(output)) return true;
    logWarn(`[tailscale] Failed to remove ${mode} mapping on https port ${httpsPort} (${reason === 'exit' ? `exit ${code}` : reason}).`);
    return false;
  };

  return {
    readRecord,
    findOwner,
    hasRecord: () => hasRecord,

    async record({ httpsPort, mode, localPort }) {
      await writeJson(recordFile, { httpsPort, mode, localPort });
      hasRecord = true;
    },

    /** Maps the port. This waits for as long as a person takes to approve it. */
    apply({ mode, httpsPort, localPort }, options) {
      return run([surfaceOf(mode), '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`], options);
    },

    /**
     * Removes the recorded mapping if it is still ours, then the record.
     * Returns null, or what to report. The record then stays, because the
     * mapping may still be live and a later try has to find it.
     */
    async removeRecorded({ signal, statusTimeoutMs, removeTimeoutMs } = {}) {
      const record = await readRecord();
      if (!record) return null;
      const owner = await findOwner(record, statusTimeoutMs);
      // A newer change may have just taken this mapping over.
      signal?.throwIfAborted();
      if (owner === 'unknown') return STATUS_QUERY_FAILED;
      if (owner === 'ours' && !await remove(record, removeTimeoutMs)) {
        const surface = record.mode === 'public' ? 'Funnel' : 'serve';
        return {
          state: 'error',
          errorCode: 'remove_failed',
          // Never suggest `tailscale serve reset`: it removes the mappings of others too.
          errorMessage: `Could not remove PiChamber's Tailscale ${surface} mapping on HTTPS port ${record.httpsPort}, so it may still be reachable. Try again.`,
        };
      }
      await fs.promises.rm(recordFile, { force: true });
      hasRecord = false;
      return null;
    },

    /** Removes what an `apply` that was cut short may still have made, unless the record says it is in use. */
    async removeUnrecorded(target) {
      const record = await readRecord();
      const isInUse = record && ['httpsPort', 'mode', 'localPort'].every((key) => record[key] === target[key]);
      if (!isInUse && await findOwner(target) === 'ours') await remove(target);
    },
  };
};
