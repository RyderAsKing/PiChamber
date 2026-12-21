import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';

import { FakeClock } from './__tests__/fake-clock';
import { createScopedPiClient, invalidateResourcesCache, PiRequestError, PiSendUnconfirmedError, PiService, type PiClientScope } from './client';
import { observePiStreamEpoch, resetPiRuntimeHealthCache } from './transport';

interface Request { method: string; url: string; body: unknown }
type Reply = (request: Request) => Response | Promise<Response>;

const realFetch = globalThis.fetch;
const client = new PiService();
let clock: FakeClock;
let requests: Request[];
/** What the server answers, one per request; the last one repeats. */
let replies: Reply[];

const json = (body: unknown, status = 200): Reply => () => Response.json(body, { status });
const failure = (status: number, code: string, fields = {}) => json({ error: { code, ...fields } }, status);
const noContent: Reply = () => new Response(null, { status: 204 });
const networkLoss: Reply = () => Promise.reject(new TypeError('network down'));
const noAnswer: Reply = () => new Promise(() => undefined);

/** Wait for a call, including the pause before its retry. */
const outcomeOf = async <T>(call: Promise<T>, waitMs = 500): Promise<{ value?: T; error?: unknown }> => {
  const outcome = call.then((value) => ({ value }), (error: unknown) => ({ error }));
  await clock.advance(waitMs);
  return outcome;
};

beforeEach(() => {
  clock = new FakeClock();
  clock.install();
  switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'runtime-a' });
  observePiStreamEpoch(getRuntimeKey(), 'epoch-a');
  resetPiRuntimeHealthCache();
  invalidateResourcesCache();
  requests = [];
  replies = [json({ ok: true })];
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://localhost');
    // Pointing the app at a server also makes it ask for other things.
    if (!url.pathname.startsWith('/api/pi/')) return new Response(null, { status: 404 });
    const request = {
      method: init.method ?? 'GET',
      url: url.pathname.slice('/api/pi'.length) + url.search,
      body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : init.body ?? undefined,
    };
    requests.push(request);
    const reply = replies.length > 1 ? replies.shift()! : replies[0];
    return Promise.race([reply(request), new Promise<never>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })]);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  clock.uninstall();
  globalThis.fetch = realFetch;
});

interface Row {
  call: (scope: PiClientScope) => Promise<unknown>;
  sends: [method: string, url: string, body?: unknown];
  /** The server's answer; when `result` is left out the caller gets it as is. */
  reply?: unknown;
  result?: unknown;
  /** A lost answer must not run it twice. */
  once?: true;
}

const here: PiClientScope = { directory: '/a b' };
const model = { providerId: 'p', modelId: 'm' };
const modelInput = { id: 'm2', name: 'Two', reasoning: true, thinkingLevelMap: { low: 'low-effort', high: null }, contextWindow: 64_000 };
const prompt = { name: 'review', description: 'Review', content: 'Do $1', location: 'global' as const };
const snippet = { name: 'note', content: 'Text', aliases: [], scope: 'global' as const };
const provider = { providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions', headers: { 'X-Client': 'private' }, models: [] };
const terminal = { background: '#fff', foreground: '#000', palette: [] };
const waiting = { sessions: [{ sessionId: 's1', directory: '/repo', pending: { count: 2, kind: 'approval', since: 50 } }], sequence: 9, streamEpoch: 'epoch-a' };

const rows: Row[] = [
  { call: (scope) => client.listProjects(scope), sends: ['GET', '/projects'] },
  { call: (scope) => client.selectProject('/chosen', scope), sends: ['POST', '/projects/select', { directory: '/chosen' }] },
  { call: (scope) => client.listSessions({ ...here, ...scope }), sends: ['GET', '/sessions?directory=%2Fa+b'] },
  { call: (scope) => client.listPendingInput(scope), sends: ['GET', '/sessions/pending-input'], reply: waiting },
  { call: (scope) => client.createSession({ cwd: '/work', title: 'demo' }, scope), sends: ['POST', '/sessions', { cwd: '/work', title: 'demo' }] },
  { call: (scope) => client.getSession('s/1', { ...here, ...scope }), sends: ['GET', '/sessions/s%2F1?directory=%2Fa+b'] },
  { call: (scope) => client.getSessionMessages('s1', { before: 'e5', limit: 25 }, { ...here, ...scope }), sends: ['GET', '/sessions/s1/messages?directory=%2Fa+b&before=e5&limit=25'] },
  { call: (scope) => client.renameSession({ sessionId: 's1', title: 'New' }, scope), sends: ['PATCH', '/sessions/s1', { sessionId: 's1', title: 'New' }], result: undefined },
  { call: (scope) => client.generateSessionTitle({ sessionId: 's1', directory: '/a b' }, scope), sends: ['POST', '/sessions/s1/generate-title?directory=%2Fa+b'] },
  { call: (scope) => client.discardDraftSession('s1', { ...here, ...scope }), sends: ['POST', '/sessions/s1/discard-draft?directory=%2Fa+b'], reply: { discarded: true }, result: true },
  { call: (scope) => client.deleteSession({ sessionId: 's1' }, { ...here, ...scope }), sends: ['DELETE', '/sessions/s1?directory=%2Fa+b'], result: true },
  { call: (scope) => client.archiveSession({ sessionId: 's1', archived: true }, { ...here, ...scope }), sends: ['POST', '/sessions/s1/archive', { sessionId: 's1', archived: true, directory: '/a b' }], result: undefined },
  { call: (scope) => client.getSessionTree('s1', scope), sends: ['GET', '/sessions/s1/tree'] },
  { call: (scope) => client.navigateSession('s1', 'm1', scope), sends: ['POST', '/sessions/s1/navigate', { messageId: 'm1' }] },
  { call: (scope) => client.forkSession({ sessionId: 's1', messageId: 'm1' }, scope), sends: ['POST', '/sessions/s1/fork', { sessionId: 's1', messageId: 'm1' }] },
  { call: (scope) => client.cloneSession({ sessionId: 's1' }, scope), sends: ['POST', '/sessions/s1/clone', { sessionId: 's1' }] },
  { call: (scope) => client.abortSession({ sessionId: 's1' }, scope), sends: ['POST', '/sessions/s1/abort'], result: undefined },
  { call: (scope) => client.setSessionModel({ sessionId: 's1', model }, scope), sends: ['POST', '/sessions/s1/model', { sessionId: 's1', model }], result: undefined },
  { call: (scope) => client.setSessionThinking({ sessionId: 's1', thinking: 'high' }, scope), sends: ['POST', '/sessions/s1/thinking', { sessionId: 's1', thinking: 'high' }], result: undefined },
  { call: (scope) => client.compactSession({ sessionId: 's1', customInstructions: 'Keep' }, scope), sends: ['POST', '/sessions/s1/compact', { sessionId: 's1', customInstructions: 'Keep' }], reply: { accepted: true }, result: undefined },
  { call: (scope) => client.runBash({ sessionId: 's1', command: 'ls', excludeFromContext: true, clientId: 'tab' }, scope), sends: ['POST', '/sessions/s1/bash', { command: 'ls', excludeFromContext: true, clientId: 'tab' }], reply: { accepted: true, id: 'bash-1' }, result: { id: 'bash-1' } },
  { call: (scope) => client.abortBash({ sessionId: 's1' }, scope), sends: ['POST', '/sessions/s1/bash/abort'], result: undefined },

  { call: (scope) => client.listEngines(scope), sends: ['GET', '/engines'] },
  { call: (scope) => client.listProviders(scope), sends: ['GET', '/providers'] },
  { call: (scope) => client.refreshProviders({ ...here, ...scope }), sends: ['POST', '/providers/refresh', { directory: '/a b' }] },
  { call: (scope) => client.getProviderStatus('p/1', scope), sends: ['GET', '/providers/p%2F1/status'] },
  { call: (scope) => client.loginProvider({ providerId: 'p1', type: 'api_key', apiKey: 'not-a-key' }, scope), sends: ['POST', '/providers/p1/login', { providerId: 'p1', type: 'api_key', apiKey: 'not-a-key' }] },
  { call: (scope) => client.getProviderLogin('p1', 'l1', scope), sends: ['GET', '/providers/p1/login/l1'] },
  { call: (scope) => client.respondProviderLogin('p1', 'l1', 'code', scope), sends: ['POST', '/providers/p1/login/l1/respond', { value: 'code' }] },
  { call: (scope) => client.logoutProvider({ providerId: 'p1' }, scope), sends: ['POST', '/providers/p1/logout', { providerId: 'p1' }], result: undefined },
  { call: (scope) => client.getProviderConfig('p1', scope), sends: ['GET', '/providers/p1/config'] },
  { call: (scope) => client.setProviderModels(provider as never, scope), sends: ['PUT', '/providers/custom/models', provider] },
  { call: (scope) => client.addProviderModel({ providerId: 'custom', model: modelInput } as never, scope), sends: ['POST', '/providers/custom/models', modelInput] },

  { call: (scope) => client.getSandboxStatus(scope), sends: ['GET', '/sandbox'] },
  { call: (scope) => client.recheckSandbox(scope), sends: ['POST', '/sandbox/recheck'] },
  { call: (scope) => client.listProjectSandboxes(scope), sends: ['GET', '/sandbox/projects'] },
  { call: (scope) => client.getSandboxDefaults(scope), sends: ['GET', '/sandbox/defaults'], reply: { defaults: { mode: 'nono' } }, result: { mode: 'nono' } },
  { call: (scope) => client.setSandboxDefaults({ mode: 'nono' } as never, scope), sends: ['PUT', '/sandbox/defaults', { mode: 'nono' }] },
  { call: (scope) => client.setProjectSandbox('p 1', { mode: 'nono' }, scope), sends: ['PUT', '/sandbox/projects/p%201', { mode: 'nono' }], reply: { project: { projectId: 'p 1' } }, result: { projectId: 'p 1' } },
  { call: (scope) => client.getSandboxProfile(scope), sends: ['GET', '/sandbox/profile'], reply: { profile: null }, result: null },
  { call: (scope) => client.saveSandboxProfile('{}', scope), sends: ['PUT', '/sandbox/profile', { content: '{}' }], reply: { profile: null }, result: null },
  { call: (scope) => client.resetSandboxProfile(scope), sends: ['DELETE', '/sandbox/profile'], reply: { profile: null }, result: null },

  { call: (scope) => client.getSettings(scope), sends: ['GET', '/settings'] },
  { call: (scope) => client.setPiSettings({ scope: 'global' } as never, scope), sends: ['PUT', '/settings/pi', { scope: 'global' }] },
  { call: (scope) => client.setPiChamberDefaults({ defaultThinking: 'high' }, scope), sends: ['PUT', '/settings/defaults', { defaultThinking: 'high' }] },
  { call: (scope) => client.listCommands('/work', scope), sends: ['GET', '/commands?directory=%2Fwork'] },
  { call: (scope) => client.listSnippets('/work', scope), sends: ['GET', '/snippets?directory=%2Fwork'] },
  { call: (scope) => client.createSnippet(snippet as never, scope), sends: ['POST', '/snippets', snippet] },
  { call: (scope) => client.updateSnippet('n1', { content: 'New' } as never, '/work', scope), sends: ['PUT', '/snippets/n1?directory=%2Fwork', { content: 'New' }] },
  { call: (scope) => client.deleteSnippet('n1', '/work', scope), sends: ['DELETE', '/snippets/n1?directory=%2Fwork'] },
  { call: (scope) => client.listResources('/work', scope), sends: ['GET', '/resources?directory=%2Fwork'] },
  { call: (scope) => client.updateResource({ resourceId: 'r1', content: 'New' }, { ...here, ...scope }), sends: ['PUT', '/resources/r1?directory=%2Fa+b', { resourceId: 'r1', content: 'New' }] },
  { call: (scope) => client.createPromptTemplate(prompt, '/work', scope), sends: ['POST', '/resources/prompts?directory=%2Fwork', prompt] },
  { call: (scope) => client.updatePromptTemplate('r1', { name: 'two' }, '/work', scope), sends: ['PUT', '/resources/prompts/r1?directory=%2Fwork', { name: 'two' }] },
  { call: (scope) => client.deletePromptTemplate('r1', '/work', scope), sends: ['DELETE', '/resources/prompts/r1?directory=%2Fwork'] },
  { call: (scope) => client.deleteAttachment('a1', scope), sends: ['DELETE', '/attachments/a1'], result: undefined },

  { call: (scope) => client.listPlugins('/work', scope), sends: ['GET', '/plugins?directory=%2Fwork'] },
  { call: (scope) => client.setPluginEnabled('visuals', true, scope), sends: ['PUT', '/plugins/visuals', { enabled: true }] },
  { call: (scope) => client.setPluginState('visuals', { key: 'k', value: 1 } as never, scope), sends: ['PUT', '/plugins/visuals/state', { key: 'k', value: 1 }] },
  { call: (scope) => client.getPluginSessionState('s1', scope), sends: ['GET', '/plugins/sessions/s1'] },
  { call: (scope) => client.setPluginSessionState('visuals', 's1', { key: 'k', value: null } as never, scope), sends: ['PUT', '/plugins/visuals/sessions/s1', { key: 'k', value: null }] },

  { call: (scope) => client.listExtensions('/work', scope), sends: ['GET', '/extensions?directory=%2Fwork'] },
  { call: (scope) => client.getExtensionConfig('/work', scope), sends: ['GET', '/extensions/config?directory=%2Fwork'] },
  { call: (scope) => client.setExtensionConfig('x', { enabled: true } as never, scope), sends: ['PUT', '/extensions/config/x', { enabled: true }], once: true },
  { call: (scope) => client.removeExtensionPackage('x', '/work', scope), sends: ['DELETE', '/extensions/packages/x?directory=%2Fwork'], once: true },
  { call: (scope) => client.installExtensionPackage({ name: 'x' } as never, scope), sends: ['POST', '/extensions/packages', { name: 'x' }], once: true },
  { call: (scope) => client.updateExtensionPackage('x', '/work', scope), sends: ['POST', '/extensions/packages/x/update?directory=%2Fwork'], once: true },
  { call: (scope) => client.getExtensionPalette(terminal, scope), sends: ['POST', '/extensions/palette', { terminal }] },
  { call: (scope) => client.respondToExtensionDialog({ requestId: 'r1' } as never, scope), sends: ['POST', '/extensions/respond', { requestId: 'r1' }], result: undefined },
  { call: (scope) => client.runExtensionControl({ sessionId: 's1', id: 'mode', value: 'x' }, { ...here, ...scope }), sends: ['POST', '/extensions/control', { sessionId: 's1', id: 'mode', value: 'x', directory: '/a b' }], reply: { ran: true }, result: { ran: true }, once: true },
  { call: (scope) => client.runExtensionCommand({ sessionId: 's1', command: 'go' }, { ...here, ...scope }), sends: ['POST', '/extensions/command', { sessionId: 's1', command: 'go', directory: '/a b' }], reply: {}, result: { ran: false }, once: true },
  // Keys typed into an extension, and its Esc button, must not be typed twice.
  { call: (scope) => client.sendExtensionSurface('input', { sessionId: 's1', surfaceId: 'x', items: ['\r'] }, scope), sends: ['POST', '/sessions/s1/extensions/custom/input', { surfaceId: 'x', items: ['\r'] }], result: undefined, once: true },
  { call: (scope) => client.sendExtensionSurface('close', { sessionId: 's1', surfaceId: 'x' }, scope), sends: ['POST', '/sessions/s1/extensions/custom/close', { surfaceId: 'x' }], result: undefined, once: true },
  { call: (scope) => client.sendExtensionSurface('refresh', { sessionId: 's1', surfaceId: 'x' }, scope), sends: ['POST', '/sessions/s1/extensions/custom/refresh', { surfaceId: 'x' }], result: undefined },
  { call: (scope) => client.updateExtensionDraft({ sessionId: 's1', text: 'hi', revision: 3 }, scope), sends: ['POST', '/sessions/s1/editor-draft', { text: 'hi', revision: 3 }], result: undefined },

  { call: (scope) => client.searchMarketplace({ query: 'a', from: 20, pichamberOnly: true }, scope), sends: ['GET', '/marketplace/search?q=a&from=20&pichamber=1'] },
  { call: (scope) => client.getMarketplaceFeatured(scope), sends: ['GET', '/marketplace/featured'] },
  { call: (scope) => client.getMarketplacePackage('@a/b', scope), sends: ['GET', '/marketplace/package?name=%40a%2Fb'] },
  { call: (scope) => client.getMarketplaceVersions(['a', 'b'], scope), sends: ['GET', '/marketplace/versions?names=a%2Cb'] },
];

describe('every call', () => {
  for (const { call, sends: [method, url, body], once, ...row } of rows) {
    test(`${method} ${url} sends its input, ${once ? 'never twice' : 'again after a blip'}, and never to another server`, async () => {
      const reply = 'reply' in row ? row.reply : { ok: true };
      replies = [json(reply)];
      expect((await outcomeOf(call({}))).value).toEqual('result' in row ? row.result : reply);
      expect(requests).toEqual([{ method, url, body }]);

      requests = [];
      replies = [failure(503, 'DAEMON_UNAVAILABLE')];
      invalidateResourcesCache();
      // A failure is an error, never an empty answer.
      expect((await outcomeOf(call({}))).error).toMatchObject({ name: 'PiRequestError', code: 'DAEMON_UNAVAILABLE', status: 503 });
      expect(requests).toHaveLength(once ? 1 : 2);

      requests = [];
      expect((await outcomeOf(call({ runtimeKey: 'runtime-before' }))).error).toBeInstanceOf(PiRequestError);
      expect(requests).toEqual([]);
    });
  }
});

describe('an answer', () => {
  for (const [situation, first] of [['a daemon that was restarting', failure(503, 'DAEMON_TIMEOUT')], ['a lost connection', networkLoss]] as const) {
    test(`comes on the second try after ${situation}`, async () => {
      replies = [first, json({ sessions: [] })];
      expect(await outcomeOf(client.listSessions())).toEqual({ value: { sessions: [] } });
      expect(requests).toHaveLength(2);
    });
  }

  test('that refuses is not asked for again, and keeps the server\'s reasons', async () => {
    replies = [failure(503, 'SANDBOX_UNAVAILABLE', { reason: 'NO_LANDLOCK' })];
    expect((await outcomeOf(client.listProjectSandboxes())).error).toMatchObject({ code: 'SANDBOX_UNAVAILABLE', reason: 'NO_LANDLOCK', status: 503 });
    replies = [failure(400, 'INVALID_SANDBOX_PROFILE', { messages: ['bad rule', 7] })];
    expect((await outcomeOf(client.saveSandboxProfile('{}'))).error).toMatchObject({ messages: ['bad rule'] });
    replies = [() => new Response('<html>', { status: 502 })];
    expect((await outcomeOf(client.listSessions())).error).toMatchObject({ code: 'DAEMON_REQUEST_FAILED', status: 502 });
    expect(requests).toHaveLength(3);
  });

  test('of 404 to a deletion means it is already gone', async () => {
    replies = [failure(404, 'INVALID_SESSION')];
    expect((await outcomeOf(client.deleteSession({ sessionId: 's1' }))).value).toBe(true);
  });

  for (const [what, call, seconds] of [
    ['an ordinary call', () => client.listSessions(), 30],
    ['a call that may start a sandbox', () => client.getSession('s1'), 60],
    ['a title', () => client.generateSessionTitle({ sessionId: 's1' }), 50],
    ['a package install', () => client.installExtensionPackage({ name: 'x' } as never), 660],
  ] as const) {
    test(`is waited for ${seconds} seconds for ${what}`, async () => {
      replies = [noAnswer];
      let ended = false;
      const outcome = (call() as Promise<unknown>).catch((error: unknown) => { ended = true; return error; });
      await clock.advance(seconds * 1_000 - 1);
      expect(ended).toBe(false);
      await clock.advance(1);
      expect(await outcome).toMatchObject({ name: 'AbortError' });
      expect(requests).toHaveLength(1);
    });
  }

  test('from the server the app has left is refused, whatever it says', async () => {
    for (const reply of [json({ sessions: [] }), noContent]) {
      switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'runtime-a' });
      replies = [reply];
      expect((await outcomeOf(client.listSessions({ runtimeKey: 'runtime-a' }))).error).toBe(undefined);
      replies = [(request) => {
        switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'runtime-b' });
        return reply(request);
      }];
      expect((await outcomeOf(client.listSessions({ runtimeKey: 'runtime-a' }))).error).toMatchObject({ code: 'DAEMON_UNAVAILABLE' });
    }
  });

  const entry = { sessionId: 's1', directory: '/repo', pending: { count: 1, kind: 'input', since: 1 } };
  for (const [what, call, bodies] of [
    ['a waiting-input list', () => client.listPendingInput(), [
      { sessions: 'none', sequence: 1 },
      { sessions: [], sequence: -1 },
      { sessions: [] },
      { sessions: [{ ...entry, sessionId: '' }], sequence: 1 },
      { sessions: [{ ...entry, directory: '' }], sequence: 1 },
      { sessions: [{ ...entry, pending: null }], sequence: 1 },
      { sessions: [{ ...entry, pending: { ...entry.pending, count: 0 } }], sequence: 1 },
      { sessions: [{ ...entry, pending: { ...entry.pending, count: 100 } }], sequence: 1 },
      { sessions: [{ ...entry, pending: { ...entry.pending, kind: 'exotic' } }], sequence: 1 },
      { sessions: [{ ...entry, pending: { count: 1, kind: 'input' } }], sequence: 1 },
    ]],
    ['a shelf', () => client.getSessionShelf(), [{}, { entries: 'none' }]],
    ['a shelf entry', () => client.setSessionShelf({ sessionId: 's1', snoozedUntil: 5 } as never), [{}, { entry: 'none' }]],
    ['a started compaction', () => client.compactSession({ sessionId: 's1' }), [{ accepted: false }]],
    ['a started shell command', () => client.runBash({ sessionId: 's1', command: 'ls' }), [{ accepted: true }, { id: 'b1' }]],
  ] as const) {
    test(`that is not ${what} is an error, not an empty one`, async () => {
      for (const body of bodies) {
        replies = [json(body)];
        expect((await outcomeOf(call() as Promise<unknown>)).error).toMatchObject({ code: 'DAEMON_PROTOCOL_MISMATCH' });
      }
    });
  }

  test('may leave out the main daemon\'s place in a waiting-input list only by saying it is incomplete', async () => {
    replies = [json({ sessions: [], incomplete: true })];
    expect((await outcomeOf(client.listPendingInput())).value).toEqual({ sessions: [], incomplete: true });
  });
});

test('a client made for a folder asks about that folder', async () => {
  await outcomeOf(createScopedPiClient('/scoped').listSessions());
  expect(requests[0].url).toBe('/sessions?directory=%2Fscoped');
});

test('health tells whether the daemon is up, with its epoch', async () => {
  replies = [json({ state: 'ready', protocolVersion: 1, capabilities: ['x'], streamEpoch: 'epoch-a' })];
  expect((await outcomeOf(client.health())).value).toEqual({ state: 'ready', protocolVersion: 1, capabilities: ['x'], streamEpoch: 'epoch-a' });
  resetPiRuntimeHealthCache();
  replies = [failure(401, 'UNAUTHORIZED')];
  expect((await outcomeOf(client.health())).value).toMatchObject({ state: 'unavailable', error: { code: 'DAEMON_AUTH_FAILED' } });
});

test('an upload sends the bytes, the name and the progress', async () => {
  const sent: Array<{ headers: Headers; text: string }> = [];
  const attachment = { id: 'a1', name: 'notes_.txt', mime: 'text/plain', size: 5, expiresAt: 10 };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push({ headers: new Headers(init.headers), text: await new Response(init.body).text() });
    return sent.length === 1 ? Response.json({ attachment }, { status: 201 }) : new Response(null, { status: 413 });
  }) as unknown as typeof fetch;
  const progress: number[] = [];
  const upload = () => client.uploadAttachment(new Blob(['hello']), {
    filename: 'notes ü.txt', mime: 'text/plain', onProgress: ({ loaded }) => progress.push(loaded),
  });
  expect((await outcomeOf(upload())).value).toEqual(attachment);
  expect(sent[0].text).toBe('hello');
  expect(sent[0].headers.get('content-type')).toBe('application/octet-stream');
  expect(decodeURIComponent(sent[0].headers.get('x-pichamber-filename')!)).toBe('notes ü.txt');
  expect(sent[0].headers.get('x-pichamber-mime')).toBe('text/plain');
  expect(progress).toEqual([0, 5]);
  expect((await outcomeOf(upload())).error).toMatchObject({ code: 'ATTACHMENT_FAILED', status: 413 });
});

// The daemon may have taken a message whose answer was lost. Sending it again
// would run the turn twice, so the client asks for the receipt instead.
describe('sending a message', () => {
  const accepted = { accepted: true, messageId: 'm1' };
  const input = { sessionId: 's1', text: 'hello', operationId: 'op-1' };
  const receiptOf = (status: string, receipt?: unknown) => json({ status, receipt });

  for (const [kind, path, send] of [
    ['prompt', 'prompt', (scope?: PiClientScope) => client.sendPrompt(input, scope)],
    ['steer', 'steer', (scope?: PiClientScope) => client.sendSteer(input, scope)],
    ['followUp', 'follow-up', (scope?: PiClientScope) => client.sendFollowUp(input, scope)],
  ] as const) {
    test(`as ${kind} goes out once, and its receipt answers for a lost reply`, async () => {
      replies = [json(accepted, 202)];
      expect(await outcomeOf(send(here))).toEqual({ value: accepted });
      expect(requests).toEqual([{ method: 'POST', url: `/sessions/s1/${path}?directory=%2Fa+b`, body: { ...input, streamEpoch: 'epoch-a' } }]);

      requests = [];
      replies = [networkLoss, receiptOf('accepted', accepted)];
      expect(await outcomeOf(send(here))).toEqual({ value: accepted });
      expect(requests.map((request) => request.url)).toEqual([`/sessions/s1/${path}?directory=%2Fa+b`, '/sessions/s1/send-receipt?directory=%2Fa+b']);
      expect(requests[1].body).toEqual({ kind, operationId: 'op-1', streamEpoch: 'epoch-a' });
    });
  }

  for (const [situation, sendReply, receiptReplies, code] of [
    ['the receipt is unknown', networkLoss, [receiptOf('unknown')], 'DAEMON_REQUEST_FAILED'],
    ['the receipt has expired', networkLoss, [receiptOf('expired')], 'DAEMON_REQUEST_FAILED'],
    ['the receipt is still pending', networkLoss, [receiptOf('pending')], 'DAEMON_REQUEST_FAILED'],
    ['the receipt is not one', networkLoss, [receiptOf('accepted', { accepted: true })], 'DAEMON_REQUEST_FAILED'],
    ['the receipt cannot be read', networkLoss, [failure(500, 'OTHER')], 'DAEMON_REQUEST_FAILED'],
    ['the daemon timed out', failure(503, 'DAEMON_TIMEOUT'), [receiptOf('unknown')], 'DAEMON_TIMEOUT'],
    ['the request timed out', failure(408, 'DAEMON_TIMEOUT'), [receiptOf('unknown')], 'DAEMON_TIMEOUT'],
    ['the operation is too old to check', failure(410, 'OPERATION_EXPIRED'), [receiptOf('expired')], 'OPERATION_EXPIRED'],
    ['the reply names no message', json({ accepted: true }), [receiptOf('unknown')], 'DAEMON_PROTOCOL_MISMATCH'],
    // Another daemon's receipts say nothing about this one's messages.
    ['the daemon restarted', failure(409, 'STALE_STREAM_EPOCH'), [], 'STALE_STREAM_EPOCH'],
  ] as const) {
    test(`is unconfirmed, not failed and not repeated, when ${situation}`, async () => {
      replies = [sendReply, ...receiptReplies];
      const { error } = await outcomeOf(client.sendPrompt(input));
      expect(error).toBeInstanceOf(PiSendUnconfirmedError);
      expect(error).toMatchObject({ code });
      expect((error as Error).cause).toBeInstanceOf(sendReply === networkLoss ? TypeError : PiRequestError);
      expect(requests).toHaveLength(1 + receiptReplies.length);
    });
  }

  test('without an operation id has no receipt to ask for', async () => {
    replies = [networkLoss];
    expect((await outcomeOf(client.sendPrompt({ sessionId: 's1', text: 'hello' }))).error).toBeInstanceOf(PiSendUnconfirmedError);
    expect(requests).toHaveLength(1);
  });

  // Unreadable transcripts: #309.
  for (const [status, code] of [
    [400, 'INVALID_PROMPT'], [409, 'OPERATION_PAYLOAD_MISMATCH'], [503, 'SANDBOX_UNAVAILABLE'],
    [503, 'MALFORMED_SESSION_JSONL'], [503, 'SESSION_JSONL_UNREADABLE'],
  ] as const) {
    test(`is plainly refused with ${code}, without a receipt or a repeat`, async () => {
      replies = [failure(status, code, { reason: 'WHY' })];
      const { error } = await outcomeOf(client.sendPrompt(input));
      expect(error).toBeInstanceOf(PiRequestError);
      expect(error).toMatchObject({ code, status, reason: 'WHY' });
      expect(requests).toHaveLength(1);
    });
  }

  test('never reaches another server or a daemon that is not the one it was written for', async () => {
    for (const scope of [{ runtimeKey: 'runtime-before' }, { streamEpoch: 'epoch-before' }]) {
      expect((await outcomeOf(client.sendPrompt(input, scope))).error).toBeInstanceOf(PiSendUnconfirmedError);
      expect((await outcomeOf(client.getSendReceipt({ sessionId: 's1', kind: 'prompt', operationId: 'op-1' }, scope))).error).toBeInstanceOf(PiRequestError);
    }
    expect(requests).toEqual([]);
  });

  for (const [situation, change] of [
    ['the app moves to another server', () => { switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'runtime-b' }); }],
    ['the daemon restarts', () => { observePiStreamEpoch('runtime-a', 'epoch-b'); }],
  ] as const) {
    test(`is unconfirmed when ${situation} before the reply`, async () => {
      replies = [() => { change(); return Response.json(accepted); }];
      expect((await outcomeOf(client.sendPrompt(input))).error).toBeInstanceOf(PiSendUnconfirmedError);
      expect(requests).toHaveLength(1);
    });
  }
});

describe('skills and prompts', () => {
  const catalog = (name: string) => json({ skills: [{ id: 's', name }], prompts: [], agents: [] });
  const read = async (scope?: PiClientScope, directory = '/work') => (await outcomeOf(client.listResources(directory, scope))).value?.skills[0].name;

  test('are read once for everyone who asks within five seconds, per folder and server', async () => {
    replies = [catalog('one'), catalog('two'), catalog('three'), catalog('four')];
    const [first, second] = await Promise.all([client.listResources('/work'), client.listResources('/work')]);
    // Each caller has its own copy.
    first.skills[0].name = 'changed';
    expect(second.skills[0].name).toBe('one');
    expect(await read()).toBe('one');
    expect(await read(undefined, '/other')).toBe('two');
    switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'runtime-b' });
    expect(await read()).toBe('three');
    await clock.advance(5_000);
    expect(await read()).toBe('four');
    expect(requests).toHaveLength(4);
  });

  test('are read again when asked to, and after a failure', async () => {
    replies = [failure(500, 'OTHER'), catalog('one'), catalog('two')];
    expect(await read()).toBeUndefined();
    expect(await read()).toBe('one');
    expect(await read({ reload: true })).toBe('two');
    expect(await read()).toBe('two');
    expect(requests).toHaveLength(3);
  });

  for (const [what, change] of [
    ['an edited resource', () => client.updateResource({ resourceId: 'r', content: 'x' })],
    ['a new prompt', () => client.createPromptTemplate(prompt)],
    ['an edited prompt', () => client.updatePromptTemplate('r', { name: 'two' })],
    ['a deleted prompt', () => client.deletePromptTemplate('r')],
  ] as const) {
    test(`are read again after ${what}, but not after a failed change`, async () => {
      replies = [catalog('old'), failure(500, 'OTHER'), json({}), catalog('new')];
      await read();
      await outcomeOf(change());
      expect(await read()).toBe('old');
      await outcomeOf(change());
      expect(await read()).toBe('new');
    });
  }

  test('read before a change do not come back after it', async () => {
    let answerOld: (response: Response) => void = () => undefined;
    replies = [() => new Promise((resolve) => { answerOld = resolve; }), json({}), catalog('new')];
    const old = client.listResources('/work');
    await outcomeOf(client.deletePromptTemplate('r'));
    answerOld(await catalog('old')({} as Request));
    expect((await old).skills[0].name).toBe('old');
    expect(await read()).toBe('new');
  });
});
