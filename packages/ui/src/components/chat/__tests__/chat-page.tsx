/* eslint-disable react-refresh/only-export-components */
// A session open in the real chat, against a Pi daemon that answers from
// memory. Import this before anything else that loads the chat.
import { mount, settle, wholePage } from '@/test-kit/page';
import { FakePi, type FakeMessage, type FakeSession } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, mock } from 'bun:test';
import { getDefaultTheme } from '@/lib/theme/themes';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { RevertedMessageDock } from '../composer/ui/RevertedMessageDock';

/** What the chat told the person using it, newest last. */
export let toasts: string[] = [];
const say = (title: string) => { toasts.push(title); };
const toast = { success: say, error: say, info: say, warning: say };
mock.module('@/components/ui', () => ({ toast }));
mock.module('@/components/ui/toast', () => ({ toast }));

/** Drawn as they are given: the message box and Markdown have their own tests, and code and diffs need a real browser. */
const Text = ({ content }: { content: string }) => <article>{content}</article>;
mock.module('@/components/chat/ChatInput', () => ({
  ChatInput: () => <RevertedMessageDock sessionId={useSessionUIStore((state) => state.currentSessionId)} />,
}));
mock.module('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: Text, SimpleMarkdownRenderer: Text }));
mock.module('@/components/chat/markdown/markdown-worker', () => ({
  highlightCodeInWorker: async () => null, highlightLinesInWorker: async () => [], highlightTokensInWorker: async () => null,
}));
mock.module('@/components/code/WorkerHighlightedCode', () => ({ WorkerHighlightedCode: ({ code }: { code: string }) => <pre>{code}</pre> }));
mock.module('@pierre/diffs/react', () => ({ PatchDiff: ({ patch }: { patch: string }) => <pre>{patch}</pre>, File: () => null }));
mock.module('@/hooks/useProviderLogo', () => ({ useProviderLogo: () => ({ src: null, onError: () => {}, hasLogo: false }) }));
const theme = { currentTheme: getDefaultTheme(false) };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => null }));

const { ChatContainer } = await import('../ChatContainer');
// The first diff loads this. It takes a while, so it is ready before the tests.
await import('../message/parts/ToolPartDiffPreview');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { getPiSessionStore } = await import('@/apps/pi-session-store');

export type Fields = Record<string, unknown>;
export let pi: FakePi;
export let page: Awaited<ReturnType<typeof mount>>;

beforeEach(() => {
  pi = new FakePi();
  toasts = [];
  getPiSessionStore().clear();
});
afterEach(async () => {
  await page.unmount();
  pi.dispose();
});

export const open = async (messages: FakeMessage[], detail: Fields = {}, session: Partial<FakeSession> = {}) => {
  pi.add('s1', { messages, detail, lifecycle: (detail.lifecycle ?? 'idle') as 'idle', ...session });
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  useSessionUIStore.getState().setCurrentSession('s1', '/repo');
  page = await mount(<RuntimeAPIContext value={{} as never}><ChatContainer /></RuntimeAPIContext>);
  await settle(20);
};

/** Something the daemon says about this session. */
export const event = (name: string, payload: Fields = {}) => settle(() => pi.emit(name, 's1', payload));

/** What the chat says, without when each message was sent. */
export const said = () => page.lines().filter((line) => !/\d [AP]M$/.test(line));

// Whether a tool's row is open is remembered by message, so every id is new.
let ids = 0;
export const id = (kind: string) => `${kind}${ids += 1}`;
export const says = (text: string) => ({ type: 'text', text });
export const tool = (name: string, fields: Fields = {}) =>
  ({ type: 'tool', toolCallId: id('call'), name, startedAt: 1_000, endedAt: 2_000, ...fields });
/** One prompt and the reply Pi wrote to it, over 47 seconds. */
export const turn = (parts: Fields[], fields: Fields = {}, prompt = 'Fix it'): FakeMessage[] => {
  const asked = id('u');
  return [
    { id: asked, role: 'user', text: prompt, createdAt: 1_000 },
    { id: id('a'), role: 'assistant', parentId: asked, text: '', createdAt: 2_000, durationMs: 46_000, parts, ...fields },
  ];
};

export { settle, wholePage };
