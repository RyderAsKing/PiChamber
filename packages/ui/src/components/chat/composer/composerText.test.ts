import { describe, expect, spyOn, test } from 'bun:test';
import { toast } from '@/components/ui/toast';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { assignImageAttachmentFilenames, buildAttachmentCitationText } from '../attachmentCitations';
import { commandInvocationName, filterAndSortCommands, mergeCommandAutocompleteItems, type CommandAutocompleteCategory } from '../commandAutocompleteItems';
import { commandListboxId, commandOptionId, resolveCommandActiveOptionId, sanitizeComboboxIdSegment } from '../commandComboboxAria';
import { toProjectRelativeMentionPath } from './attachments/filePaths';
import { buildOutgoingMessage } from './submit/buildOutgoingMessage';
import { isLocalSlashCommand, parseSlashCommand, tryExecuteLocalSlashCommand } from './submit/slashCommands';
import { appendInlineText, appendWithLineBreaks, buildImagePasteInsertion, shouldWrapSelectionAsLink, withInlineInsertionBoundaries } from './text';

describe('text put into the message', () => {
  test.each([
    ['', 'body', 'body\n\n'],
    ['intro', 'body', 'intro\n\nbody\n\n'],
    ['intro\n', 'body\n', 'intro\n\nbody\n\n'],
    ['intro\n\n', 'body\n\n', 'intro\n\nbody\n\n'],
  ])('after %j, the block %j', (base, next, expected) => {
    expect(appendWithLineBreaks(base, next)).toBe(expected);
  });

  test.each([
    ['', 'world', 'world '],
    ['hello', '  world ', 'hello world '],
    ['hello ', 'world', 'hello world '],
    ['hello\n', 'world', 'hello\nworld '],
    ['hello', '  ', 'hello'],
  ])('after %j, the words %j', (base, next, expected) => {
    expect(appendInlineText(base, next)).toBe(expected);
  });

  test.each([
    ['left', 'right', ' mid '],
    ['', '', 'mid'],
    ['left ', ' right', 'mid'],
    ['(', 'x', 'mid '],
    ['x', ')', ' mid'],
    ['x', ', rest', ' mid'],
  ])('between %j and %j', (before, after, expected) => {
    expect(withInlineInsertionBoundaries('mid', before, after)).toBe(expected);
    expect(withInlineInsertionBoundaries('', before, after)).toBe('');
  });

  test.each([['', '[a.png]'], ['look', 'look [a.png]'], ['look ', 'look [a.png]']])('%j pasted with an image', (text, expected) => {
    expect(buildImagePasteInsertion(text, '[a.png]')).toBe(expected);
  });

  test.each([
    ['https://x.dev', 'docs', true],
    ['mailto:a@b.c', 'mail me', true],
    ['just text', 'docs', false],
    ['ftp://x.dev', 'docs', false],
    ['https://x.dev y', 'docs', false],
    ['https://x.dev', '  ', false],
    ['https://x.dev', '[docs](https://y.dev)', false],
  ])('%j pasted over %j makes a link: %j', (url, selected, expected) => {
    expect(shouldWrapSelectionAsLink(url, selected)).toBe(expected);
  });
});

test.each([
  [['desktop_icons.jpg', 'Screenshot 2026-05-24.png'], [], ['desktop_icons.jpg', 'Screenshot 2026-05-24.png']],
  [['image.png', 'Screenshot (1).png', 'Screen Shot.png'], [], ['image-1.png', 'image-2.png', 'image-3.png']],
  [['image.png', ''], ['image-1.png'], ['image-2.png', 'image-3.webp']],
  [['C:\\pics\\my [old]:chart.JPG', 'v1.final version', 'trailing.', '-image-'], [], ['my -old-chart.jpg', 'v1.final version.png', 'trailing..png', 'image-1.png']],
  [['desktop.jpg', 'Desktop.jpg'], ['desktop-2.jpg'], ['desktop.jpg', 'Desktop-3.jpg']],
])('images named %j beside %j are attached as %j', (names, existing, expected) => {
  expect(assignImageAttachmentFilenames(names.map((name) => ({ name, type: name ? 'image/png' : 'image/webp' })), existing)).toEqual(expected);
  expect(buildAttachmentCitationText(expected)).toBe(expected.map((name) => `[${name}]`).join(' '));
});

describe('slash commands', () => {
  test.each([
    ['/review', { name: 'review', argument: '' }],
    ['  /Compact Rate Limiting ', { name: 'compact', argument: 'Rate Limiting' }],
    ['/  ', null],
    ['see src/a.ts', null],
    ['', null],
  ])('%j', (text, expected) => {
    expect(parseSlashCommand(text)).toEqual(expected);
  });

  test.each([
    ['/undo', 's', ['undo s', 'scroll']],
    ['/redo', 's', ['redo s', 'scroll']],
    ['/timeline', 's', ['timeline true']],
    ['/compact', 's', ['compact s undefined']],
    ['/compact the tests', 's', ['compact s the tests']],
    ['/compact', null, ['toast']],
    ['/undo', null, null],
    ['/custom', 's', null],
  ])('%s in session %j does %j', async (text, currentSessionId, expected) => {
    const done: string[] = [];
    const command = parseSlashCommand(text)!;
    const shown = spyOn(toast, 'error').mockImplementation(() => { done.push('toast'); return ''; });
    const handled = await tryExecuteLocalSlashCommand({
      command,
      currentSessionId,
      scrollToBottom: () => { done.push('scroll'); },
      setTimelineDialogOpen: (open) => { done.push(`timeline ${open}`); },
      onUndoSession: async (id) => { done.push(`undo ${id}`); },
      onRedoSession: async (id) => { done.push(`redo ${id}`); },
      onCompactSession: async (id, argument) => { done.push(`compact ${id} ${argument}`); },
    });
    shown.mockRestore();
    expect(handled ? done : null).toEqual(expected);
    expect(isLocalSlashCommand(command.name)).toBe(command.name !== 'custom');
  });
});

describe('the command list', () => {
  type Item = Parameters<typeof commandInvocationName>[0] & { source?: 'pichamber' | 'pi' | 'skill' | 'extension' | 'prompt'; description?: string; searchAliases?: string[]; isBuiltIn?: boolean; isSkill?: boolean };
  const item = (source: Item['source'], description: string, more: Partial<Item> = {}): Item => ({ name: 'review', source, description, ...more });
  const builtIn = item('pichamber', 'built-in', { isBuiltIn: true });
  const piBuiltIn = item('pi', 'pi built-in', { isBuiltIn: true });
  const extension = item('extension', 'extension');
  const skill = item('skill', 'skill', { isSkill: true });
  const piSkill = item('pi', 'pi skill', { isSkill: true });
  const prompt = item('prompt', 'prompt');
  const custom = item('pi', 'custom');

  // The row that stays is the one Pi runs; it is still found by the others' words.
  test.each([
    ['PiChamber before all', [builtIn], [custom, extension], [skill], [prompt], builtIn, ['custom', 'extension', 'skill', 'prompt']],
    ['Pi before a skill', [], [piBuiltIn], [skill], [], piBuiltIn, ['skill']],
    ['an extension before a skill and a prompt', [], [extension], [skill], [prompt], extension, ['skill', 'prompt']],
    ['a skill before Pi\'s own row for it', [], [custom, piSkill], [skill], [prompt], skill, ['pi skill', 'custom', 'prompt']],
    ['a prompt before a custom command', [], [custom], [], [prompt], prompt, ['custom']],
    ['the first of two alike', [], [custom, item('pi', 'second')], [], [], custom, ['second']],
  ])('one name: %s', (_name, builtIns, commands, skills, prompts, winner, searchAliases) => {
    expect(mergeCommandAutocompleteItems(builtIns, commands, skills, prompts)).toEqual([{ ...winner, searchAliases }]);
    expect(winner.searchAliases).toBeUndefined();
  });

  const catalog: Item[] = mergeCommandAutocompleteItems<Item>(
    [{ name: 'undo', source: 'pichamber', isBuiltIn: true }],
    [{ name: 'deploy', source: 'extension' }, { name: 'Undo', source: 'pi' }],
    [{ name: 'review', invocationName: 'skill:review', source: 'skill', isSkill: true, description: 'Read the code' }],
    [{ name: 'review', source: 'prompt' }],
  );
  test.each<[string, CommandAutocompleteCategory, string[]]>([
    ['', 'all', ['deploy', 'review', 'skill:review', 'undo', 'Undo']],
    ['', 'system', ['undo']],
    ['', 'skills', ['skill:review']],
    ['', 'extensions', ['deploy']],
    ['', 'prompts', ['review']],
    ['re', 'all', ['review', 'skill:review']],
    [' skill:re ', 'all', ['skill:review']],
    ['read the', 'all', ['skill:review']],
    ['#sig', 'all', []],
  ])('for %j in %s shows %j', (query, category, expected) => {
    expect(filterAndSortCommands(catalog, query, category).map(commandInvocationName)).toEqual(expected);
  });

  test('names its rows for screen readers', () => {
    const list = commandListboxId(sanitizeComboboxIdSegment(':r0:'));
    const active = { loading: false, hasSelectedCommand: true, selectedIndex: 1, listboxId: list };
    expect([list, resolveCommandActiveOptionId(active)]).toEqual(['command-listbox-r0', commandOptionId(list, 1)]);
    expect([{ loading: true }, { hasSelectedCommand: false }].map((change) => resolveCommandActiveOptionId({ ...active, ...change }))).toEqual([undefined, undefined]);
    expect(commandListboxId('')).toBe('command-listbox-commands');
  });
});

test.each<[sent: Partial<Parameters<typeof buildOutgoingMessage>[0]>, additional: string[], isEmpty: boolean]>([
  [{}, [], true],
  [{ text: 'hi' }, [], false],
  [{ attachments: [{ id: 'pic', dataUrl: 'data:x' }] as AttachedFile[] }, [], false],
  [{ syntheticTexts: ['conflict'], text: '/skill:deploy /skill:DEPLOY /skill:my_skill /code-review /skill:nope' }, ['conflict', '/skill:Deploy, /skill:my_skill.'], false],
])('what is sent for %j', (sent, additional, isEmpty) => {
  const message = buildOutgoingMessage({ text: '', attachments: undefined, syntheticTexts: [], skillNames: new Set(['Deploy', 'code-review', 'my_skill']), ...sent });
  expect(message).toMatchObject({ primaryText: sent.text ?? '', primaryAttachments: sent.attachments ?? [], isEmpty });
  expect(message.additionalParts.map(({ synthetic }) => synthetic)).toEqual(additional.map(() => true));
  additional.forEach((text, index) => expect(message.additionalParts[index]!.text).toContain(text));
});

test.each([
  ['/repo/a b#1.ts', 'file:///repo/a%20b%231.ts'],
  ['C:\\repo\\a.ts', 'file:///C:/repo/a.ts'],
  ['file:///repo/a.ts', 'file:///repo/a.ts'],
])('a file of the server at %s is sent as %s', (serverPath, url) => {
  const file = { id: '1', source: 'server', serverPath } as AttachedFile;
  expect(buildOutgoingMessage({ text: '', attachments: [file], syntheticTexts: [], skillNames: new Set() }).primaryAttachments).toMatchObject([{ dataUrl: url }]);
});

test.each([
  ['/repo/src/a.ts', '/repo', 'src/a.ts'],
  ['C:\\repo\\a.ts', 'C:\\repo\\', 'a.ts'],
  ['/repository/a.ts', '/repo', '/repository/a.ts'],
  ['/repo', '/repo', '/repo'],
  ['/repo/a.ts', '', '/repo/a.ts'],
])('%s mentioned from %j is %s', (path, root, expected) => {
  expect(toProjectRelativeMentionPath(path, root)).toBe(expected);
});
