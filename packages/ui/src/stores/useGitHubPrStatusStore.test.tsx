import { mountHook } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { afterEach, expect, test } from 'bun:test';
import { registerRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import type { RuntimeAPIs } from '@/lib/api/types';
import { useEnsureGitHubPrStatus, useGitHubPrStatusStore } from './useGitHubPrStatusStore';

afterEach(() => {
  useGitHubPrStatusStore.getState().resetForRuntimeSwitch();
  registerRuntimeAPIs(null);
});

test('a branch is asked about when shown, when a turn there ends, and then every five minutes', async () => {
  let asked = 0;
  registerRuntimeAPIs({ github: { prStatus: async () => { asked += 1; return { pr: null }; } } } as unknown as RuntimeAPIs);
  const hook = await mountHook(({ isWorking }: { isWorking: boolean }) => useEnsureGitHubPrStatus('/repo', 'feature', isWorking), { isWorking: false });
  expect(asked).toBe(1);
  await hook.rerender({ isWorking: true });
  expect(asked).toBe(1);
  await hook.rerender({ isWorking: false });
  expect(asked).toBe(2);
  await pass(5 * 60_000);
  expect(asked).toBe(3);
  await hook.unmount();
});
