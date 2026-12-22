import { deferred, mount, settle } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { piClient } from '@/lib/pi/client';
import { invalidateCommandCatalogCache } from '@/lib/pi/commandCatalog';
import type { PiCommand } from '@/lib/pi/protocol';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { usePromptTemplatesStore } from '@/stores/usePromptTemplatesStore';
import { useSkillsStore } from '@/stores/useSkillsStore';
import { useCommandCatalog } from './useCommandCatalog';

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
  discover([], []);
});
afterEach(() => { piClient.listCommands = listCommands; });

/** The prompts and skills the app has read for its own pages. */
const discover = (prompts: string[], skills: string[] = []) => {
  usePromptTemplatesStore.setState({ prompts: prompts.map((name) => ({ id: name, name, location: 'global', editable: true })) });
  useSkillsStore.setState({ skills: skills.map((name) => ({ id: name, name, path: name, scope: 'user', source: 'agents', location: 'global' })) });
};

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
    { id: 'prompt:global:review', name: 'review', invocationName: 'review', source: 'prompt', scope: 'global', description: 'Review it' },
    { id: 'skill:project:skill:code-review', name: 'code-review', invocationName: 'skill:code-review', source: 'skill', scope: 'project' },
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

  test('happens again when a prompt or skill changed, but not when they are first read', async () => {
    await open('/work');
    await settle(() => discover(['review'], ['explain']));
    expect(pi.asked).toHaveLength(1);
    pi.commands = [{ name: 'plan', source: 'prompt' }];
    await settle(() => discover(['review', 'plan'], ['explain']));
    expect([listed(), pi.asked.length]).toEqual([['plan'], 2]);
    await settle(() => discover(['review', 'plan'], ['explain', 'fix']));
    expect(pi.asked).toHaveLength(3);
  });

  // The answer may be from before the change, so it is asked once more.
  test.each([
    ['prompt', () => discover(['review', 'plan'], ['explain'])],
    ['skill', () => discover(['review'], ['explain', 'fix'])],
  ])('happens again after the answer when a %s changed while Pi was answering', async (_what, change) => {
    discover(['review'], ['explain']);
    const answer = deferred();
    pi.answer = () => answer.promise;
    await open('/work');
    await settle(change);
    expect(pi.asked).toHaveLength(1);
    pi.commands = [{ name: 'plan', source: 'prompt' }];
    await settle(() => answer.resolve());
    expect([listed(), pi.asked.length]).toEqual([['plan'], 2]);
  });

  test('happens again when resources are reloaded, and the older answer is dropped', async () => {
    const old = deferred();
    pi.answer = () => old.promise;
    await open('/work');
    pi.answer = undefined;
    pi.commands = [{ name: 'plan', source: 'prompt' }];
    await settle(() => invalidateCommandCatalogCache('/work'));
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
  discover(['review']);
  const box = await open('/work');
  pi.answer = down;
  await settle(() => discover(['review', 'plan']));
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

  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'http://next.test' }));
  expect([listed(), pi.asked]).toEqual([['plan'], ['/work', '/other', '/work']]);
});

test('lists are kept for the last 20 folders', async () => {
  const box = await mount(<Both folder="/0" />);
  for (let index = 1; index <= 20; index += 1) await box.render(<Both folder={`/${index}`} />);
  await settle();
  pi.asked = [];
  await box.render(<Both folder="/1" />);
  expect(pi.asked).toEqual([]);
  await box.render(<Both folder="/0" />);
  expect(pi.asked).toEqual(['/0']);
});
