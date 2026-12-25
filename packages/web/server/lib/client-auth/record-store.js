import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { writeFileAtomic } from '../fs/atomic-write.js';
import { withCrossProcessLock } from '../server/cross-process-lock.js';

const STORE_VERSION = 1;
export const MAX_LABEL_LENGTH = 80;

export const text = (value) => (typeof value === 'string' && value.trim()) || null;

export const timestamp = (value) => {
  const time = Date.parse(text(value) ?? '');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

export const now = () => new Date().toISOString();

export const randomHex = (bytes) => randomBytes(bytes).toString('hex');

export const randomSecret = () => randomBytes(32).toString('base64url');

export const hashSecret = (secret) => createHash('sha256').update(secret).digest('hex');

export const matchesHash = (hash, secret) => {
  const stored = Buffer.from(hash, 'hex');
  const given = Buffer.from(hashSecret(secret), 'hex');
  return stored.length === given.length && timingSafeEqual(stored, given);
};

/**
 * A list of credential records in one private JSON file, `{ version, [key]: [] }`.
 * The pairing CLI and other servers share the file, so every use of it, reads
 * included, holds its lock.
 *
 * `use(fn)` calls `fn(records, save)`; `save(records)` replaces the list. A
 * file that does not hold such a list is an error: read as empty, the next
 * save would forget every paired device.
 */
export const createRecordStore = ({ file, key, normalize }) => {
  const read = async () => {
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    let records;
    try {
      records = JSON.parse(raw)?.[key];
    } catch {
      // Not JSON: reported below. The parser's own message can quote the file.
    }
    if (!Array.isArray(records)) throw new Error(`${file} is damaged. Restore it, or delete it and pair your devices again.`);
    return records.filter((record) => record && typeof record === 'object').map(normalize);
  };
  const save = (records) => writeFileAtomic(file, JSON.stringify({ version: STORE_VERSION, [key]: records }, null, 2));

  return { use: (fn) => withCrossProcessLock(`${file}.lock`, async () => fn(await read(), save)) };
};
