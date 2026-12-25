import { mount, settle } from '@/test-kit/page';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { ReactNode } from 'react';
import { useConfigStore } from '@/stores/useConfigStore';
import { useGitStore } from '@/stores/useGitStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

mock.module('@/components/chat/ChatContainer', () => ({ ChatContainer: () => null }));
mock.module('@/components/code/WorkerHighlightedCode', () => ({ WorkerHighlightedCode: ({ code }: { code: string }) => <pre>{code}</pre> }));

const { ContextPanelRail } = await import('./ContextPanelRail');
const { ContextPanelContent } = await import('./ContextSidebarTab');
const { MiniChatLayout } = await import('@/components/mini-chat/MiniChatLayout');
const { MobileHeader } = await import('@/apps/MobileHeader');
const { RuntimeAPIContext } = await import('@/contexts/runtimeAPIContext');
const { getPiSessionStore } = await import('@/apps/pi-session-store');

let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;
const usage = { input: 1_000, output: 40, cacheRead: 3_000, cacheWrite: 0, totalTokens: 4_040, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } };
const git = { checkIsGitRepository: async () => true, getGitStatus: async () => ({ files: [], current: 'main' }) };
const open = async (view: ReactNode) => {
  page = await mount(<RuntimeAPIContext value={{ git } as never}>{view}</RuntimeAPIContext>);
  await settle(20);
};
const gauge = () => page.container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow');

beforeEach(async () => {
  pi = new FakePi();
  getPiSessionStore().clear();
  useGitStore.setState({ directories: new Map() });
  useUIStore.setState({ contextPanelByDirectory: {} });
  useConfigStore.setState({ providers: [{ id: 'p', name: 'Provider', models: [{ id: 'm', name: 'Model', limit: { context: 16_000 } }] }] as never });
  pi.add('s1', {
    title: 'Fix the bug',
    messages: [
      { id: 'u1', role: 'user', text: 'Look here' },
      {
        id: 'a1', role: 'assistant', text: '', model: { providerId: 'p', modelId: 'm' }, usage,
        // Longer than what a message record keeps of a finished tool's output.
        parts: [{ type: 'text', text: 'x'.repeat(991) }, { type: 'tool', toolCallId: 'c1', name: 'bash', state: 'completed', output: 'y'.repeat(9_000) }],
      },
    ],
  });
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  useSessionUIStore.getState().setCurrentSession('s1', '/repo');
});
afterEach(async () => {
  await page.unmount();
  pi.dispose();
});

test.each([
  ['the rail', <ContextPanelRail />],
  ['Mini Chat', <MiniChatLayout mode="session" unavailable />],
  ['the phone header', <MobileHeader onOpenSessions={() => {}} onOpenWorkspace={() => {}} />],
])('%s shows how full the context is, and nothing for a new session', async (_name, view) => {
  await open(view);
  expect(gauge()).toBe('25');
  await settle(() => useSessionUIStore.setState({ newSessionDraft: { open: true } as never }));
  expect(gauge()).toBeUndefined();
  await settle(() => useSessionUIStore.setState({ newSessionDraft: { open: false } as never }));
});

test('the Context panel measures tool calls at their full length and opens a message as JSON', async () => {
  await open(<ContextPanelContent />);
  const lines = page.lines().join(' ');
  for (const text of ['Provider / Model', '4,000 / 16,000', '25.0% used', '$0.25', '75.0%', 'Assistant 10%', 'Tool calls 90%', 'text + bash 1,000 / 40']) {
    expect(lines).toContain(text);
  }
  await page.click('text + bash');
  expect(page.text()).toContain('"cacheRead": 3000');
});
