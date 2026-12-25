import { describe, expect, spyOn, test } from 'bun:test';
import { toast } from '@/components/ui/toast';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { assignImageAttachmentFilenames, buildAttachmentCitationText } from '../attachmentCitations';
import { toProjectRelativeMentionPath } from './attachments/filePaths';
import { attachmentsForSend } from './submit/buildOutgoingMessage';
import { getPiSessionStore, type PiSessionStoreState } from '@/apps/pi-session-store';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { localCommandName, runLocalCommand } from './submit/slashCommands';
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

test.each([
  ['/undo', 's', ['undo s']],
  ['/redo', 's', ['redo s']],
  ['/timeline', 's', ['timeline']],
  ['/compact', 's', ['compact s undefined']],
  ['  /Compact Rate Limiting ', 's', ['compact s Rate Limiting']],
  ['/compact broken', 's', ['compact s broken', 'Pi is away']],
  ['/compact', null, ['Open a session to use /compact.']],
  ['/undo', null, ['Open a session to use /undo.']],
  ['/custom', 's', null],
  ['/constructor', 's', null],
  ['/  ', 's', null],
  ['see /undo', 's', null],
])('the command %j in session %j does %j', async (text, sessionId, expected) => {
  const done: string[] = [];
  const spies = [
    spyOn(toast, 'error').mockImplementation((message) => { done.push(String(message)); return ''; }),
    spyOn(useSessionUIStore.getState(), 'handleSlashUndo').mockImplementation(async (id) => { done.push(`undo ${id}`); }),
    spyOn(useSessionUIStore.getState(), 'handleSlashRedo').mockImplementation(async (id) => { done.push(`redo ${id}`); }),
    spyOn(useUIStore.getState(), 'setTimelineDialogOpen').mockImplementation(() => { done.push('timeline'); }),
    spyOn(getPiSessionStore(), 'getState').mockImplementation(() => ({ connection: 'ready' }) as PiSessionStoreState),
    spyOn(getPiSessionStore(), 'compact').mockImplementation(async (id, argument) => {
      done.push(`compact ${id} ${argument}`);
      if (argument === 'broken') throw new Error('Pi is away');
    }),
  ];
  const name = localCommandName(text);
  if (name) await runLocalCommand(name, text, sessionId);
  spies.forEach((spy) => spy.mockRestore());
  expect(name && done).toEqual(expected);
});

test.each([
  ['/repo/a b#1.ts', 'file:///repo/a%20b%231.ts'],
  ['C:\\repo\\a.ts', 'file:///C:/repo/a.ts'],
  ['file:///repo/a.ts', 'file:///repo/a.ts'],
])('a file of the server at %s is sent as %s', (serverPath, url) => {
  const file = { id: '1', source: 'server', serverPath } as AttachedFile;
  expect(attachmentsForSend([file])).toMatchObject([{ dataUrl: url }]);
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
