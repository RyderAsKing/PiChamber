import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { ensureOutsideFileGrant, getOutsideFileGrant } from '@/lib/outsideFileGrants';
import { PiSendUnconfirmedError } from '@/lib/pi/client';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { useConfigStore } from '@/stores/useConfigStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useProjectsStore } from '@/stores/useProjectsStore';

import { FakePi, settle } from './__tests__/fake-pi';
import { persistDraftTarget, readPersistedDraftTarget } from './draft-target';
import { isNewSessionDraftSendPending } from './session-ui-draft-helpers';
import type { AttachedFile, SendMessageOptions } from './session-ui-types';
import { showSession } from './session-actions';
import { useSessionUIStore } from './session-ui-store';

// Sending, drafts and navigation as the composer and sidebar use them, against
// a fake Pi server.

let pi: FakePi;
const ui = () => useSessionUIStore.getState();
const draft = () => ui().newSessionDraft;
const initialUi = ui();
const initialDirectories = useDirectoryStore.getState();
const initialProjects = useProjectsStore.getState();

const project = (id: string, path: string) => ({ id, path, label: id, addedAt: 1, lastOpenedAt: 1 });
const APP = project('app', '/srv/app');
const HOME = project('home', '/home/me');

const reset = () => {
  getPiSessionStore().clear();
  useSessionUIStore.setState(initialUi, true);
  useDirectoryStore.setState(initialDirectories, true);
  useProjectsStore.setState(initialProjects, true);
  persistDraftTarget({ projectId: null, directory: null });
};

beforeEach(async () => {
  pi = new FakePi();
  reset();
  pi.add('s1', {
    model: { providerId: 'p', modelId: 'm' },
    thinking: 'high',
    messages: [{ id: 'u1', role: 'user', text: 'one' }, { id: 'a1', role: 'assistant', text: 'two' }],
  });
  pi.add('other');
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  await settle();
  pi.requests = [];
});
afterEach(async () => {
  await settle();
  reset();
  pi.dispose();
});

const send = (text: string, fields: {
  files?: Array<Partial<AttachedFile>>;
  model?: string;
  thinking?: string;
  options?: SendMessageOptions;
} = {}) => ui().sendMessage(
  text,
  { providerID: 'p', modelID: fields.model ?? 'm', variant: fields.thinking },
  { ...fields.options, attachments: fields.files as AttachedFile[] | undefined },
);
/** The one prompt the server received. */
const prompted = () => {
  const prompts = pi.inputs.get('sendPrompt') ?? [];
  expect(prompts).toHaveLength(1);
  const [input, scope] = prompts[0] as [
    { sessionId: string; text: string; attachments?: Array<{ id: string }> },
    { directory?: string },
  ];
  return { ...input, directory: scope.directory };
};
const created = () => pi.inputs.get('createSession')?.map(([input]) => input) as Array<Record<string, unknown>> | undefined;
const changes = () => pi.requests.filter((name) => /^(set|send|upload|delete)/.test(name)).map((name) => name.split(':')[0]);

describe('sending to a session', () => {
  beforeEach(() => ui().setCurrentSession('s1', '/repo'));

  const bytes = (text: string) => `data:text/plain;base64,${btoa(text)}`;
  const file = (filename: string, dataUrl: string, uploadState?: AttachedFile['uploadState']): Partial<AttachedFile> => (
    { filename, mimeType: 'text/plain', dataUrl, uploadState }
  );
  const ready = (attachmentId: string, expiresIn: number) => (
    { status: 'ready', attachmentId, expiresAt: Date.now() + expiresIn } as const
  );

  for (const [situation, files, uploaded, attachments] of [
    ['a new file is uploaded under a safe name', [file('../a.txt', bytes('one'))], ['__a.txt=one'], ['upload-1']],
    ['an uploaded file is not uploaded again', [file('a.txt', bytes('one'), ready('kept', 60_000))], [], ['kept']],
    ['expired uploads are uploaded again from their bytes',
      [file('a.txt', bytes('one'), ready('old-a', -1)), file('b.txt', bytes('two'), ready('old-b', -1))],
      ['a.txt=one', 'b.txt=two'], ['upload-1', 'upload-2']],
    ['a file on the server stays a mention in the text', [file('app', 'file:///repo/app')], [], undefined],
  ] as const) {
    test(situation, async () => {
      await send('look', { files: [...files] });
      const uploads = await Promise.all((pi.inputs.get('uploadAttachment') ?? []).map(async ([blob, input]) => (
        `${(input as { filename: string }).filename}=${await (blob as Blob).text()}`
      )));
      expect(uploads).toEqual([...uploaded]);
      const prompt = prompted();
      expect(prompt).toMatchObject({ sessionId: 's1', text: 'look', directory: '/repo' });
      expect(prompt.attachments).toEqual(attachments?.map((id) => ({ id })));
    });
  }

  for (const [state, attached, message] of [
    ['uploading', file('a', '', { status: 'uploading', progress: 10 }), 'still uploading'],
    ['that failed to upload', file('a', '', { status: 'failed', error: 'nope' }), 'Retry or remove'],
    ['that expired and lost its bytes', file('a', '', ready('old', -1)), 'add it again'],
  ] as const) {
    test(`a file ${state} stops the send`, async () => {
      await expect(send('look', { files: [attached] })).rejects.toThrow(message);
      expect(changes()).toEqual([]);
    });
  }

  for (const [outcome, error, left] of [
    ['was refused, its uploads are deleted', new Error('refused'), ['uploadAttachment', 'sendPrompt', 'deleteAttachment']],
    // Pi may have accepted it and be reading the files.
    ['may have arrived, its uploads stay', new PiSendUnconfirmedError('DAEMON_TIMEOUT', 'lost'), ['uploadAttachment', 'sendPrompt']],
  ] as const) {
    test(`when a message ${outcome}`, async () => {
      pi.fail('sendPrompt', error);
      const failure = await send('look', { files: [file('a.txt', bytes('one'))] }).catch((caught: unknown) => caught);
      expect((failure as Error).name).toBe(error.name);
      expect(changes()).toEqual([...left]);
    });
  }

  for (const [choice, model, thinking, requests] of [
    ['the session already has', 'm', 'high', ['sendPrompt']],
    ['with another level', 'm', 'low', ['setSessionThinking', 'sendPrompt']],
    // Pi resets the level with the model, so the same level is set again.
    ['with another model', 'm2', 'high', ['setSessionModel', 'setSessionThinking', 'sendPrompt']],
  ] as const) {
    test(`a choice ${choice} is in place before the prompt`, async () => {
      await send('go', { model, thinking });
      expect(changes()).toEqual([...requests]);
      expect(pi.sessions.get('s1')).toMatchObject({ model: { providerId: 'p', modelId: model }, thinking });
    });
  }

  for (const [request, before] of [['setSessionModel', []], ['setSessionThinking', ['setSessionModel']]] as const) {
    test(`nothing is sent when ${request} fails`, async () => {
      pi.fail(request, new Error('refused'));
      await expect(send('go', { model: 'm2', thinking: 'low' })).rejects.toThrow('refused');
      expect(changes()).toEqual([...before, request]);
    });
  }
});

describe('the folder a new draft opens on', () => {
  interface Situation {
    projects?: Array<typeof APP>;
    /** The folder in view. */
    current?: string;
    /** Null until the server has reported it. */
    home?: string | null;
    saved?: Parameters<typeof persistDraftTarget>[0];
    open?: Parameters<ReturnType<typeof ui>['openNewSessionDraft']>[0];
  }
  for (const [name, situation, expected] of [
    ['global becomes the project registered at home',
      { projects: [APP, HOME], open: { selectedProjectId: '__home__', directoryOverride: '~' } },
      { project: 'home', directory: '/home/me', active: 'home' }],
    ['from a session without a folder stays without one',
      { projects: [APP], current: '/home/me' },
      { project: '__home__', directory: '/home/me', active: 'app' }],
    ['from a session without a folder follows the project registered at home',
      { projects: [APP, HOME], current: '/home/me' },
      { project: 'home', directory: '/home/me', active: 'home' }],
    ['saved as global becomes the project registered at home',
      { projects: [APP, HOME], current: '', saved: { projectId: '__home__', directory: '~' } },
      { project: 'home', directory: '/home/me', active: 'home' }],
    ['on a first visit is the open project, not the home that stands in for no folder',
      { projects: [APP], current: '/home/me', open: { automatic: true } },
      { project: 'app', directory: '/srv/app', active: 'app' }],
    ['on a first visit is empty until the server has named its projects',
      { projects: [], current: '/home/me', open: { automatic: true } },
      { project: null, directory: null, active: null }],
    ['at startup stays without a folder when that was chosen last',
      { projects: [APP], current: '/home/me', saved: { projectId: '__home__', directory: '/home/me' }, open: { automatic: true } },
      { project: '__home__', directory: '/home/me', active: 'app' }],
    ['is empty while / only stands in for an unknown home',
      { current: '/', home: null },
      { project: null, directory: null, active: null }],
    ['is / once the home is known, because the user went there',
      { current: '/' },
      { project: null, directory: '/', active: null }],
  ] as Array<[string, Situation, { project: string | null; directory: string | null; active: string | null }]>) {
    test(name, () => {
      const { projects = [], current = '/srv/app', home = '/home/me', saved, open } = situation;
      useProjectsStore.setState({ projects, activeProjectId: projects[0]?.id ?? null });
      useDirectoryStore.setState({ currentDirectory: current, homeDirectory: home ?? '/', isHomeReady: home !== null });
      if (saved) persistDraftTarget(saved);
      ui().openNewSessionDraft(open);
      expect({
        project: draft().selectedProjectId,
        directory: draft().directoryOverride,
        active: useProjectsStore.getState().activeProjectId,
      }).toEqual(expected);
      expect(readPersistedDraftTarget()).toEqual({ projectId: expected.project, directory: expected.directory });
    });
  }

  test('is remembered only for the server it was chosen on', () => {
    persistDraftTarget({ projectId: 'app', directory: '/srv/app' });
    expect(readPersistedDraftTarget()).toEqual({ projectId: 'app', directory: '/srv/app' });
    // The second was written before entries named their server.
    for (const server of [{ runtimeKey: 'host:another' }, {}]) {
      getDeferredSafeStorage().setItem(
        'oc.chatInput.lastDraftTarget',
        JSON.stringify({ projectId: null, directory: 'C:/Users/me', ...server }),
      );
      expect(readPersistedDraftTarget()).toBeNull();
    }
  });

  test('changes with the project picked, and drops the branch or worktree chosen for the old one', () => {
    useProjectsStore.setState({ projects: [APP, project('lib', '/srv/lib')], activeProjectId: 'app' });
    const branchIntent = { runtimeKey: getRuntimeKey(), directory: '/srv/app', branch: 'feature' };
    const worktreeIntent = {
      runtimeKey: getRuntimeKey(), projectRoot: '/srv/app', sourceDirectory: '/srv/app', startRef: 'main',
    };
    for (const intent of [{ branchIntent }, { worktreeIntent }]) {
      ui().openNewSessionDraft({ selectedProjectId: 'app', directoryOverride: '/srv/app' });
      ui().setNewSessionDraftTarget(intent);
      expect(draft()).toMatchObject(intent);
      ui().setNewSessionDraftTarget({ projectId: 'lib', directoryOverride: '/srv/lib' });
      expect(draft()).toMatchObject({
        open: true, selectedProjectId: 'lib', directoryOverride: '/srv/lib', branchIntent: null, worktreeIntent: null,
      });
    }
  });
});

test('a new chat starts on its project\'s default model, and keeps the one picked after that', () => {
  const model = () => useConfigStore.getState().currentModelId;
  useProjectsStore.setState({
    projects: [{ ...APP, defaultModel: 'p/app-model' }, { ...project('lib', '/srv/lib'), defaultModel: 'p/lib-model' }],
    activeProjectId: 'app',
  });
  useConfigStore.setState({ directoryScoped: {}, providers: [], isConnected: false });
  ui().openNewSessionDraft({ selectedProjectId: 'app', directoryOverride: '/srv/app' });
  expect(model()).toBe('app-model');
  useConfigStore.setState({ currentModelId: 'picked', directoryScoped: {
    '/srv/app': { providers: [], currentProviderId: 'p', currentModelId: 'picked', currentVariant: undefined, selectedProviderId: 'p' },
  } });
  ui().setNewSessionDraftTarget({ directoryOverride: '/srv/app' });
  expect(model()).toBe('picked');
  ui().setNewSessionDraftTarget({ projectId: 'lib', directoryOverride: '/srv/lib' });
  expect(model()).toBe('lib-model');
});

describe('sending a draft', () => {
  const branchIntent = { runtimeKey: getRuntimeKey(), directory: '/srv/app', branch: 'feature' };
  const worktreeIntent = {
    runtimeKey: getRuntimeKey(), projectRoot: '/srv/app', sourceDirectory: '/srv/app', startRef: 'main',
  };
  const open = (fields = {}) => {
    ui().openNewSessionDraft({ selectedProjectId: 'app', directoryOverride: '/srv/app', ...fields });
    return draft();
  };

  test('creates the session with the chosen model, sends to it and opens it', async () => {
    open();
    await send('fix the tests', { thinking: 'low' });
    expect(created()).toMatchObject([
      { cwd: '/srv/app', title: 'fix the tests', model: { providerId: 'p', modelId: 'm' }, thinking: 'low' },
    ]);
    const { sessionId, directory } = prompted();
    expect(directory).toBe('/srv/app');
    expect(ui().currentSessionId).toBe(sessionId);
    expect(draft().open).toBe(false);
  });

  test('keeps outside-workspace file access when the draft becomes a session', async () => {
    useFilesViewTabsStore.getState().setOutsideWorkspace('/repo', true);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ path: '/tmp/a.txt', outsideFileGrant: 'grant' });
    try {
      await ensureOutsideFileGrant('/tmp/a.txt');
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(getOutsideFileGrant('/tmp/a.txt')).toBe('grant');
    open();
    await send('go');
    expect(useFilesViewTabsStore.getState().outsideWorkspaceByRoot).toEqual({ '/repo': true });
    expect(getOutsideFileGrant('/tmp/a.txt')).toBe('grant');
    ui().setCurrentSession('other', '/repo');
    expect(useFilesViewTabsStore.getState().outsideWorkspaceByRoot).toEqual({});
    expect(getOutsideFileGrant('/tmp/a.txt')).toBeUndefined();
  });

  test('names no session after an extension command', async () => {
    open();
    await send('/balance', { options: { initialInputKind: 'extension-command' } });
    expect(created()).toHaveLength(1);
    expect(created()![0].title).toBe(undefined);
  });

  test('opened before the home was known starts without a folder', async () => {
    getPiSessionStore().clear();
    useProjectsStore.setState({ projects: [], activeProjectId: null });
    useDirectoryStore.setState({ currentDirectory: '/', homeDirectory: '/', isHomeReady: false });
    ui().openNewSessionDraft();
    await send('hello');
    expect(created()).toMatchObject([{ cwd: '~' }]);
  });

  for (const [chosen, fields, receipt, message] of [
    ['a branch not checked out', { branchIntent }, {}, 'Confirm the selected branch'],
    ['a branch checked out on another server', { branchIntent },
      { branchCheckoutReceipt: { ...branchIntent, runtimeKey: 'another' } }, 'Confirm the selected branch'],
    ['a branch checked out in another folder', { branchIntent },
      { branchCheckoutReceipt: { ...branchIntent, directory: '/srv/lib' } }, 'Confirm the selected branch'],
    ['another branch checked out', { branchIntent },
      { branchCheckoutReceipt: { ...branchIntent, branch: 'main' } }, 'Confirm the selected branch'],
    ['a worktree not created', { worktreeIntent }, {}, 'Create the selected worktree'],
    ['a worktree created from another commit', { worktreeIntent },
      { worktreeCreationReceipt: { ...worktreeIntent, startRef: 'dev', path: '/worktrees/new', branch: 'new' } },
      'Create the selected worktree'],
  ] as const) {
    test(`with ${chosen} creates nothing`, async () => {
      open(fields);
      await expect(send('go', { options: receipt })).rejects.toThrow(message);
      expect(created()).toBe(undefined);
    });
  }

  test('with its branch checked out creates the session there', async () => {
    open({ branchIntent });
    await send('go', { options: { branchCheckoutReceipt: branchIntent } });
    expect(created()).toMatchObject([{ cwd: '/srv/app' }]);
    expect(prompted().text).toBe('go');
  });

  test('whose worktree took a while goes to its own session and leaves the one opened meanwhile', async () => {
    const draftSnapshot = open({ worktreeIntent });
    ui().setCurrentSession('other', '/repo');
    await send('go', {
      options: {
        draftSnapshot,
        worktreeCreationReceipt: { ...worktreeIntent, path: '/worktrees/new', branch: 'new' },
      },
    });
    expect(created()).toMatchObject([{ cwd: '/worktrees/new' }]);
    const { sessionId, text, directory } = prompted();
    expect({ text, directory }).toEqual({ text: 'go', directory: '/worktrees/new' });
    expect(pi.sessions.get(sessionId)?.directory).toBe('/worktrees/new');
    expect(ui().currentSessionId).toBe('other');
  });

  test('is not sent to the session that is open after the server changed', async () => {
    open();
    const answer = pi.hold('createSession');
    const sending = send('for the first server').catch((error: unknown) => error);
    await settle();
    getPiSessionStore().clear();
    await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
    await answer.release();
    expect(await sending).toBeInstanceOf(Error);
    expect(pi.inputs.get('sendPrompt')).toBe(undefined);
  });

  test('shows only that draft as sending, until the server changes', () => {
    const isSending = () => isNewSessionDraftSendPending(draft(), ui().currentSessionId, ui().sendingNewSessionDraftId);
    ui().setSendingNewSessionDraftId(open().id);
    expect(isSending()).toBe(true);
    ui().setCurrentSession('other', '/repo');
    expect(isSending()).toBe(false);
    open();
    expect(isSending()).toBe(false);
    expect(ui().sendingNewSessionDraftId).not.toBeNull();
    ui().restoreForRuntimeSwitch('another');
    expect(ui().sendingNewSessionDraftId).toBeNull();
  });
});

describe('deleting sessions', () => {
  beforeEach(() => ui().setCurrentSession('s1', '/repo'));
  /** `null` stands for the new-session draft. */
  const shown = () => (draft().open ? null : ui().currentSessionId);

  for (const [name, remove, after] of [
    ['the open one leaves a draft', () => ui().deleteSession('s1'), null],
    ['another one leaves the open one', () => ui().deleteSession('other'), 's1'],
    ['several with the open one leaves a draft', () => ui().deleteSessions(['s1', 'other']), null],
  ] as const) {
    test(name, async () => {
      await remove();
      expect(shown()).toBe(after);
    });
  }

  test('that fails leaves the open one, and the others are still deleted', async () => {
    pi.fail('deleteSession:s1', new Error('refused'));
    await expect(ui().deleteSession('s1')).rejects.toThrow('refused');
    expect(shown()).toBe('s1');
    expect(await ui().deleteSessions(['s1', 'other'])).toEqual({ deletedIds: ['other'], failedIds: ['s1'] });
    expect(shown()).toBe('s1');
    expect([...pi.sessions.keys()]).toEqual(['s1']);
  });

  test('leaves the session opened while it ran', async () => {
    const answer = pi.hold('deleteSession:s1');
    const deleting = ui().deleteSession('s1');
    await settle();
    ui().setCurrentSession('other', '/repo');
    await answer.release();
    await deleting;
    expect(shown()).toBe('other');
  });
});

describe('forking and undoing', () => {
  test('a fork works for a session the list lacks, and reports what the server says', async () => {
    pi.add('unlisted');
    const answer = pi.hold('forkSession');
    let done = false;
    const forking = ui().forkFromMessage('unlisted', 'm1').then(() => { done = true; });
    await settle();
    expect(pi.inputs.get('forkSession')?.map(([input]) => input)).toEqual([{ sessionId: 'unlisted', messageId: 'm1' }]);
    expect(done).toBe(false);
    await answer.release();
    await forking;
    pi.fail('forkSession', new Error('Invalid entry ID'));
    await expect(ui().forkFromMessage('unlisted', 'm1')).rejects.toThrow('Invalid entry ID');
  });

  test('a restore that the server refuses is reported', async () => {
    await ui().revertToMessage('s1', 'u1');
    pi.fail('navigateSession', new Error('Restore target not found'));
    await expect(ui().handleSlashRedo('s1')).rejects.toThrow('Restore target not found');
    pi.recover('navigateSession');
    await ui().handleSlashRedo('s1');
    expect(pi.sessions.get('s1')!.messages.map(({ id }) => id)).toEqual(['u1', 'a1']);
  });
});

test('a session opened by its link while the app starts does not open the folder the page guessed', async () => {
  pi.add('linked', { directory: '/srv/lib' });
  getPiSessionStore().dispose();
  useProjectsStore.setState({ projects: [APP], activeProjectId: 'app' });
  ui().setCurrentSession('linked');
  // The chat asks for its session at once, before anything is connected.
  await showSession('linked');
  await getPiSessionStore().start({ sessionId: 'linked' });
  expect(getPiSessionStore().getState()).toMatchObject({ directory: '/srv/lib', selectedSessionId: 'linked' });
  expect(pi.requests.filter((request) => /^(getSession|selectProject)/.test(request)))
    .toEqual(['getSession:linked', 'selectProject:/srv/lib']);
});

test('showing a session selects it, or reads it again when it is selected but not loaded', async () => {
  const shown = async (id: string) => {
    pi.requests = [];
    await showSession(id);
    return { selected: getPiSessionStore().getState().selectedSessionId, reads: pi.requests.filter((name) => name.startsWith('getSession:')) };
  };
  expect(await shown('s1')).toEqual({ selected: 's1', reads: [] });
  expect(await shown('other')).toEqual({ selected: 'other', reads: ['getSession:other'] });
  getPiSessionStore().clear();
  pi.fail('getSession:s1', new Error('offline'));
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  expect(await shown('s1')).toEqual({ selected: 's1', reads: ['getSession:s1'] });
});

test('switching sessions clears outside-workspace file access', () => {
  useFilesViewTabsStore.getState().setOutsideWorkspace('/repo', true);
  ui().setCurrentSession('other', '/repo');
  expect(useFilesViewTabsStore.getState().outsideWorkspaceByRoot).toEqual({});
});

test('the folder of a session comes from the list when it is not the open one', async () => {
  pi.add('elsewhere', { directory: '/srv/lib' });
  await getPiSessionStore().refreshDirectoryCatalog('/srv/lib');
  expect(ui().getDirectoryForSession('elsewhere')).toBe('/srv/lib');
  expect(ui().getDirectoryForSession('missing')).toBeNull();
});
