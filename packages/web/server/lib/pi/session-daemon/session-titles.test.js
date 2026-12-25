import { afterEach, describe, expect, it } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';

import { deriveSessionTitle as clientTitleOf } from '../../../../../ui/src/lib/chat/deriveSessionTitle.ts';
import { cleanUpPi, createPi, deferred, userEntry } from './pi-test-kit.js';

const SMALL_MODEL = { providerId: 'anthropic', modelId: 'claude-haiku-4-5' };
const PROMPT = 'Fix the login redirect bug';
const TITLE = 'Fix the login redirect';
const failure = () => Object.assign(new Error('The small model returned no usable title'), { code: 'SMALL_MODEL_FAILED' });

afterEach(cleanUpPi);

/** A daemon with one new session, watched. `calls` is what the title model was asked. */
const start = async ({ titles = true, model = SMALL_MODEL, title, generate = async () => TITLE } = {}) => {
  const pi = await createPi({
    prepare: (session) => {
      session.messages = [{ role: 'user', content: PROMPT }];
      session.extensionRunner = { getRegisteredCommands: () => [{ invocationName: 'balance' }] };
    },
  });
  const calls = [];
  const daemon = await pi.start({
    readTitleSettings: async () => ({ autoGenerateTitles: titles, model }),
    titleGenerator: async (request) => {
      calls.push(request);
      return generate(request);
    },
  });
  const sessionId = await daemon.create({ cwd: pi.project, ...(title && { title }) });
  const events = await daemon.watch();
  return {
    pi, daemon, events, sessionId, calls,
    names: pi.session.record.names,
    prompt: (text = PROMPT) => daemon.request('sessions.prompt', { sessionId, text }),
    regenerate: () => daemon.request('sessions.generateTitle', { sessionId }),
    generating: (value) => events.next('session.title', (payload) => payload.generating === value),
    /** Everything about the title clients were told so far, in order. */
    told: async () => (await events.caughtUp()).frames
      .filter(({ event, payload }) => event === 'session.title' || (event === 'session.updated' && payload.title))
      .map(({ payload }) => payload.title ?? payload.generating),
  };
};

describe('automatic titles', () => {
  it.each([
    ['the picked small model', { model: SMALL_MODEL }, SMALL_MODEL],
    ['the session\'s model when none is picked', { model: null }, { providerId: 'test', modelId: 'model' }],
  ])('are written from the first prompt by %s', async (_name, options, model) => {
    const { pi, prompt, generating, told, calls, names } = await start(options);
    await prompt();
    await generating(false);
    // The model hears the prompt alone, with no current title to differ from.
    expect(calls).toMatchObject([{ model, conversation: [{ role: 'user', text: PROMPT }] }]);
    expect(calls[0].currentTitle).toBeUndefined();
    expect(calls[0].sessionModels).toBe(pi.session.modelRuntime);
    // Clients show the run from its start, and never past the write.
    expect(await told()).toEqual([PROMPT, true, TITLE, false]);
    expect(names).toEqual([TITLE]);
  });

  // A new-session draft names the session after its first prompt before the
  // session exists. That name stands in for this prompt; the user chose none.
  it('replace the name a draft was created with', async () => {
    const { prompt, generating, names } = await start({ title: PROMPT });
    await prompt();
    await generating(false);
    expect(names).toEqual([PROMPT, TITLE]);
  });

  // The daemon that created the session is gone, so its transcript tells
  // whether the name came from a client or a person.
  const LONG = 'Please fix the `login` redirect @src/auth.ts, which loops for <b>every</b> user since Monday\nSecond line';
  const named = (name) => ({ type: 'session_info', id: `name-${name}`, name });
  it.each([
    ['replace a draft\'s name', PROMPT, [named(clientTitleOf(PROMPT)), userEntry('u1', PROMPT)], [TITLE]],
    ['replace a draft\'s shortened name', LONG, [named(clientTitleOf(LONG)), userEntry('u1', [{ type: 'text', text: LONG }])], [TITLE]],
    ['are written from the first prompt of a session without a name', PROMPT, [userEntry('u1', PROMPT)], [PROMPT, TITLE]],
    ['leave a name given before the first prompt', PROMPT, [named('My title'), userEntry('u1', PROMPT)], []],
    ['leave a name given after the first prompt', PROMPT, [userEntry('u1', PROMPT), named(PROMPT)], []],
    ['leave a name that replaced a draft\'s', PROMPT, [named(PROMPT), userEntry('u1', PROMPT), named('My title')], []],
  ])('%s after a daemon restart', async (_name, first, entries, told) => {
    const { pi, daemon, events, calls } = await start();
    const record = await pi.addSession('continued', { entries });
    record.names.push(...entries.flatMap(({ name }) => name ?? []));
    await daemon.request('sessions.open', { sessionId: record.id });
    await daemon.request('sessions.prompt', { sessionId: record.id, text: 'And the logout one' });
    const isWritten = told.includes(TITLE);
    if (isWritten) await events.next('session.title', ({ generating }) => !generating);
    await events.caughtUp();
    expect(events.all('session.updated').map(({ payload }) => payload.title)).toEqual(told);
    expect(calls.map(({ conversation }) => conversation)).toEqual(isWritten ? [[{ role: 'user', text: first.replace('\n', ' ') }]] : []);
  });

  it.each([
    ['the switch is off', { titles: false }, {}],
    ['the switch is off, for a draft\'s name', { titles: false, title: PROMPT }, {}],
    ['the user named the session', {}, { rename: 'My title' }],
    ['the user replaced a draft\'s name', { title: PROMPT }, { rename: 'My title' }],
    ['the prompt is a command', {}, { text: '/balance' }],
    ['there is no model at all', { model: null }, { modelless: true }],
  ])('are not written when %s', async (_name, options, { rename, text, modelless }) => {
    const { pi, prompt, events, calls, names } = await start(options);
    if (rename) pi.session.setSessionName(rename);
    if (modelless) pi.session.model = undefined;
    const before = [...names];
    await prompt(text);
    await events.caughtUp();
    expect(calls).toEqual([]);
    expect(names).toEqual(before);
    expect(events.all('session.title')).toEqual([]);
  });

  it('fail without costing the prompt, are not tried again, and do not hold up another session', async () => {
    const { pi, daemon, events, prompt, generating, calls, names } = await start({
      generate: async ({ conversation }) => {
        if (conversation[0].text === PROMPT) throw failure();
        return 'A working title';
      },
    });
    expect(await prompt()).toMatchObject({ accepted: true });
    await generating(false);
    await prompt('And the logout one');
    await events.caughtUp();
    expect(events.all('session.title').map(({ payload }) => payload.generating)).toEqual([true, false]);
    expect(events.all('session.updated')[0].payload.title).toBe(PROMPT);
    expect(calls).toHaveLength(1);
    expect(names).toEqual([]);

    const other = await daemon.create({ cwd: pi.project });
    await daemon.request('sessions.prompt', { sessionId: other, text: 'Another session' });
    expect((await events.next('session.updated', (payload) => payload.title === 'A working title')).payload.sessionId).toBe(other);
  });

  it('give way to a name the user set while the model was answering', async () => {
    const answer = deferred();
    const { pi, prompt, generating, names } = await start({ generate: () => answer.promise });
    await prompt();
    await generating(true);
    pi.session.setSessionName('My title');
    answer.resolve(TITLE);
    await generating(false);
    expect(names).toEqual(['My title']);
  });

  it.each([
    ['its session was unloaded', async ({ daemon, pi }) => {
      expect((await daemon.request('sessions.release', { directories: [pi.project] })).released).toHaveLength(1);
      return daemon;
    }],
    ['the daemon was replaced', async ({ daemon, pi }) => {
      await daemon.stop();
      return pi.start({ name: 'next' });
    }],
  ])('give way to a name the user set after %s', async (_name, unload) => {
    const answer = deferred();
    const run = await start({ generate: () => answer.promise });
    const record = run.pi.records.find(({ id }) => id === run.sessionId);
    await run.pi.save(record);
    await run.prompt();
    await run.generating(true);
    const daemon = await unload(run);
    await daemon.request('sessions.rename', { sessionId: record.id, directory: run.pi.project, title: 'My title' });
    answer.resolve(TITLE);
    // Time for a late title to land.
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    const written = (await readFile(record.path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(written.filter(({ type }) => type === 'session_info').map(({ name }) => name)).toEqual(['My title']);
  });

  // Pi writes a session's file with its first answer. A device that
  // reconnects before that lists the session, and must not lose its title.
  it('fall back to the first prompt, also in a list read before Pi saved the session', async () => {
    const { pi, daemon, prompt } = await start({ titles: false });
    await prompt();
    const { sessions } = await daemon.request('sessions.list', { directory: pi.project });
    expect(sessions).toMatchObject([{ session: { title: PROMPT }, preview: PROMPT }]);
  });

  // A sandbox daemon cannot read the data folder, so the server pushes the
  // settings; a pushed value wins over the file.
  it('follow the settings the server pushed', async () => {
    const { daemon, prompt, generating, names } = await start({ titles: false });
    await expect(daemon.request('titles.configure', { autoGenerateTitles: 'yes', model: null })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await daemon.request('titles.configure', { autoGenerateTitles: true, model: SMALL_MODEL })).toEqual({});
    await prompt();
    await generating(false);
    expect(names).toEqual([TITLE]);
  });
});

describe('regenerating a title', () => {
  it('reads the conversation and the current name, whatever the switch says', async () => {
    const { pi, regenerate, told, calls, names } = await start({ titles: false });
    pi.session.setSessionName('Old name');
    pi.session.messages = [
      { role: 'user', content: 'The oldest ask' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'Hidden' }, { type: 'text', text: 'An answer' }] },
      { role: 'user', content: 'The newest ask' },
    ];
    expect(await regenerate()).toEqual({ title: TITLE });
    expect(calls).toMatchObject([{
      currentTitle: 'Old name',
      conversation: [{ role: 'user', text: 'The oldest ask' }, { role: 'assistant', text: 'An answer' }, { role: 'user', text: 'The newest ask' }],
    }]);
    expect(calls[0].sessionModels).toBe(pi.session.modelRuntime);
    expect(names).toEqual(['Old name', TITLE]);
    expect(await told()).toEqual(['Old name', true, TITLE, false]);
  });

  it('does not count a draft\'s name as the current one', async () => {
    const { regenerate, calls } = await start({ title: PROMPT });
    await regenerate();
    expect(calls[0].currentTitle).toBe('');
  });

  // Two devices pressing regenerate together.
  it('shows overlapping runs as one, until the last ends', async () => {
    const answers = [];
    const { regenerate, told } = await start({
      generate: () => {
        answers.push(deferred());
        return answers.at(-1).promise;
      },
    });
    const runs = [regenerate(), regenerate()];
    await expect.poll(() => answers.length).toBe(2);
    answers[0].resolve('First title');
    await Promise.race(runs);
    expect(await told()).toEqual([true, 'First title']);
    answers[1].resolve('Second title');
    await Promise.all(runs);
    expect(await told()).toEqual([true, 'First title', 'Second title', false]);
  });

  it.each([
    ['has no prompt yet', (session) => { session.messages = []; }, 'INVALID_SESSION'],
    ['has no model', (session) => { session.model = undefined; }, 'SMALL_MODEL_UNCONFIGURED'],
  ])('says so when the session %s, and keeps its name', async (_name, change, code) => {
    const { pi, regenerate, names } = await start({ model: null });
    pi.session.setSessionName('Kept');
    change(pi.session);
    await expect(regenerate()).rejects.toMatchObject({ code });
    expect(names).toEqual(['Kept']);
  });

  // After the user went back to an earlier answer, the newest turns in the
  // file sit on an abandoned branch; the title follows the current one.
  it('reads a closed session from its current branch, and writes the title to its file', async () => {
    const { pi, daemon, events, calls } = await start({ model: null });
    const { path } = await pi.addSession('branched');
    const at = (second) => `2026-01-01T00:00:0${second}.000Z`;
    const message = (id, parentId, second, role, text, model) => ({
      type: 'message', id, parentId, timestamp: at(second),
      message: { role, content: [{ type: 'text', text }], timestamp: Date.parse(at(second)), ...(model && { provider: 'openai', model }) },
    });
    await writeFile(path, [
      { type: 'session', version: 3, id: 'branched', timestamp: at(0), cwd: pi.project },
      message('u1', null, 1, 'user', 'Kept ask'),
      message('a1', 'u1', 2, 'assistant', 'An answer', 'gpt-kept'),
      message('u2', 'a1', 3, 'user', 'Abandoned ask'),
      message('a2', 'u2', 4, 'assistant', 'Another answer', 'gpt-abandoned'),
      { type: 'session_info', id: 'n1', parentId: 'a1', timestamp: at(5), name: 'Renamed' },
    ].map((line) => `${JSON.stringify(line)}\n`).join(''));

    expect(await daemon.request('sessions.generateTitle', { sessionId: 'branched' })).toEqual({ title: TITLE });
    expect(calls).toMatchObject([{
      currentTitle: 'Renamed',
      model: { providerId: 'openai', modelId: 'gpt-kept' },
      conversation: [{ role: 'user', text: 'Kept ask' }, { role: 'assistant', text: 'An answer' }],
    }]);
    expect((await events.next('session.updated')).payload).toMatchObject({ sessionId: 'branched', title: TITLE });
    expect(JSON.parse((await readFile(path, 'utf8')).trim().split('\n').at(-1))).toMatchObject({ type: 'session_info', name: TITLE });
  });
});
