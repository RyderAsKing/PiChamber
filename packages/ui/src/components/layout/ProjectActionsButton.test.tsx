import { mount, setGlobal, settle, wholePage } from '@/test-kit/page';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { FakeFiles } from '@/components/views/files/__tests__/fake-files';
import { FakeShells } from '@/components/views/terminal/__tests__/fake-shells';
import { getDefaultTheme } from '@/lib/theme/themes';

holdWaitsFrom(300);

let shells: FakeShells;
let files: FakeFiles;
let opened: string[];
let toasts: string[];
mock.module('@/hooks/useRuntimeAPIs', () => ({ useRuntimeAPIs: () => ({ terminal: shells }) }));
mock.module('@/contexts/runtimeAPIRegistry', () => ({ getRegisteredRuntimeAPIs: () => ({ files }), registerRuntimeAPIs: () => undefined }));
const theme = { currentTheme: getDefaultTheme(false) };
mock.module('@/contexts/useThemeSystem', () => ({ useThemeSystem: () => theme, useOptionalThemeSystem: () => theme }));
mock.module('@/lib/url', () => ({ openExternalUrl: async (url: string) => { opened.push(url); return true; } }));
const say = (text: string) => { toasts.push(text); };
mock.module('@/components/ui', () => ({ toast: Object.assign(say, { success: say, error: say, info: say }) }));

const { ProjectActionsButton } = await import('./ProjectActionsButton');
const { createProjectIdFromPath } = await import('@/lib/projectId');
const { useTerminalStore } = await import('@/stores/useTerminalStore');
const { useUIStore } = await import('@/stores/useUIStore');

const project = { id: 'p', path: '/repo' };
const config = `/data/projects/${createProjectIdFromPath('/repo')}.json`;
const dev = { id: 'dev', name: 'Start it', command: 'make up', autoOpenUrl: true };

beforeEach(() => {
  shells = new FakeShells();
  files = new FakeFiles({ '/repo/a.ts': '' });
  opened = [];
  toasts = [];
  setGlobal('fetch', async (url: string) => Response.json(String(url).includes('free-port') ? { port: 4123 } : { home: '/home', pichamberDataDir: '/data' }));
  useTerminalStore.getState().clearAll();
  useUIStore.setState({ contextPanelByDirectory: {} });
});

const open = async (actions: unknown[]) => {
  files.put(config, JSON.stringify({ projectActions: actions }));
  const page = await mount(<ProjectActionsButton projectRef={project} directory="/repo" />);
  await settle(5);
  const choose = async (name: string) => { await page.click('Choose project action'); await settle(5); await wholePage.click(name); await settle(5); };
  return { ...page, choose };
};
const print = (data: string, sequence: number) => shells.send('shell-1', { type: 'data', data, sequence });
const typed = () => shells.asked().filter((entry) => entry.includes('<'));
/** What the side panel shows, front tab last. */
const panel = () => {
  const { tabs = [], activeTabId } = useUIStore.getState().contextPanelByDirectory['/repo'] ?? {};
  const active = tabs.find(({ id }) => id === activeTabId);
  return active && [active.mode, active.targetPath].filter(Boolean).join(' ');
};

test('an action runs in a tab of its own and opens the first address it prints, once and whole', async () => {
  const page = await open([dev]);
  await page.choose('Start it');
  expect(typed()).toEqual(['shell-1 < "make up\\r"']);
  expect([page.has('Stop Start it'), panel()]).toEqual([true, 'terminal']);
  await print('ready on http://localhost:30', 1);
  await print('00/app\r\nand http://localhost:3000/other\r\n', 2);
  expect(opened).toEqual(['http://localhost:3000']);

  // Drawn again, as after opening another session and coming back.
  await page.unmount();
  const again = await mount(<ProjectActionsButton projectRef={project} directory="/repo" />);
  await settle(5);
  await print('http://localhost:3000/\r\n', 3);
  expect(opened).toHaveLength(1);
  await again.click('Choose project action');
  await settle(5);
  await wholePage.click('Start it');
  expect(typed()).toEqual(['shell-1 < "\\u0003"']);
});

test('an ended shell ends the run, and the next one gets a new shell in the same tab', async () => {
  const page = await open([dev]);
  await page.choose('Start it');
  await shells.send('shell-1', { type: 'exit', exitCode: 1 });
  expect(page.has('Run Start it')).toBe(true);
  await page.click('Run Start it');
  await settle(5);
  expect(typed()).toEqual(['shell-1 < "make up\\r"', 'shell-2 < "make up\\r"']);
  expect(useTerminalStore.getState().getDirectoryState('/repo')!.tabs.filter(({ label }) => label === 'Action: Start it')).toHaveLength(1);
});

test('a run ends when its command does, not at a prompt between its lines or in a program', async () => {
  const page = await open([dev]);
  await page.choose('Start it');
  const isRunning = async (output: string, atPrompt = true) => {
    shells.atPrompt = atPrompt;
    await print(output, sequence += 1);
    await pass(300);
    return page.has('Stop Start it');
  };
  let sequence = 0;
  expect(await isRunning('\x1b[?2004h$ make up')).toBe(true);
  expect(await isRunning('\x1b[?2004l\r\nbuilding\x1b[?2004h$ \x1b[?2004lserving')).toBe(true);
  expect(await isRunning('\x1b[?2004h> an editor', false)).toBe(true);
  expect(await isRunning('\x1b[?2004l\x1b[?20')).toBe(true);
  expect(await isRunning('04h$ ')).toBe(false);
  expect(page.has('Run Start it')).toBe(true);
  await page.click('Run Start it');
  await settle(5);
  expect(typed()).toEqual(['shell-1 < "make up\\r"', 'shell-1 < "make up\\r"']);
});

describe('a run ends by itself', () => {
  /** What comes out of a shell, what the server says of it once it is quiet, and whether the run goes on. */
  type Step = [output: string, atPrompt: boolean | null, isRunning: boolean];
  const mark = 'C:\\repo>\x1b]7373;prompt\x1b\\';
  const twoLines = { ...dev, command: 'one\ntwo' };
  test.each<[name: string, action: typeof dev, first: Step[], again: Step[]]>([
    ['in PowerShell, which marks its prompt and where the server cannot tell', dev,
      [[mark, null, true], ['make up\r\nbuilding', null, true], [mark.slice(0, 12), null, true], [mark.slice(12), null, false]],
      [['make up\r\n', null, true], [mark, null, false]]],
    ['in cmd, once nothing that a batch file started is left', dev,
      [[`${mark}make up\r\n${mark}build\r\n`, false, true], [`done\r\n${mark}`, true, false]],
      [[mark, false, true], [mark, true, false]]],
    ['after the last of several lines', twoLines,
      [[mark, null, true], [`one\r\n${mark}two\r\n`, null, true], [mark, null, false]],
      [[mark, null, true], [mark, null, false]]],
    ['in a shell that says nothing, when it is in front again', dev,
      [['$ make up\r\n', false, true], ['serving\r\n', true, true], ['$ ', true, false]],
      [['make up\r\n', false, true], ['\x1b[32m\r\n\x1b[0m', true, true], ['$ ', true, false]]],
    ['in a shell that says nothing and the server knows nothing of', dev,
      [['$ make up\r\n$ ', null, true]],
      []],
  ])('%s', async (_name, action, first, again) => {
    const page = await open([action]);
    await page.choose('Start it');
    let sequence = 0;
    for (const steps of [first, again]) {
      for (const [output, atPrompt, isRunning] of steps) {
        shells.atPrompt = atPrompt;
        await print(output, sequence += 1);
        await pass(300);
        expect([output, page.has('Stop Start it')]).toEqual([output, isRunning]);
      }
      if (steps === first && again.length) await page.click('Run Start it');
      await settle(5);
    }
  });

  test('ten seconds after a new shell got a command too short to be seen, and at once in one used again', async () => {
    shells.atPrompt = true;
    const page = await open([dev]);
    await page.choose('Start it');
    await print('make up\r\n$ ', 1);
    await pass(9_900);
    expect(page.has('Stop Start it')).toBe(true);
    await pass(100);
    await page.click('Run Start it');
    await settle(5);
    // What it showed before is not the end of this command.
    await shells.send('shell-1', { type: 'snapshot', data: 'make up\r\n$ ', sequence: 1 });
    expect(page.has('Stop Start it')).toBe(true);
    await print('make up\r\n$ ', 2);
    await pass(300);
    expect(page.has('Run Start it')).toBe(true);
  });

  test('counting prompts anew when the connection is back', async () => {
    shells.atPrompt = null;
    const page = await open([dev]);
    await page.choose('Start it');
    const whole = async (data: string) => { await shells.send('shell-1', { type: 'snapshot', data, sequence: 9 }); await pass(300); return page.has('Stop Start it'); };
    expect([await whole(mark), await whole(`${mark}make up\r\n`), await whole(`${mark}make up\r\n${mark}`)]).toEqual([true, true, false]);
    await page.click('Run Start it');
    await settle(5);
    expect([await whole(`${mark}make up\r\n${mark}`), await whole(`${mark}make up\r\n${mark}make up\r\n${mark}`)]).toEqual([true, false]);
  });
});

test('an action that ignores Stop is ended after a second', async () => {
  const page = await open([dev]);
  await page.choose('Start it');
  await page.click('Stop Start it');
  shells.asked();
  await pass(1000);
  expect([shells.asked(), page.has('Run Start it')]).toEqual([['shell-1 killed'], true]);
});

test('an action’s own address opens in the preview at once', async () => {
  const page = await open([{ ...dev, openUrl: 'localhost:8080/app' }]);
  await page.choose('Start it');
  await print('http://localhost:3000\r\n', 1);
  expect([panel(), opened]).toEqual(['preview http://localhost:8080/app', []]);
});

test('a shell that does not start says why and leaves nothing running', async () => {
  shells.failing = 'No shell here';
  const page = await open([dev]);
  await page.choose('Start it');
  expect([toasts, page.has('Run Start it')]).toEqual([['No shell here'], true]);
});

test.each<[name: string, actions: unknown[], folder: Record<string, string>, command: string]>([
  ['the action that looks like one', [{ id: 'x', name: 'Web', command: 'bun run dev' }], {}, 'bun run dev'],
  ['the dev script, with the package manager in use', [], { 'package.json': '{"scripts":{"start":"x","dev:web":"y"}}', 'pnpm-lock.yaml': '' }, 'pnpm dev:web'],
  ['the declared package manager over a lock file', [], { 'package.json': '{"packageManager":"yarn@4","scripts":{"start":"x"}}', 'bun.lock': '' }, 'yarn start'],
  ['a file server for a plain page', [], { 'package.json': 'not json', 'index.html': '' }, 'python3 -m http.server 4123'],
])('Auto-discover runs %s', async (_name, actions, folder, command) => {
  for (const [name, content] of Object.entries(folder)) files.put(`/repo/${name}`, content);
  const page = await open(actions);
  await page.click('Run Auto-discover');
  await settle(5);
  expect(typed()).toEqual([`shell-1 < ${JSON.stringify(`${command}\r`)}`]);
});

test('Auto-discover shows the address in the preview, or the terminal when none comes', async () => {
  const page = await open([{ id: 'x', name: 'Web', command: 'bun run dev' }]);
  await page.click('Run Auto-discover');
  await settle(5);
  expect(panel()).toBeUndefined();
  await pass(15_000);
  expect(panel()).toBe('terminal');
  await print('http://localhost:5173/\r\n', 1);
  expect(panel()).toBe('preview http://localhost:5173');
  await page.click('Open preview');
  expect(opened).toEqual([]);

  // A server that fails at once shows why.
  await page.click('Stop Auto-discover');
  await pass(1000);
  useUIStore.setState({ contextPanelByDirectory: {} });
  await page.click('Run Auto-discover');
  await settle(5);
  shells.atPrompt = true;
  await shells.send(shells.open.at(-1)!, { type: 'data', data: '\x1b[?2004lno such script\x1b[?2004h$ ', sequence: 1 });
  await pass(300);
  expect([panel(), page.has('Run Auto-discover')]).toEqual(['terminal', true]);

  files.remove('/repo/a.ts');
  files.put('/repo/b.ts', '');
  await page.unmount();
  useTerminalStore.getState().clearAll();
  const other = await open([]);
  await other.click('Run Auto-discover');
  await settle(5);
  expect(toasts[0]).toContain('No dev server command found');
});
