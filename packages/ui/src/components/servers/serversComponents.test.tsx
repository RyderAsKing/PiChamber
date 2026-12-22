import { expect, test } from 'bun:test';
import { mount, settle, until, wholePage } from '@/test-kit/page';

import { serverListItem, sortServerListItems } from '@/lib/servers/serverViewModel';
import { AddServerDialog, type AddServerManualInput } from './AddServerDialog';
import { ServerList, type ServerListProps } from './ServerList';

type Server = Parameters<typeof serverListItem>[0];
const LAN = 'http://192.168.1.74:4020';
const server = (about: Partial<Server> = {}) => serverListItem({
  id: 'studio', label: 'Studio', isCurrent: false, status: 'unknown', addresses: [LAN], hasRelay: false, ...about,
});
/** What a row was asked to do. */
let asked: string[] = [];
const actions = {
  onSwitch: () => asked.push('switch'),
  onSetDefault: () => asked.push('default'),
  onOpenInNewWindow: () => asked.push('window'),
  onEdit: () => asked.push('edit'),
  onRemove: () => asked.push('remove'),
};
const list = (about: Partial<Server>, props: Partial<ServerListProps> = actions) => mount(<ServerList items={[server(about)]} {...props} />);

test.each<[string, Partial<Server>, string[]]>([
  ['this computer', { isLocal: true, isCurrent: true, addresses: ['http://127.0.0.1:4020'], status: 'connected', via: 'direct', latencyMs: 2.6 }, ['Studio', 'This computer', 'Current', 'Connected · 3ms', 'http://127.0.0.1:4020']],
  ['one not asked yet', {}, ['Studio', 'Local network', 'Unknown', LAN]],
  ['one reached over its relay', { hasRelay: true, status: 'connected', via: 'relay' }, ['Studio', 'PiChamber Relay', 'Connected', LAN]],
  ['one known only by its relay', { addresses: [], hasRelay: true, status: 'offline' }, ['Studio', 'PiChamber Relay', 'Offline']],
  ['one that refused the app', { status: 'sign-in-required', addresses: ['https://box.tail.ts.net'] }, ['Studio', 'Tailscale', 'Sign-in required', 'https://box.tail.ts.net']],
  ['a tunnel', { addresses: ['https://a.trycloudflare.com', 'https://b.cfargotunnel.com'], status: 'wrong-service' }, ['Studio', 'Tunnel', 'Wrong service', 'https://a.trycloudflare.com']],
  ['a name on the local network', { addresses: ['http://server.local:1'], status: 'checking' }, ['Studio', 'Local network', 'Checking', 'http://server.local:1']],
  ['any other address', { addresses: ['https://office.example'], status: 'incompatible' }, ['Studio', 'Direct', 'Incompatible', 'https://office.example']],
])('a row says what is known of %s', async (_, about, lines) => {
  const page = await list(about, {});
  expect(page.lines().filter((line) => line !== '·')).toEqual(lines);
});

test.each<[string, Partial<Server>, string[]]>([
  ['a saved server', {}, ['Switch to this server', 'Open in new window', 'Edit', 'Remove']],
  // Nothing to edit: such a server is paired again instead.
  ['one known only by its relay', { addresses: [], hasRelay: true, status: 'connected' }, ['Switch to this server', 'Open in new window', 'Remove']],
  ['this computer', { isLocal: true, isCurrent: true }, ['Current server', 'Open in new window']],
  ['one that is offline', { status: 'offline' }, ['Switch to this server', 'Server unreachable', 'Edit', 'Remove']],
])('the menu of %s offers what can be done with it', async (_, about, expected) => {
  const page = await list(about);
  await page.click('Actions for Studio');
  expect([...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(expected);
});

test('a row switches, becomes the default, and is removed only once confirmed', async () => {
  asked = [];
  const page = await list({ status: 'offline' }, { ...actions, guardDefaultByStatus: false });
  await page.click('Switch to Studio');
  await page.click('Set Studio as default server');
  await page.click('Actions for Studio');
  await wholePage.click('Remove');
  expect(asked).toEqual(['switch', 'default']);
  await page.click('Remove');
  expect(asked).toEqual(['switch', 'default', 'remove']);

  // Where the default is opened next, a server that is down cannot become it.
  asked = [];
  const guarded = await list({ status: 'offline' }, { ...actions, guardDefaultByStatus: true });
  await guarded.click('Set Studio as default server');
  expect(asked).toEqual([]);
});

test('the server in use comes first, then the default, then the others by name', async () => {
  const items = sortServerListItems([server({ id: 'b', label: 'Bravo' }), server({ id: 'd', label: 'Zulu', isDefault: true }), server({ id: 'c', label: 'Yard', isCurrent: true }), server({ id: 'a', label: 'Alfa' })]);
  expect(items.map(({ id }) => id)).toEqual(['c', 'd', 'a', 'b']);
  expect((await mount(<ServerList items={[]} emptyMessage="None yet." />)).lines()).toEqual(['None yet.']);
});

test('a server is added by link, by camera, or by address, and what was typed goes with the dialog', async () => {
  const given: Array<string | AddServerManualInput> = [];
  const dialog = (open: boolean, error: string | null = null, canScanQr = false) => (
    <AddServerDialog
      open={open} onOpenChange={() => {}} canScanQr={canScanQr} onScanQr={() => given.push('scan')}
      onImportLink={(link) => given.push(link)} importSaving={false} importError={error}
      onAddManual={(input) => given.push(input)} manualSaving={false} manualError={error}
    />
  );
  const page = await mount(dialog(true));
  expect(wholePage.has('Scan QR code')).toBe(false);
  await page.render(dialog(true, null, true));
  await wholePage.click('Scan QR code');
  await wholePage.click('Paste a pairing link');
  await wholePage.type('pichamber://connect?...', 'pichamber://connect?v=2');
  await page.render(dialog(true, 'Invalid PiChamber connection link.'));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Invalid PiChamber connection link.');
  await wholePage.click('Import link');

  await wholePage.click('Back');
  await wholePage.click('Enter address manually');
  await wholePage.type('https://host:port', LAN);
  await wholePage.type('Connection token (optional for trusted local servers)', 'secret');
  await wholePage.click('Add header');
  await wholePage.click('Add header');
  await wholePage.type('Header name', 'X-Team');
  await wholePage.type('Header value', 'core');
  await settle(() => [...document.querySelectorAll<HTMLElement>('[aria-label="Remove header"]')].at(-1)?.click());
  await wholePage.click('Add server');
  expect(given).toMatchObject(['scan', 'pichamber://connect?v=2', { label: '', url: LAN, token: 'secret', headers: [{ name: 'X-Team', value: 'core' }] }]);

  await page.render(dialog(false));
  await until(() => !wholePage.has('Back'));
  await page.render(dialog(true));
  await until(() => wholePage.has('Enter address manually'));
  await wholePage.click('Enter address manually');
  expect([...document.querySelectorAll('input')].map(({ value }) => value)).toEqual(['', '', '']);
});
