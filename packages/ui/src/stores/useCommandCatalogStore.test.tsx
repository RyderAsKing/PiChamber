import { deferred, mount, settle } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { piClient } from '@/lib/pi/client';
import type { PiCommand } from '@/lib/pi/protocol';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { invalidateCommandCatalog, resetCommandCatalogForRuntimeSwitch, useCommandCatalog } from './useCommandCatalogStore';

const SYSTEM = ['undo', 'redo', 'timeline', 'compact'];

/** What Pi lists per folder, and every folder it was asked for. */
let pi: { commands: PiCommand[]; asked: string[]; answer?: () => Promise<void> };
const { listCommands } = piClient;
let server = 0;

beforeEach(() => {
  pi = { commands: [{ name: 'review', source: 'prompt', scope: 'global' }], asked: [] };
  piClient.listCommands = (async (directory: string) => {
    pi.asked.push(directory);
    const { commands } = pi;
    await pi.answer?.();
    return { directory, commands };
  }) as typeof listCommands;
  switchRuntimeEndpoint({ apiBaseUrl: `http://server-${server += 1}.test` });
});
afterEach(() => { piClient.listCommands = listCommands; });

// The message box and its command menu each read the list.
const seen: Array<ReturnType<typeof useCommandCatalog>> = [];
const Reader = ({ at, folder }: { at: number; folder?: string }) => { seen[at] = useCommandCatalog(folder); return null; };
const Both = ({ folder }: { folder?: string }) => <><Reader at={0} folder={folder} /><Reader at={1} folder={folder} /></>;

const open = async (folder?: string) => {
  const box = await mount(<Both folder={folder} />);
  await settle();
  return box;
};
/** The commands Pi gave, as both readers list them after PiChamber's own. */
const listed = () => {
  const [first, second] = seen.map(({ commands }) => commands.map((command) => command.invocationName));
  expect(second).toEqual(first);
  expect(first.slice(0, 4)).toEqual(SYSTEM);
  return first.slice(4);
};
const loading = () => seen.map(({ isLoading }) => isLoading);

test('a command is called the way Pi runs it', async () => {
  pi.commands = [
    { name: 'review', source: 'prompt', scope: 'global', description: 'Review it' },
    { name: 'skill:code-review', source: 'skill', scope: 'project' },
    { name: 'bare', source: 'skill' },
    { name: 'hello:2', source: 'extension' },
  ];
  await open('/work');
  expect(seen[0].commands.slice(4)).toEqual([
    { id: 'prompt:global:review', name: 'review', invocationName: 'review', source: 'prompt', description: 'Review it' },
    { id: 'skill:project:skill:code-review', name: 'code-review', invocationName: 'skill:code-review', source: 'skill' },
    { id: 'skill:runtime:skill:bare', name: 'bare', invocationName: 'skill:bare', source: 'skill' },
    { id: 'extension:runtime:hello:2', name: 'hello:2', invocationName: 'hello:2', source: 'extension' },
  ]);
});

describe('asking Pi', () => {
  test('happens once for every reader, and not again for 30 seconds', async () => {
    const answer = deferred();
    pi.answer = () => answer.promise;
    const box = await open('/work');
    expect([listed(), loading()]).toEqual([[], [true, true]]);
    await settle(() => answer.resolve());
    expect([listed(), loading(), pi.asked]).toEqual([['review'], [false, false], ['/work']]);

    await box.unmount();
    await open('/work');
    expect(pi.asked).toHaveLength(1);
    await pass(30_000);
    await open('/work');
    expect(pi.asked).toHaveLength(2);
  });

  test('is not needed without a folder', async () => {
    await open();
    expect([listed(), loading(), pi.asked]).toEqual([[], [false, false], []]);
  });

  test('happens again when prompts, skills or extensions changed, and the older answer is dropped', async () => {
    const old = deferred();
    pi.answer = () => old.promise;
    await open('/work');
    pi.answer = undefined;
    pi.commands = [{ name: 'plan', source: 'prompt' }];
    await settle(() => invalidateCommandCatalog('/work'));
    await settle(() => old.resolve());
    expect([listed(), pi.asked.length]).toEqual([['plan'], 2]);
  });
});

test('when Pi cannot answer, the last list stays and the next open asks again', async () => {
  const down = async () => { throw new Error('daemon down'); };
  pi.answer = down;
  await (await open('/work')).unmount();
  expect([listed(), loading()]).toEqual([[], [false, false]]);

  pi.answer = undefined;
  const box = await open('/work');
  pi.answer = down;
  await settle(() => invalidateCommandCatalog());
  expect([listed(), loading(), pi.asked.length]).toEqual([['review'], [false, false], 3]);
  await box.unmount();
  await open('/work');
  expect(pi.asked).toHaveLength(4);
});

test('a folder or server never shows another one\'s commands', async () => {
  const box = await open('/work');
  const answer = deferred();
  pi.answer = () => answer.promise;
  pi.commands = [{ name: 'plan', source: 'prompt' }];
  await box.render(<Both folder="/other" />);
  expect(listed()).toEqual([]);
  await settle(() => answer.resolve());
  expect(listed()).toEqual(['plan']);
  // Back where the list is still fresh.
  await box.render(<Both folder="/work" />);
  expect([listed(), pi.asked]).toEqual([['review'], ['/work', '/other']]);

  await settle(() => { switchRuntimeEndpoint({ apiBaseUrl: 'http://next.test' }); resetCommandCatalogForRuntimeSwitch(); });
  expect([listed(), pi.asked]).toEqual([['plan'], ['/work', '/other', '/work']]);
});
