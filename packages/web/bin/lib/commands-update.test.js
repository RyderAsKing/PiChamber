import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

import { createUpdateCommand } from './commands-update.js';

async function withTempPiChamberDataDir(fn) {
  const previous = process.env.PICHAMBER_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-update-test-'));
  process.env.PICHAMBER_DATA_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (typeof previous === 'string') {
      process.env.PICHAMBER_DATA_DIR = previous;
    } else {
      delete process.env.PICHAMBER_DATA_DIR;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createTestUpdateCommand(overrides = {}) {
  const executeUpdate = overrides.executeUpdate || vi.fn(() => ({ success: true, exitCode: 0 }));
  const getCurrentVersion = overrides.getCurrentVersion || vi.fn()
    .mockReturnValueOnce('1.0.0')
    .mockReturnValue('9.9.9');
  const serveCommand = overrides.serveCommand || vi.fn();
  const restartUserStartupService = overrides.restartUserStartupService || vi.fn();
  const updateCommand = createUpdateCommand({
    packageManagerPath: '/fake/package-manager.js',
    serveCommand,
    isInsideSystemdService: overrides.isInsideSystemdService || (() => false),
    isUserStartupServiceActive: overrides.isUserStartupServiceActive || (() => false),
    restartUserStartupService,
    discoverInstances: overrides.discoverInstances,
    requestShutdown: overrides.requestShutdown,
    stopProcess: overrides.stopProcess,
    claimUpdateJob: overrides.claimUpdateJob || vi.fn(async () => ({
      created: true,
      job: { id: '10000000-0000-4000-8000-000000000001', state: 'queued' },
    })),
    readUpdateJob: overrides.readUpdateJob || vi.fn(async () => null),
    updateUpdateJob: overrides.updateUpdateJob || vi.fn(async () => {}),
    readServerUpdateChannel: overrides.readServerUpdateChannel || vi.fn(async () => 'stable'),
    importFromFilePath: vi.fn(async () => ({
      checkForUpdates: overrides.checkForUpdates || vi.fn(async () => ({ available: true, version: '9.9.9' })),
      getUpdateCapability: overrides.getUpdateCapability || (() => {
        const packageManager = (overrides.resolveTrustedUpdatePackageManager || (() => 'npm'))();
        return packageManager
          ? { supported: true, code: 'SUPPORTED', packageManager }
          : { supported: false, code: 'UNSUPPORTED_INSTALL', error: 'This PiChamber copy requires a manual update.' };
      }),
      executeUpdate,
      getCurrentVersion,
      getInstalledVersion: overrides.getInstalledVersion || getCurrentVersion,
      isInsidePiChamberSystemdService: overrides.isInsidePiChamberSystemdService || (() => false),
      launchUpdateCommand: overrides.launchUpdateCommand,
      normalizeServerUpdateChannel: (value) => value === 'rc' ? 'rc' : 'stable',
    })),
  });
  return { updateCommand, executeUpdate, serveCommand, restartUserStartupService };
}

describe('update command', () => {
  it('uses the package-manager helpers on the update-available path', async () => {
    await withTempPiChamberDataDir(async () => {
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn(() => true);
      const { updateCommand, executeUpdate } = createTestUpdateCommand();

      try {
        await updateCommand({ json: true });

        expect(executeUpdate).toHaveBeenCalledWith('npm', { silent: true, targetVersion: '9.9.9' });
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('uses the saved server channel unless the CLI supplies an override', async () => {
    await withTempPiChamberDataDir(async () => {
      const checkForUpdates = vi.fn(async ({ channel }) => ({ available: false, version: '1.0.0', channel }));
      const readServerUpdateChannel = vi.fn(async () => 'rc');
      const { updateCommand } = createTestUpdateCommand({ checkForUpdates, readServerUpdateChannel });

      await updateCommand({ quiet: true });
      await updateCommand({ quiet: true, channel: 'stable' });

      expect(checkForUpdates).toHaveBeenNthCalledWith(1, { channel: 'rc' });
      expect(checkForUpdates).toHaveBeenNthCalledWith(2, { channel: 'stable' });
      expect(readServerUpdateChannel).toHaveBeenCalledOnce();
    });
  });

  it('reports the version before and after a successful update', async () => {
    await withTempPiChamberDataDir(async () => {
      const output = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn((chunk) => {
        output.push(String(chunk));
        return true;
      });
      const { updateCommand } = createTestUpdateCommand();

      try {
        await updateCommand({ json: true });
        expect(JSON.parse(output.join(''))).toMatchObject({
          status: 'ok',
          previousVersion: '1.0.0',
          currentVersion: '9.9.9',
          latestVersion: '9.9.9',
          versionVerified: true,
          updated: true,
        });
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('persists terminal success before returning JSON output', async () => {
    await withTempPiChamberDataDir(async () => {
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn(() => true);
      const updateUpdateJob = vi.fn(async () => {});
      const { updateCommand } = createTestUpdateCommand({ updateUpdateJob });

      try {
        await updateCommand({ json: true });
        expect(updateUpdateJob).toHaveBeenLastCalledWith(
          '10000000-0000-4000-8000-000000000001',
          expect.objectContaining({ state: 'complete', currentVersion: '9.9.9' }),
        );
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('fails verification without restarting the startup service', async () => {
    await withTempPiChamberDataDir(async () => {
      const output = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn((chunk) => {
        output.push(String(chunk));
        return true;
      });
      const updateUpdateJob = vi.fn(async () => {});
      const { updateCommand, restartUserStartupService } = createTestUpdateCommand({
        getCurrentVersion: vi.fn().mockReturnValueOnce('1.0.0').mockReturnValue('1.0.0'),
        isUserStartupServiceActive: () => true,
        updateUpdateJob,
      });

      try {
        await updateCommand({ json: true });
        expect(JSON.parse(output.join(''))).toMatchObject({
          status: 'warning',
          previousVersion: '1.0.0',
          currentVersion: '1.0.0',
          versionVerified: false,
        });
        expect(restartUserStartupService).not.toHaveBeenCalled();
        expect(updateUpdateJob).toHaveBeenLastCalledWith(
          '10000000-0000-4000-8000-000000000001',
          expect.objectContaining({ state: 'failed', currentVersion: '1.0.0' }),
        );
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('reports partial instance restart failures without losing successful results', async () => {
    await withTempPiChamberDataDir(async (dir) => {
      const firstOptions = path.join(dir, 'first.json');
      const secondOptions = path.join(dir, 'second.json');
      fs.writeFileSync(firstOptions, JSON.stringify({ port: 3001, launchMode: 'daemon', apiOnly: true }));
      fs.writeFileSync(secondOptions, JSON.stringify({ port: 3002, launchMode: 'daemon' }));
      const output = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn((chunk) => {
        output.push(String(chunk));
        return true;
      });
      const { updateCommand, serveCommand } = createTestUpdateCommand({
        discoverInstances: async () => [
          { port: 3001, pid: 101, instanceFilePath: firstOptions, pidFilePath: path.join(dir, 'first.pid') },
          { port: 3002, pid: 102, instanceFilePath: secondOptions, pidFilePath: path.join(dir, 'second.pid') },
        ],
        requestShutdown: async () => true,
        stopProcess: async (pid) => pid === 101,
        serveCommand: vi.fn(async (options) => options.port),
      });

      try {
        const result = await updateCommand({ json: true });
        const payload = JSON.parse(output.join(''));
        expect(result).toMatchObject({ exitCode: 1 });
        expect(payload).toMatchObject({ status: 'warning', restartedCount: 1 });
        expect(payload.restartResults).toEqual([
          expect.objectContaining({ port: 3001, restartedPort: 3001, ok: true }),
          expect.objectContaining({ port: 3002, ok: false, reason: 'stop-failed' }),
        ]);
        expect(serveCommand).toHaveBeenCalledWith(expect.objectContaining({ port: 3001, apiOnly: true }));
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('relaunches with the stored password verifier and leaves a protected instance without one running', async () => {
    await withTempPiChamberDataDir(async (dir) => {
      const { createInstanceAuth } = await import('./cli-instance-auth.js');
      const verifier = createInstanceAuth({ uiPassword: 'update-test-pass' }).uiPasswordVerifier;
      const withVerifier = path.join(dir, 'with-verifier.json');
      const withoutVerifier = path.join(dir, 'without-verifier.json');
      fs.writeFileSync(withVerifier, JSON.stringify({ port: 3011, launchMode: 'daemon', hasUiPassword: true, uiPasswordVerifier: verifier }));
      fs.writeFileSync(withoutVerifier, JSON.stringify({ port: 3012, launchMode: 'daemon', hasUiPassword: true }));
      const output = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn((chunk) => {
        output.push(String(chunk));
        return true;
      });
      const stopped = [];
      const { updateCommand, serveCommand } = createTestUpdateCommand({
        discoverInstances: async () => [
          { port: 3011, pid: 111, instanceFilePath: withVerifier, pidFilePath: path.join(dir, 'a.pid') },
          { port: 3012, pid: 112, instanceFilePath: withoutVerifier, pidFilePath: path.join(dir, 'b.pid') },
        ],
        requestShutdown: async () => true,
        stopProcess: async (pid) => { stopped.push(pid); return true; },
        serveCommand: vi.fn(async (options) => options.port),
      });

      try {
        await updateCommand({ json: true });
        const payload = JSON.parse(output.join(''));
        expect(payload.restartResults).toEqual([
          expect.objectContaining({ port: 3011, ok: true }),
          expect.objectContaining({ port: 3012, ok: false, reason: 'ui-password-unavailable' }),
        ]);
        expect(stopped).toEqual([111]);
        expect(serveCommand).toHaveBeenCalledTimes(1);
        expect(serveCommand).toHaveBeenCalledWith(expect.objectContaining({ port: 3011, uiPasswordVerifier: verifier }));
        expect(serveCommand.mock.calls[0][0].uiPassword).toBeUndefined();
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('handles failed update execution safely without touching instances', async () => {
    await withTempPiChamberDataDir(async () => {
      const { updateCommand, executeUpdate, serveCommand, restartUserStartupService } = createTestUpdateCommand({
        executeUpdate: vi.fn(() => ({ success: false, exitCode: 1 })),
      });

      await expect(updateCommand({ quiet: true })).rejects.toThrow('Update failed with exit code 1');
      expect(executeUpdate).toHaveBeenCalledWith('npm', { silent: true, targetVersion: '9.9.9' });
      expect(serveCommand).not.toHaveBeenCalled();
      expect(restartUserStartupService).not.toHaveBeenCalled();
    });
  });

  it('delegates an update from the PiChamber systemd unit to a transient worker', async () => {
    await withTempPiChamberDataDir(async () => {
      const launchUpdateCommand = vi.fn(async () => ({
        success: true,
        jobId: '10000000-0000-4000-8000-000000000001',
      }));
      const { updateCommand, executeUpdate } = createTestUpdateCommand({
        isInsideSystemdService: () => true,
        launchUpdateCommand,
      });

      await updateCommand({ quiet: true });

      expect(launchUpdateCommand).toHaveBeenCalledWith(expect.objectContaining({
        previousVersion: '1.0.0',
        targetVersion: '9.9.9',
        packageManager: 'npm',
        isSystemd: true,
      }));
      expect(executeUpdate).not.toHaveBeenCalled();
    });
  });

  it('reports an existing systemd update job without claiming that it started another worker', async () => {
    await withTempPiChamberDataDir(async () => {
      const output = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn((chunk) => { output.push(String(chunk)); return true; });
      const { updateCommand, executeUpdate } = createTestUpdateCommand({
        isInsideSystemdService: () => true,
        launchUpdateCommand: vi.fn(async () => ({
          success: true,
          existing: true,
          jobId: '10000000-0000-4000-8000-000000000001',
          channel: 'rc',
          targetVersion: '9.9.9',
        })),
      });
      try {
        await updateCommand({ json: true, channel: 'rc' });
        expect(JSON.parse(output.join(''))).toMatchObject({ status: 'in-progress', channel: 'rc' });
        expect(executeUpdate).not.toHaveBeenCalled();
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('reports the existing job target and channel when update work is deduplicated', async () => {
    await withTempPiChamberDataDir(async () => {
      const output = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn((chunk) => { output.push(String(chunk)); return true; });
      const claimUpdateJob = vi.fn(async () => ({
        created: false,
        job: {
          id: '10000000-0000-4000-8000-000000000001',
          state: 'installing',
          previousVersion: '0.9.0',
          targetVersion: '10.0.0-rc.2',
          channel: 'rc',
        },
      }));
      const { updateCommand, executeUpdate } = createTestUpdateCommand({ claimUpdateJob });

      try {
        await updateCommand({ json: true, channel: 'stable' });
        expect(JSON.parse(output.join(''))).toMatchObject({
          status: 'in-progress',
          previousVersion: '0.9.0',
          latestVersion: '10.0.0-rc.2',
          channel: 'rc',
        });
        expect(executeUpdate).not.toHaveBeenCalled();
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('records worker progress and completion around installation', async () => {
    await withTempPiChamberDataDir(async () => {
      const updateUpdateJob = vi.fn(async () => {});
      const checkForUpdates = vi.fn(async () => ({ available: true, version: '10.0.0' }));
      const { updateCommand, executeUpdate } = createTestUpdateCommand({
        updateUpdateJob,
        checkForUpdates,
        readUpdateJob: vi.fn(async () => ({
          id: '10000000-0000-4000-8000-000000000001',
          state: 'queued',
          targetVersion: '9.9.9',
          channel: 'rc',
        })),
      });
      const jobId = '10000000-0000-4000-8000-000000000001';

      await updateCommand({ quiet: true, updateWorker: true, updateJobId: jobId });

      expect(checkForUpdates).not.toHaveBeenCalled();
      expect(executeUpdate).toHaveBeenCalledWith('npm', { silent: true, targetVersion: '9.9.9' });
      expect(updateUpdateJob).toHaveBeenCalledWith(jobId, expect.objectContaining({ state: 'installing', channel: 'rc' }));
      expect(updateUpdateJob).toHaveBeenCalledWith(jobId, expect.objectContaining({ state: 'verifying' }));
      expect(updateUpdateJob).toHaveBeenLastCalledWith(jobId, expect.objectContaining({ state: 'complete' }));
    });
  });

  it.each([false, true])('reports and persists deployment rejection in JSON mode (worker: %s)', async (updateWorker) => {
    await withTempPiChamberDataDir(async () => {
      const jobId = '10000000-0000-4000-8000-000000000001';
      const updateUpdateJob = vi.fn(async () => {});
      const output = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn((chunk) => { output.push(String(chunk)); return true; });
      const { updateCommand, executeUpdate } = createTestUpdateCommand({
        updateUpdateJob,
        readUpdateJob: vi.fn(async () => ({ id: jobId, state: 'queued', targetVersion: '9.9.9' })),
        getUpdateCapability: () => ({
          supported: false,
          code: 'DOCKER_DEPLOYMENT',
          error: 'Recreate the container from the newer image.',
        }),
      });

      try {
        const result = await updateCommand({ json: true, updateWorker, updateJobId: updateWorker ? jobId : undefined });
        expect(result.exitCode).toBe(1);
        expect(JSON.parse(output.join(''))).toMatchObject({
          status: 'error',
          updated: false,
          code: 'DOCKER_DEPLOYMENT',
          error: 'Recreate the container from the newer image.',
        });
        if (updateWorker) {
          expect(updateUpdateJob).toHaveBeenCalledExactlyOnceWith(jobId, {
            state: 'failed',
            error: 'Recreate the container from the newer image.',
          });
          expect(updateUpdateJob.mock.invocationCallOrder[0]).toBeLessThan(process.stdout.write.mock.invocationCallOrder[0]);
        } else {
          expect(updateUpdateJob).not.toHaveBeenCalled();
        }
        expect(executeUpdate).not.toHaveBeenCalled();
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });

  it('refuses to guess a package manager when the running copy is not a global install', async () => {
    await withTempPiChamberDataDir(async () => {
      const { updateCommand, executeUpdate } = createTestUpdateCommand({
        resolveTrustedUpdatePackageManager: vi.fn(() => null),
      });

      await expect(updateCommand({ quiet: true })).rejects.toThrow('This PiChamber copy requires a manual update.');
      expect(executeUpdate).not.toHaveBeenCalled();
    });
  });

  it('restarts a systemd user unit instead of spawning a new server', async () => {
    await withTempPiChamberDataDir(async () => {
      const originalWrite = process.stdout.write;
      process.stdout.write = vi.fn(() => true);
      const { updateCommand, serveCommand, restartUserStartupService } = createTestUpdateCommand({
        isUserStartupServiceActive: () => true,
      });

      try {
        await updateCommand({ json: true });
        expect(restartUserStartupService).toHaveBeenCalledTimes(1);
        expect(serveCommand).not.toHaveBeenCalled();
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });
});
