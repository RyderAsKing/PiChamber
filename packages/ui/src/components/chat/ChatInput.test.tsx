import { act, deferred, mount, settle, until } from '@/test-kit/page';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

import { PiRequestError, PiSendUnconfirmedError } from '@/lib/pi/client';
import type { ComposerAutocompletePopupsProps } from './composer/ui/ComposerAutocompletePopups';
import type { ComposerChange, ComposerEditorHandle, ComposerEditorProps } from './composer/editor/ComposerEditor';

/** The editor as the message box sees it: text, a selection, and events. CodeMirror itself needs a real browser. */
let editor: ComposerEditorProps;
let text = '';
let selection = { start: 0, end: 0 };
let focused = 0;
const edit = (from: number, to: number, inserted: string, caret = from + inserted.length, fromPaste = false) => {
  text = text.slice(0, from) + inserted + text.slice(to);
  selection = { start: caret, end: caret };
  editor.onChange({ value: text, selection, fromPaste, insertedText: inserted } satisfies ComposerChange);
};
mock.module('./composer/editor/ComposerEditor', () => ({
  ComposerEditor: ({ ref, ...props }: ComposerEditorProps & { ref: React.Ref<ComposerEditorHandle> }) => {
    editor = props;
    React.useImperativeHandle(ref, () => ({
      focus: () => { focused += 1; }, blur: () => {}, isFocused: () => true, getScrollDOM: () => null,
      getValue: () => text,
      getSelection: () => selection,
      setSelection: (start, end = start) => { selection = { start, end }; },
      selectAll: () => { selection = { start: 0, end: text.length }; },
      insertText: (inserted) => edit(selection.start, selection.end, inserted),
      replaceRange: edit,
    }), []);
    React.useEffect(() => {
      if (text === props.value) return;
      text = props.value;
      selection = { start: text.length, end: text.length };
      // CodeMirror reports every change of its document, also this one.
      props.onChange({ value: text, selection, fromPaste: false, insertedText: text });
    }, [props.value]);
    return null;
  },
}));

let toasts: string[];
const notice = (title: string, options?: { description?: string }) => { toasts.push([title, options?.description].filter(Boolean).join(': ')); };
const toast = { error: notice, info: notice, warning: notice, success: notice };
mock.module('@/components/ui', () => ({ toast }));
mock.module('@/components/ui/toast', () => ({ toast }));
for (const [module, ...names] of [
  ['./ModelControls', 'ModelControls'],
  ['./composer/ui/RevertedMessageDock', 'RevertedMessageDock'],
  ['./composer/ui/ComposerTargetRow', 'ComposerTargetRow'],
  ['./composer/ui/ComposerVoiceVisualizer', 'ComposerVoiceVisualizer'],
] as string[][]) mock.module(module!, () => Object.fromEntries(names.map((name) => [name, () => null])));
mock.module('./composer/ui/ComposerPluginToggles', () => ({ ComposerPluginToggles: () => <p>Plugin switches</p> }));
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => ({ currentTheme: null }), useOptionalThemeSystem: () => null }));
mock.module('@/hooks/useRuntimeAPIs', () => ({ useRuntimeAPIs: () => ({ git }) }));
/** The open menu, if any, with one choice each. */
let menu: ComposerAutocompletePopupsProps;
let menuKeys: string[];
/** Whether the menu has something to pick. */
let menuTakesKeys = true;
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: React.PropsWithChildren) => children,
  DropdownMenuTrigger: ({ children }: React.PropsWithChildren) => children,
  DropdownMenuContent: ({ children }: React.PropsWithChildren) => children,
  DropdownMenuItem: ({ children, onSelect }: React.PropsWithChildren<{ onSelect: () => void }>) => <button type="button" onClick={onSelect}>{children}</button>,
}));
mock.module('./composer/ui/ComposerAutocompletePopups', () => ({
  ComposerAutocompletePopups: (props: ComposerAutocompletePopupsProps) => {
    menu = props;
    React.useImperativeHandle(props.ref, () => ({ handleKeyDown: (key) => { menuKeys.push(key); return menuTakesKeys; } }));
    return props.open ? <p>{`Menu ${props.open}: ${props.query}`}</p> : null;
  },
}));
const dictation = { full: () => {}, available: true, state: 'idle', error: null as string | null, elapsedSeconds: 0, subscribeLevel: () => () => {}, start: async () => {}, cancel: () => {}, finish: async () => { dictation.state = 'idle'; return ' spoken words '; } };
mock.module('@/lib/dictation/use-composer-dictation', () => ({ useComposerDictation: (full: () => void) => { dictation.full = full; return dictation; } }));

const { ChatInput } = await import('./ChatInput');
const { getPiSessionStore } = await import('@/apps/pi-session-store');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { setMobileConnectionUncertain } = await import('@/apps/mobile/mobileRecoveryStatus');
const { createChatDraftIdentity, readChatDraft } = await import('@/lib/chatDraftPersistence');
const { useSessionUIStore } = await import('@/sync/session-ui-store');
const { attachContext, contextFile, useInputStore } = await import('@/sync/input-store');
const { piClient } = await import('@/lib/pi/client');
const { usePluginsStore } = await import('@/plugins/store');
const { resetCommandCatalogForRuntimeSwitch } = await import('@/stores/useCommandCatalogStore');
const { useConfigStore } = await import('@/stores/useConfigStore');
const { useDirectoryStore } = await import('@/stores/useDirectoryStore');
const { useMessageQueueStore } = await import('@/stores/messageQueueStore');
const { useSnippetsStore } = await import('@/stores/useSnippetsStore');
const { useUIStore } = await import('@/stores/useUIStore');
const { useWorktreeCreationStore } = await import('@/stores/useWorktreeCreationStore');

/** Pi's answer when it is asked for the folder's snippets or commands. */
let listSnippets: () => Promise<{ snippets: object[] }>;
let listCommands: () => Promise<{ commands: object[] }>;
piClient.listSnippets = (() => listSnippets()) as never;
piClient.listCommands = (() => listCommands()) as never;

holdWaitsFrom(250);

const ui = () => useSessionUIStore.getState();
const input = () => useInputStore.getState();
const initial = { ui: ui(), input: input() };
const files = () => input().attachedFiles.map((file) => file.filename);
const savedDraft = (sessionId: string | null) => readChatDraft(createChatDraftIdentity(getRuntimeKey(), '/repo', sessionId)).text;
const queued = () => Object.values(useMessageQueueStore.getState().queuedMessages).flat();

/** What reached Pi, in order. */
const sent = () => {
  const seen: Record<string, number> = {};
  return pi.requests.filter((name) => /^(send|runBash|compact|abort)/.test(name)).map((name) => {
    const kind = name.split(':')[0]!;
    const nth = (seen[kind] = (seen[kind] ?? -1) + 1);
    const [fields] = pi.inputs.get(kind as never)![nth] as [Record<string, unknown>];
    return [kind.replace(/^send/, '').toLowerCase(), fields.text ?? fields.command ?? fields.customInstructions ?? ''].join(' ');
  });
};

let pi: FakePi;
let git: object | null;
let page: Awaited<ReturnType<typeof mount>>;
const open = async (sessionId: string | null = 's1') => {
  if (sessionId) ui().setCurrentSession(sessionId, '/repo');
  else ui().openNewSessionDraft({ directoryOverride: '/repo' });
  page = await mount(<ChatInput />);
  await settle();
};
const type = async (typed: string) => {
  for (const character of typed) await act(async () => edit(selection.start, selection.end, character));
  await settle();
};
const write = (whole: string, start = whole.length, end = start) => settle(() => { edit(0, text.length, whole); selection = { start, end }; });
const press = async (combo: string, extra: object = {}) => {
  const keys = combo.split('+');
  const event = {
    key: keys.pop() || '+', ctrlKey: keys.includes('Ctrl'), shiftKey: keys.includes('Shift'), metaKey: false, altKey: false,
    defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation: () => {}, ...extra,
  };
  await act(async () => {
    if (!editor.onKeyDown!(event as never) && event.key.length === 1) edit(selection.start, selection.end, event.key);
  });
  await settle();
};
/** The text, with | around the selection or at the caret. */
const shown = () => selection.start === selection.end
  ? `${text.slice(0, selection.start)}|${text.slice(selection.start)}`
  : `${text.slice(0, selection.start)}|${text.slice(selection.start, selection.end)}|${text.slice(selection.end)}`;
const say = (sessionId: string, name: string, payload: object) => settle(() => pi.emit(name, sessionId, payload as never));
const busy = (what: object = {}) => say('s1', 'session.lifecycle', { state: 'busy', ...what });

beforeEach(async () => {
  pi = new FakePi();
  git = null;
  toasts = [];
  menuKeys = [];
  menuTakesKeys = true;
  dictation.state = 'idle';
  text = '';
  selection = { start: 0, end: 0 };
  setMobileConnectionUncertain(false);
  localStorage.clear();
  getPiSessionStore().clear();
  useSessionUIStore.setState(initial.ui, true);
  useInputStore.setState(initial.input, true);
  useUIStore.setState({ isMobile: false });
  useDirectoryStore.setState({ currentDirectory: '/repo' });
  useMessageQueueStore.setState({ queuedMessages: {}, sendingIds: {}, followUpBehavior: 'queue' });
  useSnippetsStore.getState().resetForRuntimeSwitch();
  listSnippets = async () => ({ snippets: [] });
  resetCommandCatalogForRuntimeSwitch();
  listCommands = async () => ({ commands: [] });
  useWorktreeCreationStore.getState().resetForRuntimeSwitch();
  useConfigStore.setState({ currentProviderId: 'acme', currentModelId: 'large', currentVariant: undefined, modelsMetadata: new Map() });
  pi.add('s1', { messages: [{ id: 'u1', role: 'user', text: 'first', createdAt: 1 }, { id: 'a1', role: 'assistant', text: 'ok', createdAt: 2 }, { id: 'u2', role: 'user', text: 'second', createdAt: 3 }] });
  pi.add('s2');
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  await settle();
  pi.requests = [];
});
afterEach(async () => {
  await page.unmount();
  await settle();
  getPiSessionStore().clear();
  pi.dispose();
});

test('the box itself loads the plugins, and shows their switches once it knows them', async () => {
  usePluginsStore.setState({ entries: {} });
  const answer = deferred<object>();
  Object.assign(piClient, { listPlugins: () => answer.promise });
  await open();
  expect(page.text()).not.toContain('Plugin switches');
  await settle(() => answer.resolve({ plugins: [{
    id: 'agents', enabled: true, state: { on: true }, stateSchema: { on: { type: 'boolean' } },
    contributes: { composerToggles: [{ id: 'switch', state: 'on', label: 'Agents' }] },
  }] }));
  expect(page.text()).toContain('Plugin switches');
});

test('a message is sent once, then the box, its files and its saved draft are empty', async () => {
  await open();
  await type('hello');
  await pass(500);
  expect(savedDraft('s1')).toBe('hello');
  await settle(() => input().addAttachedFile(new File(['x'], 'a.txt', { type: 'text/plain' })));
  await page.click('Send message');
  await settle();
  expect(sent()).toEqual(['prompt hello']);
  expect([text, files(), savedDraft('s1'), toasts]).toEqual(['', [], '', []]);
});

test.each<[behavior: 'queue' | 'steer', running: string, keys: string, expected: string[]]>([
  ['queue', '', 'Enter', ['prompt go']],
  ['queue', '', 'Shift+Enter', []],
  ['queue', 'turn', 'Enter', ['later: go']],
  ['queue', 'turn', 'Ctrl+Enter', ['prompt go']],
  ['steer', '', 'Enter', ['prompt go']],
  ['steer', 'turn', 'Enter', ['steer go']],
  ['steer', 'turn', 'Ctrl+Enter', ['prompt go']],
  ['steer', 'command', 'Enter', ['later: go']],
  ['queue', 'phone', 'Enter', []],
  ['queue', 'phone', 'Ctrl+Enter', ['prompt go']],
  ['queue', 'composing', 'Enter', []],
  ['queue', 'turn', 'button', ['later: go']],
  ['steer', 'turn', 'button', ['steer go']],
  ['steer', 'command', 'button', ['later: go']],
])('follow-ups %s, %s: %s gives %j', async (behavior, running, keys, expected) => {
  if (running === 'turn' || running === 'command') await busy(running === 'command' ? { command: 'review' } : {});
  useUIStore.setState({ isMobile: running === 'phone' });
  useMessageQueueStore.setState({ followUpBehavior: behavior });
  await open();
  await type('go');
  if (keys === 'button') await settle(() => page.select('form')[0]!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  else await press(keys, running === 'composing' ? { isComposing: true } : {});
  await settle();
  expect([...sent(), ...queued().map(({ content }) => `later: ${content}`)]).toEqual(expected);
  expect(text).toBe(expected.length > 0 ? '' : 'go');
  expect(queued().map(({ sendConfig }) => sendConfig?.modelID)).toEqual(expected[0]?.startsWith('later') ? ['large'] : []);
});

test('a follow-up takes its files along, and they are sent with it', async () => {
  await busy();
  await open();
  await type('\n\nlook @a');
  await settle(() => menu.onFileSelect({ name: 'a.ts', path: '/repo/a.ts' } as never));
  await type('and @types/node\n');
  expect(shown()).toBe('\n\nlook @a.ts and @types/node\n|');
  await settle(() => input().addAttachedFile(textFile('a.txt')));
  await page.click('Add follow-up');
  // Pi's tools read `@a.ts` as a name with an @, so a picked file goes as its path.
  expect(queued()).toMatchObject([{ content: 'look a.ts and @types/node', attachments: [{ filename: 'a.txt' }] }]);
  expect([text, files()]).toEqual(['', []]);
  await settle(() => input().addAttachedFile(textFile('b.txt')));
  await page.click('Send now with steering');
  await settle();
  expect(pi.inputs.get('sendSteer')).toHaveLength(1);
  expect(pi.inputs.get('sendSteer')![0]![0]).toMatchObject({ text: 'look a.ts and @types/node', attachments: [{}] });
  expect([queued(), files()]).toEqual([[], ['b.txt']]);
});

test.each<[typed: string, behavior: 'queue' | 'steer', running: boolean, expected: string[]]>([
  ['go', 'queue', false, ['prompt go']],
  ['go', 'steer', false, ['prompt go']],
  ['go', 'steer', true, ['steer go']],
  ['!ls', 'queue', false, ['runbash ls']],
])('%s with follow-ups on %s is sent once, however often Enter is pressed (in a turn: %p)', async (typed, behavior, running, expected) => {
  if (running) await busy();
  useMessageQueueStore.setState({ followUpBehavior: behavior });
  await open();
  await type(typed);
  const answers = (['sendPrompt', 'sendSteer', 'runBash'] as const).map((name) => pi.hold(name));
  await press('Enter');
  await press('Enter');
  // The chat of a first message replaces the empty one, box included.
  await page.unmount();
  page = await mount(<ChatInput />);
  if (typed === 'go') await press('Enter');
  await settle(() => answers.forEach((answer) => answer.release()));
  await settle();
  expect([sent(), queued(), text]).toEqual([expected, [], '']);
  // The same words can go out again afterwards.
  await type(typed);
  await press('Enter');
  expect(sent().length + queued().length).toBe(2);
});

test('text for Pi is a file the user sees, beside a message or in a new chat', async () => {
  await open();
  await settle(() => attachContext('page-console.md', 'an error'));
  expect(files()).toEqual(['page-console.md']);
  await settle(() => ui().openNewSessionDraft({ directoryOverride: '/repo', files: [contextFile('pr-7-diff.md', 'a diff')] }));
  expect(files()).toEqual(['pr-7-diff.md']);
  await type('review');
  await press('Enter');
  await until(() => sent().length > 0);
  expect([sent(), pi.inputs.get('sendPrompt')?.map(([prompt]) => (prompt as { attachments: unknown[] }).attachments.length)]).toEqual([['prompt review'], [1]]);
});

test('a first message opens its session once, and the box waits meanwhile', async () => {
  await open(null);
  await type('hello');
  const made = pi.hold('createSession');
  await page.click('Send message');
  await until(() => pi.requests.some((name) => name.startsWith('createSession')));
  expect(page.find('Creating session…').disabled).toBe(true);
  await press('Enter');
  await settle(() => made.release());
  await until(() => sent().length > 0 && text === '');
  expect(pi.requests.filter((name) => name.startsWith('createSession'))).toHaveLength(1);
  expect([sent(), text, ui().newSessionDraft.open]).toEqual([['prompt hello'], '', false]);
});

test('Esc says it must be pressed again; Stop ends the turn at once', async () => {
  await busy();
  await open();
  const usual = editor.placeholder;
  await settle(() => ui().armAbortPrompt());
  expect(editor.placeholder).toBe('Press Esc again to stop');
  await settle(() => ui().clearAbortPrompt());
  expect(editor.placeholder).toBe(usual);
  await page.click('Stop generating');
  expect(sent()).toEqual(['abortsession ']);
});

test('a waiting follow-up is sent now on its own, once, and leaves what is being typed', async () => {
  await busy();
  await open();
  await type('later');
  await press('Enter');
  await type('typing');
  useConfigStore.setState({ currentModelId: 'other' });
  pi.requests = [];
  const answer = pi.hold('sendSteer');
  await page.click('Send now with steering');
  expect(queued()[0]?.deliveryAttempt).toMatchObject({ kind: 'steer', operationId: queued()[0]!.id });
  expect(page.lines()).toContain('Sending…');
  await settle(() => answer.release());
  expect(sent()).toEqual(['steer later']);
  expect(pi.inputs.get('setModel')?.at(-1)?.[0] ?? 'large').toBe('large');
  expect([queued(), text]).toEqual([[], 'typing']);

  pi.fail('sendSteer', new PiRequestError('PI_ERROR', 'Pi said no.', 400));
  useMessageQueueStore.setState({ followUpBehavior: 'queue' });
  await press('Enter');
  await page.click('Send now with steering');
  expect(queued()).toMatchObject([{ content: 'typing', sendFailed: true }]);
  pi.fail('sendSteer', new PiSendUnconfirmedError('PI_TIMEOUT', 'No answer.'));
  await page.click('Send now with steering');
  expect(page.all('Check delivery status')).toHaveLength(1);
  expect(toasts).toEqual(['Pi said no.', 'Follow-up status uncertain. Check status before retrying.']);
});

test('a /compact that Pi refuses keeps its instructions, typed or waiting', async () => {
  await open();
  pi.fail('compactSession', new Error('Nothing to compact.'), true);
  await type('/compact keep names');
  await press('Enter');
  expect([text, toasts]).toEqual(['/compact keep names', ['Nothing to compact.']]);
  await press('Enter');
  expect([sent().length, text]).toEqual([2, '']);

  await busy();
  await type('/compact keep dates');
  await press('Enter');
  pi.fail('compactSession', new Error('Nothing to compact.'), true);
  await page.click('Send now with steering');
  expect(queued()).toMatchObject([{ content: '/compact keep dates', sendFailed: true }]);
  await page.click('Send now with steering');
  expect(queued()).toEqual([]);
});

test('a waiting follow-up sent now goes out as it was written, whatever the box holds', async () => {
  await busy();
  listSnippets = async () => ({ snippets: snippet });
  await open();
  for (const waiting of ['bye #sig ', '/compact ']) { await type(waiting); await press('Enter'); }
  await type('!ls');
  for (const button of page.all('Send now with steering').reverse()) { await settle(() => button.click()); await settle(); }
  expect([sent().sort(), queued(), text, page.has('Run command')]).toEqual([['compactsession ', 'steer bye Best, R '], [], 'ls', true]);
});

test('a waiting follow-up taken back for editing keeps what is being typed, and is a message again', async () => {
  await busy();
  await open();
  const editLater = async (typed: string) => {
    await type('later');
    await press('Enter');
    await type(typed);
    await page.click('Edit follow-up');
    await settle();
    const now = [text, queued(), page.has('Run command')];
    await write('');
    return now;
  };
  expect(await editLater('')).toEqual(['later', [], false]);
  expect(await editLater('typing')).toEqual(['later\n\ntyping', [], false]);
  expect(await editLater('!ls')).toEqual(['later\n\n!ls', [], false]);
});

test('a new chat on the branch that is checked out already is sent at the first press', async () => {
  git = {
    checkIsGitRepository: async () => false,
    getGitBranches: async () => ({ all: ['main'], current: 'main' }),
    getGitStatus: async () => ({ current: 'main', files: [] }),
  };
  ui().openNewSessionDraft({ directoryOverride: '/repo', branchIntent: { runtimeKey: getRuntimeKey(), directory: '/repo', branch: 'main' } as never });
  page = await mount(<ChatInput />);
  await settle();
  await type('hello');
  await press('Enter');
  await until(() => sent().length > 0);
  expect(sent()).toEqual(['prompt hello']);
});

test('a send that ends in one session leaves the box of the session on screen alone', async () => {
  const answer = pi.hold('sendPrompt');
  await open();
  await type('hello');
  await press('Enter');
  await settle(() => ui().setCurrentSession('s2', '/repo'));
  await type('@READ');
  await settle(() => menu.onFileSelect({ name: 'README', path: '/repo/README' } as never));
  const confirmed = () => [...editor.languageContext.confirmedMentions];
  await settle(() => answer.release());
  expect([shown(), confirmed(), savedDraft('s1')]).toEqual(['@README |', ['README'], '']);
  await settle(() => ui().setCurrentSession('s1', '/repo'));
  await settle(() => ui().setCurrentSession('s2', '/repo'));
  await settle();
  expect(confirmed()).toEqual(['README']);
});

test.each<[error: Error, says: string[]]>([
  [new PiRequestError('PI_ERROR', 'Pi said no.', 400), ['Pi said no.']],
  [new Error('413 Payload Too Large'), ['Attachments are too large to send. Please try reducing the number or size of images.']],
  [new Error('Failed to fetch'), ['Failed to send attachments. Try fewer files or smaller images.']],
  [new Error('the runtime changed'), ['Message failed to send. Attachments remain available.']],
])('a send that fails (%s) keeps the text, its files and its draft', async (error, says) => {
  pi.fail('sendPrompt', error);
  await open();
  await type('hello');
  await settle(() => input().addAttachedFile(textFile('a.txt')));
  await page.click('Send message');
  await settle();
  await pass(500);
  expect([text, files(), savedDraft('s1'), toasts]).toEqual(['hello', ['a.txt'], 'hello', says]);
});

test.each([
  ['the box is empty again, also where it was opened anew', '', ''],
  ['words typed over it meanwhile stay', 'more', 'more'],
])('once Pi has the message %s', async (_, typed, left) => {
  const answer = pi.hold('sendPrompt');
  await open();
  await type('hello');
  await page.click('Send message');
  expect(text).toBe('hello');
  // The transcript replaces the empty chat, so the box is a new one by now.
  await page.unmount();
  page = await mount(<ChatInput />);
  await settle();
  await type(typed);
  await settle(() => answer.release());
  await pass(500);
  expect([text, savedDraft('s1')]).toEqual([left, left]);
});

test('each session keeps its own text, saved as the page is left', async () => {
  await open();
  await type('for one');
  const undoable = editor.draftKey;
  await settle(() => ui().setCurrentSession('s2', '/repo'));
  expect([text, editor.draftKey === undoable]).toEqual(['', false]);
  await type('for two');
  await settle(() => window.dispatchEvent(new Event('pagehide')));
  expect([savedDraft('s1'), savedDraft('s2')]).toEqual(['for one', 'for two']);
  await settle(() => ui().setCurrentSession('s1', '/repo'));
  await settle();
  expect(shown()).toBe('|for one|');
});

test.each([['!ls', 'Output sent to the model'], ['!!ls', 'Output not sent to the model']])('%s is still a shell command in a chat that is opened again, also on a new page', async (typed, says) => {
  await open();
  await type(typed);
  await settle(() => ui().setCurrentSession('s2', '/repo'));
  expect(page.has(says)).toBe(false);
  await settle(() => ui().setCurrentSession('s1', '/repo'));
  await settle();
  expect([text, page.has(says)]).toEqual(['ls', true]);
  await page.unmount();
  page = await mount(<ChatInput />);
  await settle();
  expect([text, page.has(says)]).toEqual(['ls', true]);
  await page.click('Run command');
  await settle();
  expect([sent(), savedDraft('s1')]).toEqual([['runbash ls'], '']);
});

test.each<[name: string, act: () => unknown, says: string]>([
  ['no model is chosen', () => useConfigStore.setState({ currentModelId: '' }), 'Select a provider and model before sending a message.'],
  ['the phone has lost its server', () => setMobileConnectionUncertain(true), 'Connection lost. Waiting to reconnect — your draft is kept.'],
  ['a file is still on its way', () => { pi.hold('uploadAttachment'); void input().addAttachedFile(textFile('a.txt')); }, 'Uploading attachments…'],
  ['a file could not be uploaded', () => { pi.fail('uploadAttachment', new Error('no')); void input().addAttachedFile(textFile('a.txt')); }, 'Retry or remove failed attachments'],
])('nothing is sent or queued while %s', async (_, happen, says) => {
  await open();
  await type('hello');
  await settle(happen);
  await settle();
  expect(page.select('button[type=submit]')[0]!.disabled).toBe(true);
  await press('Enter');
  expect([sent(), queued(), text, toasts]).toEqual([[], [], 'hello', [says]]);
});

test.each<[typed: string, keys: string[], mode: string | null, left: string]>([
  ['!ls', [], 'Output sent to the model', 'ls|'],
  ['!!ls', [], 'Output not sent to the model', 'ls|'],
  ['a!', [], null, 'a!|'],
  ['!ls', ['Escape'], null, 'ls|'],
  ['!', ['Backspace'], null, '|'],
  ['!!', ['Backspace'], 'Output sent to the model', '|'],
  ['!!', ['Backspace', 'Backspace'], null, '|'],
])('%s then %j: shell mode is %s', async (typed, keys, mode, left) => {
  await open();
  await type(typed);
  for (const key of keys) await press(key);
  expect(page.lines().filter((line) => line.startsWith('Output'))).toEqual(mode ? [mode] : []);
  expect(shown()).toBe(left);
});

test('a shell command runs without a model, even during a turn, but not with files', async () => {
  useConfigStore.setState({ currentModelId: '' });
  await open();
  await type('!!ls');
  await settle(() => input().addAttachedFile(textFile('a.txt')));
  await press('Enter');
  expect([sent(), toasts]).toEqual([[], ['Remove attachments to run a shell command.']]);
  await page.click('Remove a.txt');
  await page.click('Run command');
  expect(sent()).toEqual(['runbash ls']);
  expect(pi.inputs.get('runBash')![0]![0]).toMatchObject({ sessionId: 's1', excludeFromContext: true });
  expect(text).toBe('');
});

test.each<[typed: string, where: 'open' | 'draft', allowed: boolean]>([
  ['/capture src', 'open', true],
  ['/capture', 'draft', true],
  ['/review main', 'open', false],
  ['/skill:deploy', 'open', false],
  ['/unknown', 'open', false],
  ['hello', 'open', false],
  [' /capture', 'open', false],
  ['/CAPTURE', 'open', false],
  ['/capture\nmore', 'open', false],
])('%s without a model (%s): allowed=%s', async (typed, where, allowed) => {
  listCommands = async () => ({
    commands: [
      { name: 'capture', source: 'extension', description: 'Run capture extension' },
      { name: 'review', source: 'prompt', description: 'Prompt template' },
      { name: 'deploy', source: 'skill', description: 'Deploy skill' },
    ],
  });
  menuTakesKeys = false;
  useConfigStore.setState({ currentProviderId: '', currentModelId: '', currentVariant: 'medium' });
  await open(where === 'draft' ? null : 's1');
  await write(typed);
  const submit = page.select('button[type=submit]')[0]!;
  expect(submit.disabled).toBe(!allowed);
  await press('Enter');
  if (allowed) {
    expect([sent(), text, toasts]).toEqual([[`prompt ${typed}`], '', []]);
    expect(pi.requests.filter((r) => r.startsWith('setModel') || r.startsWith('setThinking'))).toEqual([]);
  } else {
    expect([sent(), text, toasts]).toEqual([[], typed, ['Select a provider and model before sending a message.']]);
  }
});

test('a registered extension command without a model refuses attachments, and follow-ups queue while busy', async () => {
  listCommands = async () => ({
    commands: [{ name: 'capture', source: 'extension' }],
  });
  menuTakesKeys = false;
  useConfigStore.setState({ currentProviderId: '', currentModelId: '', currentVariant: undefined });
  await open();
  await write('/capture');
  await settle(() => input().addAttachedFile(textFile('a.txt')));
  expect(page.select('button[type=submit]')[0]!.disabled).toBe(true);
  await press('Enter');
  expect([sent(), toasts]).toEqual([[], ['Select a provider and model before sending a message.']]);

  toasts = [];
  await page.click('Remove a.txt');
  await busy({ command: '/other' });
  await write('/capture now');
  await press('Enter');
  expect([queued().map(({ content }) => content), toasts]).toEqual([['/capture now'], []]);
  await busy();
  await page.click('Steer');
  expect([sent(), queued(), toasts]).toEqual([['steer /capture now'], [], []]);

  // The model may still be loading, so a normal follow-up waits for it in the queue.
  await write('hello');
  await press('Enter');
  expect([queued().map(({ content }) => content), text, toasts]).toEqual([['hello'], '', []]);
});

test.each<[typed: string, where: 'idle' | 'busy' | 'new', reached: string[], left: string, says: string[]]>([
  ['/compact keep names', 'idle', ['compactsession keep names'], '', []],
  ['/compact ', 'busy', ['later: /compact '], '', []],
  ['/review main', 'idle', ['prompt /review main'], '', []],
  ['/timeline ', 'idle', [], '', []],
  ['/timeline ', 'busy', [], '', []],
  ['/undo ', 'new', [], '/undo ', ['Open a session to use /undo.']],
  ['!ls', 'busy', ['runbash ls'], '', []],
])('%s in a session that is %s goes where it can run', async (typed, where, reached, left, says) => {
  if (where === 'busy') await busy();
  if (typed !== '/review main') useConfigStore.setState({ currentModelId: '' });
  await open(where === 'new' ? null : 's1');
  await type(typed);
  if (typed === '!ls') await page.click('Run command');
  else await press('Enter');
  expect([[...sent(), ...queued().map(({ content }) => `later: ${content}`)], text, toasts]).toEqual([reached, left, says]);
  expect(useUIStore.getState().isTimelineDialogOpen).toBe(typed.startsWith('/timeline'));
  useUIStore.setState({ isTimelineDialogOpen: false });
});

test.each<[before: string, start: number, end: number, key: string, after: string]>([
  ['a foo b', 2, 5, '`', 'a `|foo|` b'],
  ['a foo b', 2, 5, '(', 'a (|foo|) b'],
  ['a foo b', 2, 5, '[', 'a [|foo|] b'],
  ['a foo b', 2, 5, '{', 'a {|foo|} b'],
  ['a foo b', 2, 5, '"', 'a "|foo|" b'],
  ['a foo b', 2, 5, "'", "a '|foo|' b"],
  ['a foo b', 2, 5, '*', 'a *|foo|* b'],
  ['a foo b', 2, 5, '_', 'a _|foo|_ b'],
  ['a foo b', 2, 5, '~', 'a ~|foo|~ b'],
  ['a foo b', 2, 5, 'x', 'a x| b'],
  ['a foo b', 2, 2, '(', 'a (|foo b'],
  ['``', 2, 2, '`', '```\n|\n```'],
  ['see:\n``', 7, 7, '`', 'see:\n```\n|\n```'],
  ['x``', 3, 3, '`', 'x```|'],
  ['`', 1, 1, '`', '``|'],
])('%j selected %d to %d, then %s', async (before, start, end, key, after) => {
  await open();
  await write(before, start, end);
  await press(key);
  expect(shown()).toBe(after);
});

test('Up recalls earlier messages and Down comes back to what was being typed', async () => {
  await open();
  await write('draft', 0);
  const seen: string[] = [];
  for (const key of ['Up', 'Up', 'Up', 'Down', 'Up']) { await press(`Arrow${key}`); seen.push(shown()); }
  expect(seen).toEqual(['|second', '|first', '|first', '|first', '|first']);
  for (const key of ['Down', 'Down', 'Down']) { await write(text); await press(`Arrow${key}`); seen.push(shown()); }
  expect(seen.slice(5)).toEqual(['second|', 'draft|', 'draft|']);
  await write('draft', 2);
  await press('ArrowUp');
  expect(shown()).toBe('dr|aft');

  // Emptying or editing what was recalled leaves the history: Up starts at the
  // newest again, and neither the edit nor the draft is lost.
  await write('draft', 0);
  const afterEdit: string[] = [];
  for (const [edit, caret, key] of [[null, 0, 'Up'], ['', 0, 'Up'], ['', 0, 'Down'], [null, 5, 'Down'], ['', 0, 'Up'], ['mine', 4, 'Down'], ['mine', 0, 'Up'], ['second', 6, 'Down']] as const) {
    if (edit !== null) await write(edit, caret);
    await press(`Arrow${key}`);
    afterEdit.push(shown());
  }
  expect(afterEdit).toEqual(['|second', '|second', 'draft|', 'draft|', '|second', 'mine|', '|second', 'mine|']);

  // A recalled message is a message, also when the box was at a shell command,
  // which Down brings back as one.
  await write('');
  await type('!!ls');
  await write('ls', 0);
  await press('ArrowUp');
  expect([shown(), page.has('Run command')]).toEqual(['|second', false]);
  await write('second', 6);
  await press('ArrowDown');
  expect([shown(), page.has('Run command')]).toEqual(['ls|', true]);
  await press('Enter');
  expect(sent()).toEqual(['runbash ls']);

  await write('draft', 0);
  await press('ArrowUp');
  await settle(() => ui().setCurrentSession('s2', '/repo'));
  await press('ArrowDown');
  expect(shown()).toBe('|');
});

test('a menu opens for what is typed, takes the keys, and puts the choice in', async () => {
  await open();
  await type('see @src');
  expect([menu.open, menu.query]).toEqual(['mention', 'src']);
  for (const key of ['ArrowDown', 'Tab', 'Escape', 'Enter']) await press(key);
  expect([menuKeys, sent()]).toEqual([['ArrowDown', 'Tab', 'Escape', 'Enter'], []]);
  await settle(() => menu.onFileSelect({ name: 'a.ts', path: '/repo/src/a.ts' } as never));
  expect([shown(), menu.open]).toEqual(['see @src/a.ts |', null]);

  await settle(() => menu.onFileSelect({ name: 'b.ts', path: '/repo/src/b.ts', relativePath: ' lib/b.ts ' } as never));
  expect(shown()).toBe('see @lib/b.ts |');

  await type('#he');
  expect([menu.open, menu.query]).toEqual(['snippet', 'he']);
  await press('Enter');
  await settle(() => menu.onSnippetSelect('header'));
  await settle();
  expect(shown()).toBe('see @lib/b.ts #header |');
  await write('/re');
  expect([menu.open, menu.query]).toEqual(['command', 're']);
  await press('Enter');
  await settle(() => menu.onCommandSelect({ name: 'review', invocationName: 'skill:review' } as never));
  await settle(80);
  expect([shown(), menu.open, menuKeys.length]).toEqual(['/skill:review |', null, 6]);
  await write('/re the tests', 3);
  await settle(() => menu.onCommandSelect({ name: 'review', invocationName: 'review' } as never));
  await settle(80);
  expect(shown()).toBe('/review |the tests');

  menuTakesKeys = false;
  await write('fix #123 in @lib/b.ts');
  await press('Enter');
  menuTakesKeys = true;
  expect(sent()).toEqual(['prompt fix #123 in lib/b.ts']);
});

const snippet = [{ id: 'sig', name: 'sig', content: 'Best, R', scope: 'global' }];
test('a snippet is written out in the message that is sent', async () => {
  const list = deferred<{ snippets: object[] }>();
  listSnippets = () => list.promise;
  await open();
  await type('bye #sig @');
  // A picked file is not a snippet, whatever its name.
  await settle(() => menu.onFileSelect({ name: '#sig.md', path: '/repo/#sig.md' } as never));
  // The message waits for the list, once however often Enter is pressed.
  await press('Enter');
  await press('Enter');
  expect([sent(), text]).toEqual([[], 'bye #sig @#sig.md ']);
  await settle(() => list.resolve({ snippets: snippet }));
  expect(sent()).toEqual(['prompt bye Best, R ./#sig.md ']);
  expect(text).toBe('');
});

test('a first message that waits for its snippets still starts its own chat when another one is opened', async () => {
  const list = deferred<{ snippets: object[] }>();
  listSnippets = () => list.promise;
  await open(null);
  await type('bye #sig ');
  await press('Enter');
  await settle(() => ui().setCurrentSession('s1', '/repo'));
  await settle(() => list.resolve({ snippets: snippet }));
  await until(() => sent().length > 0);
  expect(sent()).toEqual(['prompt bye Best, R ']);
  expect(pi.requests.filter((name) => name.startsWith('createSession'))).toHaveLength(1);
  expect(pi.requests).not.toContain('sendPrompt:s1');
  expect(ui().currentSessionId).toBe('s1');
});

test.each<[how: string, prepare: () => void, reached: string[], kept: string[], said: string[], typed?: string]>([
  ['is made', () => {}, ['prompt fix @a.ts'], [], ['Worktree queued']],
  ['is made for a shell command that fails', () => pi.fail('runBash', new Error('no')), ['runbash ls'], ['!ls'], ['Worktree queued', 'Prompt failed to send: Your prompt was kept in Background tasks. Use Restore draft to retry.'], '!ls'],
  ['cannot be made', () => { git = null; }, [], ['fix @a.ts', 'a.txt'], ['Worktree queued', 'Worktree creation failed: Your prompt was kept in Background tasks. Use Restore draft to retry.']],
  ['is made but Pi refuses the message', () => pi.fail('sendPrompt', new Error('no')), ['prompt fix @a.ts'], ['fix @a.ts', 'a.txt'], ['Worktree queued', 'Prompt failed to send: Your prompt was kept in Background tasks. Use Restore draft to retry.']],
])('a first message for a new worktree leaves the box free, and the worktree %s', async (_, prepare, reached, kept, said, typed = 'fix @a.ts') => {
  const made = deferred();
  git = {
    checkIsGitRepository: async () => false,
    getGitWorktreeBootstrapStatus: async () => ({ status: 'ready', phase: 'setup-ready' }),
    validateGitWorktree: async () => ({ ok: true, errors: [] }),
    createGitWorktree: async () => {
      await made.promise;
      return { name: 'tree', branch: 'tree', path: '/worktrees/tree', bootstrapStatus: { status: 'ready', phase: 'setup-ready' } };
    },
  };
  prepare();
  ui().openNewSessionDraft({
    directoryOverride: '/repo',
    worktreeIntent: { runtimeKey: getRuntimeKey(), projectRoot: '/repo', sourceDirectory: '/repo', startRef: 'main' },
  });
  const task = ui().newSessionDraft.id!;
  page = await mount(<ChatInput />);
  await settle();
  await type(typed);
  if (typed !== '!ls') await settle(() => input().addAttachedFile(textFile('a.txt')));
  await page.click(typed === '!ls' ? 'Run command' : 'Send message');
  await until(() => toasts.length > 0);
  expect([text, files(), sent()]).toEqual(['', [], []]);
  expect(ui().newSessionDraft).toMatchObject({ open: true, worktreeIntent: null });
  await type('next');
  const focusedBefore = focused;
  await settle(() => made.resolve());
  await until(() => toasts.length === said.length && (reached.length === 0 || sent().length > 0));
  expect([sent(), text, toasts, focused]).toEqual([reached, 'next', said, focusedBefore]);
  const left = useWorktreeCreationStore.getState().getEntryByKey(task)?.failedSend;
  expect(left ? [left.prompt, ...left.attachments.map(({ filename }) => filename)] : []).toEqual(kept);
});

const textFile = (name: string) => new File(['x'], name, { type: 'text/plain' });
const picture = (name: string) => new File(['x'], name, { type: 'image/png' });
const long = '@'.repeat(16_001);
const paste = (pasted: string, pictures: File[] = [], itemsOnly = false) => settle(async () => {
  const event = {
    defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
    clipboardData: {
      getData: () => pasted, files: itemsOnly ? [] : pictures,
      items: [...pictures, textFile('other.txt')].map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    },
  };
  editor.onPaste!(event as never);
  // Without the page's own handling the browser inserts the text.
  if (!event.defaultPrevented) edit(selection.start, selection.end, pasted, undefined, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test.each<[name: string, before: [string, number, number], pasted: Parameters<typeof paste>, after: string, attached: string[]]>([
  ['text', ['a  b', 2, 2], ['x'], 'a x| b', []],
  ['a link over words', ['see docs now', 4, 8], [' https://x.dev '], 'see [docs](https://x.dev)| now', []],
  ['text just short enough', ['', 0, 0], [long.slice(1)], `${long.slice(1)}|`, []],
  ['very long text', ['hi', 2, 2], [long], 'hi|', ['pasted-text.txt']],
  ['words with an @', ['', 0, 0], ['ask @src/a'], 'ask @src/a|', []],
  ['a very long link over words', ['see docs now', 4, 8], [`https://x.dev/${long}`], 'see |docs| now', ['pasted-text.txt']],
  ['a picture', ['see', 3, 3], ['', [picture('cat.png')]], 'see [cat.png]|', ['cat.png']],
  ['a picture without a name of its own', ['', 0, 0], ['', [picture('image.png')], true], '[image-1.png]|', ['image-1.png']],
  ['two pictures and text', ['', 0, 0], ['look', [picture('a.png'), picture('b.png')]], 'look [a.png] [b.png]|', ['a.png', 'b.png']],
  ['a picture and very long text', ['', 0, 0], [long, [picture('cat.png')]], '[cat.png]|', ['pasted-text.txt', 'cat.png']],
])('pasting %s', async (_, [before, start, end], pasted, after, attached) => {
  await open();
  await write(before, start, end);
  await paste(...pasted);
  expect(shown()).toBe(after);
  expect(files().sort()).toEqual([...attached].sort());
  expect(menu.open).toBeNull();
  const kept = input().attachedFiles.find((file) => file.filename === 'pasted-text.txt');
  if (kept) expect(await (kept.file as File).text()).toBe(pasted[0]);
});

test.each([
  ['!/usr/bin/env', 'Output sent to the model', '/usr/bin/env|'],
  ['!!ls', 'Output not sent to the model', 'ls|'],
])('pasting %s is a shell command, without a menu', async (pasted, mode, after) => {
  await open();
  await paste(pasted);
  expect([shown(), menu.open, page.lines().filter((line) => line.startsWith('Output'))]).toEqual([after, null, [mode]]);
});

test.each([
  ['is refused', async () => false],
  ['cannot be read', async () => { throw new Error('no'); }],
])('very long text that %s as a file is said, and not pasted either', async (_, addAttachedFile) => {
  useInputStore.setState({ addAttachedFile });
  await open();
  await paste(long);
  expect([text, toasts]).toEqual(['', ['Failed to attach pasted text as file']]);
});

test('nothing is caught from the clipboard or a drag with nowhere to send it', async () => {
  page = await mount(<ChatInput />);
  await paste(long, [picture('cat.png')]);
  await drag('dragenter', { files: [textFile('a.txt')] });
  await drag('drop', { files: [textFile('a.txt')] });
  expect([files(), overlay()]).toEqual([[], []]);
});

const drag = (type: string, data: { types?: string[]; data?: Record<string, string>; files?: File[]; items?: Array<File | null> }) => settle(async () => {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer: {
    types: data.types ?? [...Object.keys(data.data ?? {}), ...(data.files ? ['Files'] : [])],
    files: data.files ?? [],
    items: (data.items ?? []).map((file) => ({ kind: file ? 'file' : 'string', getAsFile: () => file })),
    getData: (name: string) => { if (type !== 'drop' && name !== 'text/plain') throw new Error('not yet'); return data.data?.[name] ?? ''; },
  } });
  page.select('[data-composer-card]')[0]!.dispatchEvent(event);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return event.defaultPrevented;
});
const overlay = () => page.lines().filter((line) => line.startsWith('Drop'));
const internal = 'application/x-pichamber-file-path';

test.each<[name: string, dragged: Parameters<typeof drag>[1], target: string[], after: string, attached: string[]]>([
  ['files', { files: [textFile('a.txt'), textFile('b.txt')] }, ['Drop files here to attach'], 'see| it', ['a.txt', 'b.txt']],
  ['files only listed as items', { types: ['Files'], items: [null, textFile('a.txt')] }, ['Drop files here to attach'], 'see| it', ['a.txt']],
  ['a file of the tree', { data: { [internal]: 'src/a.ts' } }, ['Drop to insert as mention'], 'see @src/a.ts| it', []],
  ['a file of an editor', { types: ['application/vnd.code.tree.x'] }, [], 'see| it', []],
  ['a list of links', { types: ['text/uri-list'] }, [], 'see| it', []],
  ['a path as text', { data: { 'text/plain': '"/repo/a.ts"' } }, [], 'see| it', []],
  ['paths in JSON', { data: { 'text/plain': '{"a":[{"b":"file:///repo/a.ts"}]}' } }, [], 'see| it', []],
  ['words', { data: { 'text/plain': 'a/b c' } }, [], 'see| it', []],
])('dragging in %s', async (_, dragged, target, after, attached) => {
  await open();
  await write('see it', 3);
  expect(await drag('dragenter', dragged)).toBe(target.length > 0);
  expect(overlay()).toEqual(target);
  await drag('dragleave', dragged);
  expect(overlay()).toEqual([]);
  await drag('dragover', dragged);
  expect(await drag('drop', dragged)).toBe(target.length > 0);
  expect([shown(), files(), overlay()]).toEqual([after, attached, []]);
});

test.each<[device: string, chat: string, takesFocus: boolean]>([
  ['phone', 'the draft the app starts on', false],
  ['phone', 'a new session', true],
  ['phone', 'an open session', false],
  ['desktop', 'the draft the app starts on', true],
  ['desktop', 'an open session', true],
])('on a %s, %s takes the focus: %p', async (device, chat, takesFocus) => {
  useUIStore.setState({ isMobile: device === 'phone' });
  if (chat === 'an open session') ui().setCurrentSession('s1', '/repo');
  else ui().openNewSessionDraft({ directoryOverride: '/repo', automatic: chat !== 'a new session' });
  const focusedBefore = focused;
  page = await mount(<ChatInput />);
  await settle();
  expect(focused > focusedBefore).toBe(takesFocus);
});

test.each([
  ['a phone', true, 's1', false],
  ['a desktop', false, 's1', false],
  ['nowhere to send to', false, null, true],
])('files are picked with one button on %s', async (_, isMobile, sessionId, disabled) => {
  useUIStore.setState({ isMobile });
  if (sessionId) await open();
  else { page = await mount(<ChatInput />); await settle(); }
  expect(page.find('Add attachment').disabled).toBe(disabled);
  const [picker] = page.select('input[type=file]');
  expect(picker!.getAttribute('accept')).toContain('image/png,image/jpeg');
  expect((picker as unknown as HTMLInputElement).multiple).toBe(true);
  if (!sessionId) return;
  let asked = 0;
  picker!.click = () => { asked += 1; };
  await page.click('Add attachment');
  if (!isMobile) { await page.click('Attach files'); await settle(); }
  expect(asked).toBe(1);
  Object.assign(picker!, { files: [textFile('a.txt')] });
  await settle(() => picker!.dispatchEvent(new Event('change', { bubbles: true })));
  await settle();
  expect([files(), (picker as unknown as HTMLInputElement).value]).toEqual([['a.txt'], '']);
});

test('a file the model cannot read is pointed out, again when the model changes', async () => {
  const model = (name: string, kinds: string[]) => settle(() => useConfigStore.setState({
    currentModelId: name,
    // A model its provider lists has its details put together anew each time they are asked for.
    providers: [{ id: 'acme', name: 'Acme', models: [{ id: name, name }] }] as never,
    modelsMetadata: new Map([[`acme/${name}`, { id: name, name, modalities: { input: kinds } }]]) as never,
  }));
  await open();
  await model('Plain', ['text']);
  await paste('', [picture('cat.png')]);
  const warned = 'Plain does not support Image input required by cat.png. You can still send the message, but these attachments may be ignored.';
  expect(toasts).toEqual([warned]);
  await type('x');
  await model('Eyes', ['text', 'image']);
  expect(toasts).toEqual([warned]);
  await model('Plain', ['text']);
  expect(toasts).toEqual([warned, warned]);
});

test.each<[name: string, act: () => unknown, after: string]>([
  ['a starter', () => input().requestStarterInsert('Explain this'), 'Explain this |my text'],
  ['a comment added to the chat', () => input().setPendingInputText('more', 'append'), 'my text\n\nmore\n\n|'],
  ['a mention added to the chat', () => input().setPendingInputText('@a.ts', 'append-inline'), 'my text @a.ts |'],
  ['a replacement', () => input().setPendingInputText('new'), 'new|'],
  ['an undone message, which never replaces text', () => input().setPendingRevertText('old'), 'my text|'],
  ['dictation', () => { dictation.state = 'recording'; }, 'my text spoken words|'],
  ['an extension writing', () => pi.emit('extension.editor', 's1', { text: ' pasted', mode: 'paste' }), 'my text pasted|'],
  ['a shell command an extension writes, in shell mode,', () => pi.emit('extension.editor', 's1', { text: '!ls' }), 'ls|'],
  ['an extension replacing', () => pi.emit('extension.editor', 's1', { text: 'theirs' }), 'theirs|'],
])('%s goes where it belongs', async (name, happen, after) => {
  await open();
  await write('my text');
  if (name === 'dictation') await page.click('Start dictation');
  await settle(happen);
  await settle(80);
  if (name === 'dictation') {
    await page.render(<ChatInput scrollToBottom={() => {}} />);
    await page.click('Finish dictation');
    await page.render(<ChatInput />);
  }
  expect(shown()).toBe(after);
});

test('a dictation that has reached its longest is finished by itself', async () => {
  await open();
  await write('my text');
  await page.click('Start dictation');
  await settle(() => dictation.full());
  await settle(80);
  expect([shown(), toasts]).toEqual(['my text spoken words|', ['Dictation stops after five minutes. Your words so far are being transcribed.']]);
});

test('dictated words go to the chat they were finished in, and replace nothing there', async () => {
  const words = deferred<string>();
  const { finish } = dictation;
  dictation.finish = () => words.promise.then((said) => { dictation.state = 'idle'; return said; });
  await open();
  await write('one', 0, 3);
  await page.click('Start dictation');
  dictation.state = 'recording';
  await settle(() => ui().setCurrentSession('s2', '/repo'));
  await settle(() => input().setPendingInputText('two'));
  await page.click('Finish dictation');
  await settle(() => ui().setCurrentSession('s1', '/repo'));
  await settle(() => words.resolve('said'));
  await settle(80);
  dictation.finish = finish;
  expect([text, savedDraft('s2')]).toEqual(['one', 'two said']);
});

test('an extension that watches the draft is told of it, after a pause, while the page is in use', async () => {
  const drafts = () => (pi.inputs.get('updateExtensionDraft') ?? []).map(([draft]) => (draft as { text: string }).text);
  const watch = (enabled: boolean) => say('s1', 'extension.editor.track', { enabled });
  await open();
  await type('a');
  await pass(250);
  expect(drafts()).toEqual([]);
  await watch(true);
  expect(drafts()).toEqual(['a']);
  await type('bcd');
  await pass(249);
  expect(drafts()).toEqual(['a']);
  await pass(1);
  expect(drafts()).toEqual(['a', 'abcd']);

  Object.assign(document, { visibilityState: 'hidden' });
  await type('e');
  await pass(250);
  expect(drafts()).toHaveLength(2);
  Object.assign(document, { visibilityState: 'visible' });
  pi.fail('updateExtensionDraft', new Error('offline'), true);
  await settle(() => document.dispatchEvent(new Event('visibilitychange')));
  await settle(() => window.dispatchEvent(new Event('focus')));
  await settle(() => window.dispatchEvent(new Event('focus')));
  expect(drafts()).toEqual(['a', 'abcd', 'abcde', 'abcde']);

  await say('s2', 'extension.editor.track', { enabled: true });
  await settle(() => {
    ui().setCurrentSession('s2', '/repo');
    pi.emit('extension.editor', 's2', { text: 'theirs', mode: 'paste' });
  });
  await pass(250);
  expect([shown(), drafts().slice(4)]).toEqual(['theirs|', ['', 'theirs']]);
  await say('s2', 'extension.editor.track', { enabled: false });
  await watch(false);
  await watch(true);
  expect(drafts()).toHaveLength(6);
  await settle(() => ui().setCurrentSession('s1', '/repo'));
  await settle();
  expect(drafts()).toHaveLength(7);
  const revisions = pi.inputs.get('updateExtensionDraft')!.map(([draft]) => (draft as { revision: number }).revision);
  expect(revisions).toEqual([...new Set(revisions)].sort((a, b) => a - b));
});
