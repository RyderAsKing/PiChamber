import { beforeEach, expect, mock, test } from 'bun:test';

import type { GitAPI, GitWorktreeBootstrapStatus } from '@/lib/api/types';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import type { DraftWorktreeIntent } from '@/sync/session-ui-store';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';

/** The folder of the new-session draft on screen. */
let onScreen: string;

mock.module('@/components/chat/composer/state/worktreeName', () => ({ deriveWorktreeName: async () => 'named-tree' }));
mock.module('@/stores/useDirectoryStore', () => ({ useDirectoryStore: { getState: () => ({ currentDirectory: onScreen }) } }));
mock.module('@/sync/session-ui-store', () => ({
  useSessionUIStore: {
    getState: () => ({
      currentSessionId: null,
      newSessionDraft: { open: true, directoryOverride: onScreen },
      openNewSessionDraft: ({ directoryOverride }: { directoryOverride: string }) => { onScreen = directoryOverride; },
    }),
  },
}));

const { useWorktreeCreationStore } = await import('@/stores/useWorktreeCreationStore');
const { useInputStore } = await import('@/sync/input-store');
const { createChatDraftIdentity, readChatDraft, writeChatDraft } = await import('@/lib/chatDraftPersistence');
const { getDeferredSafeStorage } = await import('@/stores/utils/safeStorage');
const { captureWorktreeAttachments, resolveWorktreeSendAttachments, worktreeSendAttachmentIds } = await import('../worktreeAttachments');
const recovery = await import('../worktreeFailedSend');

const tasks = () => useWorktreeCreationStore.getState();
const task = (key = 'task') => tasks().getEntryByKey(key);
const input = () => useInputStore.getState();
const ids = (files: readonly AttachedFile[] = []) => files.map((file) => file.id);
const draftKey = (folder: string) => JSON.stringify(['runtime-a', folder, null]);
const draft = (folder: string) => createChatDraftIdentity('runtime-a', folder, null)!;

const attached = (id: string, extra: Partial<AttachedFile> = {}): AttachedFile => ({
  id,
  file: new File(['payload'], `${id}.txt`, { type: 'text/plain' }),
  dataUrl: 'data:text/plain;base64,cGF5bG9hZA==',
  mimeType: 'text/plain',
  filename: `${id}.txt`,
  size: 7,
  source: 'local',
  previewUrl: `blob:${id}`,
  uploadState: { status: 'ready', attachmentId: `upload-${id}`, expiresAt: 1 },
  ...extra,
});
const crowd = (count: number) => Array.from({ length: count }, (_, index) => attached(`v${index}`));

/** The server's Git: makes worktrees one after another, unless `broken`; each needs `setup` to finish. */
let git: {
  made: string[];
  setup: GitWorktreeBootstrapStatus[];
  broken?: string;
  invalid?: string[];
  gate?: Promise<void>;
};
const ready: GitWorktreeBootstrapStatus = { status: 'ready', phase: 'setup-ready' };
const api = {
  validateGitWorktree: async () => ({ ok: !git.invalid, errors: (git.invalid ?? []).map((message) => ({ message })) }),
  createGitWorktree: async () => {
    await git.gate;
    if (git.broken) throw new Error(git.broken);
    const name = `tree-${git.made.length + 1}`;
    git.made.push(name);
    return { name, branch: name, path: `/worktrees/${name}`, bootstrapStatus: git.setup.shift() ?? ready };
  },
  getGitWorktreeBootstrapStatus: async () => {
    await git.gate;
    return git.setup.shift() ?? ready;
  },
} as unknown as GitAPI;

const intent = (extra: Partial<DraftWorktreeIntent> = {}): DraftWorktreeIntent =>
  ({ runtimeKey: 'runtime-a', projectRoot: '/repo', sourceDirectory: '/repo', startRef: 'main', ...extra });
const send = (prompt: string, attachments: AttachedFile[] = [], extra: Partial<Parameters<ReturnType<typeof tasks>['request']>[0]> = {}) =>
  tasks().request({
    taskId: 'task',
    intent: intent(),
    prompt,
    failedSend: { prompt, confirmedMentions: ['src/a.ts'], attachments },
    git: api,
    refreshProject: async () => { throw new Error('refresh failed'); },
    pollIntervalMs: 1,
    ...extra,
  });
const failToSend = async (prompt: string, attachments: AttachedFile[] = []) => {
  git.broken = 'disk full';
  await expect(send(prompt, attachments)).rejects.toThrow('disk full');
  git.broken = undefined;
};
const switchRuntime = (runtimeKey: string) => switchRuntimeEndpoint({ apiBaseUrl: `https://${runtimeKey}.example`, runtimeKey });
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  onScreen = '/other';
  git = { made: [], setup: [] };
  switchRuntime('runtime-a');
  tasks().resetForRuntimeSwitch('runtime-a');
  useInputStore.setState({
    attachedFiles: [], stashedAttachmentsByDraft: {}, activeAttachmentsDraftKey: draftKey('/other'), pendingWorktreeRestore: null,
  });
  getDeferredSafeStorage().removeItem('pichamber.chatDrafts.v2');
});

test('a send makes a worktree, says what it is doing, and holds the prompt until it is sent', async () => {
  const labels = new Set<string | undefined>();
  const stop = useWorktreeCreationStore.subscribe(() => labels.add(task()?.state?.label));
  git.setup = [{ status: 'pending', phase: 'directory-created' }, { status: 'pending', phase: 'git-ready' }];
  const receipt = await send('fix it', [attached('a')]);
  stop();

  expect([...labels]).toEqual(['Naming worktree...', 'Creating worktree...', 'Checking out files...', 'Setting up project...', undefined]);
  expect(receipt).toEqual({ ...intent(), path: '/worktrees/tree-1', branch: 'tree-1' });
  expect(task()).toMatchObject({ state: null, receipt, failedSend: { prompt: 'fix it', confirmedMentions: ['src/a.ts'] } });
  expect(ids(task()?.failedSend?.attachments)).toEqual(['a']);
});

test('one request at a time per task, or per place when it has no task', async () => {
  const [first, again, other] = await Promise.all([send('a'), send('a'), send('b', [], { taskId: 'other' })]);
  expect(first).toEqual(again);
  expect([task()?.receipt, task('other')?.receipt]).toEqual([first, other]);
  expect(git.made).toHaveLength(2);

  await Promise.all(['/repo', '/repo/'].map((path) =>
    send('c', [], { taskId: undefined, intent: intent({ projectRoot: path, sourceDirectory: path }) })));
  expect(git.made).toHaveLength(3);
  expect(tasks().getEntry(intent({ sourceDirectory: '/repo/' }))?.receipt?.path).toBe('/worktrees/tree-3');
  expect(tasks().getEntry(intent({ startRef: 'dev' }))).toBeNull();
});

test.each<[string, () => object | void, string]>([
  ['there is no Git here', () => ({ git: null }), 'Git worktrees are unavailable for this runtime.'],
  ['the runtime changed first', () => ({ intent: intent({ runtimeKey: 'runtime-b' }) }), 'The runtime changed. Select New worktree again.'],
  ['Git refuses the request', () => { git.invalid = ['No such branch.', 'Bad name.']; }, 'No such branch.\nBad name.'],
  ['Git fails', () => { git.broken = 'disk full'; }, 'disk full'],
  ['setup fails', () => { git.setup = [{ status: 'pending', phase: 'git-ready' }, { status: 'failed', phase: 'git-ready', error: 'no space' }]; }, 'no space'],
])('when %s, the task keeps the prompt as it was sent and other tasks are left alone', async (_, breakIt, error) => {
  await send('other', [], { taskId: 'other' });
  const files = [attached('a')];
  await expect(send('fix it', files, breakIt() ?? {})).rejects.toThrow(error);
  files[0]!.filename = 'renamed.txt';
  expect(task()).toMatchObject({ receipt: null, state: { phase: 'failed', error }, failedSend: { prompt: 'fix it', attachments: [{ filename: 'a.txt' }] } });
  expect(task('other')?.receipt?.path).toBe('/worktrees/tree-1');
});

test.each([
  ['the worktree is made', []],
  ['it is set up', [{ status: 'pending', phase: 'git-ready' }] as GitWorktreeBootstrapStatus[]],
])('a runtime switch while %s leaves no task behind', async (_, setup) => {
  let open = () => {};
  git.setup = setup;
  const sending = send('fix it');
  while (setup.length > 0 && task()?.state?.phase !== 'setting-up') await Promise.resolve();
  git.gate = new Promise((resolve) => { open = resolve; });
  await soon();
  expect([tasks().entries.size, task()?.state?.phase === 'failed']).toEqual([1, false]);
  switchRuntime('runtime-b');
  tasks().resetForRuntimeSwitch('runtime-b');
  open();
  await sending;
  expect(tasks().entries.size).toBe(0);
});

test.each(['under way', 'failed', 'done'])('an earlier attempt cannot touch a newer one that is %s', async (stage) => {
  onScreen = '/repo';
  await failToSend('old');
  const old = task()!.failedSend!;
  recovery.restoreWorktreeFailedSend('task');
  const oldRestore = input().pendingWorktreeRestore!;

  let open = () => {};
  if (stage === 'under way') git.gate = new Promise((resolve) => { open = resolve; });
  const sending = stage === 'failed' ? failToSend('new') : send('new');
  if (stage === 'under way') await soon();
  else await sending;
  const newer = task();
  expect(newer?.failedSend?.prompt).toBe(stage === 'under way' ? undefined : 'new');
  if (stage === 'under way') expect(recovery.restoreWorktreeFailedSend('task')).toEqual({ ok: false, reason: 'missing' });

  input().setAttachedFiles([attached('old')]);
  expect([
    tasks().consumeFailedSend('task', old),
    tasks().markWorktreePromptSucceeded('task', old),
    tasks().markWorktreePromptFailed('task', old, 'late'),
    recovery.settleWorktreePromptForEmptyDispatch('task', old, 'late'),
    recovery.settleWorktreePromptForConsumedLocalCommand('task', old, [attached('old')], []),
  ]).toEqual([false, false, false, false, false]);
  expect(recovery.applyPendingWorktreeRestore(oldRestore, '')).toEqual({ ok: false, reason: 'dismissed' });
  expect(task()).toBe(newer);
  expect(ids(input().attachedFiles)).toEqual(['old']);
  expect(readChatDraft(draft('/repo')).text).toBe('');

  open();
  await sending;
  const done = task()!.failedSend!;
  expect(done.prompt).toBe('new');
  expect([tasks().consumeFailedSend('task', { ...done }), tasks().markWorktreePromptSucceeded('task', { ...done })]).toEqual([false, false]);
});

test('once the prompt is sent the task is gone; if nothing was sent it can be restored', async () => {
  await send('fix it', [attached('a')]);
  expect(recovery.settleWorktreePromptForEmptyDispatch('task', null, 'Nothing to send.')).toBe(false);
  const sent = task()!.failedSend!;
  expect(tasks().consumeFailedSend('task', sent)).toBe(false);
  expect(recovery.settleWorktreePromptForEmptyDispatch('task', sent, 'Nothing to send.')).toBe(true);
  expect(task()).toMatchObject({ state: { phase: 'failed', error: 'Nothing to send.' }, receipt: { path: '/worktrees/tree-1' } });
  expect(recovery.restoreWorktreeFailedSend('task')).toEqual({ ok: true });
  expect(ids(input().attachedFiles)).toEqual(['a']);

  await send('again');
  const again = task()!.failedSend!;
  expect(tasks().markWorktreePromptSucceeded('task', again)).toBe(true);
  expect(task()).toBeNull();
  expect(tasks().markWorktreePromptSucceeded('task', again)).toBe(false);
});

test.each([
  ['the files it was sent with', [attached('a'), attached('b')], ['new']],
  ['no files when it was sent with none', null, ['new', 'b']],
])('a prompt that ran as a local command drops %s', async (_, captured, left) => {
  await send('/compact');
  useInputStore.setState({ attachedFiles: [attached('new'), attached('b')], stashedAttachmentsByDraft: { before: [attached('a')] } });
  expect(recovery.settleWorktreePromptForConsumedLocalCommand('task', task()!.failedSend, captured, input().attachedFiles)).toBe(true);
  expect(task()).toBeNull();
  expect(ids(input().attachedFiles)).toEqual(left);
  expect(ids(input().stashedAttachmentsByDraft.before)).toEqual(captured ? [] : ['a']);
});

test('Restore opens the folder the prompt was written for and puts everything back, once', async () => {
  input().setAttachedFiles([attached('newer')]);
  await failToSend('fix @src/a.ts', [attached('a'), attached('b')]);
  expect(recovery.restoreWorktreeFailedSend('task')).toEqual({ ok: true });

  expect(onScreen).toBe('/repo');
  const restored = readChatDraft(draft('/repo'));
  expect([restored.text, ...restored.confirmedMentions]).toEqual(['fix @src/a.ts', 'src/a.ts']);
  expect(input().attachedFiles).toEqual(['a', 'b'].map((id) => ({ ...attached(id), file: input().attachedFiles.find((file) => file.id === id)!.file, previewUrl: undefined })));
  expect(ids(input().stashedAttachmentsByDraft[draftKey('/other')])).toEqual(['newer']);
  expect(recovery.restoreWorktreeFailedSend('task')).toEqual({ ok: false, reason: 'missing' });
});

const overflow = { reason: 'attachment-limit', limit: 20, currentCount: 19, missingCount: 2 };
test.each<[string, () => void, object]>([
  ['the draft there has other text', () => writeChatDraft(draft('/repo'), 'newer', []), { reason: 'target-occupied' }],
  ['the runtime is another one', () => switchRuntime('runtime-b'), { reason: 'runtime-mismatch' }],
  ['the files there leave no room', () => useInputStore.setState({ stashedAttachmentsByDraft: { [draftKey('/repo')]: crowd(19) } }), overflow],
])('Restore keeps the prompt in its task when %s', async (_, crowdIt, expected) => {
  await failToSend('fix it', [attached('a'), attached('b')]);
  crowdIt();
  expect(recovery.restoreWorktreeFailedSend('task')).toEqual({ ok: false, ...expected } as never);
  expect(task()?.failedSend?.prompt).toBe('fix it');
  expect(ids(input().attachedFiles)).not.toContain('a');
  if (expected !== overflow) expect(onScreen).toBe('/other');

  tasks().dismissFailed('task');
  expect(recovery.restoreWorktreeFailedSend('task')).toEqual({ ok: false, reason: 'missing' });
});

test('Restore into the draft on screen waits for the composer, whose text wins', async () => {
  onScreen = '/repo';
  useInputStore.setState({ activeAttachmentsDraftKey: draftKey('/repo') });
  await failToSend('fix it', [attached('a'), attached('b')]);
  expect(recovery.restoreWorktreeFailedSend('task')).toEqual({ ok: true, reason: 'pending' });
  const pending = input().pendingWorktreeRestore!;
  const apply = (typed = '') => recovery.applyPendingWorktreeRestore(pending, typed);

  expect(apply('newer')).toEqual({ ok: false, reason: 'target-occupied' });
  writeChatDraft(draft('/repo'), 'saved', []);
  expect(apply()).toEqual({ ok: false, reason: 'target-occupied' });
  writeChatDraft(draft('/repo'), '', []);
  onScreen = '/other';
  expect(apply()).toEqual({ ok: false, reason: 'navigated-away' });
  onScreen = '/repo';
  switchRuntime('runtime-b');
  expect(apply()).toEqual({ ok: false, reason: 'runtime-mismatch' });
  switchRuntime('runtime-a');
  input().setAttachedFiles(crowd(19));
  expect(apply()).toEqual({ ok: false, ...overflow } as never);
  expect(input().attachedFiles).toHaveLength(19);
  expect(task()?.failedSend).toBeTruthy();

  input().setAttachedFiles(crowd(18));
  expect(apply('fix it')).toEqual({ ok: true });
  expect(readChatDraft(draft('/repo')).text).toBe('fix it');
  expect(ids(input().attachedFiles).slice(18)).toEqual(['a', 'b']);
  expect(apply()).toEqual({ ok: false, reason: 'dismissed' });

  input().resetForRuntimeSwitch();
  expect(input().pendingWorktreeRestore).toBeNull();
});

const kept = 'Your failed prompt was kept in Background tasks.';
const failed = { title: 'Could not restore the failed prompt', description: 'Your prompt was kept in Background tasks.' };
test.each<[object, unknown, unknown]>([
  [{ reason: 'runtime-mismatch' }, { title: 'The runtime changed', description: kept }, { title: 'The runtime changed', description: kept }],
  [{ reason: 'target-occupied' }, { title: 'Draft already has content', description: kept },
    { title: 'Draft already has content', description: 'Your restored prompt was kept in Background tasks.' }],
  [{ reason: 'open-failed' }, failed, failed],
  [{ reason: 'missing' }, null, failed],
  [{ reason: 'dismissed' }, failed, null],
  [{ reason: 'navigated-away' }, failed, null],
  [{ ok: true }, null, null],
])('%j is explained where it happened', (result, fromTasks, fromComposer) => {
  const describe = (from: 'background-task' | 'pending-composer') =>
    recovery.describeWorktreeRestoreFailure({ ok: false, ...result } as never, from);
  expect([describe('background-task'), describe('pending-composer')]).toEqual([fromTasks, fromComposer]);
});

test('running out of room says how many files to remove', () => {
  const says = (currentCount: number, missingCount: number) =>
    recovery.describeWorktreeRestoreFailure({ ok: false, reason: 'attachment-limit', limit: 20, currentCount, missingCount }, 'background-task')?.description;
  expect(says(19, 2)).toBe('Remove 1 file to restore 2 files. You can attach up to 20 files to one message.');
  expect(says(20, 1)).toBe('Remove 1 file to restore 1 file. You can attach up to 20 files to one message.');
  expect(says(20, 3)).toBe('Remove 3 files to restore 3 files. You can attach up to 20 files to one message.');
});

const receipt = {};
const state = { phase: 'failed' };
test.each<[string, object | null, boolean[]]>([
  ['a worktree still being made', { state: { phase: 'creating' } }, [false, false, false]],
  ['a worktree whose prompt is on its way', { receipt, failedSend: {} }, [true, false, false]],
  ['a worktree whose prompt failed', { receipt, failedSend: {}, state }, [false, false, false]],
  ['a finished worktree', { receipt }, [false, true, true]],
  ['a finished worktree already announced', { receipt, notificationSent: true }, [false, true, false]],
  ['nothing', null, [false, false, false]],
])('%s: prompt pending, can be opened, is announced', (_, entry, expected) => {
  const value = entry && { receipt: null, failedSend: null, state: null, notificationSent: false, ...entry } as never;
  expect([recovery.isWorktreePromptPending(value), recovery.canOfferCompletedWorktreeActions(value), recovery.shouldNotifyWorktreeReady(value)])
    .toEqual(expected);
});

test('a finished worktree is announced once', async () => {
  await send('fix it', [], { failedSend: undefined });
  expect(recovery.shouldNotifyWorktreeReady(task())).toBe(true);
  tasks().markNotificationSent('task');
  expect(recovery.shouldNotifyWorktreeReady(task())).toBe(false);
  expect(task()?.receipt?.path).toBe('/worktrees/tree-1');
});

test('a send takes its own copy of the files, with their bytes, and leaves later ones alone', async () => {
  globalThis.FileReader = class {
    result = '';
    onload = () => {};
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((bytes) => {
        this.result = `data:application/octet-stream;base64,${Buffer.from(bytes).toString('base64')}`;
        this.onload();
      });
    }
  } as never;
  const live = [attached('a', { dataUrl: '' }), attached('b')];
  const captured = await captureWorktreeAttachments(live);
  live[1]!.filename = 'renamed.txt';
  Object.assign(live[1]!.uploadState!, { attachmentId: 'changed' });

  expect(captured).toEqual(['a', 'b'].map((id, index) => ({ ...attached(id), file: live[index]!.file, previewUrl: undefined })));
  expect(live[0]!.dataUrl).toBe('');
  expect(resolveWorktreeSendAttachments(captured, [attached('new')])).toBe(captured);
  expect(worktreeSendAttachmentIds(captured, [attached('new')])).toEqual(['a', 'b']);
  expect(resolveWorktreeSendAttachments(null, live)).toBe(live);
  expect(worktreeSendAttachmentIds(null, live)).toEqual(['a', 'b']);

  await expect(captureWorktreeAttachments([attached('gone', { dataUrl: '', file: {} as File })])).rejects.toThrow('Attachment data is unavailable');
});

test('files of a failed send come back after the newer ones, each once, or not at all past twenty', () => {
  useInputStore.setState({ attachedFiles: [attached('b'), attached('new')], stashedAttachmentsByDraft: { before: [attached('a'), attached('c')] } });
  const sent = [attached('a'), attached('a'), attached('b')];
  expect(input().restoreAttachmentsForRetry(sent)).toEqual({ ok: true, restoredCount: 1, totalCount: 3 });
  expect(input().restoreAttachmentsForRetry(sent)).toEqual({ ok: true, restoredCount: 0, totalCount: 3 });
  expect(ids(input().attachedFiles)).toEqual(['b', 'new', 'a']);
  expect(ids(input().stashedAttachmentsByDraft.before)).toEqual(['c']);

  useInputStore.setState({ attachedFiles: crowd(19) });
  expect(input().restoreAttachmentsForRetry([attached('c'), attached('d')])).toEqual({ ok: false, ...overflow } as never);
  expect(input().attachedFiles).toHaveLength(19);
  expect(ids(input().stashedAttachmentsByDraft.before)).toEqual(['c']);
});
