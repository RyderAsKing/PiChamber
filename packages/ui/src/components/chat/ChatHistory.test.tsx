import { event, id, open, page, pi, said, says, settle, toasts, tool, turn, wholePage } from './__tests__/chat-page';
import { until } from '@/test-kit/page';
import { afterEach, describe, expect, test } from 'bun:test';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useUIStore } from '@/stores/useUIStore';

const FORK = 'Fork conversation from here';
const REVERT = 'Revert conversation to here';
const gone = new Error('That message is gone');
const current = () => useSessionUIStore.getState().currentSessionId;
const turns = (count: number, from = 1) => Array.from({ length: count }, (_, index) => turn([says(`answer ${from + index}`)], {}, `ask ${from + index}`)).flat();
const asked = () => said().filter((line) => line.startsWith('ask '));

describe('under a message', () => {
  test('Copy takes the words of the whole answer, blank lines and all, and not its work', async () => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied = text; } } });
    await open(turn([says('Looking'), tool('read'), says('First.\n\nSecond.')], {}, 'Why?\n\nReally?'));
    const [own, answer] = page.all('Copy message text');
    await page.click(answer!);
    await until(() => copied !== '');
    expect(copied).toBe('First.\n\nSecond.');
    await page.click(own!);
    expect(copied).toBe('Why?\n\nReally?');
  });

  test('Fork makes a new session beside this one, and says so once it exists', async () => {
    await open(turns(2));
    const answer = pi.hold('forkSession');
    await page.click(page.all(FORK)[0]!);
    expect([toasts, current(), page.all(FORK)[0]!.disabled]).toEqual([[], 's1', true]);
    await settle(answer.release);
    expect(toasts).toEqual(['Forked — new session created from this message.']);
    expect([current(), pi.sessions.get('fork-1')?.title]).toEqual(['s1', 's1 (Fork)']);
  });

  test('a fork that fails says why and stays here', async () => {
    await open(turns(1));
    pi.fail('forkSession', gone);
    await page.click(page.all(FORK)[0]!);
    await settle();
    expect([toasts, current()]).toEqual([['That message is gone'], 's1']);
  });

  test('Revert takes back what followed, and the message box offers it again', async () => {
    await open(turns(3));
    // Not on the newest message: the chat already ends there.
    expect([page.all(FORK).length, page.all(REVERT).length]).toEqual([6, 5]);
    await page.click(page.all(REVERT)[2]!);
    await settle();
    expect(asked()).toEqual(['ask 1']);
    expect(toasts).toEqual(['Reverted — conversation rewound. Files on disk were not changed.']);

    const press = async (name: string, at: number) => { await page.click(page.all(name)[at]!); await settle(); };
    await page.click('Reverted messages 2');
    pi.fail('navigateSession', gone);
    await press('Restore', 0);
    pi.fail('forkSession', gone);
    await press('Fork', 0);
    expect(toasts.slice(1)).toEqual(['That message is gone', 'That message is gone']);

    pi.recover('navigateSession');
    await press('Restore', 0);
    expect(asked()).toEqual(['ask 1', 'ask 2']);
    await page.click('Reverted messages 1');
    await press('Restore', 0);
    expect(asked()).toEqual(['ask 1', 'ask 2', 'ask 3']);
    expect(page.has('Reverted messages 1')).toBe(false);
  });

  test('neither works while Pi answers', async () => {
    await open(turns(2));
    await event('session.lifecycle', { state: 'busy' });
    expect([...page.all(FORK), ...page.all(REVERT)].filter((button) => !button.disabled)).toEqual([]);
  });
});

describe('the timeline', () => {
  const list = () => wholePage.select('[data-timeline-message-id]');
  const listed = () => list().map((row) => row.textContent.replace(/\d+:\d+ [AP]M/, ''));
  const selected = () => list().findIndex((row) => row.classList.contains('bg-interactive-selection'));
  const isOpen = () => useUIStore.getState().isTimelineDialogOpen;
  const show = () => settle(() => useUIStore.getState().setTimelineDialogOpen(true));
  afterEach(() => settle(() => useUIStore.getState().setTimelineDialogOpen(false)));

  test('lists your messages with their labels, and finds one by its text', async () => {
    const messages = [...turns(3), { id: id('u'), role: 'user' as const, text: '', createdAt: 3_000 }];
    messages[2]!.label = 'Milestone';
    await open(messages);
    const scrolledTo: Element[] = [];
    const { scrollIntoView } = Element.prototype;
    Element.prototype.scrollIntoView = function () { scrolledTo.push(this); };
    await show();
    Element.prototype.scrollIntoView = scrollIntoView;
    expect(scrolledTo).toContain(list()[3]!);
    expect(listed()).toEqual(['ask 1', 'Milestoneask 2', 'ask 3', '[No text content]']);
    expect(selected()).toBe(3);

    await wholePage.type('Search messages...', 'ASK');
    expect([listed().length, selected()]).toEqual([3, 0]);
    await wholePage.press('Search messages...', 'ArrowUp');
    expect(selected()).toBe(2);
    await wholePage.press('Message list', 'ArrowDown');
    expect(selected()).toBe(0);
    await wholePage.type('Search messages...', 'nothing like it');
    expect(wholePage.has('No messages found')).toBe(true);
    await wholePage.type('Search messages...', 'ask 2');
    // The Enter that ends a word in Japanese or Chinese belongs to the input method.
    await wholePage.press('Search messages...', 'Enter', { isComposing: true });
    await settle(20);
    expect(isOpen()).toBe(true);
    await wholePage.press('Search messages...', 'Enter');
    await settle(20);
    expect(isOpen()).toBe(false);
  });

  test('Fork and Revert act on the chosen message, and a failure leaves it open', async () => {
    await open(turns(3));
    await show();
    pi.fail('forkSession', gone);
    pi.fail('navigateSession', gone);
    for (const action of ['Fork', 'Revert']) await wholePage.click(action);
    await settle();
    expect([toasts, isOpen()]).toEqual([['That message is gone', 'That message is gone'], true]);

    pi.recover('navigateSession');
    await wholePage.press('Message list', 'ArrowUp');
    await wholePage.click('Revert');
    await settle();
    expect([asked(), isOpen()]).toEqual([['ask 1'], false]);
  });

  test('Fork and Revert wait while Pi answers', async () => {
    await open(turns(1));
    await show();
    await event('session.lifecycle', { state: 'busy' });
    expect(['Fork', 'Revert'].map((name) => wholePage.find(name).disabled)).toEqual([true, true]);
  });

  test('loads the messages before the ones it has', async () => {
    await open(turns(1, 2), {}, { older: turns(1) });
    await show();
    pi.fail('getSessionMessages', gone);
    await wholePage.click('Load older messages');
    await settle();
    expect([listed(), toasts]).toEqual([['ask 2'], ['Older messages could not be loaded. Try again.']]);
    pi.recover('getSessionMessages');
    await wholePage.click('Load older messages');
    await settle();
    expect(listed()).toEqual(['ask 1', 'ask 2']);
    expect(document.activeElement).toBe(wholePage.find('Message list'));
    expect(wholePage.has('Load older messages')).toBe(false);
  });
});

describe('older turns', () => {
  /** Reaches the top of the chat, which the page cannot work out: it has no layout. */
  const scrollUp = () => settle(() => {
    const [chat] = page.select('[data-scrollbar=chat]');
    Object.assign(chat!, { clientHeight: 600, scrollTop: 0 });
    return page.fire(chat!, 'scroll');
  });
  const pages = () => pi.requests.filter((request) => request.startsWith('getSessionMessages')).length;

  test('a page that did not arrive is asked for again on the next scroll', async () => {
    await open(turns(1, 2), {}, { older: turns(1) });
    pi.fail('getSessionMessages', gone, true);
    for (const shown of [['ask 2'], ['ask 1', 'ask 2']]) {
      await scrollUp();
      expect(asked()).toEqual(shown);
    }
  });

  // Last, because the chat remembers that this session was unfolded.
  test('wait folded behind the newest, and load no further than what the reader asks for', async () => {
    const newest = (count: number) => Array.from({ length: count }, (_, index) => `ask ${101 - count + index}`);
    await open(turns(3, 98), {}, { older: turns(97) });
    await scrollUp();
    await scrollUp();
    expect([asked(), pages()]).toEqual([newest(3), 1]);
    await page.click('Load older history');
    expect([asked(), pages()]).toEqual([newest(5), 1]);
    await page.click('Load all history');
    for (let round = 0; round < 5; round += 1) await scrollUp();
    expect([asked(), pages(), page.has('Load older history')]).toEqual([newest(100), 4, false]);
  });
});
