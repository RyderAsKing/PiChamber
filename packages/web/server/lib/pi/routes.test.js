import express from 'express';
import { describe, expect, it, vi } from 'vitest';

import { normalizeServerUpdateChannel } from '../updates/release-check.js';
import { registerPiRuntimeRoutes } from './routes.js';
import { daemonError, detail, fakeDaemon, openEvents, row, serve, session, startRoutes } from './routes.test-kit.js';

const ID = 'a'.repeat(43);
const PKG = 'b'.repeat(43);
const EPOCH = 'epoch-routes';
const model = { id: 'model', providerId: 'custom', label: 'Model' };
const provider = { providerId: 'custom', label: 'Custom', baseUrl: 'https://api.example.test/v1', api: 'openai-completions' };
const terminal = { background: '#ffffff', foreground: '#000000', palette: Array(16).fill('#123456') };
const npmPackage = { id: PKG, source: 'npm:pi-btw@0.8.1', scope: 'user', kind: 'npm', installed: true, filtered: false };
const extensionConfig = {
  directory: '/work',
  project: { available: true, trusted: true },
  packages: [npmPackage],
  extensions: [{ id: ID, name: 'tidy/index.ts', group: 'package', packageId: PKG, scope: 'user', global: true, project: { state: 'unload', inherited: true, enabled: false } }],
  installFailures: [{ source: 'npm:gone', message: 'not found' }],
};
const resources = { skills: [], prompts: [], agents: [] };
// A daemon answer always carries something the browser must never see.
const secret = { credential: 'never-public', path: '/private' };

const quietly = async (run) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await run(warn);
  } finally {
    warn.mockRestore();
  }
};

describe('Pi routes', () => {
  // [request, the one command it becomes, what the daemon answers, response]
  it.each([
    [['GET', '/projects'], ['projects.list', undefined],
      { projects: [{ directory: '/w', selected: true, ...secret }] }, 200, { projects: [{ directory: '/w', selected: true }] }],
    [['POST', '/projects/select', { directory: '/w' }], ['projects.select', { directory: '/w' }], { directory: '/w', ...secret }, 200, { directory: '/w' }],
    [['GET', '/engines'], ['engines.list', undefined],
      { engines: [{ id: 'example', label: 'Example', commands: ['sessions.open', 'bogus', 42], ...secret }] }, 200,
      { engines: [{ id: 'example', label: 'Example', commands: ['sessions.open'] }] }],

    [['GET', '/providers?directory=/w'], ['providers.list', { directory: '/w' }],
      { providers: [{ id: 'custom', label: 'Custom', authenticated: true, ...secret, models: [{ ...model, contextWindow: 100, supportsThinking: true, thinkingLevels: ['low', 'bad', 'max'] }] }] }, 200,
      { providers: [{ id: 'custom', label: 'Custom', authenticated: true, models: [{ ...model, contextWindow: 100, supportsThinking: true, thinkingLevels: ['low', 'max'] }] }] }],
    [['GET', '/providers/custom/config'], ['providers.config.get', { providerId: 'custom' }], { config: null }, 200, { config: null }],
    [['PUT', '/providers/custom/models', { label: 'Custom', providerId: 'other', models: [model] }],
      ['providers.models.set', { providerId: 'custom', label: 'Custom', models: [model] }],
      { config: { ...provider, apiKey: 'never-public', headers: { Authorization: 'x' }, models: [{ ...model, input: ['text'], headers: { 'X-Model': 'x' }, compat: {}, private: true }] }, deferred: true }, 200,
      { config: { ...provider, models: [{ ...model, input: ['text'] }] }, deferred: true }],
    // Model fields the route does not support never reach the daemon.
    [['POST', '/providers/custom/models', { id: 'm2', name: 'M2', reasoning: true, thinkingLevelMap: { low: 'l' }, input: ['text'], contextWindow: 64_000, maxTokens: 8_192, headers: { 'X-Model': 'x' }, baseUrl: 'https://other.test' }],
      ['providers.models.add', { providerId: 'custom', model: { id: 'm2', name: 'M2', reasoning: true, thinkingLevelMap: { low: 'l' }, input: ['text'], contextWindow: 64_000, maxTokens: 8_192 } }],
      { config: { ...provider, ...secret, models: [model] } }, 201, { config: { ...provider, models: [model] } }],
    [['GET', '/providers/custom/status'], ['providers.status', { providerId: 'custom' }], { providerId: 'custom', authenticated: false, ...secret }, 200, { providerId: 'custom', authenticated: false }],
    [['POST', '/providers/custom/login', { type: 'api_key', apiKey: 'typed-key' }], ['providers.login', { providerId: 'custom', type: 'api_key', apiKey: 'typed-key' }],
      { login: { id: 'l1', providerId: 'custom', state: 'pending', deviceCode: { userCode: 'ABCD', verificationUri: 'https://example.test/device', ...secret } } }, 202,
      { login: { id: 'l1', providerId: 'custom', state: 'pending', deviceCode: { userCode: 'ABCD', verificationUri: 'https://example.test/device' } } }],
    [['POST', '/providers/custom/login/l1/respond', { value: 'code' }], ['providers.login.respond', { providerId: 'custom', loginId: 'l1', value: 'code' }],
      { login: { id: 'l1', providerId: 'custom', state: 'failed', error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'state mismatch', stack: 'x' } } }, 200,
      { login: { id: 'l1', providerId: 'custom', state: 'failed', error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'state mismatch' } } }],
    [['POST', '/providers/custom/logout'], ['providers.logout', { providerId: 'custom' }], { providerId: 'custom', authenticated: false }, 200, { providerId: 'custom', authenticated: false }],
    [['PUT', '/settings/pi', { scope: 'global', defaultThinking: 'high' }], ['settings.set', { scope: 'global', defaultThinking: 'high' }],
      { global: { defaultThinking: 'high' }, project: { trusted: false }, deferred: true }, 200,
      { pi: { global: { defaultThinking: 'high' }, project: { trusted: false } }, deferred: true }],

    [['GET', '/resources'], ['resources.list', {}],
      {
        skills: [{ id: 's', kind: 'skill', name: 'review', description: 'd', location: 'global', filePath: '/private/SKILL.md' }],
        prompts: [{ id: 'p', kind: 'prompt', name: 'review', location: 'project', content: 'c', editable: true, filePath: '/private/review.md' }],
        agents: [{ id: 'a', kind: 'agents', name: 'AGENTS.md', location: 'global', content: 'c', editable: true, filePath: '/private/AGENTS.md' }],
      }, 200,
      {
        skills: [{ id: 's', kind: 'skill', name: 'review', description: 'd', location: 'global' }],
        prompts: [{ id: 'p', kind: 'prompt', name: 'review', location: 'project', content: 'c', editable: true }],
        agents: [{ id: 'a', kind: 'agents', name: 'AGENTS.md', location: 'global', content: 'c', editable: true }],
      }],
    [['PUT', '/resources/a', { content: 'Rules' }], ['resources.update', { resourceId: 'a', content: 'Rules' }], { ...resources, deferred: true }, 200, { ...resources, deferred: true }],
    [['POST', '/resources/prompts?directory=/work', { name: 'review', description: 'd', content: 'Do $1', location: 'global' }],
      ['resources.prompts.create', { name: 'review', description: 'd', content: 'Do $1', location: 'global', directory: '/work' }], resources, 201, resources],
    [['PUT', '/resources/prompts/p?directory=/work', { name: 'review2' }], ['resources.prompts.update', { resourceId: 'p', directory: '/work', name: 'review2' }], resources, 200, resources],
    [['DELETE', '/resources/prompts/p?directory=/work'], ['resources.prompts.delete', { resourceId: 'p', directory: '/work' }], resources, 200, resources],

    [['PATCH', '/sessions/s1', { sessionId: 'other', title: 'Renamed' }], ['sessions.rename', { sessionId: 's1', title: 'Renamed' }], {}, 204],
    [['POST', '/sessions/draft/discard-draft?directory=/work'], ['sessions.discardDraft', { sessionId: 'draft', directory: '/work' }], { discarded: true, ...secret }, 200, { discarded: true }],
    [['POST', '/sessions/s1/discard-draft'], ['sessions.discardDraft', { sessionId: 's1' }], {}, 200, { discarded: false }],
    [['GET', '/sessions/s1/messages?directory=/work&before=e5&limit=25'], ['sessions.messages', { sessionId: 's1', directory: '/work', before: 'e5', limit: 25 }],
      detail('s1', '/work', { hasMoreBefore: false }), 200, detail('s1', '/work', { hasMoreBefore: false })],
    [['GET', '/sessions/s1/tree'], ['sessions.tree', { sessionId: 's1' }],
      { rootId: 's1', nodes: [{ entryId: 'e1', updatedAt: 2, children: [], ...secret }] }, 200, { rootId: 's1', nodes: [{ entryId: 'e1', updatedAt: 2, children: [] }] }],
    [['POST', '/sessions/s1/navigate', { sessionId: 'other', messageId: 'e1' }], ['sessions.navigate', { sessionId: 's1', messageId: 'e1' }], detail('s1'), 200, expect.objectContaining(detail('s1'))],
    [['POST', '/sessions/s1/fork', { sessionId: 'other', messageId: 'e1' }], ['sessions.fork', { sessionId: 's1', messageId: 'e1' }], detail('s2'), 201, expect.objectContaining(detail('s2'))],
    [['POST', '/sessions/s1/clone', { sessionId: 'other' }], ['sessions.clone', { sessionId: 's1' }], detail('s2'), 201, expect.objectContaining(detail('s2'))],
    ...[['prompt', 'sessions.prompt'], ['steer', 'sessions.steer'], ['follow-up', 'sessions.followUp']].map(([path, command]) => [
      ['POST', `/sessions/s1/${path}`, { sessionId: 'other', text: 'hi', operationId: 'op-1', streamEpoch: EPOCH }],
      [command, { sessionId: 's1', text: 'hi', operationId: 'op-1', streamEpoch: EPOCH }],
      { accepted: true, messageId: 'e2', deduplicated: true, ...secret }, 202, { accepted: true, messageId: 'e2', deduplicated: true },
    ]),
    [['POST', '/sessions/s1/abort', { sessionId: 'other' }], ['sessions.abort', { sessionId: 's1' }], {}, 204],
    [['POST', '/sessions/s1/model', { sessionId: 'other', model: { providerId: 'p', modelId: 'm' } }], ['sessions.setModel', { sessionId: 's1', model: { providerId: 'p', modelId: 'm' } }], {}, 204],
    [['POST', '/sessions/s1/thinking', { sessionId: 'other', thinking: 'high' }], ['sessions.setThinking', { sessionId: 's1', thinking: 'high' }], {}, 204],
    [['POST', '/sessions/s1/compact', { sessionId: 'other', thinking: 'low' }], ['sessions.compact', { sessionId: 's1', thinking: 'low' }], { accepted: true }, 202, { accepted: true }],
    [['POST', '/sessions/s1/bash', { command: 'ls -la', excludeFromContext: true, clientId: 'tab-1', sessionId: 'other' }],
      ['sessions.bash', { sessionId: 's1', command: 'ls -la', excludeFromContext: true, clientId: 'tab-1' }], { accepted: true, id: 'b1', ...secret }, 202, { accepted: true, id: 'b1' }],
    // An unusable tab id is dropped, not refused: it only sizes a surface.
    [['POST', '/sessions/s1/bash', { command: 'pwd', clientId: 'x'.repeat(129) }], ['sessions.bash', { sessionId: 's1', command: 'pwd' }], { accepted: true, id: 'b1' }, 202, { accepted: true, id: 'b1' }],
    [['POST', '/sessions/s1/bash/abort', {}], ['sessions.abortBash', { sessionId: 's1' }], {}, 204],
    [['POST', '/sessions/s1/editor-draft', { text: 'draft', revision: 5, directory: '/work' }], ['extensions.draft', { sessionId: 's1', text: 'draft', revision: 5, directory: '/work' }], {}, 204],
    ...['pending', 'expired', 'unknown'].map((status) => [
      ['POST', '/sessions/s1/send-receipt', { kind: 'steer', operationId: 'op-1', streamEpoch: EPOCH }],
      ['sessions.sendReceipt', { kind: 'steer', sessionId: 's1', operationId: 'op-1', streamEpoch: EPOCH }], { status }, 200, { status },
    ]),
    [['POST', '/sessions/s1/send-receipt', { kind: 'prompt', operationId: 'op-1' }], ['sessions.sendReceipt', { kind: 'prompt', sessionId: 's1', operationId: 'op-1' }],
      { status: 'accepted', receipt: { accepted: true, messageId: 'e1' } }, 200, { status: 'accepted', receipt: { accepted: true, messageId: 'e1' } }],

    [['POST', '/extensions/respond', { requestId: 'r1', value: 'b', note: 'darker header' }], ['extensions.respond', { requestId: 'r1', value: 'b', note: 'darker header' }], { resolved: true }, 204],
    [['POST', '/extensions/respond', { requestId: 'r1', values: { name: 'x' }, directory: '/work' }], ['extensions.respond', { requestId: 'r1', values: { name: 'x' }, directory: '/work' }], { resolved: true }, 204],
    [['POST', '/extensions/respond', { requestId: 'gone', cancelled: true }], ['extensions.respond', { requestId: 'gone', cancelled: true }], { resolved: false }, 404, { error: { code: 'EXTENSION_DIALOG_NOT_PENDING' } }],
    // The browser names the control and its value; a command it adds is ignored.
    [['POST', '/extensions/control', { sessionId: 's1', id: 'mode', value: 'balance', clientId: 'tab-1', command: '/rm -rf' }], ['extensions.control', { sessionId: 's1', id: 'mode', value: 'balance', clientId: 'tab-1' }], { ran: true }, 200, { ran: true }],
    [['POST', '/extensions/control', { sessionId: 's1', id: 'plan', value: true }], ['extensions.control', { sessionId: 's1', id: 'plan', value: true }], { ran: false }, 200, { ran: false }],
    [['POST', '/extensions/command', { sessionId: 's1', command: '/explore-focus', args: 'src', clientId: 'tab-1', extra: 'x' }], ['extensions.command', { sessionId: 's1', command: '/explore-focus', args: 'src', clientId: 'tab-1' }], { ran: true }, 200, { ran: true }],
    [['POST', '/extensions/palette', { terminal: { ...terminal, extra: true } }], ['extensions.palette', { terminal }],
      { theme: 'dark', appearance: 'dark', background: '#21252c', colors: { accent: '#a798d7', border: 'url(x)', 'bad token': '#000000' }, ...secret }, 200,
      { theme: 'dark', appearance: 'dark', background: '#21252c', colors: { accent: '#a798d7' } }],
    [['POST', '/extensions/palette', { terminal }], ['extensions.palette', { terminal }], { theme: 'dark', appearance: 'dim', colors: {} }, 502, { error: { code: 'MALFORMED_DAEMON_RESPONSE' } }],
    [['GET', '/extensions/config?directory=/work'], ['extensions.config.list', { directory: '/work' }], { ...extensionConfig, ...secret }, 200, extensionConfig],
    [['PUT', `/extensions/config/${ID}`, { scope: 'global', enabled: false }], ['extensions.config.set', { id: ID, scope: 'global', enabled: false }], { ...extensionConfig, deferred: true }, 200, { ...extensionConfig, deferred: true }],
    [['PUT', `/extensions/config/${ID}`, { scope: 'project', state: 'inherit', directory: '/work' }], ['extensions.config.set', { id: ID, scope: 'project', state: 'inherit', directory: '/work' }], extensionConfig, 200, extensionConfig],
    // npm and git take minutes, so these outlast the usual daemon timeout.
    [['POST', '/extensions/packages', { name: '@acme/pi-btw', scope: 'project', directory: '/work' }], ['extensions.packages.install', { name: '@acme/pi-btw', scope: 'project', directory: '/work' }, { timeoutMs: 600_000 }],
      { ...extensionConfig, installedId: PKG }, 200, { ...extensionConfig, installedId: PKG }],
    [['POST', `/extensions/packages/${PKG}/update?directory=/work`], ['extensions.packages.update', { id: PKG, directory: '/work' }, { timeoutMs: 600_000 }], extensionConfig, 200, extensionConfig],
    [['DELETE', `/extensions/packages/${PKG}?directory=/work`], ['extensions.packages.remove', { id: PKG, directory: '/work' }], extensionConfig, 200, extensionConfig],
  ])('%j', async (request, [command, payload, options], answer, status, body) => {
    const daemon = fakeDaemon({ [command]: answer });
    const call = await startRoutes(daemon);
    expect(await call(...request)).toEqual({ status, body });
    expect(daemon.calls).toEqual([{ command, payload, ...(options ? { options } : {}) }]);
  });

  it('refuses malformed requests without asking the daemon', async () => {
    const daemon = fakeDaemon();
    const call = await startRoutes(daemon);
    const toggle = (body, id = ID) => ['PUT', `/extensions/config/${id}`, body];
    const install = (body) => ['POST', '/extensions/packages', body];
    const draft = (body) => ['POST', '/sessions/s1/editor-draft', { text: 'x', revision: 1, ...body }];
    for (const request of [
      ['POST', '/projects/select', { directory: '' }],
      ['POST', '/providers/custom/models', { id: 'm', contextWindow: 'large' }],
      ['POST', '/providers/custom/models', { id: 'm', input: {} }],
      ['POST', '/providers/custom/models', { id: 'm', thinkingLevelMap: [] }],
      ['POST', '/providers/custom/models', { name: 'no id' }],
      ['POST', '/providers/custom/login', { type: 'password' }],
      ['POST', '/providers/custom/login', { type: 'api_key', apiKey: 7 }],
      ['POST', '/providers/custom/login/l1/respond', {}],
      ['POST', '/small-model/generate', { prompt: 'x' }],
      ['POST', '/small-model/generate', { directory: '/repo', prompt: 'x'.repeat(20_001) }],
      ['PUT', '/resources/a', {}],
      ['POST', '/resources/prompts', { name: 'bad name!', description: 'd', content: 'c', location: 'global' }],
      ['POST', '/resources/prompts', { name: 'ok', description: 'd', content: 'c', location: 'elsewhere' }],
      ['PUT', '/resources/prompts/p', {}],
      ['PUT', '/resources/prompts/p', { name: 'bad name!' }],
      ['GET', '/events?fromSequence=-1'],
      ['GET', `/events?streamEpoch=${'x'.repeat(129)}`],
      ['GET', '/sessions?directory='],
      ['POST', '/sessions', {}],
      ['PATCH', '/sessions/s1', {}],
      ['GET', '/sessions/s1/messages?limit=0'],
      ['GET', '/sessions/s1/messages?limit=101'],
      ['POST', '/sessions/s1/prompt', { text: 'x', operationId: 'bad id', streamEpoch: EPOCH }],
      ['POST', '/sessions/s1/prompt', { text: 'x', messageId: '' }],
      ['POST', '/sessions/s1/prompt', { text: 'x', operationId: 'op-without-epoch' }],
      ['POST', '/sessions/s1/send-receipt', { kind: 'promptx', operationId: 'op-1' }],
      ['POST', '/sessions/s1/send-receipt', { kind: 'prompt', operationId: 'bad id' }],
      ['POST', '/sessions/s1/bash', { command: '  ' }],
      ['POST', '/sessions/s1/bash', { command: 42 }],
      ['POST', '/sessions/s1/bash', { command: 'ls', excludeFromContext: 'yes' }],
      ['POST', '/sessions/s1/archive', { archived: 'yes' }],
      ['POST', '/sessions/s1/shelf', {}],
      ['POST', '/sessions/s1/shelf', { settled: 'done' }],
      ['POST', '/sessions/s1/shelf', { snoozedUntil: 'tomorrow' }],
      draft({ text: 123 }),
      draft({ text: 'a'.repeat(100_001) }),
      draft({ directory: 123 }),
      ...[-1, 1.5, '5', null, Number.MAX_SAFE_INTEGER + 1].map((revision) => draft({ revision })),
      ['POST', '/extensions/respond', { value: 'b' }],
      ['POST', '/extensions/respond', { requestId: 'r', note: 'no choice' }],
      ['POST', '/extensions/respond', { requestId: 'r', value: 'b', note: 7 }],
      ['POST', '/extensions/respond', { requestId: 'r', value: 'b', note: 'x'.repeat(2001) }],
      ['POST', '/extensions/respond', { requestId: 'r', values: { name: 7 } }],
      ['POST', '/extensions/respond', { requestId: 'r', values: { name: 'x'.repeat(8_001) } }],
      ['POST', '/extensions/respond', { requestId: 'r', values: [] }],
      ['POST', '/extensions/control', { sessionId: 's1' }],
      ['POST', '/extensions/control', { sessionId: 's1', id: 'x'.repeat(65) }],
      ['POST', '/extensions/control', { sessionId: 's1', id: 'mode', value: 3 }],
      ['POST', '/extensions/control', { sessionId: 's1', id: 'mode', value: 'v'.repeat(65) }],
      ...[undefined, 'a/b', '..etc', 'run now', 'x'.repeat(129)].map((command) => ['POST', '/extensions/command', { sessionId: 's1', command }]),
      ['POST', '/extensions/command', { sessionId: 's1', command: 'ok', args: 3 }],
      ['POST', '/extensions/palette', {}],
      ['POST', '/extensions/palette', { terminal: { ...terminal, background: 'white' } }],
      ['POST', '/extensions/palette', { terminal: { ...terminal, palette: ['#000000'] } }],
      toggle({ scope: 'global' }),
      toggle({ scope: 'global', enabled: 'yes' }),
      toggle({ scope: 'global', enabled: true, state: 'load' }),
      toggle({ scope: 'project', state: 'load' }),
      toggle({ scope: 'project', state: 'on', directory: '/work' }),
      toggle({ scope: 'project', state: 'load', directory: '/work', enabled: true }),
      toggle({ scope: 'other', enabled: true }),
      toggle({ scope: 'global', enabled: true }, 'not-an-id'),
      // Only a bare npm name installs: no version, URL, path, or prefix.
      ...['npm:pi-btw', 'pi-btw@1.0.0', '../x', 'https://github.com/acme/tool', 'Pi-Btw', '.hidden', 'a'.repeat(215)].map((name) => install({ name, scope: 'user' })),
      install([]),
      install({ name: 'pi-btw' }),
      install({ name: 'pi-btw', scope: 'global' }),
      install({ name: 'pi-btw', scope: 'project' }),
      install({ name: 'pi-btw', scope: 'user', extra: 1 }),
      ['POST', '/extensions/packages/nope/update'],
      ['DELETE', '/extensions/packages/nope'],
    ]) {
      expect([request, await call(...request)]).toEqual([request, { status: 400, body: { error: { code: 'INVALID_ARGUMENT' } } }]);
    }
    expect(daemon.calls).toEqual([]);
  });

  it.each([
    [400, ['INVALID_ARGUMENT', 'ENGINE_TIMEOUT', 'PROJECT_UNTRUSTED', 'RESOURCE_NOT_FOUND', 'PACKAGE_REMOVE_FAILED']],
    [404, ['INVALID_SESSION']],
    [409, ['STALE_STREAM_EPOCH', 'OPERATION_PAYLOAD_MISMATCH', 'ENGINE_UNSUPPORTED_OPERATION', 'CONTROL_UNAVAILABLE', 'COMMAND_UNAVAILABLE', 'PACKAGE_ALREADY_INSTALLED', 'PACKAGE_PINNED', 'SESSION_IN_USE']],
    [410, ['OPERATION_EXPIRED', 'ATTACHMENT_MISSING']],
    [413, ['ATTACHMENT_TOO_LARGE']],
    [429, ['ATTACHMENT_LIMIT_REACHED']],
    [502, ['MALFORMED_DAEMON_RESPONSE', 'DAEMON_RESPONSE_TOO_LARGE', 'PACKAGE_INSTALL_FAILED', 'PACKAGE_UPDATE_FAILED', 'PACKAGE_COMMAND_MISSING']],
    [503, ['MALFORMED_SESSION_JSONL', 'DAEMON_START_TIMEOUT', 'DAEMON_LOCK_UNAVAILABLE', 'DAEMON_UNAVAILABLE']],
  ])('answers %i for %j', async (status, codes) => {
    const daemon = fakeDaemon();
    const call = await startRoutes(daemon);
    for (const code of codes) {
      daemon.answers['sessions.open'] = daemonError(code);
      expect(await call('GET', '/sessions/s1')).toEqual({ status, body: { error: { code } } });
    }
  });

  it.each([
    ['GET', '/sessions', undefined, 'sessions.list'],
    ['GET', '/sessions/pending-input', undefined, 'sessions.pendingInput'],
    ['GET', '/engines', undefined, 'engines.list'],
    ['GET', '/providers', undefined, 'providers.list'],
    ['GET', '/resources', undefined, 'resources.list'],
    ['GET', '/extensions/config', undefined, 'extensions.config.list'],
    ['POST', '/sessions', { cwd: '/work' }, 'sessions.create'],
    ['GET', '/sessions/s1/tree', undefined, 'sessions.tree'],
    ['POST', '/sessions/s1/navigate', { messageId: 'e1' }, 'sessions.navigate'],
    ['POST', '/sessions/s1/fork', { messageId: 'e1' }, 'sessions.fork'],
    ['POST', '/sessions/s1/clone', {}, 'sessions.clone'],
  ])('reports a failure of %s %s instead of an empty answer', async (method, path, body, command) => {
    const daemon = fakeDaemon({ [command]: daemonError('DAEMON_UNAVAILABLE') });
    const call = await startRoutes(daemon);
    expect(await call(method, path, body)).toEqual({ status: 503, body: { error: { code: 'DAEMON_UNAVAILABLE' } } });
    daemon.answers[command] = { sessions: null };
    expect(await call(method, path, body)).toEqual({ status: 503, body: { error: { code: 'DAEMON_PROTOCOL_MISMATCH' } } });
  });

  it('runs nothing for a request the server did not authenticate', async () => {
    const app = express();
    const daemonAsked = vi.fn();
    app.use('/api', (_req, res) => res.status(401).end());
    registerPiRuntimeRoutes(app, { getPiSessionDaemonRuntime: daemonAsked });
    expect((await fetch(`${await serve(app)}/api/pi/sessions`)).status).toBe(401);
    expect(daemonAsked).not.toHaveBeenCalled();
  });

  it('reports daemon health at once, without its endpoint or pid', async () => {
    const daemon = fakeDaemon();
    const asked = [];
    let health = { state: 'ready', protocolVersion: 1, capabilities: ['sessions.prompt'], endpoint: '/private/socket', pid: 123 };
    daemon.health = async (options) => {
      asked.push(options);
      return health;
    };
    const call = await startRoutes(daemon);
    expect(await call('GET', '/runtime')).toEqual({ status: 200, body: { state: 'ready', protocolVersion: 1, capabilities: ['sessions.prompt'] } });
    health = { state: 'unavailable', protocolVersion: 1, error: { code: 'DAEMON_STARTING' } };
    expect(await call('GET', '/runtime')).toEqual({ status: 503, body: health });
    expect(asked).toEqual([{ waitForStart: false }, { waitForStart: false }]);
    expect((await (await startRoutes(null))('GET', '/runtime')).status).toBe(503);
  });

  it('keeps Pi\'s settings and PiChamber\'s defaults apart', async () => {
    const daemon = fakeDaemon({ 'settings.get': { global: { defaultModel: 'pi' }, project: { trusted: false } } });
    let changes = 0;
    const call = await startRoutes(daemon, {
      settingsStore: { read: async () => ({ version: 1, defaultThinking: 'low' }), update: async (patch) => ({ version: 1, ...patch }) },
      onPiChamberSettingsChanged: () => {
        changes += 1;
      },
    });
    expect((await call('GET', '/settings')).body).toEqual({ pi: { global: { defaultModel: 'pi' }, project: { trusted: false } }, pichamber: { version: 1, defaultThinking: 'low' } });
    expect((await call('PUT', '/settings/defaults', { autoGenerateTitles: true })).body).toEqual({ pichamber: { version: 1, autoGenerateTitles: true } });
    expect(changes).toBe(1);
    expect(daemon.commands()).toEqual(['settings.get']);
  });

  it('names a task with the small model', async () => {
    const asked = [];
    let answer = { text: ' fix-auth-timeout ' };
    const call = await startRoutes(null, {
      settingsStore: { read: async () => ({ smallModel: { providerId: 'p', modelId: 'small' }, defaultModel: { providerId: 'p', modelId: 'big' } }) },
      smallModelGenerator: async (input) => {
        asked.push(input);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    const generate = () => call('POST', '/small-model/generate', { directory: '/repo', prompt: 'Fix the authentication timeout' });
    expect(await generate()).toEqual({ status: 200, body: { text: 'fix-auth-timeout' } });
    expect(asked).toEqual([{ directory: '/repo', model: { providerId: 'p', modelId: 'small' }, prompt: expect.stringContaining('Fix the authentication timeout') }]);
    answer = daemonError('SMALL_MODEL_UNCONFIGURED');
    expect((await generate()).status).toBe(409);
    answer = { text: ' ' };
    expect((await generate()).status).toBe(503);
  });

  it('serves settings and themes from their own stores', async () => {
    let settings = { themeMode: 'dark' };
    const call = await startRoutes(null, {
      uiSettingsStore: { read: async () => settings, write: async (changes) => (settings = { ...settings, ...changes }) },
      listCustomThemes: async () => [{ metadata: { id: 'custom' } }],
    });
    expect((await call('PUT', '/ui-settings', { language: 'en' })).body).toEqual({ themeMode: 'dark', language: 'en' });
    expect((await call('GET', '/ui-settings')).body).toEqual({ themeMode: 'dark', language: 'en' });
    expect((await call('GET', '/themes')).body).toEqual({ themes: [{ metadata: { id: 'custom' } }] });
  });
});

describe('slash commands', () => {
  it('lists extensions, prompts, then skills under the names Pi runs, and follows prompt changes', async () => {
    let prompts = [{ id: 'p1', kind: 'prompt', name: 'review', description: 'Review', location: 'project', content: 'c', filePath: '/private/review.md' }];
    const daemon = fakeDaemon({
      'resources.list': () => ({ ...resources, prompts, skills: [{ id: 's1', kind: 'skill', name: 'code-review', description: 'Review', location: 'global' }] }),
      'extensions.list': { directory: '/work', extensions: [], commands: [{ name: 'hello', description: 'Say hello', source: 'extension' }] },
      'resources.prompts.update': ({ name }) => {
        prompts = [{ ...prompts[0], name }];
        return { ...resources, prompts };
      },
    });
    const call = await startRoutes(daemon);
    const names = async () => (await call('GET', '/commands?directory=/work')).body.commands.map((command) => command.name);
    expect((await call('GET', '/commands?directory=/work')).body).toEqual({
      directory: '/work',
      commands: [
        { name: 'hello', description: 'Say hello', source: 'extension' },
        { name: 'review', description: 'Review', source: 'prompt', scope: 'project' },
        { name: 'skill:code-review', description: 'Review', source: 'skill', scope: 'global' },
      ],
    });
    expect(daemon.sent('resources.list')).toEqual([{ directory: '/work' }]);
    await call('PUT', '/resources/prompts/p1', { name: 'renamed' });
    expect(await names()).toEqual(['hello', 'renamed', 'skill:code-review']);
  });
});

describe('snippets', () => {
  it('creates, changes, and removes snippets, and says where they are stored', async () => {
    let snippets = [];
    const asked = [];
    const call = await startRoutes(null, {
      snippetsStore: {
        file: '/data/pi/snippets.json',
        list: async () => snippets,
        create: async (input) => (snippets = [{ id: 's1', aliases: [], ...input }]),
        update: async (id, input, directory) => {
          asked.push([id, input, directory]);
          return (snippets = [{ ...snippets[0], ...input }]);
        },
        remove: async (id) => {
          if (id !== 's1') throw daemonError('SNIPPET_NOT_FOUND');
          return (snippets = []);
        },
      },
    });
    const file = '/data/pi/snippets.json';
    const note = { id: 's1', aliases: [], name: 'note', content: 'Content', scope: 'global' };
    expect(await call('POST', '/snippets', { name: 'note', content: 'Content' })).toEqual({ status: 201, body: { snippets: [note], file } });
    const moved = await call('PUT', '/snippets/s1?directory=/work', { name: 'renamed', scope: 'project', directory: '/work', aliases: ['r'] });
    expect(moved.body.snippets).toEqual([{ ...note, name: 'renamed', scope: 'project', directory: '/work', aliases: ['r'] }]);
    expect(asked).toEqual([['s1', { name: 'renamed', scope: 'project', directory: '/work', aliases: ['r'] }, '/work']]);

    for (const bad of [{ name: 'bad name!' }, { aliases: ['valid', 'bad alias'] }, { scope: 'elsewhere' }, { content: '' }, { content: 'x'.repeat(200_001) }]) {
      expect((await call('PUT', '/snippets/s1', bad)).status).toBe(400);
      expect((await call('POST', '/snippets', { name: 'note', content: 'Content', ...bad })).status).toBe(400);
    }
    expect(asked).toHaveLength(1);

    expect((await call('DELETE', '/snippets/missing')).status).toBe(404);
    expect((await call('DELETE', '/snippets/s1')).body).toEqual({ snippets: [], file });
    snippets = [{ id: 's1' }];
    expect(await call('GET', '/snippets')).toEqual({ status: 500, body: { error: { code: 'SNIPPETS_INVALID' } } });
  });
});

describe('server updates', () => {
  const JOB = '10000000-0000-4000-8000-000000000001';
  const start = (overrides) => startRoutes(null, {
    uiSettingsStore: { read: async () => ({ serverUpdateChannel: 'rc' }), write: async () => ({}) },
    updateJobs: { read: async (id) => (id === JOB ? { id, state: 'installing' } : null) },
    updates: { ...machine, ...overrides },
  });
  const machine = {
    normalizeServerUpdateChannel,
    getCurrentVersion: () => '1.0.0',
    checkForUpdates: async ({ channel, instanceMode }) => ({ available: instanceMode === 'server', version: '1.1.0-rc.2', channel }),
    getUpdateCapability: async () => ({ supported: true, code: 'SUPPORTED', packageManager: 'npm' }),
    launchUpdateCommand: async () => ({ success: true, jobId: JOB, state: 'queued' }),
  };

  it.each([
    ['', 'rc'],
    ['?appType=web', 'rc'],
    ['?appType=mobile-capacitor', 'stable'],
    ['?appType=mobile-capacitor&channel=rc', 'rc'],
    ['?appType=mobile-capacitor&channel=nightly', 'stable'],
    ['?appType=desktop-electron&channel=rc', 'stable'],
  ])('checks "%s" on the %s channel', async (query, channel) => {
    expect((await (await start())('GET', `/update-check${query}`)).body.channel).toBe(channel);
  });

  it('starts the update for the server\'s channel and reports the job', async () => {
    const launched = [];
    const call = await start({
      launchUpdateCommand: async (options) => {
        launched.push(options);
        return { success: true, jobId: JOB, state: 'queued' };
      },
    });
    expect(await call('POST', '/update-install')).toEqual({
      status: 202,
      body: { success: true, autoRestart: true, jobId: JOB, state: 'queued', channel: 'rc', targetVersion: '1.1.0-rc.2' },
    });
    expect(launched).toEqual([{ packageManager: 'npm', previousVersion: '1.0.0', targetVersion: '1.1.0-rc.2', channel: 'rc' }]);
    expect((await call('GET', `/update-install/${JOB}`)).body).toEqual({ id: JOB, state: 'installing' });
    expect((await call('GET', '/update-install/other')).status).toBe(404);
  });

  it.each([
    ['the launcher fails', { launchUpdateCommand: async () => ({ success: false, jobId: JOB, error: 'Could not start npm' }) }, 409, { success: false, jobId: JOB, error: 'Could not start npm' }],
    ['there is nothing newer', { checkForUpdates: async () => ({ available: false }) }, 409, { success: false, code: 'UP_TO_DATE', commands: [] }],
    ['the check fails', { checkForUpdates: async () => ({ error: 'offline' }) }, 503, { success: false, error: 'offline' }],
    [
      'this copy cannot update itself',
      { getUpdateCapability: async () => ({ supported: false, code: 'UNSUPPORTED_INSTALL', error: 'Not a package install.' }), launchUpdateCommand: () => { throw new Error('must not run'); } },
      409, { success: false, code: 'UNSUPPORTED_INSTALL', error: 'Not a package install.', commands: [] },
    ],
    [
      'it runs in Docker',
      { getUpdateCapability: async () => ({ supported: false, code: 'DOCKER_DEPLOYMENT', error: 'Pull the image.', commands: ['docker compose pull'] }), launchUpdateCommand: () => { throw new Error('must not run'); } },
      409, { success: false, code: 'DOCKER_DEPLOYMENT', error: 'Pull the image.', commands: ['docker compose pull'] },
    ],
  ])('explains why it did not update when %s', async (_why, overrides, status, body) => {
    expect(await (await start(overrides))('POST', '/update-install')).toEqual({ status, body: expect.objectContaining(body) });
  });
});

describe('attachments', () => {
  it('uploads as JSON or a stream, hands the file only to the daemon, and removes unused ones', async () => {
    const consumed = [];
    const removed = [];
    const stored = { id: 'a1', name: 'note.txt', mime: 'text/plain', size: 3, path: '/private/upload' };
    const daemon = fakeDaemon({ 'sessions.prompt': { accepted: true, messageId: 'e1' } });
    const call = await startRoutes(daemon, {
      attachmentStore: {
        create: async ({ filename, mime }) => ({ ...stored, name: filename, mime, expiresAt: 9 }),
        createFromStream: async ({ filename, mime, stream }) => {
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          return { ...stored, name: filename, mime, size: Buffer.concat(chunks).length, expiresAt: 9 };
        },
        resolve: async (ids) => ids.map((id) => ({ ...stored, id })),
        consume: async (ids) => consumed.push(...ids),
        remove: async (id) => removed.push(id),
      },
    });
    expect(await call('POST', '/attachments', { filename: 'note.txt', mime: 'text/plain', base64: 'YWJj' }))
      .toEqual({ status: 201, body: { attachment: { id: 'a1', name: 'note.txt', mime: 'text/plain', size: 3, expiresAt: 9 } } });
    const streamed = await fetch(`${call.origin}/api/pi/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-PiChamber-Filename': encodeURIComponent('notes ü.txt'), 'X-PiChamber-Mime': 'text/plain' },
      body: 'hello',
    });
    expect(await streamed.json()).toEqual({ attachment: { id: 'a1', name: 'notes ü.txt', mime: 'text/plain', size: 5, expiresAt: 9 } });

    expect((await call('POST', '/sessions/s1/prompt', { text: 'read', streamEpoch: EPOCH, attachments: [{ id: 'a1' }] })).status).toBe(202);
    expect(daemon.sent('sessions.prompt')).toEqual([{ sessionId: 's1', text: 'read', streamEpoch: EPOCH, attachments: [stored] }]);
    expect(consumed).toEqual(['a1']);
    expect((await call('DELETE', '/attachments/a2')).status).toBe(204);
    expect(removed).toEqual(['a2']);
  });
});

describe('session lists', () => {
  const list = async (answer, dependencies) => {
    const daemon = fakeDaemon({ 'sessions.list': answer });
    const call = await startRoutes(daemon, dependencies);
    const { status, body } = await call('GET', '/sessions?directory=%2Fworkspace');
    expect(status).toBe(200);
    expect(daemon.calls).toEqual([{ command: 'sessions.list', payload: { directory: '/workspace' } }]);
    return body;
  };

  it('keeps every row, dropping only the details it cannot read', async () => {
    const input = { count: 2, kind: 'approval', since: 50 };
    const retry = { attempt: 2, next: 300, message: 'rate limited' };
    const body = await list({
      ...secret,
      streamEpoch: 'epoch-1',
      sessions: [
        row('busy', undefined, { live: { lifecycle: 'busy', sequence: 7, runStartedAt: 100, serverNow: 200, pid: 42 } }),
        row('retry', undefined, { live: { lifecycle: 'retry', sequence: 8, retry: { ...retry, raw: secret } } }),
        row('waiting', undefined, { inputState: { pending: { ...input, sessionId: 'sneaky' }, sequence: 7 } }),
        row('answered', undefined, { inputState: { pending: null, sequence: 8 } }),
        ...[{ lifecycle: 'compacting', sequence: 1 }, { lifecycle: 'busy', sequence: -1 }, 'busy'].map((live, index) => row(`bad-live-${index}`, undefined, { live })),
        ...[{ pending: { count: 'many' }, sequence: 1 }, { pending: input, sequence: -1 }].map((inputState, index) => row(`bad-input-${index}`, undefined, { inputState })),
      ],
    });
    expect(body).toEqual({
      streamEpoch: 'epoch-1',
      sessions: [
        row('busy', undefined, { live: { lifecycle: 'busy', sequence: 7, runStartedAt: 100, serverNow: 200 } }),
        row('retry', undefined, { live: { lifecycle: 'retry', sequence: 8, retry } }),
        row('waiting', undefined, { inputState: { pending: input, sequence: 7 } }),
        row('answered', undefined, { inputState: { pending: null, sequence: 8 } }),
        ...['bad-live-0', 'bad-live-1', 'bad-live-2', 'bad-input-0', 'bad-input-1'].map((id) => row(id)),
      ],
    });
  });

  it('names a session\'s engine and the engines whose lists are incomplete', async () => {
    const withEngine = (id, engine) => ({ session: { ...session(id), engine }, updatedAt: 2 });
    expect(await list({
      sessions: [withEngine('a', 'example'), withEngine('b', 'pi'), withEngine('c', 'Bad Id'), withEngine('d', 42)],
      incompleteEngines: ['example', 'pi', 'Bad Id', 42],
    })).toEqual({ incompleteEngines: ['example'], sessions: [withEngine('a', 'example'), row('b'), row('c'), row('d')] });
  });

  it('omits incompleteEngines when none is valid, and marks archived sessions', async () => {
    expect(await list({ sessions: [row('s1')], incompleteEngines: ['pi', 42] }, { archiveStore: { read: async () => ({ s1: 9 }) } }))
      .toEqual({ sessions: [{ session: { ...session('s1'), archived: true, timeArchived: 9 }, updatedAt: 2 }] });
  });

  it('serves pending input under its own path, not as a session id', async () => {
    const pending = { count: 1, kind: 'input', since: 50 };
    const daemon = fakeDaemon({
      'sessions.pendingInput': {
        ...secret,
        sessions: [
          { sessionId: 's1', directory: '/workspace', pending },
          { sessionId: 's2', directory: '/workspace', pending: null },
          { sessionId: '', directory: '/workspace', pending },
          { sessionId: 's3', directory: '/workspace', pending: { count: 'many' } },
        ],
        sequence: 12,
        streamEpoch: 'epoch-1',
      },
    });
    const call = await startRoutes(daemon);
    expect((await call('GET', '/sessions/pending-input')).body)
      .toEqual({ sessions: [{ sessionId: 's1', directory: '/workspace', pending }], sequence: 12, streamEpoch: 'epoch-1' });
    expect(daemon.commands()).toEqual(['sessions.pendingInput']);
  });
});

describe('session details', () => {
  const message = (id, extra) => ({ id, sessionId: 's1', directory: '/workspace', role: 'assistant', createdAt: 2, ...extra });
  const open = async (answer, dependencies) => (await (await startRoutes(fakeDaemon({ 'sessions.open': answer }), dependencies))('GET', '/sessions/s1/snapshot')).body;

  it('passes the transcript and live state without private fields', async () => {
    const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 } };
    const render = { call: ['call'], result: ['result'], resultExpanded: ['expanded'] };
    const state = {
      isStreaming: true,
      lifecycle: 'retry',
      retry: { attempt: 2, next: 5_000, message: 'timed out' },
      extensionStatuses: [{ key: 'mode', text: 'economy' }],
      inputState: { pending: { count: 1, kind: 'input', since: 9 } },
      messages: [
        {
          message: message('m1', { parentId: 'u1', text: 'hello', thinking: '', usage, error: { code: 'ASSISTANT_ERROR', message: 'timed out' } }),
          parts: [
            { type: 'text', id: 'm1:0', index: 0, text: 'hello' },
            { type: 'tool', id: 'm1:tool:t1', index: 1, toolCallId: 't1', name: 'custom', state: 'completed', render },
          ],
        },
        { message: message('m2', { role: 'extension', customType: 'ext', text: 'hi', data: { mode: 'plan' }, details: { step: 1 }, render: { message: ['hi'] } }), parts: [] },
      ],
      bashExecutions: [{ id: 'b1', command: 'make', phase: 'running', startedAt: 3, output: 'building' }],
    };
    const answer = structuredClone(detail('s1', undefined, { ...state, ...secret }));
    Object.assign(answer.session, { sessionFile: '/private/session.jsonl', engine: 'example' });
    answer.messages[0].message.secret = 'never-public';
    answer.messages[0].parts[0].privatePath = '/private';
    answer.bashExecutions.push({ id: '', command: 'bad', phase: 'running', startedAt: 3 });
    expect(await open(answer, { archiveStore: { read: async () => ({ s1: 9 }) } }))
      .toEqual({ ...detail('s1', undefined, state), session: { ...session('s1'), engine: 'example', archived: true, timeArchived: 9 } });
  });

  it('opens a session with details it cannot read, leaving those out', async () => {
    const body = await open(detail('s1', undefined, {
      inputState: { pending: { count: 1, kind: 'input' } },
      messages: [
        { message: message('m1', { usage: { input: 'many', output: 10, cost: null } }), parts: [] },
        { message: message('m2', { role: 'extension', customType: 'ext', render: { messageExpanded: ['orphan'] } }), parts: [] },
      ],
    }));
    expect(body).not.toHaveProperty('inputState');
    expect(body.messages.map((item) => Object.keys(item.message)).flat()).not.toEqual(expect.arrayContaining(['usage']));
    expect(body.messages[1].message).not.toHaveProperty('render');
  });

  it('keeps file parts whose picture cannot be sent', async () => {
    const file = (index, extra) => ({ type: 'file', id: `f${index}`, index, mime: 'image/png', filename: `${index}.png`, ...extra });
    const inline = { url: 'data:image/png;base64,AAA' };
    const parts = [
      file(0, inline),
      file(1, { url: `data:image/png;base64,${'A'.repeat(9_000_000)}` }),
      file(2, { url: 'https://example.test/image.png' }),
      file(3, { mime: `x/${'y'.repeat(300)}` }),
    ];
    const body = await open(detail('s1', undefined, { messages: [{ message: message('m1', { role: 'user' }), parts }] }));
    expect(body.messages[0].parts).toEqual([file(0, inline), file(1), file(2), { type: 'file', id: 'f3', index: 3, filename: '3.png' }]);
  });
});

describe('creating a session', () => {
  it('answers with the created session, including what extensions added at start', async () => {
    const created = detail('new', '/work', {
      streamEpoch: 'epoch-1',
      serverNow: 10,
      extensionStatuses: [{ key: 'plan', text: 'planning' }],
      messages: [{ message: { id: 'e1', sessionId: 'new', directory: '/work', role: 'extension', customType: 'plan', createdAt: 2, data: { mode: 'plan' } }, parts: [] }],
    });
    const daemon = fakeDaemon({ 'sessions.create': { ...created, ...secret } });
    const call = await startRoutes(daemon);
    expect(await call('POST', '/sessions', { directory: '/work', title: 'New' })).toEqual({ status: 201, body: created });
    expect(daemon.sent('sessions.create')).toEqual([{ directory: '/work', title: 'New', cwd: '/work' }]);
  });

  it.each([
    [{ messages: [{ message: { id: 'e1', sessionId: 's1', directory: '/work', role: 'system', createdAt: 2 }, parts: [] }] }],
    [{ messages: [{ message: { id: 'e1', sessionId: 's1', directory: '/work', role: 'extension', createdAt: 2 } }] }],
    [{ messages: undefined }],
    [{ lastSequence: 'x' }],
    [{ session: { id: '' } }],
  ])('refuses an unreadable daemon answer: %j', async (broken) => {
    const call = await startRoutes(fakeDaemon({ 'sessions.create': detail('s1', '/work', broken) }));
    expect(await call('POST', '/sessions', { cwd: '/work' })).toEqual({ status: 503, body: { error: { code: 'DAEMON_PROTOCOL_MISMATCH' } } });
  });
});

describe('archive and snooze', () => {
  // s1 lives in /work. `archive` and `shelf` are the stores' content.
  const start = async ({ archive = {}, shelf = {}, answers, stores } = {}) => {
    const daemon = fakeDaemon({
      'sessions.list': (payload) => ({ sessions: !payload.directory || payload.directory === '/work' ? [row('s1', '/work')] : [] }),
      ...Object.fromEntries(['prompt', 'steer', 'followUp', 'bash'].map((name) => [`sessions.${name}`, { accepted: true, id: 'b1', messageId: 'e1' }])),
      ...answers,
    });
    const deleted = [];
    const call = await startRoutes(daemon, {
      archiveStore: {
        read: async () => ({ ...archive }),
        set: async (id, archived) => {
          if (archived) archive[id] = 10;
          else delete archive[id];
        },
        ...stores?.archive,
      },
      sessionShelfStore: {
        read: async () => shelf,
        update: async (id, patch) => (shelf[id] = { ...patch, snoozedAt: 4 }),
        clearForActivity: async (id) => {
          delete shelf[id];
        },
        remove: async (id) => {
          delete shelf[id];
        },
        ...stores?.shelf,
      },
      onSessionDeleted: async (id) => deleted.push(id),
    });
    return { call, daemon, archive, shelf, deleted, published: () => daemon.sent('archive.publish') };
  };
  const sends = [
    ['prompt', { text: 'hi', streamEpoch: EPOCH }],
    ['steer', { text: 'hi', streamEpoch: EPOCH }],
    ['follow-up', { text: 'hi', streamEpoch: EPOCH }],
    ['bash', { command: 'ls' }],
  ];

  it('archives a session of the named folder without opening it, and tells every device', async () => {
    const { call, daemon, archive, published } = await start();
    expect((await call('POST', '/sessions/s1/archive', { archived: true, directory: '/elsewhere' })).status).toBe(404);
    expect(archive).toEqual({});
    expect((await call('POST', '/sessions/s1/archive', { archived: true, directory: '/work' })).status).toBe(204);
    expect(archive).toEqual({ s1: 10 });
    await vi.waitFor(() => expect(published()).toEqual([{ sessionId: 's1', archived: true, directory: '/work' }]));
    expect((await call('POST', '/sessions/s1/archive', { archived: false })).status).toBe(204);
    expect(archive).toEqual({});
    expect(new Set(daemon.commands())).toEqual(new Set(['sessions.list', 'archive.publish']));
  });

  it('snoozes a session that exists', async () => {
    const { call, shelf } = await start({ shelf: { other: { snoozedUntil: 5, snoozedAt: 1 } } });
    expect((await call('POST', '/sessions/missing/shelf', { snoozedUntil: 12_000 })).status).toBe(404);
    expect(await call('POST', '/sessions/s1/shelf', { snoozedUntil: 12_000, directory: '/work' })).toEqual({ status: 200, body: { entry: { snoozedUntil: 12_000, snoozedAt: 4 } } });
    expect((await call('GET', '/session-shelf')).body).toEqual({ sessions: shelf });
    expect(Object.keys(shelf)).toEqual(['other', 's1']);
  });

  it('reads an older client\'s settled write as an archive, and active or null as nothing', async () => {
    const entry = { snoozedUntil: 9_000, snoozedAt: 3 };
    const { call, archive, shelf, published } = await start({ shelf: { s1: entry } });
    for (const settled of ['active', null]) {
      expect(await call('POST', '/sessions/s1/shelf', { settled })).toEqual({ status: 200, body: { entry } });
    }
    expect((await call('POST', '/sessions/missing/shelf', { settled: 'settled' })).status).toBe(404);
    expect(archive).toEqual({});
    expect(await call('POST', '/sessions/s1/shelf', { settled: 'settled' })).toEqual({ status: 200, body: { entry } });
    expect(archive).toEqual({ s1: 10 });
    await vi.waitFor(() => expect(published()).toHaveLength(1));
    // A snooze sent alongside still applies.
    await call('POST', '/sessions/s1/shelf', { settled: null, snoozedUntil: 12_000 });
    expect(shelf.s1.snoozedUntil).toBe(12_000);
  });

  it.each(sends)('brings a session back when a %s is accepted', async (path, body) => {
    const { call, archive, shelf, published } = await start({ archive: { s1: 5, s2: 6 }, shelf: { s1: { snoozedUntil: 9 } } });
    expect((await call('POST', `/sessions/s1/${path}`, body)).status).toBe(202);
    expect(archive).toEqual({ s2: 6 });
    expect(shelf).toEqual({});
    // The daemon works out the folder from the session it has open.
    await vi.waitFor(() => expect(published()).toEqual([{ sessionId: 's1', archived: false }]));
    // Nothing left to change, so nothing more to announce.
    await call('POST', `/sessions/s1/${path}`, body);
    expect(published()).toHaveLength(1);
  });

  it('leaves the archive alone when a send is refused', async () => {
    const { call, archive, published } = await start({
      archive: { s1: 5 },
      answers: { 'sessions.prompt': daemonError('INVALID_SESSION'), 'sessions.bash': daemonError('INVALID_SESSION') },
    });
    expect((await call('POST', '/sessions/s1/prompt', sends[0][1])).status).toBe(404);
    expect((await call('POST', '/sessions/s1/bash', sends[3][1])).status).toBe(404);
    expect(archive).toEqual({ s1: 5 });
    expect(published()).toEqual([]);
  });

  it('keeps a send accepted when the archive or shelf cannot be written', async () => {
    await quietly(async (warn) => {
      const broken = async () => { throw daemonError('EIO'); };
      const { call } = await start({ archive: { s1: 5 }, stores: { archive: { set: broken }, shelf: { clearForActivity: broken } } });
      expect((await call('POST', '/sessions/s1/prompt', sends[0][1])).status).toBe(202);
      expect((await call('POST', '/sessions/s1/bash', sends[3][1])).status).toBe(202);
      expect(warn).toHaveBeenCalledTimes(4);
    });
  });

  it('keeps an archive change an older daemon cannot announce', async () => {
    await quietly(async (warn) => {
      const { call, archive } = await start({ answers: { 'archive.publish': daemonError('UNKNOWN_COMMAND') } });
      expect((await call('POST', '/sessions/s1/archive', { archived: true })).status).toBe(204);
      expect(archive).toEqual({ s1: 10 });
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    });
  });

  it('forgets a deleted session everywhere', async () => {
    const { call, shelf, deleted } = await start({ shelf: { s1: { snoozedUntil: 9 } } });
    expect((await call('DELETE', '/sessions/s1')).status).toBe(204);
    expect(shelf).toEqual({});
    expect(deleted).toEqual(['s1']);
  });
});

describe('event stream', () => {
  it('streams projected events from the client\'s position', async () => {
    const daemon = fakeDaemon();
    const call = await startRoutes(daemon);
    const events = await openEvents(call.origin, `&sessionId=s1&fromSequence=7&streamEpoch=${EPOCH}`);
    daemon.emit('session.title', 8, { sessionId: 's1', directory: '/work', generating: 'malformed' });
    daemon.emit('session.updated', 9, { sessionId: 's1', directory: '/work', title: 'Fix', ...secret });
    await events.until((frames) => frames.length > 0);
    expect(events.frames).toMatchObject([{ name: 'session.updated', sequence: 9, payload: { title: 'Fix' } }]);
    expect(events.frames[0].payload).toEqual({ title: 'Fix' });
    expect(daemon.subscriptions[0].options).toMatchObject({ sessionId: 's1', fromSequence: 7, streamEpoch: EPOCH });
  });

  it('refuses a position it cannot verify against the stream\'s epoch', async () => {
    const call = await startRoutes(fakeDaemon());
    expect(await call('GET', '/events?fromSequence=3')).toEqual({ status: 400, body: { error: { code: 'DAEMON_PROTOCOL_MISMATCH' } } });
    expect((await call('GET', '/events?fromSequence=3&capabilities=events.streamEpoch')).status).toBe(400);
  });

  it('sends named heartbeats that a browser EventSource can observe', async () => {
    const call = await startRoutes(fakeDaemon(), { eventHeartbeatMs: 5 });
    const reader = (await fetch(`${call.origin}/api/pi/events`)).body.getReader();
    let text = '';
    while (!text.includes('event: heartbeat\ndata: {}\n\n')) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
  });
});

describe('extension config answers', () => {
  const list = async (answer) => (await startRoutes(fakeDaemon({ 'extensions.config.list': { ...extensionConfig, ...answer } })))('GET', '/extensions/config');

  it('names what replaced a plugin and drops what it cannot read', async () => {
    const subagents = { kind: 'plugin', id: 'subagents', registers: { kind: 'tool', name: 'subagent' }, by: { id: ID, name: 'subagent/index.ts' } };
    const mcp = { kind: 'builtin', id: PKG, registers: { kind: 'command', name: 'mcp' }, by: { name: 'mcp-pro' } };
    const { body } = await list({
      replaced: [
        { ...subagents, path: '/agent/x.ts' },
        mcp,
        { kind: 'plugin', id: 'visuals', registers: { kind: 'event', name: 'x' }, by: { name: '/agent/ext.ts' } },
        { kind: 'plugin', id: 'flagged', registers: { kind: 'flag', name: '--oops' }, by: { id: 'nope', name: 'ok' } },
        { kind: 'plugin', id: 'Bad Id' },
        { kind: 'builtin', id: 'short' },
        { kind: 'other', id: 'subagents' },
        null,
      ],
    });
    expect(body.replaced).toEqual([subagents, mcp, { kind: 'plugin', id: 'visuals' }, { kind: 'plugin', id: 'flagged', by: { name: 'ok' } }]);
    expect((await list({ replaced: [] })).body.replaced).toEqual([]);
    expect((await list({ replaced: 'yes' })).body).not.toHaveProperty('replaced');
  });

  it('passes package.json fields that are valid', async () => {
    const good = { ...npmPackage, name: '@acme/pi-btw', version: '0.8.1', pichamber: true, pinned: true };
    const git = { id: ID, source: 'https://github.com/acme/tool', scope: 'user', kind: 'git', installed: true, filtered: false };
    const { body } = await list({ extensions: [], packages: [good, { ...git, name: 'Bad Name', version: '1.0.0 && rm', pichamber: 'yes', pinned: true }] });
    expect(body.packages).toEqual([good, git]);
  });

  it.each([
    [{ extensions: [{ id: ID, name: '/agent/extensions/x.ts', group: 'auto', scope: 'user', global: true }] }],
    [{ extensions: [{ id: 'short', name: 'x', group: 'auto', scope: 'user' }] }],
    [{ packages: [{ ...npmPackage, source: '/home/me/pkg', kind: 'local' }] }],
    [{ packages: [{ ...npmPackage, source: 'code/pkg', kind: 'local' }] }],
    [{ project: { available: true, trusted: false } }],
  ])('refuses an answer with a path or an unknown shape: %j', async (answer) => {
    expect(await list(answer)).toEqual({ status: 503, body: { error: { code: 'DAEMON_PROTOCOL_MISMATCH' } } });
  });
});

describe('offline mode update routes', () => {
  it('skips update checks and refuses update installs when offlineMode is enabled', async () => {
    const updates = {
      normalizeServerUpdateChannel,
      checkForUpdates: vi.fn(() => { throw new Error('must not run'); }),
      launchUpdateCommand: vi.fn(() => { throw new Error('must not run'); }),
      getUpdateCapability: vi.fn(() => { throw new Error('must not run'); }),
      getCurrentVersion: vi.fn(() => '1.1.4'),
    };
    const call = await startRoutes(fakeDaemon(), { offlineMode: true, updates });

    expect(await call('GET', '/update-check?appType=web')).toEqual({
      status: 200,
      body: { offline: true },
    });
    expect(await call('POST', '/update-install')).toEqual({
      status: 409,
      body: {
        success: false,
        code: 'OFFLINE_MODE',
        error: 'Updates are disabled in offline mode.',
        commands: [],
      },
    });
    expect(updates.checkForUpdates).not.toHaveBeenCalled();
    expect(updates.launchUpdateCommand).not.toHaveBeenCalled();
    expect(updates.getUpdateCapability).not.toHaveBeenCalled();
  });

  it('serves offline responses even when sandbox settings fail to reconcile', async () => {
    const reconcile = vi.fn(async () => {
      throw Object.assign(new Error('unreadable settings'), { code: 'EACCES' });
    });
    const app = express();
    app.use(express.json());
    registerPiRuntimeRoutes(app, {
      getPiSessionDaemonRuntime: () => fakeDaemon(),
      offlineMode: true,
      sandboxManager: {
        needsReconcile: () => true,
        reconcile,
        routeDirectory: async (directory) => directory,
        configChanged: async () => {},
      },
    });
    app.get('/api/pi/marketplace/search', (_req, res) => {
      res.status(503).json({ error: { code: 'MARKETPLACE_OFFLINE' } });
    });
    const origin = await serve(app);

    const checkResponse = await fetch(`${origin}/api/pi/update-check?appType=web`);
    expect(checkResponse.status).toBe(200);
    await expect(checkResponse.json()).resolves.toEqual({ offline: true });

    const installResponse = await fetch(`${origin}/api/pi/update-install`, { method: 'POST' });
    expect(installResponse.status).toBe(409);
    await expect(installResponse.json()).resolves.toMatchObject({ code: 'OFFLINE_MODE' });

    const marketResponse = await fetch(`${origin}/api/pi/marketplace/search?q=test`);
    expect(marketResponse.status).toBe(503);
    await expect(marketResponse.json()).resolves.toEqual({ error: { code: 'MARKETPLACE_OFFLINE' } });

    const pkgInstallResponse = await fetch(`${origin}/api/pi/extensions/packages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '@acme/pi-btw', scope: 'user' }),
    });
    expect(pkgInstallResponse.status).toBe(409);
    await expect(pkgInstallResponse.json()).resolves.toEqual({ error: { code: 'OFFLINE_MODE' } });

    expect(reconcile).not.toHaveBeenCalled();
  });

  it('refuses npm package installs and forwards offline flag on package updates', async () => {
    const pkgId = 'a'.repeat(43);
    const daemon = fakeDaemon({
      'extensions.packages.update': daemonError('OFFLINE_MODE'),
    });
    const call = await startRoutes(daemon, { offlineMode: true });

    expect(await call('POST', '/extensions/packages', { name: '@acme/pi-btw', scope: 'user' })).toEqual({
      status: 409,
      body: { error: { code: 'OFFLINE_MODE' } },
    });
    expect(daemon.calls).toEqual([]);

    expect(await call('POST', `/extensions/packages/${pkgId}/update?directory=/work`)).toEqual({
      status: 409,
      body: { error: { code: 'OFFLINE_MODE' } },
    });
    expect(daemon.sent('extensions.packages.update')).toEqual([{ id: pkgId, directory: '/work', offline: true }]);
  });
});
