import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const PI_MIN_RETRY_LIMIT = 0;
const PI_MAX_RETRY_LIMIT = 10;

const isValidRetryLimit = (value) => Number.isInteger(value) && value >= PI_MIN_RETRY_LIMIT && value <= PI_MAX_RETRY_LIMIT;

/**
 * Resolve the retry limit a new session should run with.
 *
 * Precedence: an explicit per-create payload value wins; otherwise the
 * PiChamber default-retry-limit sidecar setting applies. When neither is
 * configured the result is `undefined` and the caller must leave the runtime's
 * own retry settings untouched: Pi stays authoritative and its built-in
 * default (3) already matches the documented fallback. A malformed sidecar
 * fails loudly.
 */
export const resolveEffectiveRetryLimit = async ({ payloadRetryLimit, dataDir }) => {
  let limit = payloadRetryLimit;
  if (limit === undefined) {
    try {
      limit = JSON.parse(await readFile(join(dataDir, 'pi', 'settings.json'), 'utf8'))?.defaultRetryLimit ?? undefined;
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    }
  }
  if (limit !== undefined && !isValidRetryLimit(limit)) {
    throw new Error('The retry limit must be an integer between 0 and 10.');
  }
  return limit;
};
