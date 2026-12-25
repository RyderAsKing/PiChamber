import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { parseProcessStat } from '../../server/process-identity.js';

/**
 * What identifies a process besides its pid, so a recorded pid that another
 * process has since got is never signaled. Linux: the start time (clock ticks
 * since boot); a zombie counts as gone. macOS: `ps` start time, in whole
 * seconds, so a pid reused within the same second is not told apart.
 * Elsewhere (Windows has no sandbox launcher) null, which signals nothing.
 */
export const readProcessIdentityFor = (platform) => async (pid) => {
  if (platform === 'linux') {
    const stat = parseProcessStat(await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null));
    return stat && stat.state !== 'Z' && stat.state !== 'X' ? `linux-start:${stat.ticks}` : null;
  }
  if (platform === 'darwin') {
    return new Promise((resolveIdentity) => {
      execFile('/bin/ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], { timeout: 2_000 }, (error, stdout) => {
        const line = error ? '' : stdout.trim();
        resolveIdentity(!line || line.startsWith('Z') ? null : `darwin-start:${line.replace(/^\S+\s+/, '').replace(/\s+/g, ' ')}`);
      });
    });
  }
  return null;
};

/**
 * The process this server spawned for a launcher daemon (the launcher itself),
 * its identity, and the server instance that owns it. It is the only pid that
 * stopping such a daemon signals: the daemon's own state file is written
 * inside the sandbox, which can put any pid there.
 */
export const createLauncherRecord = ({ file, profileKey, readProcessIdentity }) => {
  const isRunning = async ({ pid, identity }) => (await readProcessIdentity(pid)) === identity;

  const read = async () => {
    if (!file) return null;
    try {
      const record = JSON.parse(await readFile(file, 'utf8'));
      return Number.isInteger(record.pid) && record.pid > 1 && record.identity && record.profileKey === profileKey ? record : null;
    } catch {
      return null;
    }
  };

  const write = async (record) => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  };

  return {
    isRunning,
    read,
    /**
     * Record a launcher that was just spawned. One whose identity cannot be
     * read (already gone, or no way to check on this platform) gets no record,
     * and stopping signals nothing.
     */
    async create(pid, serverInstanceId) {
      if (!Number.isInteger(pid) || pid <= 1) return;
      const identity = await readProcessIdentity(pid);
      if (identity) await write({ pid, identity, profileKey, serverInstanceId, recordedAt: new Date().toISOString() });
    },
    async claim(serverInstanceId) {
      const record = await read();
      if (record && record.serverInstanceId !== serverInstanceId) await write({ ...record, serverInstanceId });
    },
    async remove({ pid, identity }) {
      const current = await read();
      if (current?.pid === pid && current.identity === identity) await rm(file, { force: true });
    },
  };
};
