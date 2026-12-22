import { mount, setGlobal, settle, wholePage as page } from '@/test-kit/page';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import { beforeEach, expect, mock, test } from 'bun:test';
import { FakeFiles } from '@/components/views/files/__tests__/fake-files';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { FilesystemError } from '@/lib/api/files-errors';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

let toasts: string[] = [];
mock.module('@/components/ui', () => ({ toast: { error: (title: string, { description }: { description: string }) => { toasts.push(`${title}: ${description}`); } } }));
const { DirectoryExplorerDialog } = await import('./DirectoryExplorerDialog');

/** A server with these folders. A request it refuses has its reason in `refuses`. */
let files: FakeFiles;
let asked: string[];
let refuses: Record<string, string>;
let picked: Record<string, unknown>;
const serve = async (address: string, init?: RequestInit) => {
  const url = new URL(address, 'http://localhost');
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
  if (url.pathname === '/api/fs/home') return Response.json({ home: '/home/me' });
  if (/fs|git/.test(url.pathname)) asked.push([url.pathname, ...url.searchParams.values(), ...Object.values(body)].join(' '));
  const error = refuses[url.pathname];
  if (error) return Response.json({ error }, { status: 500 });
  // The server creates only inside a folder that exists.
  const inside = url.searchParams.get('directory')?.replace(/(.)\/$/, '$1');
  if (url.pathname === '/api/fs/mkdir' && inside !== '/' && ![...files.names()].some((name) => name.startsWith(`${inside}/`))) {
    return Response.json({ error: 'Directory not found' }, { status: 404 });
  }
  if (url.pathname === '/api/fs/pick-directory') return Response.json(picked);
  if (url.pathname === '/api/fs/clone') return Response.json({ path: `${body.destinationPath}web` });
  return Response.json({ success: true });
};

const input = () => page.select('[role=combobox]')[0];
const path = () => input().value;
const rows = () => page.select('[role=option]').map((row) => `${row.getAttribute('aria-selected') === 'true' ? '>' : ''}${row.getAttribute('aria-label') ?? row.textContent}`);
const type = async (text: string) => { await page.type(input(), text); await settle(); };
const press = async (key: string, init = {}) => { await page.press(input(), key, init); await settle(); };
const click = async (name: string) => { await page.click(name); await settle(); };
const says = (text: string) => expect(page.text()).toContain(text);
/** The line above the list: what the button would do, and with which folder. */
const outcome = () => {
  const line = page.select('p').find((element) => element.className.includes('items-baseline'));
  return [line?.childNodes[0].textContent, line?.descendants().find((element) => element.getAttribute('title'))?.getAttribute('title')].join(' ');
};
const opened = () => useSessionUIStore.getState().newSessionDraft.directoryOverride;

let isOpen: boolean;
const open = async () => {
  isOpen = true;
  const dialog = () => (
    <RuntimeAPIContext value={{ files } as never}>
      <DirectoryExplorerDialog open={isOpen} onOpenChange={(next) => { isOpen = next; }} />
    </RuntimeAPIContext>
  );
  await mount(dialog());
  await settle();
};

beforeEach(() => {
  files = new FakeFiles({ '/home/me/code/api/': '', '/home/me/code/Added/': '', '/home/me/.config/': '', '/home/me/notes/drafts/': '', '/home/me/a.txt': 'x' });
  asked = [];
  refuses = {};
  toasts = [];
  setGlobal('fetch', serve);
  setGlobal('navigator', { platform: 'Linux', userAgent: '' });
  localStorage.clear();
  useDirectoryStore.setState({ homeDirectory: '/home/me' });
  useProjectsStore.setState({ projects: [{ id: 'added', path: '/home/me/code/Added' }], activeProjectId: null } as never);
  useSessionUIStore.getState().closeNewSessionDraft();
});

test('picks a folder on the server with the keyboard', async () => {
  await open();
  expect(rows()).toEqual(['>Folder on this serverPick a folder that’s already here.', 'Clone a repositoryCopy a Git repository from a URL.', 'New projectStart an empty folder, with Git if you want it.']);
  await type('already');
  await press('Enter');
  expect([path(), ...rows()]).toEqual(['~/', '>code', 'notes']);
  // A whole path pasted after the `~/` that is there.
  for (const [written, becomes] of [['~/~/code/', '~/code/'], ['~//srv/apps', '/srv/apps'], ['~/C:\\Code', 'C:/Code'], ['~//', '~/']]) {
    await type(written);
    expect(path()).toBe(becomes);
  }
  await type('~/co');
  expect(rows()).toEqual(['>code']);
  await press('Tab');
  expect([path(), ...rows()]).toEqual(['~/code/', 'Up to ~/', '>Added, already added', 'api']);
  await press('ArrowUp');
  await press('Enter');
  // Going up lands on the folder just left.
  expect([path(), ...rows()]).toEqual(['~/', '>code', 'notes']);
  await press('Enter');
  await press('ArrowDown');
  await press('Enter');
  expect(path()).toBe('~/code/api/');
  says('No folders in here.');
  expect(outcome()).toBe('Adds ~/code/api');
  await press('Enter');
  expect([opened(), isOpen, asked]).toEqual(['/home/me/code/api', false, []]);
});

test('a folder already added stays as it is, and a missing one is made', async () => {
  await open();
  await type('~/code/Added');
  expect(outcome()).toBe('Already added: ~/code/Added');
  await press('Enter', { ctrlKey: true });
  expect(isOpen).toBe(true);
  await type('~/code/new');
  says('No folder named new here. Adding it creates it.');
  await type('~/code//new/deep/');
  says('This folder doesn’t exist yet. Adding it creates it.');
  refuses['/api/fs/mkdir'] = 'Disk full';
  await click('Create and add');
  says('Disk full');
  expect(opened()).toBeFalsy();
  refuses = {};
  await press('Enter');
  expect([opened(), asked.at(-1)]).toEqual(['/home/me/code/new/deep', '/api/fs/mkdir /home/me /home/me/code/new/deep']);
});

test('makes a folder outside home', async () => {
  await open();
  await type('/srv/apps/shop');
  await press('Enter');
  expect([opened(), asked.at(-1)]).toEqual(['/srv/apps/shop', '/api/fs/mkdir / /srv/apps/shop']);
});

test('clones a pasted address', async () => {
  await open();
  await type('https://');
  says('This URL doesn’t name a repository.');
  await type('https://github.com/acme/web.git?ref=main#readme');
  says('Clones as web.');
  await press('Enter');
  await type('~/code/web');
  says('No folders match.');
  await type('~/code/');
  expect(outcome()).toBe('Clones into ~/code/web');
  await click('Change the repository URL');
  await type('https://github.com/acme/api');
  await click('Continue');
  // The location is kept, and has one already.
  expect(outcome()).toBe('Already exists: ~/code/api');
  await click('Back');
  await type('ssh://git@host:2222/acme/web/');
  await press('Enter');
  refuses['/api/fs/clone'] = 'Cloning into \'web\'...\nfatal: repository not found';
  await press('Enter', { ctrlKey: true });
  says('Repository not found');
  await type('~/notes/');
  expect(page.text()).not.toContain('Repository not found');
  refuses = {};
  await click('Clone');
  expect([opened(), asked.at(-1)]).toEqual(['/home/me/notes/web', '/api/fs/clone ssh://git@host:2222/acme/web/ /home/me/notes/']);
});

test('starts a new project, with or without Git', async () => {
  await open();
  await click('New project');
  for (const [name, problem] of [['a/b', 'A name can’t contain / or \\.'], ['..', 'Choose a different name.']]) {
    await type(name);
    says(problem);
    await press('Enter');
    expect(input().getAttribute('aria-label')).toBe('Project name');
  }
  await type(' shop ');
  await press('Enter');
  expect(outcome()).toBe('Creates ~/shop');
  await page.type('Name', 'code');
  expect(outcome()).toBe('Already exists: ~/code');
  await page.type('Name', '');
  says('Enter a name for the folder.');
  await page.type('Name', 'shop');
  refuses['/api/git/init'] = 'no git';
  await press('Enter', { ctrlKey: true });
  says('The folder was created, but git init failed: no git');
  await press('ArrowUp');
  await press('Enter');
  await page.press('Name', 'Enter');
  await settle();
  expect(asked).toEqual(['/api/fs/mkdir /home/me/ /home/me/shop', '/api/git/init /home/me/shop', '/api/fs/mkdir /home/me/ /home/me/shop']);
  expect(opened()).toBe('/home/me/shop');
});

test('the path and the list move together, and the latest move wins', async () => {
  holdWaitsFrom(200);
  await open();
  await type('~');
  const slow = files.hold();
  await click('code');
  await pass(300);
  expect([path(), ...rows()]).toEqual(['~/', '>code', 'notes']);
  const quick = files.hold();
  await click('notes');
  await settle(quick);
  await settle(slow);
  expect([path(), ...rows()]).toEqual(['~/notes/', 'Up to ~/', '>drafts']);
  // Typing takes over from a move, and keeps the last list until the typed folder is read.
  const never = files.hold();
  await click('Up to ~/');
  await type('~/notes/dra');
  await settle(never);
  expect([path(), ...rows()]).toEqual(['~/notes/dra', 'Up to ~/', '>drafts']);
  const typed = files.hold();
  await type('~/code/');
  expect(rows()).toEqual(['Up to ~/', '>drafts']);
  expect(page.text()).not.toContain('Loading');
  await settle(typed);
  expect(rows()).toEqual(['Up to ~/', '>Added, already added', 'api']);
});

test('a folder that takes long or can’t be read says so', async () => {
  holdWaitsFrom(200);
  const release = files.hold();
  await open();
  await type('~/code/');
  expect(rows()).toEqual([]);
  await pass(300);
  says('Loading folders…');
  await settle(release);
  expect(rows()).toContain('api');
  const { listDirectory } = files;
  files.listDirectory = async () => { throw new FilesystemError('No', { reason: 'os-permission' }); };
  await type('~/locked/');
  says('PiChamber needs access to this folder.');
  await click('Add');
  expect(isOpen).toBe(true);
  files.listDirectory = listDirectory;
  files.put('/home/me/locked/inner/', '');
  await click('Try again');
  expect(rows()).toEqual(['Up to ~/', '>inner']);
  // Two steps need a place that exists.
  await click('Back');
  await type('https://github.com/acme/web');
  await press('Enter');
  await type('/nowhere/');
  says('This folder doesn’t exist. Pick a location that does.');
  await press('Enter', { ctrlKey: true });
  expect(asked).toEqual([]);
});

test('shows hidden folders on request, and goes where the system dialog points', async () => {
  await open();
  await type('/home/');
  expect(rows()).toEqual(['Up to /', '>me']);
  await type('~/.c');
  expect(rows()).toEqual(['>.config']);
  await type('~/');
  await click('Show hidden folders');
  expect(rows()).toEqual(['>.config', 'code', 'notes']);
  for (const [answer, result] of [[{ path: '/home/me/code' }, '~/code/'], [{ cancelled: true }, '~/code/'], [{ path: '/home' }, '/home/']] as const) {
    picked = answer;
    await click('Browse…');
    expect(path()).toBe(result);
  }
  refuses['/api/fs/pick-directory'] = 'No screen here';
  await click('Browse…');
  expect(toasts).toEqual(['Couldn’t pick a folder: No screen here']);
  // An empty field goes back a step.
  await type('');
  await press('Backspace');
  expect(input().getAttribute('aria-label')).toContain('Filter sources');
});
