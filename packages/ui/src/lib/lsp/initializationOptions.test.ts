import { describe, expect, test } from 'bun:test';
import type { Transport } from '@codemirror/lsp-client';

import { resolveInitializationOptions, withInitializationOptions } from './initializationOptions';
import { pathToFileUri } from './fileUri';

const context = { workspaceRoot: '/home/user/project' };

const recordingTransport = () => {
  const sent: string[] = [];
  const handlers = new Set<(value: string) => void>();
  const transport: Transport = {
    send: (message) => {
      sent.push(message);
    },
    subscribe: (handler) => {
      handlers.add(handler);
    },
    unsubscribe: (handler) => {
      handlers.delete(handler);
    },
  };
  return { transport, sent, handlers };
};

describe('resolveInitializationOptions', () => {
  test('replaces every workspaceRoot placeholder in nested objects and arrays', () => {
    const input = {
      workspaceRoots: ['${workspaceRoot}'],
      nested: {
        single: '${workspaceRoot}/src',
        repeated: '${workspaceRoot}:${workspaceRoot}',
        mixed: ['prefix ${workspaceRoot}', 7, true, null],
      },
    };

    const result = resolveInitializationOptions(input, context);

    expect(result).toEqual({
      workspaceRoots: ['/home/user/project'],
      nested: {
        single: '/home/user/project/src',
        repeated: '/home/user/project:/home/user/project',
        mixed: ['prefix /home/user/project', 7, true, null],
      },
    });
  });

  test('leaves unknown placeholders literal and non-string values unchanged', () => {
    const input = {
      unknown: '${other}',
      mixed: '${workspaceRoot}/${other}',
      values: [0, -1, 2.5, false, true, null],
    };

    expect(resolveInitializationOptions(input, context)).toEqual({
      unknown: '${other}',
      mixed: '/home/user/project/${other}',
      values: [0, -1, 2.5, false, true, null],
    });
  });

  test('returns a deep copy without mutating the input', () => {
    const input = {
      top: '${workspaceRoot}',
      nested: { value: '${workspaceRoot}/nested' },
      list: [{ value: '${workspaceRoot}/list' }],
    };
    const snapshot = JSON.parse(JSON.stringify(input));

    const result = resolveInitializationOptions(input, context);
    result.top = 'changed';
    (result.nested as { value: string }).value = 'changed';
    ((result.list as { value: string }[])[0] as { value: string }).value = 'changed';

    expect(input).toEqual(snapshot);
    expect(result).not.toBe(input);
    expect(result.nested).not.toBe(input.nested);
    expect(result.list).not.toBe(input.list);
  });

  test('handles non-object input without throwing', () => {
    // The contract only defines initializationOptions as a JSON object; for a
    // non-object value it documents neither a coercion nor a specific result.
    for (const value of [null, 42, true, 'plain text', ['${workspaceRoot}']]) {
      const result = resolveInitializationOptions(value, context);
      expect(result).toBeDefined();
    }
  });
});

describe('withInitializationOptions', () => {
  test('rewrites only the initialize request and preserves its other fields', () => {
    const { transport, sent } = recordingTransport();
    const wrapped = withInitializationOptions(transport, { workspaceRoots: ['/home/user/project'] });
    const initialize = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        processId: null,
        rootUri: 'file:///home/user/project',
        capabilities: { textDocument: { hover: {} } },
      },
    });

    wrapped.send(initialize);

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0])).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        processId: null,
        rootUri: 'file:///home/user/project',
        capabilities: { textDocument: { hover: {} } },
        initializationOptions: { workspaceRoots: ['/home/user/project'] },
      },
    });
  });

  test('overwrites an existing initializationOptions value', () => {
    const { transport, sent } = recordingTransport();
    const wrapped = withInitializationOptions(transport, { workspaceRoots: ['/new'] });
    wrapped.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { initializationOptions: { old: true }, rootUri: null },
    }));

    expect(JSON.parse(sent[0]).params).toEqual({
      initializationOptions: { workspaceRoots: ['/new'] },
      rootUri: null,
    });
  });

  test('passes initialized notifications, other requests, and unparseable text through byte-identically', () => {
    const { transport, sent } = recordingTransport();
    const wrapped = withInitializationOptions(transport, { workspaceRoots: ['/w'] });
    const messages = [
      JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'textDocument/hover', params: { position: { line: 0, character: 0 } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, result: null }),
      '{not valid json',
    ];

    for (const message of messages) wrapped.send(message);

    expect(sent).toEqual(messages);
  });

  test('leaves the initialize message unchanged when the options object is empty', () => {
    const { transport, sent } = recordingTransport();
    const wrapped = withInitializationOptions(transport, {});
    const initialize = JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'initialize',
      params: { rootUri: null },
    });

    wrapped.send(initialize);

    expect(sent).toEqual([initialize]);
  });

  test('delegates subscribe, unsubscribe, and send to the wrapped transport', () => {
    const { transport, sent, handlers } = recordingTransport();
    const wrapped = withInitializationOptions(transport, { workspaceRoots: ['/w'] });
    const handler = () => undefined;

    wrapped.subscribe(handler);
    expect(handlers.has(handler)).toBe(true);

    wrapped.unsubscribe(handler);
    expect(handlers.has(handler)).toBe(false);

    wrapped.send('plain message');
    expect(sent).toEqual(['plain message']);
  });
});

// `withWorkspaceFolders` is loaded dynamically so the existing tests keep
// running while the export is still missing; only this block turns red.
const loadWithWorkspaceFolders = async (): Promise<
  (transport: Transport, workspaceRoot: string) => Transport
> => {
  const module = (await import('./initializationOptions')) as unknown as {
    withWorkspaceFolders?: (transport: Transport, workspaceRoot: string) => Transport;
  };
  if (typeof module.withWorkspaceFolders !== 'function') {
    throw new Error('withWorkspaceFolders is not exported');
  }
  return module.withWorkspaceFolders;
};

describe('withWorkspaceFolders', () => {
  test('announces the POSIX project root as the only workspace folder', async () => {
    const withWorkspaceFolders = await loadWithWorkspaceFolders();
    const { transport, sent } = recordingTransport();
    const wrapped = withWorkspaceFolders(transport, '/home/user/project');

    wrapped.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { processId: null, rootUri: 'file:///home/user/project' },
    }));

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]).params.workspaceFolders).toEqual([
      { uri: pathToFileUri('/home/user/project'), name: 'project' },
    ]);
  });

  test('ignores a trailing slash when deriving the workspace folder name', async () => {
    const withWorkspaceFolders = await loadWithWorkspaceFolders();
    const { transport, sent } = recordingTransport();
    const wrapped = withWorkspaceFolders(transport, '/home/user/project/');

    wrapped.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { rootUri: null },
    }));

    expect(JSON.parse(sent[0]).params.workspaceFolders).toEqual([
      { uri: pathToFileUri('/home/user/project/'), name: 'project' },
    ]);
  });

  test('enables the workspaceFolders capability while preserving existing capability branches', async () => {
    const withWorkspaceFolders = await loadWithWorkspaceFolders();
    const { transport, sent } = recordingTransport();
    const wrapped = withWorkspaceFolders(transport, '/workspace');

    wrapped.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: {
        rootUri: null,
        capabilities: { textDocument: { completion: { completionItem: { snippetSupport: true } } } },
      },
    }));

    expect(JSON.parse(sent[0]).params.capabilities).toEqual({
      textDocument: { completion: { completionItem: { snippetSupport: true } } },
      workspace: { workspaceFolders: true },
    });
  });

  test('preserves an existing workspaceFolders value unchanged', async () => {
    const withWorkspaceFolders = await loadWithWorkspaceFolders();
    const { transport, sent } = recordingTransport();
    const wrapped = withWorkspaceFolders(transport, '/home/user/project');
    const workspaceFolders = [{ uri: 'file:///already/there', name: 'there' }];

    wrapped.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'initialize',
      params: { rootUri: null, workspaceFolders },
    }));

    expect(JSON.parse(sent[0]).params.workspaceFolders).toEqual(workspaceFolders);
  });

  test('passes non-initialize messages and unparseable text through byte-identically', async () => {
    const withWorkspaceFolders = await loadWithWorkspaceFolders();
    const { transport, sent } = recordingTransport();
    const wrapped = withWorkspaceFolders(transport, '/workspace');
    const messages = [
      JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'textDocument/hover', params: { position: { line: 0, character: 0 } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 6, result: null }),
      '{not valid json',
    ];

    for (const message of messages) wrapped.send(message);

    expect(sent).toEqual(messages);
  });

  test('delegates send, subscribe, and unsubscribe to the wrapped transport', async () => {
    const withWorkspaceFolders = await loadWithWorkspaceFolders();
    const { transport, sent, handlers } = recordingTransport();
    const wrapped = withWorkspaceFolders(transport, '/workspace');
    const handler = () => undefined;

    wrapped.subscribe(handler);
    expect(handlers.has(handler)).toBe(true);

    wrapped.unsubscribe(handler);
    expect(handlers.has(handler)).toBe(false);

    wrapped.send('plain message');
    expect(sent).toEqual(['plain message']);
  });
});
