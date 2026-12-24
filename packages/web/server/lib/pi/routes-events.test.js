import { describe, expect, it } from 'vitest';

import { projectEventFrame } from './public-events.js';
import { projectExtensionList, projectMessageRender, projectToolRender } from './public-projections.js';

// What the daemon says about a session reaches browsers through one projector.
// It passes known fields, bounds text, and drops frames it cannot read, so
// paths and credentials a daemon might add never leave the server.

const project = (event, payload, extra) => projectEventFrame({
  protocolVersion: 1,
  kind: 'event',
  event,
  sequence: 3,
  payload: { sessionId: 's-1', directory: '/work', ...payload },
  ...extra,
});

/** The projected payload, or null for a dropped frame. */
const payloadOf = (event, payload) => project(event, payload)?.payload ?? null;

const usage = {
  input: 120, output: 80, cacheRead: 30, cacheWrite: 5, totalTokens: 235,
  cost: { input: 0.0012, output: 0.0024, cacheRead: 0.0003, cacheWrite: 0.0005, total: 0.0044 },
};
const model = { providerId: 'p', modelId: 'm' };
const pending = { count: 1, kind: 'input', since: 9 };
const tool = { toolCallId: 't1', partId: 'm1:tool:t1', messageId: 'm1', name: 'subagent', state: 'running' };
const extensionMessage = { id: 'm1', customType: 'my-extension', text: 'hi', createdAt: 1000 };
const bash = { id: 'bash-1', command: 'ls', phase: 'running', startedAt: 5 };
const choose = { requestId: 'c', method: 'choose', title: 'Pick' };
const cycle = {
  id: 'mode', kind: 'cycle', label: 'Mode', value: 'balance',
  options: [{ value: 'economy', label: 'Economy', command: 'economy' }, { value: 'balance', label: 'Balance', command: 'balance' }],
};
const panel = {
  id: 'crew', title: 'Crew', count: 2,
  body: { blocks: [{ component: 'actions', props: { actions: [{ label: 'Open', open: { panel: 'crew', item: 'run-1' } }] } }] },
};

describe('projectEventFrame', () => {
  it('wraps the payload in the public envelope', () => {
    expect(project('session.title', { generating: true, secret: 'x' }, { streamEpoch: 'epoch-1' })).toEqual({
      protocolVersion: 1, kind: 'event', name: 'session.title', sequence: 3,
      sessionId: 's-1', directory: '/work', streamEpoch: 'epoch-1', payload: { generating: true },
    });
    expect(project('session.title', { generating: true }, { sequence: 1.5 })).toBeNull();
    expect(project('session.title', { generating: true, directory: 7 })).toBeNull();
  });

  it('marks a draft session\'s events, and only for a real mark', () => {
    expect(project('session.deleted', {}, { draft: true })).toMatchObject({ name: 'session.deleted', draft: true });
    expect(project('session.deleted', {}, { draft: 'yes' })).not.toMatchObject({ draft: expect.anything() });
  });

  it('reports a deletion an older daemon sends as a lifecycle change', () => {
    expect(project('session.lifecycle', { state: 'idle', deleted: true })).toMatchObject({ name: 'session.deleted', payload: {} });
  });

  it.each([
    ['session.title', { generating: false }, { generating: false }],
    ['session.archive', { archived: true, path: '/private' }, { archived: true }],
    ['session.updated', { title: '  Fix the parser  ', endpoint: '/private/socket' }, { title: 'Fix the parser' }],
    ['session.tree.updated', {}, {}],
    ['session.model', { model, source: 'extension' }, { model, source: 'extension' }],
    ['session.model', { model, source: 'other' }, { model }],
    [
      'session.lifecycle',
      { state: 'retry', attempt: 2, next: 8_000, message: 'timed out' },
      { state: 'retry', attempt: 2, next: 8_000, message: 'timed out' },
    ],
    ['session.error', { code: 'ASSISTANT_ERROR', message: 'timed out' }, { code: 'ASSISTANT_ERROR', message: 'timed out' }],
    [
      'session.compaction',
      { phase: 'completed', reason: 'overflow', startedAt: 3, completedAt: 9, tokensBefore: 120, estimatedTokensAfter: 24, willRetry: true, privateResult: 'x' },
      { phase: 'completed', reason: 'overflow', startedAt: 3, completedAt: 9, tokensBefore: 120, estimatedTokensAfter: 24, willRetry: true },
    ],
    ['session.input', { pending: { count: 2, kind: 'approval', since: 50 } }, { pending: { count: 2, kind: 'approval', since: 50 } }],
    ['session.input', { pending: null }, { pending: null }],
    // An unknown kind becomes input and the count is capped.
    ['session.input', { pending: { count: 150, kind: 'question', since: 7, sessionId: 'sneaky' } }, { pending: { count: 99, kind: 'input', since: 7 } }],
    ['session.input', { pending, serverNow: 12345 }, { pending, serverNow: 12345 }],
    ['session.input', { pending, serverNow: '123' }, { pending }],
    ['session.input', { pending, serverNow: Number.POSITIVE_INFINITY }, { pending }],
    ['session.bash', { bash: { ...bash, excludeFromContext: true, secret: 'x' } }, { bash: { ...bash, excludeFromContext: true } }],
    ['session.bash.output', { id: 'bash-1', delta: 'a\n' }, { id: 'bash-1', delta: 'a\n' }],
    ['session.bash.output', { id: 'bash-1', output: 'tail', reset: true }, { id: 'bash-1', output: 'tail', reset: true }],
    [
      'session.bash.recorded',
      { id: 'bash-1', message: { id: 'e1', createdAt: 9, customType: 'pichamber.bash', details: { command: 'ls', output: 'a\n', exitCode: 0, fullOutputPath: '/tmp/out.log', extra: true } } },
      { id: 'bash-1', message: { id: 'e1', createdAt: 9, customType: 'pichamber.bash', details: { command: 'ls', output: 'a\n', exitCode: 0, fullOutputPath: '/tmp/out.log' } } },
    ],
    ['extension.editor', { text: 'draft' }, { text: 'draft', mode: 'set' }],
    ['extension.editor', { text: 'inserted', mode: 'paste' }, { text: 'inserted', mode: 'paste' }],
    ['extension.editor.track', { enabled: false }, { enabled: false }],
    ['extension.title', { title: 'Mode\u0000 Picker' }, { title: 'Mode  Picker' }],
    ['extension.title', {}, {}],
    ['extension.catalog', { providers: true, resources: true }, { providers: true, resources: true }],
    ['extension.working', { message: 'Thinking\u0000 deeply', visible: true }, { message: 'Thinking  deeply', visible: true }],
    ['extension.working', { visible: false }, { visible: false }],
    ['extension.working', { message: 'x'.repeat(250) }, { message: 'x'.repeat(200) }],
    ['extension.notify', { message: 'Indexed', level: 'warning' }, { message: 'Indexed', level: 'warning' }],
    ['extension.notify', { message: 'x'.repeat(2500), level: 'urgent' }, { message: 'x'.repeat(2000), level: 'info' }],
    ['extension.dialog.dismiss', { requestId: 'r1', reason: 'timeout' }, { requestId: 'r1', reason: 'timeout' }],
    [
      'extension.dialog',
      { ...choose, choices: [{ id: 'a', label: 'A', description: 'One row', path: '/secret' }, { id: 'b', label: ' B ' }, { id: 'a', label: 'Same id' }, { id: 'c' }, null], allowNote: true, toolCallId: 'call-7', html: '<p>' },
      { ...choose, choices: [{ id: 'a', label: 'A', description: 'One row' }, { id: 'b', label: 'B' }], allowNote: true, toolCallId: 'call-7' },
    ],
    [
      'extension.dialog',
      { ...choose, choices: [{ id: 'x', label: 'X' }], allowNote: 'yes', toolCallId: 'c'.repeat(300) },
      { ...choose, choices: [{ id: 'x', label: 'X' }] },
    ],
    // Extensions put a whole permission request in the title, or none at all; the turn waits for an answer either way.
    ...['x'.repeat(5_000), ''].map((title) => (
      ['extension.dialog', { requestId: 'r', method: 'confirm', title, message: 'm'.repeat(5_000) }, { requestId: 'r', method: 'confirm', title, message: 'm'.repeat(5_000) }]
    )),
    // The picked option is sent back as it is shown, so the extension must recognise it.
    ...[Array.from({ length: 60 }, (_, index) => `branch-${index}`), [`Always allow ${'x'.repeat(1_000)}`, 'Deny']].map((options) => (
      ['extension.dialog', { requestId: 'r', method: 'select', title: 'Pick', options }, { requestId: 'r', method: 'select', title: 'Pick', options }]
    )),
    ['extension.dialog', { requestId: 'r', method: 'input' }, { requestId: 'r', method: 'input', title: '' }],
    ['extension.control', { control: { ...cycle, extra: 'dropped' } }, { control: cycle }],
    ['extension.control', { id: 'mode', removed: true }, { id: 'mode', removed: true }],
    ['extension.panel', { panel: { ...panel, extra: 'dropped' } }, { panel }],
    ['extension.panel', { id: 'crew', removed: true }, { id: 'crew', removed: true }],
    ['extension.panel', { panel: { ...panel, body: { html: '<p>' } } }, { panel: { ...panel, body: { html: '<p>' } } }],
    ['extension.panel', { panel: { id: 'crew', title: 'Crew', body: { data: 2 } }, keepHtml: true }, { panel: { id: 'crew', title: 'Crew', body: { data: 2 } }, keepHtml: true }],
    // A header-only update keeps the body; a whole panel never claims it does.
    ['extension.panel', { panel: { id: 'crew', title: 'Crew', count: 3 }, keepBody: true }, { panel: { id: 'crew', title: 'Crew', count: 3 }, keepBody: true }],
    ['extension.panel', { panel, keepBody: true }, { panel }],
  ])('passes %s without private fields (%#)', (event, payload, expected) => {
    expect(payloadOf(event, payload)).toEqual(expected);
  });

  it.each([
    ['session.title', { generating: 'yes' }],
    ['session.title', {}],
    ['session.archive', { archived: 'yes' }],
    ['session.input', {}],
    ['session.input', { pending: { count: 'many' } }],
    ['session.input', { pending: { count: 1, kind: 'input' } }],
    ['session.bash', { bash: { ...bash, phase: 'exploded' } }],
    ['session.bash.output', { id: 'bash-1', delta: '' }],
    ['session.bash.recorded', { message: { id: 'e1', createdAt: 9, customType: 'other', details: { command: 'ls', output: '' } } }],
    ['session.openUrl', { id: 'o', url: 'javascript:alert(1)', attributed: true, createdAt: 1 }],
    ['session.openUrl', { id: 'o', url: 'http://x.test', attributed: 'yes', createdAt: 1 }],
    ['session.openUrl', { url: 'http://x.test', attributed: false, createdAt: 1 }],
    ['extension.editor', { text: 'x'.repeat(100_001) }],
    ['extension.editor.track', { enabled: 'true' }],
    ['extension.catalog', {}],
    ['extension.working', { message: 123, visible: 'yes' }],
    ['extension.notify', { message: '' }],
    ['extension.dialog', { requestId: 'r', method: 'hologram', title: '?' }],
    ['extension.dialog', { ...choose, choices: [{ label: 'no id' }] }],
    ['extension.dialog.dismiss', { requestId: 'r', reason: 'invented' }],
    ['extension.control', { control: { ...cycle, kind: 'slider' } }],
    ['extension.control', { control: { id: 'mode', remove: true } }],
    ['extension.panel', { panel: { ...panel, body: { html: '<p>', blocks: [] } } }],
    ['extension.panel', { panel: { id: 'crew', count: 1 } }],
    ['extension.panel', { panel: { id: 'crew', remove: true } }],
  ])('drops a malformed %s (%#)', (event, payload) => {
    expect(project(event, payload)).toBeNull();
  });

  it('adds the server clock to an Open request', () => {
    const request = { id: 'open-1', url: 'http://localhost:4000/review', attributed: true, createdAt: 100 };
    expect(payloadOf('session.openUrl', request)).toEqual({ ...request, serverNow: expect.any(Number) });
  });

  it('passes message timing, usage, and prompt files', () => {
    const start = { messageId: 'a1', parentId: 'u1', role: 'assistant', startedAt: 1 };
    expect(payloadOf('assistant.message.start', start)).toMatchObject(start);
    const files = [
      { type: 'file', id: 'u1:file:0', index: 0, mime: 'image/png', filename: 'image.png' },
      { type: 'file', id: 'bad', index: 1, mime: `x/${'y'.repeat(300)}`, filename: 'bad.png', url: 'file:///private/path' },
    ];
    expect(payloadOf('assistant.message.start', { messageId: 'u1', role: 'user', text: 'look', startedAt: 2, files }).files)
      .toEqual([files[0], { type: 'file', id: 'bad', index: 1, filename: 'bad.png' }]);

    const end = { messageId: 'a1', text: 'ok', durationMs: 42, continuing: true, error: { code: 'ASSISTANT_ERROR', message: 'timed out' } };
    expect(payloadOf('assistant.message.end', { ...end, usage })).toMatchObject({ ...end, usage });
    for (const bad of [undefined, { ...usage, input: 'many' }, { ...usage, cost: { ...usage.cost, input: 'x' } }, { ...usage, cost: null }]) {
      expect(payloadOf('assistant.message.end', { ...end, usage: bad })).not.toHaveProperty('usage');
    }
  });

  it.each(['session.tool.start', 'session.tool.update', 'session.tool.end'])('passes %s with its render and skill name', (event) => {
    const payload = {
      ...tool,
      render: { call: ['running'], result: ['partial'], resultExpanded: ['full'] },
      metadata: { pichamber: { skill: { name: 'review' } } },
      startedAt: 2_000,
      serverNow: 3_000,
    };
    const projected = payloadOf(event, { ...payload, privatePath: '/private/skill/SKILL.md' });
    expect(projected).toMatchObject(event === 'session.tool.start' ? payload : { render: payload.render });
    expect(projected).not.toHaveProperty('privatePath');
  });

  it('keeps an extension message whose render cannot be read', () => {
    const render = { message: ['collapsed'], messageExpanded: ['expanded'] };
    expect(payloadOf('extension.message', { ...extensionMessage, render })).toMatchObject({ ...extensionMessage, render });
    for (const bad of [undefined, { message: 'text' }, { messageExpanded: ['orphan'] }, 'nope', 42]) {
      const projected = payloadOf('extension.message', { ...extensionMessage, render: bad });
      expect(projected).toMatchObject(extensionMessage);
      expect(projected).not.toHaveProperty('render');
    }
  });

  it('cleans form fields', () => {
    const fields = [
      { id: 'name', label: 'Name', type: 'text', required: true },
      { id: 'level', label: 'Level', type: 'select', options: ['low', 'high'], initial: 'high' },
    ];
    const projected = payloadOf('extension.dialog', { requestId: 'f', method: 'form', title: 'Spawn', fields: [...fields, { id: 'bad' }, null] });
    expect(projected.fields).toHaveLength(2);
    expect(projected.fields).toMatchObject(fields);
  });
});

describe('session snapshots', () => {
  const snapshot = (payload) => payloadOf('session.snapshot', payload).snapshot;

  it('carries what a reconnecting client needs to restore the session', () => {
    const state = {
      isStreaming: true,
      lifecycle: 'retry',
      retry: { attempt: 1, next: 4_000, message: 'timed out' },
      compaction: { phase: 'running', reason: 'overflow', startedAt: 3_000 },
      queue: { steering: 1, followUp: 2 },
      lastSequence: 4,
      extensionModelSequence: 5,
      inputState: { pending },
      extensionStatuses: [{ key: 'mode', text: 'economy' }],
      extensionTitle: 'Build mode',
      extensionWorking: { message: 'Indexing...', visible: true },
      extensionDraftTracked: true,
      extensionPanels: [panel],
    };
    const dialog = { requestId: 'f', method: 'form', title: 'Form', fields: [{ id: 'a', label: 'A', type: 'text' }] };
    const projected = snapshot({ ...state, extensionDialogs: [dialog], endpoint: '/private/socket' });
    expect(projected).toMatchObject({ ...state, extensionDialogs: [{ requestId: 'f' }] });
    expect(projected.extensionDialogs[0].fields).toHaveLength(1);
    expect(projected).not.toHaveProperty('endpoint');
  });

  it('leaves out what it cannot read, and keeps "nothing" apart from "unknown"', () => {
    const projected = snapshot({ lifecycle: 'dancing', extensionModelSequence: '5', extensionDraftTracked: false, inputState: { pending: { count: 1 } } });
    expect(projected).toMatchObject({ lifecycle: 'idle', isStreaming: false, queue: { steering: 0, followUp: 0 } });
    for (const key of ['extensionModelSequence', 'extensionDraftTracked', 'inputState', 'extensionPanels']) {
      expect(projected).not.toHaveProperty(key);
    }
    expect(snapshot({ inputState: { pending: null } }).inputState).toEqual({ pending: null });
    expect(snapshot({ extensionPanels: [panel, { id: 'Bad', title: 'x' }] }).extensionPanels).toEqual([panel]);
    expect(snapshot({ extensionPanels: [] }).extensionPanels).toEqual([]);
  });
});

describe('rendered lines', () => {
  const long = Array.from({ length: 250 }, (_, index) => `line-${index}`);

  it.each([
    ['tool', projectToolRender, ['call', 'result', 'resultExpanded']],
    ['message', projectMessageRender, ['message', 'messageExpanded']],
  ])('bounds a %s render and keeps only its own slots', (_kind, projectRender, slots) => {
    for (const bad of [null, 'text', [], {}, { [slots[0]]: [] }]) expect(projectRender(bad)).toBeUndefined();
    const render = Object.fromEntries(slots.map((slot) => [slot, [slot]]));
    expect(projectRender({ ...render, other: ['x'] })).toEqual(render);
    expect(projectRender({ ...render, [slots[0]]: ['a'.repeat(2500), 123, null, 'valid'] })[slots[0]]).toEqual(['a'.repeat(2000), 'valid']);
    expect(projectRender({ ...render, [slots[1]]: long })[slots[1]]).toHaveLength(200);
  });

  it('drops an expanded message without its collapsed form', () => {
    expect(projectMessageRender({ messageExpanded: ['only expanded'] })).toBeUndefined();
  });
});

describe('projectExtensionList', () => {
  const list = (extension) => projectExtensionList({
    directory: '/work',
    extensions: [{ id: '0123456789abcdef', name: 'economy', ...extension }],
    commands: [{ name: 'balance', description: 'Switch mode', source: 'daemon-value', scope: 'global', path: '/secret' }],
  });

  it('names extensions and commands without their paths', () => {
    expect(list({ path: '/secret/economy.ts' })).toEqual({
      directory: '/work',
      extensions: [{ id: '0123456789abcdef', name: 'economy' }],
      commands: [{ name: 'balance', description: 'Switch mode', source: 'extension', scope: 'global' }],
    });
  });

  it.each([[{ id: '/secret/extension.ts' }], [{ name: '../extension' }]])('refuses a path as an identity: %j', (extension) => {
    expect(() => list(extension)).toThrow();
  });
});
