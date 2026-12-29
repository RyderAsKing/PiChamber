import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createUpdateJobStore } from './job-store.js';

const temporaryDirectories = [];

const createStore = async (options = {}) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pichamber-update-job-'));
  temporaryDirectories.push(directory);
  return {
    file: path.join(directory, 'run', 'update-job.json'),
    store: createUpdateJobStore({ file: path.join(directory, 'run', 'update-job.json'), ...options }),
  };
};

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('update job store', () => {
  it('persists update state without secrets and reads it after recreation', async () => {
    const id = '10000000-0000-4000-8000-000000000001';
    const { file, store } = await createStore({ createId: () => id, now: () => 100 });

    await store.claim({ previousVersion: '1.0.0', targetVersion: '2.0.0-rc.2', packageManager: 'npm', channel: 'rc' });
    await store.update(id, { state: 'installing' });

    await expect(createUpdateJobStore({ file, now: () => 100 }).read(id)).resolves.toMatchObject({
      id,
      state: 'installing',
      previousVersion: '1.0.0',
      targetVersion: '2.0.0-rc.2',
      packageManager: 'npm',
      channel: 'rc',
    });
    expect(await readFile(file, 'utf8')).not.toContain('password');
  });

  it('starts a job over a file that is broken, which reading it reports', async () => {
    const { file, store } = await createStore();
    await mkdir(path.dirname(file));
    await writeFile(file, '{"id":');
    await expect(store.read('10000000-0000-4000-8000-000000000001')).rejects.toMatchObject({ code: 'UPDATE_JOB_INVALID' });
    expect((await store.claim()).created).toBe(true);
  });

  it('returns an active job instead of starting a concurrent update', async () => {
    const { store } = await createStore({
      createId: () => '10000000-0000-4000-8000-000000000001',
      now: () => 100,
    });

    const first = await store.claim();
    const second = await store.claim();

    expect(first.created).toBe(true);
    expect(second).toEqual({ job: first.job, created: false });
  });

  it('replaces a stale active job', async () => {
    let timestamp = 100;
    let sequence = 0;
    const ids = [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
    ];
    const { store } = await createStore({
      createId: () => ids[sequence++],
      now: () => timestamp,
    });

    const first = await store.claim();
    timestamp += 30_001;
    const second = await store.claim();

    expect(second.created).toBe(true);
    expect(second.job.id).not.toBe(first.job.id);
  });

  it('marks an active job failed when its worker has exited', async () => {
    const id = '10000000-0000-4000-8000-000000000001';
    const { store } = await createStore({
      createId: () => id,
      now: () => 100,
      processLike: { kill: () => { const error = new Error('missing'); error.code = 'ESRCH'; throw error; } },
    });
    const first = await store.claim();
    await store.update(first.job.id, { state: 'installing', workerPid: 12345 });

    await expect(store.read(id)).resolves.toMatchObject({
      id,
      state: 'failed',
      error: expect.stringContaining('worker exited'),
    });
  });

  it('records the worker\'s start and fails the job once its pid belongs to another process', async () => {
    const id = '10000000-0000-4000-8000-000000000001';
    let start = { id: '100@boot-a', startedAtMs: null };
    const { file, store } = await createStore({
      createId: () => id,
      now: () => 100,
      processLike: { kill: () => true },
      readStart: async () => start,
    });
    await store.claim();
    await store.update(id, { state: 'installing', workerPid: 36 });
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ workerPid: 36, workerStart: '100@boot-a' });
    await expect(store.read(id)).resolves.toMatchObject({ state: 'installing' });

    // After a container restart, pid 36 is another process.
    start = { id: '200@boot-a', startedAtMs: null };
    await expect(store.read(id)).resolves.toMatchObject({ state: 'failed', error: expect.stringContaining('worker exited') });
  });

  it('fails a legacy job without workerStart when its pid belongs to a process started after updatedAt', async () => {
    const id = '10000000-0000-4000-8000-000000000001';
    const recordedAt = Date.UTC(2026, 11, 22, 12, 0, 0);
    let startedAtMs = recordedAt - 1_000;
    const { file, store } = await createStore({
      createId: () => '10000000-0000-4000-8000-000000000002',
      now: () => recordedAt + 120_000,
      processLike: { kill: () => true },
      readStart: async () => ({ id: `win32-${startedAtMs}`, startedAtMs }),
    });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({
      id,
      state: 'installing',
      workerPid: 36,
      startedAt: recordedAt - 5_000,
      updatedAt: recordedAt,
    }));

    // Same worker (started before updatedAt) and within wall-clock slack stay active.
    await expect(store.read(id)).resolves.toMatchObject({ id, state: 'installing' });
    startedAtMs = recordedAt + 2_000;
    await expect(store.read(id)).resolves.toMatchObject({ id, state: 'installing' });

    // A later process reusing pid 36 after updatedAt + tolerance fails the legacy job.
    startedAtMs = recordedAt + 60_000;
    await expect(store.read(id)).resolves.toMatchObject({
      id,
      state: 'failed',
      error: expect.stringContaining('worker exited'),
    });

    const retried = await store.claim();
    expect(retried.created).toBe(true);
    expect(retried.job.id).toBe('10000000-0000-4000-8000-000000000002');
  });

  it('fails a queued job when its worker does not start within the grace period', async () => {
    let timestamp = 100;
    const id = '10000000-0000-4000-8000-000000000001';
    const { store } = await createStore({
      createId: () => id,
      now: () => timestamp,
    });
    await store.claim();
    timestamp += 30_001;

    await expect(store.read(id)).resolves.toMatchObject({
      id,
      state: 'failed',
      error: expect.stringContaining('did not start'),
    });
  });

  it('allows retry immediately when a claimed worker has exited', async () => {
    let sequence = 0;
    const ids = [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
    ];
    const { store } = await createStore({
      createId: () => ids[sequence++],
      now: () => 100,
      processLike: { kill: () => { const error = new Error('missing'); error.code = 'ESRCH'; throw error; } },
    });
    const first = await store.claim();
    await store.update(first.job.id, { state: 'installing', workerPid: 12345 });

    const retried = await store.claim();

    expect(retried.created).toBe(true);
    expect(retried.job.id).toBe(ids[1]);
  });

  it('does not let a delayed worker reactivate a failed job', async () => {
    const id = '10000000-0000-4000-8000-000000000001';
    const { store } = await createStore({ createId: () => id, now: () => 100 });
    await store.claim();
    await store.update(id, { state: 'failed', error: 'Worker startup timed out' });

    await expect(store.update(id, { state: 'installing', workerPid: 12345 })).rejects.toMatchObject({
      code: 'UPDATE_JOB_NOT_ACTIVE',
    });
  });

  it('protects job identity and start time from status patches', async () => {
    const id = '10000000-0000-4000-8000-000000000001';
    const { store } = await createStore({ createId: () => id, now: () => 100 });
    await store.claim();

    const updated = await store.update(id, {
      state: 'installing',
      id: '10000000-0000-4000-8000-000000000002',
      startedAt: 999,
      unexpected: 'value',
    });

    expect(updated).toMatchObject({ id, startedAt: 100, state: 'installing' });
    expect(updated).not.toHaveProperty('unexpected');
  });

  it('does not let an old worker overwrite a newer job', async () => {
    let timestamp = 100;
    let sequence = 0;
    const ids = [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
    ];
    const { store } = await createStore({
      createId: () => ids[sequence++],
      now: () => timestamp,
    });

    const first = await store.claim();
    timestamp += 30_001;
    await store.claim();

    await expect(store.update(first.job.id, { state: 'complete' })).rejects.toMatchObject({
      code: 'UPDATE_JOB_NOT_FOUND',
    });
  });
});
