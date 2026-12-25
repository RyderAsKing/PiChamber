import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent';

import { cleanUpPi, createPi, deferred } from './pi-test-kit.js';
import { getSessionLivenessRegistry } from './session-liveness.js';

// Permissions cannot make a removal fail for root, so one path can refuse.
const disk = vi.hoisted(() => ({ cannotRemove: undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    rm: async (path, ...rest) => {
      if (String(path) === disk.cannotRemove) throw Object.assign(new Error('remove failed'), { code: 'EACCES' });
      return actual.rm(path, ...rest);
    },
  };
});

afterEach(async () => {
  vi.useRealTimers();
  disk.cannotRemove = undefined;
  await cleanUpPi();
});

const PACKAGE_PROMPT = { name: 'pkg', description: 'Pkg', content: 'Body', filePath: '/pkg/prompts/pkg.md', sourceInfo: { origin: 'package', scope: 'user' } };

/** Pi's loader: a package prompt, and what is on disk now. */
const createLoader = (agentDir, cwd) => ({
  getSkills: () => ({ skills: [] }),
  getAgentsFiles: () => ({ agentsFiles: [] }),
  getPrompts: () => ({
    prompts: [PACKAGE_PROMPT, ...[[agentDir, 'user'], [join(cwd, '.pi'), 'project']].flatMap(([root, scope]) => {
      const folder = join(root, 'prompts');
      if (!existsSync(folder)) return [];
      return readdirSync(folder).filter((file) => file.endsWith('.md')).map((file) => {
        const [, frontmatter, content] = readFileSync(join(folder, file), 'utf8').match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
        const description = JSON.parse(frontmatter.match(/^description: (.*)$/m)[1]);
        return { name: file.slice(0, -3), description, content, filePath: join(folder, file), sourceInfo: { origin: 'top-level', scope } };
      });
    })],
  }),
});

const start = async (options) => {
  const pi = await createPi({
    prepare: (session, runtime) => {
      session.reloads = 0;
      session.reload = async () => {
        session.reloads += 1;
        if (session.reloadError) throw session.reloadError;
      };
      runtime.services = { resourceLoader: createLoader(pi.agentDir, runtime.cwd) };
    },
  });
  const daemon = await pi.start(options);
  const request = (command, payload) => daemon.request(`resources.${command}`, { directory: pi.project, ...payload });
  return {
    pi,
    daemon,
    list: (directory = pi.project) => request('list', { directory }),
    create: (name, payload) => request('prompts.create', { name, description: name, content: `Body of ${name}`, location: 'global', ...payload }),
    update: (resourceId, payload) => request('prompts.update', { resourceId, ...payload }),
    remove: (resourceId, payload) => request('prompts.delete', { resourceId, ...payload }),
    editAgents: async (content) => {
      const { agents } = await request('list');
      return request('update', { resourceId: agents.find((agent) => agent.location === 'global').id, content });
    },
    trusted: async (name, trusted = true) => {
      const folder = await pi.folder(name);
      await mkdir(join(folder, '.pi', 'prompts'), { recursive: true });
      new ProjectTrustStore(pi.agentDir).set(folder, trusted);
      return folder;
    },
    readPrompt: (name) => readFile(join(pi.agentDir, 'prompts', `${name}.md`), 'utf8'),
  };
};
const names = ({ prompts }) => prompts.map((prompt) => prompt.name).filter((name) => name !== 'pkg').sort();
const promptIn = ({ prompts }, name) => prompts.find((prompt) => prompt.name === name);

describe('prompt templates', () => {
  it.each(['global', 'project'])('are created, edited, renamed and deleted as %s files', async (location) => {
    const { pi, create, list, update, remove, trusted } = await start();
    const directory = await trusted('trusted');
    const folder = join(location === 'global' ? pi.agentDir : join(directory, '.pi'), 'prompts');
    expect(names(await create('review', { location, directory }))).toEqual(['review']);
    const review = promptIn(await list(directory), 'review');
    expect(review).toMatchObject({ location, editable: true, description: 'review' });
    expect(review).not.toHaveProperty('filePath');

    // Settings the editor does not show stay in the file.
    const file = join(folder, 'review.md');
    await writeFile(file, (await readFile(file, 'utf8')).replace('---\n', '---\nargument-hint: "[file]"\n'));
    expect(promptIn(await update(review.id, { directory, description: 'New', content: 'Do $@' }), 'review').description).toBe('New');
    const edited = await readFile(file, 'utf8');
    for (const kept of ['argument-hint: "[file]"', 'New', 'Do $@']) expect(edited).toContain(kept);

    const renamed = await update(review.id, { directory, name: 'review2' });
    expect(names(renamed)).toEqual(['review2']);
    expect(await readFile(join(folder, 'review2.md'), 'utf8')).toContain('Do $@');
    expect(names(await remove(promptIn(renamed, 'review2').id, { directory }))).toEqual([]);
    expect(readdirSync(folder)).toEqual([]);
  });

  it('never replace another prompt, also when two devices create one together', async () => {
    const { create, list, update, readPrompt } = await start();
    const created = await Promise.allSettled([create('shared', { content: 'One' }), create('shared', { content: 'Two' })]);
    expect(created.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const before = await readPrompt('shared');
    expect(before).toContain(created[0].status === 'fulfilled' ? 'One' : 'Two');
    await create('other');
    await expect(update(promptIn(await list(), 'other').id, { name: 'shared' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(names(await list())).toEqual(['other', 'shared']);
    expect(await readPrompt('shared')).toBe(before);
  });

  it('are not written for an untrusted project, through another project, or in a package', async () => {
    const { create, list, update, remove, trusted } = await start();
    const [mine, other, untrusted] = [await trusted('mine'), await trusted('other'), await trusted('untrusted', false)];
    await expect(create('local', { location: 'project', directory: untrusted })).rejects.toMatchObject({ code: 'PROJECT_UNTRUSTED' });
    const { id } = promptIn(await create('private', { location: 'project', directory: mine }), 'private');
    await expect(update(id, { directory: other, content: 'Changed' })).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    const packaged = promptIn(await list(), 'pkg');
    expect(packaged.editable).not.toBe(true);
    await expect(update(packaged.id, { content: 'x' })).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    await expect(remove(packaged.id)).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });

  it('keep their old name when the old file cannot be removed', async () => {
    const { pi, create, list, update, readPrompt } = await start();
    const { id } = promptIn(await create('old'), 'old');
    disk.cannotRemove = join(pi.agentDir, 'prompts', 'old.md');
    await expect(update(id, { name: 'renamed' })).rejects.toThrow();
    expect(names(await list())).toEqual(['old']);
    expect(await readPrompt('old')).toContain('Body of old');
  });

  // The open session still holds what it loaded, so an answer takes files from
  // a fresh loader and everything else from the session. Fresh services must
  // not pile up: a provider refresh would reach every one of them.
  it('are answered fresh, without keeping the services that read them', async () => {
    const refreshed = [];
    const services = [];
    const modelRuntime = (name) => ({
      getProviders: () => [{ id: 'test' }],
      getProvider: () => ({ name: 'Test provider' }),
      getModels: () => [{ provider: 'test', id: 'model', name: 'Test model' }],
      getProviderAuthStatus: () => ({ configured: true }),
      refresh: async () => {
        refreshed.push(name);
        return { errors: new Map() };
      },
    });
    const { pi, daemon, create, list } = await start({
      createServices: async ({ cwd, agentDir }) => {
        services.push(cwd);
        return { cwd, agentDir, modelRuntime: modelRuntime('transient'), settingsManager: {}, resourceLoader: createLoader(pi.agentDir, cwd), diagnostics: [] };
      },
    });
    await list();
    const [runtime] = pi.runtimes;
    runtime.session.modelRuntime = modelRuntime('open session');
    runtime.services.resourceLoader = { ...createLoader(pi.agentDir, pi.project), getPrompts: () => ({ prompts: [PACKAGE_PROMPT] }) };
    await create('alpha');
    const answer = await create('beta');
    expect(answer.prompts.map((prompt) => [prompt.name, prompt.editable === true]).sort()).toEqual([['alpha', true], ['beta', true], ['pkg', false]]);
    expect(services).toHaveLength(2);
    expect((await daemon.request('providers.refresh', { directory: pi.project })).providers).toMatchObject([{ id: 'test' }]);
    expect(new Set(refreshed)).toEqual(new Set(['open session']));
  });
});

describe('the open session after a change', () => {
  const trackWork = (session) => {
    const work = { active: true };
    work.release = getSessionLivenessRegistry().register({ name: 'background-work', sessionId: session.sessionId, isActive: () => work.active });
    return work;
  };

  /** Each keeps the session busy, and answers with how to end that. */
  const BUSY = {
    'its turn runs': async ({ session }) => {
      session.isStreaming = true;
      return () => {
        session.isStreaming = false;
        session.emit('agent_settled');
      };
    },
    'an extension works in the background': async ({ session }) => {
      const work = trackWork(session);
      return () => {
        work.release();
        session.emit('agent_settled');
      };
    },
    'a command runs': async ({ daemon, project, session }) => {
      const command = deferred();
      session.turn = () => command.promise;
      await daemon.request('sessions.prompt', { sessionId: session.sessionId, text: '/hold', directory: project });
      return command.resolve;
    },
  };
  const NEW_AGENTS = '# Updated\n';

  // Pi reloads prompts in place; other resources need a new runtime.
  it.each(Object.keys(BUSY))('waits while %s', async (busy) => {
    for (const change of ['prompt', 'agents']) {
      const { pi, daemon, list, create, editAgents, readPrompt } = await start();
      await list();
      const [runtime] = pi.runtimes;
      const finish = await BUSY[busy]({ daemon, project: pi.project, session: runtime.session });
      const answer = change === 'prompt' ? await create('new') : await editAgents(NEW_AGENTS);
      expect(answer.deferred).toBe(true);
      if (change === 'prompt') {
        expect(names(answer)).toEqual(['new']);
        expect(await readPrompt('new')).toContain('Body of new');
      } else {
        expect(answer.agents.find((agent) => agent.location === 'global').content).toBe(NEW_AGENTS);
        expect(await readFile(join(pi.agentDir, 'AGENTS.md'), 'utf8')).toBe(NEW_AGENTS);
      }
      const state = () => ({ reloads: runtime.session.reloads, runtimes: pi.runtimes.length, disposed: runtime.disposed });
      expect(state()).toEqual({ reloads: 0, runtimes: 1, disposed: 0 });
      finish();
      await expect.poll(state).toEqual(change === 'prompt' ? { reloads: 1, runtimes: 1, disposed: 0 } : { reloads: 0, runtimes: 2, disposed: 1 });
    }
  });

  it.each([['', undefined], [', and keeps the change when that fails', new Error('reload failed')]])('reloads at once when idle%s', async (_name, reloadError) => {
    const { pi, list, create, readPrompt } = await start();
    await list();
    pi.session.reloadError = reloadError;
    expect(names(await create('new'))).toEqual(['new']);
    expect(await readPrompt('new')).toContain('Body of new');
    expect(pi.session.reloads).toBe(1);
    expect(pi.runtimes).toHaveLength(1);
    expect(pi.runtimes[0].disposed).toBe(0);
  });

  it('reloads again for a change that lands while it reloads', async () => {
    const { pi, list, create } = await start();
    await list();
    const { session } = pi;
    session.isStreaming = true;
    await create('first');
    const [reading, finish] = [deferred(), deferred()];
    const { reload } = session;
    session.reload = async () => {
      await reload();
      reading.resolve();
      await finish.promise;
    };
    session.isStreaming = false;
    session.emit('agent_settled');
    await reading.promise;
    const second = create('second');
    await expect.poll(() => readFile(join(pi.agentDir, 'prompts', 'second.md'), 'utf8').catch(() => '')).toContain('Body of second');
    finish.resolve();
    await second;
    await expect.poll(() => session.reloads).toBe(2);
  });

  it('is let go with its folder while its reload still waits', async () => {
    const { pi, daemon, list, create } = await start();
    await list();
    const work = trackWork(pi.session);
    expect((await create('new')).deferred).toBe(true);
    expect((await daemon.request('sessions.release', { directories: [pi.project] })).pending).toEqual([]);
    expect(pi.runtimes[0].disposed).toBe(1);
    work.release();
  });

  it('is let go when idle, once the work its reload waited for ends', async () => {
    const IDLE = 10_000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { pi, list, create } = await start({ idleTimeoutMs: IDLE });
    await list();
    const work = trackWork(pi.session);
    await create('new');
    pi.session.emit('agent_settled');
    await vi.advanceTimersByTimeAsync(IDLE * 3);
    expect(pi.runtimes[0].disposed).toBe(0);
    work.active = false;
    await vi.advanceTimersByTimeAsync(IDLE * 2);
    await vi.waitFor(() => expect(pi.runtimes[0].disposed).toBe(1));
    work.release();
  });
});
