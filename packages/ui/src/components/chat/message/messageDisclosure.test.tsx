import { beforeEach, expect, mock, test } from 'bun:test';
import { mount, mountHook, setGlobal, settle } from '@/test-kit/page';
import type { Part } from '@/lib/chat/types';
import type { TurnActivityRecord } from '../lib/turns/types';
import type { ToolPopupContent } from './types';

mock.module('../MarkdownRenderer', () => ({
  SimpleMarkdownRenderer: ({ content }: { content: string }) => <article>{content}</article>,
}));

const { expandedToolsStateCache, readExpandedToolsCache, writeExpandedToolsCache } = await import('./chatToolExpansion');
const { useChatMessagePopupState } = await import('./useChatMessagePopupState');
const { useTurnToolsState } = await import('./useTurnToolsState');
const { useUIStore } = await import('@/stores/useUIStore');
const { default: UserTextPart } = await import('./parts/UserTextPart');

beforeEach(() => expandedToolsStateCache.clear());

const activities = ['bash', 'edit'].map((tool, partIndex) => ({
  id: tool, turnId: 't1', messageId: 'm1', partIndex, kind: 'tool', part: { id: tool, type: 'tool', tool },
})) as unknown as TurnActivityRecord[];

test('a tool row opens only by hand, stays open when the turn comes back, and leaves other rows alone', async () => {
  writeExpandedToolsCache('m1', new Set(['in-another-turn']));
  const turn = await mountHook(useTurnToolsState, { activities });
  expect([...turn.current.effectiveExpandedTools]).toEqual([]);

  const toggle = (id: string) => settle(() => turn.current.handleToggleTool(id));
  await toggle('bash');
  await toggle('unknown');
  expect([...turn.current.effectiveExpandedTools]).toEqual(['bash']);
  expect([...readExpandedToolsCache('m1')]).toEqual(['in-another-turn', 'bash']);

  await turn.unmount();
  const again = await mountHook(useTurnToolsState, { activities });
  expect([...again.current.effectiveExpandedTools]).toEqual(['bash']);
  await settle(() => again.current.handleToggleTool('bash'));
  expect([...again.current.effectiveExpandedTools]).toEqual([]);
  expect([...readExpandedToolsCache('m1')]).toEqual(['in-another-turn']);
});

test.each([
  ['a message', useChatMessagePopupState as unknown as typeof useTurnToolsState],
  ['a turn', useTurnToolsState],
])('the preview over %s opens for pictures and diagrams only', async (_, hook) => {
  const popup = await mountHook(hook, { activities });
  const isOpen = () => [popup.current.popupContent.open, useUIStore.getState().isImagePreviewOpen];
  const show = (extra: Partial<ToolPopupContent>) => settle(() =>
    popup.current.handleShowPopup({ open: true, title: 't', content: 'c', ...extra }));
  await show({});
  expect(isOpen()).toEqual([false, false]);
  for (const extra of [{ image: { url: 'data:,a' } }, { mermaid: { url: 'data:,b' } }] as Array<Partial<ToolPopupContent>>) {
    await show(extra);
    expect(isOpen()).toEqual([true, true]);
    await settle(() => popup.current.handlePopupChange(false));
    expect(isOpen()).toEqual([false, false]);
  }
});

test('a long user message folds to two lines, opens on click, and folds again', async () => {
  let measured = () => {};
  setGlobal('ResizeObserver', class {
    constructor(report: () => void) { measured = report; }
    observe() {}
    disconnect() {}
  });
  const element = (text: string) => <UserTextPart part={{ id: 'u1', type: 'text', text } as Part} messageId="m1" isMobile={false} />;
  const page = await mount(element('a **long** message'));
  const folded = () => page.select('.line-clamp-2').length === 1;
  expect(folded()).toBe(true);

  await page.click(page.select('article')[0]!);
  expect(folded()).toBe(true);
  page.select('.line-clamp-2')[0]!.scrollHeight = 100;
  await settle(measured);
  await page.click(page.select('article')[0]!);
  expect(folded()).toBe(false);
  await page.click('Collapse user message');
  expect(folded()).toBe(true);

  await page.render(element('  '));
  expect(page.text()).toBe('');
});
