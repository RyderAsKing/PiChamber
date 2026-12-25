import { deferred, mount, setGlobal, settle, wholePage } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const [LOCAL, BOX, OTHER] = ['http://127.0.0.1:4020', 'https://box.example', 'https://other.example'];

/** A PiChamber server behind a password, the passkey prompt of the browser, and the desktop app around the page. */
class Door {
  isDown = false;
  isOpen = false;
  tunnelLocked = false;
  hasPasskeys = false;
  /** Answers instead of the server, for these requests: `POST /auth/session`. */
  instead: Record<string, () => Response | Promise<Response>> = {};
  requests: string[] = [];
  signIns: Array<Record<string, unknown>> = [];
  /** What the person does with the browser's passkey prompt, once shown. */
  prompt: ReturnType<typeof deferred<object>> | null = null;
  /** How the desktop app's own sign-in goes. Null when the app cannot reach the server either. */
  shell: () => unknown = () => null;
  shellSignIns: Array<Record<string, unknown>> = [];
  saved: { hosts: Array<Record<string, unknown>>; defaultHostId: null; localOrigin: string; localClientToken?: string } = {
    hosts: [{ id: 'box', label: 'Box', url: BOX, apiUrl: BOX }], defaultHostId: null, localOrigin: LOCAL,
  };

  async answer(method: string, path: string, body: Record<string, unknown>): Promise<Response> {
    this.requests.push(`${method} ${path}`);
    if (this.isDown) throw new TypeError('Failed to fetch');
    const instead = this.instead[`${method} ${path}`];
    if (instead) return instead();
    const signIn = (isRight: boolean) => {
      this.signIns.push(body);
      if (!isRight) return Response.json({ error: 'Invalid credentials' }, { status: 401 });
      this.isOpen = true;
      return Response.json({ authenticated: true, ...(body.issueClientToken ? { clientToken: 'token-1' } : {}) });
    };
    switch (`${method} ${path}`) {
      case 'GET /auth/session': return this.isOpen ? Response.json({ authenticated: true }) : Response.json({ locked: true, tunnelLocked: this.tunnelLocked }, { status: 401 });
      case 'POST /auth/session': return signIn(body.password === 'open sesame');
      case 'GET /auth/passkey/status': return Response.json({ enabled: true, hasPasskeys: this.hasPasskeys, passkeyCount: Number(this.hasPasskeys) });
      case 'POST /auth/passkey/authenticate/options':
      case 'POST /auth/passkey/register/options': return Response.json({ requestId: 'r1', optionsJSON: {} });
      case 'POST /auth/passkey/authenticate/verify': return signIn((body.response as { finger: string }).finger === 'mine');
      case 'POST /auth/passkey/register/verify': this.hasPasskeys = true; return Response.json({ ok: true });
      default: return new Response('', { status: 404 });
    }
  }

  async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
    switch (command) {
      case 'desktop_remote_password_login': this.shellSignIns.push(args); return this.shell();
      case 'desktop_hosts_get': return structuredClone(this.saved);
      case 'desktop_hosts_set': return Object.assign(this.saved, structuredClone(args.input));
      default: return null;
    }
  }
}

let door: Door;
class WebAuthnError extends Error { code = 'ERROR_CEREMONY_ABORTED'; }
const showPrompt = () => (door.prompt = deferred<object>()).promise;
mock.module('@simplewebauthn/browser', () => ({
  WebAuthnError,
  WebAuthnAbortService: { cancelCeremony: () => door.prompt?.reject(new WebAuthnError('canceled')) },
  browserSupportsWebAuthn: () => true,
  startAuthentication: showPrompt,
  startRegistration: showPrompt,
}));
const toasts: string[] = [];
const say = (text: string) => toasts.push(text);
mock.module('@/components/ui', () => ({ toast: { success: say, error: say, message: say } }));
mock.module('@/components/desktop/DesktopHostSwitcher', () => ({ DesktopHostSwitcherInline: () => 'Switch server' }));
setGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input), LOCAL);
  const answer = door.answer(init.method ?? 'GET', pathname, init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {});
  const gaveUp = new Promise<never>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  return Promise.race([answer, gaveUp]);
});

const { SessionAuthGate } = await import('./SessionAuthGate');
const { switchRuntimeEndpoint } = await import('@/lib/runtime-switch');
const { getRuntimeBearerTokenSync, notifyRuntimeAuthExpired } = await import('@/lib/runtime-auth');

const browser = window as unknown as Record<string, unknown>;
const switchTo = (apiBaseUrl: string, runtimeKey: string) => settle(() => switchRuntimeEndpoint({ apiBaseUrl, runtimeKey }));
/** Opens the app on this server, in the desktop app or in a browser. */
const open = async (apiBaseUrl: string, { desktop = false, runtimeKey = 'local' } = {}) => {
  Object.assign(browser, desktop ? {
    __PICHAMBER_ELECTRON__: { runtime: 'electron' }, __PICHAMBER_LOCAL_ORIGIN__: LOCAL,
    __PICHAMBER_DESKTOP__: { invoke: (command: string, args: Record<string, unknown>) => door.invoke(command, args) },
  } : { __PICHAMBER_ELECTRON__: undefined, __PICHAMBER_LOCAL_ORIGIN__: undefined, __PICHAMBER_DESKTOP__: undefined });
  await switchTo(apiBaseUrl, runtimeKey);
  await mount(<SessionAuthGate>The app</SessionAuthGate>);
  await settle();
};
const title = () => wholePage.select('h1')[0]?.textContent ?? (wholePage.has('The app') ? 'The app' : 'loading');
const alert = () => wholePage.select('[role="alert"]')[0]?.textContent;
const unlock = async (password = 'open sesame') => {
  await wholePage.type('Password', password);
  await wholePage.fire(wholePage.select('form')[0], 'submit');
  await settle();
};
const finishPrompt = (finger: string) => settle(() => door.prompt!.resolve({ finger }));

beforeEach(() => {
  door = new Door();
  toasts.length = 0;
  localStorage.clear();
  browser.isSecureContext = true;
});

describe('in a browser', () => {
  test('a server without a password, or already unlocked, shows the app', async () => {
    door.isOpen = true;
    await open(BOX);
    expect(title()).toBe('The app');
  });

  test('a password unlocks it, a wrong one says so until the next letter', async () => {
    await open(BOX);
    expect(title()).toBe('Unlock PiChamber');
    expect(wholePage.text()).toContain('Enter the password for box.example.');
    expect(wholePage.has('Switch server')).toBe(false);
    await unlock('guess');
    expect([title(), alert()]).toEqual(['Unlock PiChamber', 'Incorrect password. Try again.']);
    await wholePage.type('Password', 'o');
    expect(alert()).toBeUndefined();
    await wholePage.click('Stay unlocked on this device for 7 days');
    await unlock();
    expect(title()).toBe('The app');
    expect(door.signIns.at(-1)).toMatchObject({ password: 'open sesame', trustDevice: true, issueClientToken: false });
    expect(localStorage.getItem('pichamber.uiAuth.trustDevice')).toBe('true');
  });

  test('a server that does not answer is tried four more times before the page says so', async () => {
    door.isDown = true;
    await open(BOX);
    await pass(13_000);
    expect(title()).toBe('loading');
    await pass(2_000);
    expect(title()).toBe('Unable to reach server');
    const tries = () => door.requests.filter((request) => request === 'GET /auth/session').length;
    expect(tries()).toBe(5);
    await pass(60_000);
    expect(tries()).toBe(5);
    door.isDown = false;
    await wholePage.click('Try again');
    await settle();
    expect(title()).toBe('Unlock PiChamber');
  });

  test('a server that takes the request and never answers is given 15 seconds', async () => {
    door.instead['GET /auth/session'] = () => new Promise(() => {});
    await open(BOX);
    await pass(14_000);
    door.instead = {};
    expect(title()).toBe('loading');
    await pass(3_000);
    expect(title()).toBe('Unlock PiChamber');
  });

  test.each<[string, () => Response, string, string]>([
    ['too many wrong passwords', () => Response.json({ retryAfter: 290 }, { status: 429 }), 'Too many attempts', 'Wait 5 minutes, then try again.'],
    ['a broken server', () => new Response('', { status: 500 }), 'Unable to reach server', 'box.example did not answer.'],
  ])('%s', async (_what, answer, heading, text) => {
    await open(BOX);
    door.instead['POST /auth/session'] = answer;
    await unlock();
    expect(title()).toBe(heading);
    expect(wholePage.text()).toContain(text);
    await wholePage.click('Try again');
    await settle();
    expect([title(), alert()]).toEqual(['Unlock PiChamber', undefined]);
  });

  test('a tunnel asks for its connect link, not a password', async () => {
    door.tunnelLocked = true;
    await open(BOX);
    expect(title()).toBe('Open the connect link');
    expect(wholePage.select('input')).toEqual([]);
  });

  test('a session that ends asks for the password again', async () => {
    door.isOpen = true;
    await open(BOX);
    door.isOpen = false;
    await settle(() => notifyRuntimeAuthExpired());
    expect(title()).toBe('Unlock PiChamber');
  });
});

describe('a passkey', () => {
  test('unlocks, can be canceled, and says why it was refused', async () => {
    door.hasPasskeys = true;
    await open(BOX);
    expect(wholePage.has('Add a passkey after unlocking')).toBe(false);
    const ask = async () => { await wholePage.click('Unlock with passkey'); await settle(); };
    await ask();
    await wholePage.click('Cancel passkey');
    await settle();
    expect([title(), alert()]).toEqual(['Unlock PiChamber', undefined]);
    await ask();
    await finishPrompt('theirs');
    expect(alert()).toBe('Invalid credentials');
    await ask();
    await finishPrompt('mine');
    expect(title()).toBe('The app');
  });

  test.each<[string, () => Promise<unknown>, string, boolean]>([
    ['is added', () => finishPrompt('mine'), 'Passkey added', true],
    ['is not added when its prompt is closed', () => settle(() => door.prompt!.reject(new WebAuthnError('closed'))), 'Passkey setup canceled', false],
    ['is not added when the browser cannot', () => settle(() => door.prompt!.reject(new Error('No authenticator'))), 'No authenticator', false],
  ])('%s after a password unlock, and the app opens either way', async (_what, respond, toast, isAdded) => {
    await open(BOX);
    await wholePage.click('Add a passkey after unlocking');
    await unlock();
    expect(title()).toBe('Unlock PiChamber');
    await respond();
    expect(title()).toBe('The app');
    expect([toasts, door.hasPasskeys]).toEqual([[toast], isAdded]);
  });

  test('is not offered on a page the browser does not trust', async () => {
    browser.isSecureContext = false;
    door.hasPasskeys = true;
    await open(BOX);
    expect(['Unlock with passkey', 'Add a passkey after unlocking'].filter(wholePage.has)).toEqual([]);
  });
});

describe('in the desktop app', () => {
  const remote = { desktop: true, runtimeKey: 'host:box' };

  test('its own server gives it a token, which it keeps', async () => {
    await open(LOCAL, { desktop: true });
    await unlock();
    expect(title()).toBe('The app');
    expect(door.signIns).toEqual([{
      password: 'open sesame', trustDevice: false, issueClientToken: true, clientLabel: 'PiChamber Desktop', clientKind: 'desktop-local', dedupeKey: 'desktop-local',
    }]);
    expect([door.saved.localClientToken, getRuntimeBearerTokenSync(), door.shellSignIns]).toEqual(['token-1', 'token-1', []]);
  });

  test('a remote server is signed in to by the app, even when the page cannot reach it', async () => {
    door.isDown = true;
    door.shell = () => ({ token: 'token-2' });
    await open(BOX, remote);
    expect(title()).toBe('Unlock PiChamber');
    expect(wholePage.text()).toContain('Switch server');
    expect(wholePage.has('Add a passkey after unlocking')).toBe(false);
    door.isDown = false;
    door.isOpen = true;
    await unlock();
    expect(title()).toBe('The app');
    expect(door.shellSignIns).toMatchObject([{ url: BOX, password: 'open sesame', trustDevice: false }]);
    expect([door.saved.hosts[0].clientToken, getRuntimeBearerTokenSync(), door.signIns]).toEqual(['token-2', 'token-2', []]);
  });

  test.each<[string, unknown, string, string | undefined]>([
    ['refuses the password', { status: 401 }, 'Unlock PiChamber', 'Incorrect password. Try again.'],
    ['has had too many', { status: 429 }, 'Too many attempts', undefined],
  ])('a remote server that %s', async (_what, answer, heading, message) => {
    door.shell = () => answer;
    await open(BOX, remote);
    await unlock();
    expect([title(), alert(), door.signIns]).toEqual([heading, message, []]);
  });

  test('the page signs in itself when the app cannot', async () => {
    await open(BOX, remote);
    await unlock();
    expect([title(), door.saved.hosts[0].clientToken]).toEqual(['The app', 'token-1']);
  });

  test('a sign-in that finishes after switching to another server is dropped', async () => {
    const shell = deferred<unknown>();
    door.shell = () => shell.promise;
    await open(BOX, remote);
    await unlock();
    await switchTo(OTHER, 'host:other');
    await settle(() => shell.resolve({ token: 'token-2' }));
    expect(title()).toBe('Unlock PiChamber');
    expect((wholePage.find('Password') as unknown as HTMLInputElement).value).toBe('');
    expect([door.saved.hosts[0].clientToken, getRuntimeBearerTokenSync(), door.signIns]).toEqual([undefined, '', []]);
  });
});
