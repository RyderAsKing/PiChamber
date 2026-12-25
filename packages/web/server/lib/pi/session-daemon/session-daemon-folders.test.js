import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { assistantEntry, cleanUpPi, createPi, deferred, entry, userEntry } from './pi-test-kit.js';

afterEach(cleanUpPi);

const exists = (path) => stat(path).then(() => true, () => false);

describe('a folder\'s session list', () => {
  /** A daemon running `resident`, next to `disk-only`, which only has a file. */
  const start = async () => {
    const pi = await createPi();
    await pi.addSession('disk-only', { name: 'disk-only' });
    await pi.addSession('resident', { name: 'resident' });
    const daemon = await pi.start();
    await daemon.request('sessions.open', { sessionId: 'resident', directory: pi.project });
    const list = async () => {
      const { sessions } = await daemon.request('sessions.list', { directory: pi.project });
      return Object.fromEntries(sessions.map((row) => [row.session.id, row]));
    };
    return { pi, daemon, list, events: await daemon.watch() };
  };

  it('says what each running session does, and nothing about the ones it only read', async () => {
    const { pi, list, events } = await start();
    const { session } = pi;
    const sampled = { sequence: expect.any(Number), serverNow: expect.any(Number) };
    expect((await list()).resident.live).toEqual({ lifecycle: 'idle', ...sampled });

    session.isStreaming = true;
    session.emit('agent_start');
    const busy = await events.next('session.lifecycle', (payload) => payload.state === 'busy');
    const { live } = (await list()).resident;
    expect(live).toEqual({ lifecycle: 'busy', runStartedAt: busy.payload.runStartedAt, ...sampled });
    // Older than the event, it would undo it.
    expect(live.sequence).toBeGreaterThanOrEqual(busy.sequence);

    session.emit('auto_retry_start', { attempt: 2, delayMs: 1_000, errorMessage: 'rate limited' });
    await events.next('session.lifecycle', (payload) => payload.state === 'retry');
    const rows = await list();
    const retry = { attempt: 2, next: expect.any(Number), message: 'rate limited' };
    expect(rows.resident.live).toEqual({ lifecycle: 'retry', retry, runStartedAt: expect.any(Number), ...sampled });
    expect(rows['disk-only'].live).toBeUndefined();
  });

  it('names a running session as Pi does now, not as its file did, also once the name is cleared', async () => {
    const { pi, list, events } = await start();
    let name = 'Not yet flushed';
    pi.session.sessionManager.getSessionName = () => name;
    const titles = async () => Object.values(await list()).map((row) => row.session.title);
    expect(await titles()).toEqual(expect.arrayContaining(['Not yet flushed', 'disk-only']));
    name = undefined;
    pi.session.emit('session_info_changed', { name });
    await expect(events.next('session.updated')).resolves.toMatchObject({ payload: { sessionId: 'resident', title: '' } });
    expect(await titles()).toEqual(expect.arrayContaining([undefined, 'disk-only']));
  });

  it('still lists and deletes the sessions of a folder that was removed', async () => {
    const pi = await createPi();
    const removed = join(pi.root, 'removed-worktree');
    // Pi keeps its sessions in the agent folder; the daemon never saw this one.
    const record = await pi.addSession('orphan');
    record.cwd = removed;
    await pi.save(record);
    const daemon = await pi.start();
    const listed = await daemon.request('sessions.list', { directory: removed });
    expect(listed.sessions.map((row) => row.session.id)).toEqual(['orphan']);
    await daemon.request('sessions.delete', { sessionId: 'orphan', directory: removed });
    expect(await exists(record.path)).toBe(false);
    // Neither made it a project again.
    expect(JSON.stringify(await daemon.request('projects.list'))).not.toContain('removed-worktree');

    const file = join(pi.root, 'file.txt');
    await writeFile(file, '');
    // A Windows client's home is not an absolute path on another server.
    const invalid = [file, 'relative/folder', ...(process.platform === 'win32' ? [] : ['C:/Users/Someone'])];
    for (const directory of invalid) {
      await expect(daemon.request('sessions.list', { directory })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  // Reading a folder's catalogs starts a runtime, and with it an empty Pi
  // session that nobody asked for.
  it('shows a session only when someone created it or it holds a conversation', async () => {
    const pi = await createPi();
    const daemon = await pi.start();
    const ids = async () => (await daemon.request('sessions.list', { directory: pi.project })).sessions.map((row) => row.session.id).sort();
    await daemon.request('extensions.list', { directory: pi.project });
    const { session: catalog } = pi;
    expect(pi.runtimes).toHaveLength(1);
    expect(await ids()).toEqual([]);
    const created = await daemon.create({ cwd: pi.project });
    expect(await ids()).toEqual([created]);
    // What an extension says in session_start is not a conversation.
    catalog.messages = [true, false].map((display) => ({ role: 'custom', customType: 'greeting', content: 'hi', display, timestamp: 1 }));
    expect(await ids()).toEqual([created]);
    catalog.messages.push({ role: 'user', content: 'hello', timestamp: 2 });
    expect(await ids()).toEqual([catalog.sessionId, created].sort());
  });
});

// Whatever project the daemon used last, each folder gets its own (#199).
describe('a folder\'s commands, skills, and models', () => {
  /** Two projects, alpha and beta, whose resources carry their name. The daemon starts in beta. */
  const start = async ({ createRuntime, ...options } = {}) => {
    const refreshed = [];
    const pi = await createPi({
      prepare: (session, runtime) => {
        const tag = basename(runtime.cwd);
        Object.assign(session.modelRuntime, {
          getModels: () => [{ provider: 'test', id: `${tag}-model` }],
          refresh: async () => {
            refreshed.push(tag);
            return {};
          },
        });
        session.extensionRunner = {
          getExtensionPaths: () => [],
          getRegisteredCommands: () => [{ invocationName: `${tag}-command`, scope: 'project' }],
        };
        const skill = { name: `${tag}-skill`, filePath: join(runtime.cwd, 'SKILL.md'), sourceInfo: { scope: 'project' } };
        runtime.services = {
          resourceLoader: {
            getSkills: () => ({ skills: [skill] }),
            getPrompts: () => ({ prompts: [] }),
            getAgentsFiles: () => ({ agentsFiles: [] }),
          },
        };
      },
    });
    const [alpha, beta] = [await pi.folder('alpha'), await pi.folder('beta')];
    const daemon = await pi.start({ cwd: beta, ...(createRuntime ? { createRuntime: createRuntime(pi) } : {}), ...options });
    const names = {
      'extensions.list': (result) => result.commands.map((command) => command.name),
      'resources.list': (result) => result.skills.map((skill) => skill.name),
      'providers.list': (result) => result.providers.flatMap((provider) => provider.models.map((model) => model.id)),
    };
    names['providers.refresh'] = names['providers.list'];
    return {
      pi, alpha, beta, daemon, refreshed,
      read: async (command, directory) => names[command](await daemon.request(command, directory ? { directory } : {})),
      started: () => pi.runtimes.map((runtime) => basename(runtime.cwd)),
    };
  };
  const CATALOGS = [['extensions.list', 'command'], ['resources.list', 'skill'], ['providers.list', 'model']];

  it.each([true, false])('come from that folder, on one runtime each (another folder read first: %s)', async (betaFirst) => {
    const { pi, alpha, beta, read, started, refreshed } = await start();
    if (betaFirst) await read('extensions.list', beta);
    for (const [command, kind] of CATALOGS) {
      expect(await read(command, alpha)).toEqual([`alpha-${kind}`]);
      expect(await read(command, beta)).toEqual([`beta-${kind}`]);
      // Reading alpha did not make it the daemon's own folder.
      expect(await read(command)).toEqual([`beta-${kind}`]);
    }
    expect(await read('providers.refresh', alpha)).toEqual(['alpha-model']);
    expect(refreshed).toContain('alpha');
    expect(started().sort()).toEqual(['alpha', 'beta']);
    for (const runtime of pi.runtimes) expect(runtime.options.sessionFile).toBeUndefined();
  });

  it('start one runtime for simultaneous reads of a folder, and never wait on another folder\'s', async () => {
    const gates = { alpha: deferred(), beta: deferred() };
    const starting = [];
    const { alpha, beta, read, started } = await start({
      createRuntime: (pi) => async (options, hooks) => {
        const tag = basename(options.cwd);
        starting.push(tag);
        await gates[tag].promise;
        return pi.createRuntime(options, hooks);
      },
    });
    const fromAlpha = Promise.all([read('extensions.list', alpha), read('resources.list', alpha)]);
    const fromBeta = read('extensions.list', beta);
    await vi.waitFor(() => expect(starting.sort()).toEqual(['alpha', 'beta']));
    gates.beta.resolve();
    expect(await fromBeta).toEqual(['beta-command']);
    expect(started()).toEqual(['beta']);
    gates.alpha.resolve();
    expect(await fromAlpha).toEqual([['alpha-command'], ['alpha-skill']]);
    expect(started()).toEqual(['beta', 'alpha']);
  });

  it('answers simultaneous provider refreshes of two folders with their own models', async () => {
    const { alpha, beta, read } = await start();
    expect(await Promise.all([read('providers.refresh', alpha), read('providers.refresh', beta)])).toEqual([['alpha-model'], ['beta-model']]);
  });

  // Pi checks the sign-in of an extension's provider only after registering it.
  it('call a provider signed in from the first answer on', async () => {
    const pi = await createPi({
      prepare: ({ modelRuntime }) => {
        let isChecked = false;
        Object.assign(modelRuntime, {
          getProviderAuthStatus: () => ({ configured: isChecked }),
          refresh: async () => { isChecked = true; },
        });
      },
    });
    const daemon = await pi.start();
    expect(await daemon.request('providers.list')).toMatchObject({ providers: [{ id: 'test', authenticated: true }] });
  });

  it('come from the daemon\'s own folder when that one was deleted', async () => {
    const { alpha, read, started } = await start();
    await rm(alpha, { recursive: true });
    expect(await read('providers.list', alpha)).toEqual(['beta-model']);
    expect(started()).toEqual(['beta']);
  });

  it('do not keep the runtime of a folder that was only read', async () => {
    const { pi, alpha, beta, read, started } = await start({ idleTimeoutMs: 40 });
    await read('extensions.list', beta);
    await read('extensions.list', alpha);
    const [own, other] = pi.runtimes;
    await vi.waitFor(() => expect(other.disposed).toBe(1), { timeout: 4_000 });
    expect(own.disposed).toBe(0);
    expect(await read('extensions.list', alpha)).toEqual(['alpha-command']);
    expect(started()).toEqual(['beta', 'alpha', 'alpha']);
  });

  // Deleted in a terminal, or by the pi CLI, once nothing here held it.
  it('still come when the file of the session last used there is gone', async () => {
    const { pi, beta, daemon, read } = await start({ idleTimeoutMs: 40 });
    const record = await pi.addSession('used', { cwd: beta });
    await daemon.request('sessions.open', { sessionId: 'used', directory: beta });
    await vi.waitFor(() => expect(pi.runtimes[0].disposed).toBe(1), { timeout: 4_000 });
    await rm(record.path);
    expect(await read('extensions.list', beta)).toEqual(['beta-command']);
    expect(pi.runtimes[1].options.sessionFile).toBeUndefined();
  });
});

// The server shows a sandboxed project this way while its sandbox cannot run
// (#242), so reading must not run or trust anything in the folder.
describe('reading a session without starting Pi', () => {
  const line = (value) => `${JSON.stringify(value)}\n`;
  const start = async () => {
    const pi = await createPi();
    const trusted = [];
    const record = await pi.addSession('stored');
    const header = line({ type: 'session', version: 3, id: 'stored', cwd: pi.project, timestamp: '2026-01-01T00:00:00.000Z' });
    /** Write the transcript; without entries, the one most tests read. */
    const write = (rest = [
      userEntry('u1', 'first question'),
      { ...assistantEntry('a1', [{ type: 'text', text: 'first answer' }]), parentId: 'u1' },
      { type: 'session_info', id: 'i1', parentId: 'a1', timestamp: '2026-01-01T00:03:00.000Z', name: 'Read me' },
      { ...userEntry('u2', 'second question'), parentId: 'i1' },
    ].map(line).join('')) => writeFile(record.path, `${header}${rest}`);
    await write();
    const daemon = await pi.start({ createTrustStore: () => ({ get: () => null, set: (...args) => trusted.push(args) }) });
    const read = (payload) => daemon.request('sessions.readPersisted', { sessionId: 'stored', directory: pi.project, ...payload });
    return { pi, daemon, record, write, read, trusted };
  };
  const ids = (detail) => detail.messages.map((item) => item.message.id);

  it('answers from its file, a page at a time, claiming nothing live and changing nothing', async () => {
    const { pi, daemon, record, read, trusted } = await start();
    // A project extension is what makes Pi ask for trust.
    await mkdir(join(pi.project, '.pi', 'extensions'), { recursive: true });
    await writeFile(join(pi.project, '.pi', 'extensions', 'demo.ts'), 'export default () => {};\n');
    const before = await readFile(record.path, 'utf8');
    const detail = await read();
    expect(detail).toMatchObject({
      readOnly: true,
      session: { id: 'stored', directory: pi.project, title: 'Read me', messageCount: 3 },
      isStreaming: false,
      lifecycle: 'idle',
      lastSequence: -1,
    });
    expect(ids(detail)).toEqual(['u1', 'a1', 'u2']);
    expect(detail.messages[1].parts).toMatchObject([{ type: 'text', text: 'first answer' }]);
    for (const live of ['streamEpoch', 'inputState']) expect(detail).not.toHaveProperty(live);

    const latest = await read({ limit: 1 });
    expect([ids(latest), latest.hasMoreBefore]).toEqual([['u2'], true]);
    const older = await read({ before: latest.beforeCursor, limit: 5 });
    expect([ids(older), older.hasMoreBefore]).toEqual([['u1', 'a1'], false]);

    expect([pi.runtimes, trusted, await readFile(record.path, 'utf8')]).toEqual([[], [], before]);
    expect((await daemon.request('runtime.health')).residentSessions).toBe(0);
    await expect(read({ sessionId: 'missing' })).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });

  // Only "\n" ends an entry; Pi writes these other separators unescaped.
  it('reads text that holds raw line and paragraph separators (#309)', async () => {
    const { write, read } = await start();
    await write(line(entry('u1', { role: 'user', content: 'Best Regards,\u2028Team\u2029Signed\u0085Done' })));
    expect(ids(await read())).toEqual(['u1']);
  });

  it('calls a damaged file damaged, since a missing one means deleted, and can still delete it', async () => {
    const { pi, daemon, record, write, read } = await start();
    await write('not-json\n');
    const target = { sessionId: 'stored', directory: pi.project };
    await expect(read()).rejects.toMatchObject({ code: 'MALFORMED_SESSION_JSONL' });
    await expect(daemon.request('sessions.open', target)).rejects.toMatchObject({ code: 'MALFORMED_SESSION_JSONL' });
    await daemon.request('sessions.delete', target);
    expect(await exists(record.path)).toBe(false);
  });
});
