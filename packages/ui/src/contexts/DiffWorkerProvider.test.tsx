import { mount, settle } from '@/test-kit/page';
import { expect, mock, spyOn, test } from 'bun:test';

/** What stands between the page and its chunks. Bun cannot fail an import, so this does. */
let offline = false;
mock.module('@/lib/chunkLoadRecovery', () => ({
  importWithChunkRecovery: async (load: () => Promise<unknown>) => {
    if (offline) throw new TypeError('Failed to fetch dynamically imported module');
    return load();
  },
}));
mock.module('@pierre/diffs/worker', () => ({
  WorkerPoolManager: class {
    initialize = async () => {};
    setRenderOptions = async () => {};
  },
}));
mock.module('@/lib/diff/workerFactory', () => ({ workerFactory: () => ({}) }));
mock.module('@/lib/shiki/appThemeRegistry', () => ({ ensurePierreThemeRegistered: () => {} }));

const { useWorkerPool } = await import('./DiffWorkerProvider');
// A diff viewer draws nothing until it has a pool.
const Diff = () => <p>{useWorkerPool() ? 'drawn' : 'blank'}</p>;

test('a diff opened after the workers could not be loaded asks for them again', async () => {
  let warnings = 0;
  const warn = spyOn(console, 'warn').mockImplementation(() => { warnings += 1; });
  offline = true;
  const page = await mount(<Diff />);
  await settle();
  expect([page.text(), warnings]).toEqual(['blank', 1]);
  offline = false;
  await page.render(<Diff key="next" />);
  await settle();
  expect(page.text()).toBe('drawn');
  warn.mockRestore();
});
