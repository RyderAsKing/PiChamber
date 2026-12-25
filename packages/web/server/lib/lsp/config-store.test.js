import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { createLspConfigStore } from './config-store.js';

const PRESETS = Object.freeze([
  {
    id: 'typescript',
    name: 'TypeScript',
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensions: { ts: 'typescript', tsx: 'typescriptreact' },
  },
  {
    id: 'python',
    name: 'Python',
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensions: { py: 'python' },
  },
]);

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const makeStore = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pichamber-lsp-config-'));
  roots.push(root);
  const file = path.join(root, 'lsp', 'config.json');
  return { root, file, store: createLspConfigStore({ file, presets: PRESETS }) };
};

const serverEntry = (overrides = {}) => ({
  id: 'alpha',
  name: 'Alpha',
  command: 'alpha-language-server',
  args: ['--stdio'],
  extensions: { alpha: 'alpha' },
  enabled: true,
  env: {},
  ...overrides,
});

const seedConfig = async (file, config) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, trustedDirectories: [], ...config }));
};

describe('LSP config store', () => {
  test('returns the injected preset defaults for a missing file without writing it', async () => {
    const { file, store } = await makeStore();

    const config = await store.read();

    expect(config).toMatchObject({ version: 1, trustedDirectories: [] });
    expect(config.servers.map((entry) => entry.id)).toEqual(['typescript', 'python']);
    expect(config.servers.every((entry) => entry.enabled === true)).toBe(true);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('treats writes as partial updates of servers and trusted directories', async () => {
    const { store } = await makeStore();

    await store.write({ servers: [serverEntry()] });
    await store.write({ trustedDirectories: ['/tmp/trusted-one'] });

    let config = await store.read();
    expect(config.servers.map((entry) => entry.id)).toEqual(['alpha']);
    expect(config.trustedDirectories).toEqual(['/tmp/trusted-one']);

    await store.write({ servers: [serverEntry({ id: 'beta', name: 'Beta', command: 'beta-language-server' })] });

    config = await store.read();
    expect(config.servers.map((entry) => entry.id)).toEqual(['beta']);
    expect(config.trustedDirectories).toEqual(['/tmp/trusted-one']);
  });

  test('rejects invalid server entries, duplicate ids, and too many servers', async () => {
    const { store } = await makeStore();
    const invalidServers = [
      serverEntry({ id: 'Not Valid' }),
      serverEntry({ command: 'alpha\nserver' }),
      serverEntry({ args: ['--stdio', 42] }),
      serverEntry({ extensions: { TS: 'typescript' } }),
    ];

    for (const entry of invalidServers) {
      await expect(store.write({ servers: [entry] })).rejects.toThrow();
    }
    await expect(store.write({ servers: [serverEntry(), serverEntry()] })).rejects.toThrow();

    const tooMany = Array.from({ length: 33 }, (_, index) => serverEntry({
      id: `server-${index}`,
      name: `Server ${index}`,
    }));
    await expect(store.write({ servers: tooMany })).rejects.toThrow();
  });

  test('normalizes and deduplicates trusted directories', async () => {
    const { root, store } = await makeStore();
    await mkdir(path.join(root, 'nested'), { recursive: true });
    await mkdir(path.join(root, 'workspace'), { recursive: true });
    const trusted = path.join(root, 'workspace');

    await store.trust(`${root}/nested/../workspace`);
    await store.trust(trusted);

    expect((await store.read()).trustedDirectories).toEqual([trusted]);

    await store.untrust(`${root}/nested/../workspace`);
    expect((await store.read()).trustedDirectories).toEqual([]);

    await store.untrust(trusted);
    expect((await store.read()).trustedDirectories).toEqual([]);
  });

  test('rejects malformed stored JSON', async () => {
    const { file, store } = await makeStore();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{ this is not json');

    await expect(store.read()).rejects.toThrow('LSP configuration is invalid');
  });

  test('rejects invalid stored data', async () => {
    const { file, store } = await makeStore();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({
      version: 1,
      servers: [serverEntry({ id: 'BAD ID' })],
      trustedDirectories: [],
    }));

    await expect(store.read()).rejects.toThrow('LSP configuration is invalid');
  });

  test('preserves the stored env of a server written without env', async () => {
    const { file, store } = await makeStore();
    await seedConfig(file, {
      servers: [serverEntry({ env: { NODE_OPTIONS: '--max-old-space-size=4096' } })],
    });

    const { env: _omitted, ...withoutEnv } = serverEntry();
    await store.write({ servers: [withoutEnv] });

    const config = await store.read();
    expect(config.servers).toHaveLength(1);
    expect(config.servers[0].env).toEqual({ NODE_OPTIONS: '--max-old-space-size=4096' });
  });

  test('replaces the stored env when an explicit env object is written', async () => {
    const { file, store } = await makeStore();
    await seedConfig(file, {
      servers: [serverEntry({ env: { NODE_OPTIONS: '--max-old-space-size=4096' } })],
    });

    await store.write({ servers: [serverEntry({ env: { OTHER: 'x' } })] });

    const config = await store.read();
    expect(config.servers[0].env).toEqual({ OTHER: 'x' });
  });

  test('clears the stored env when an empty env object is written', async () => {
    const { file, store } = await makeStore();
    await seedConfig(file, {
      servers: [serverEntry({ env: { NODE_OPTIONS: '--max-old-space-size=4096' } })],
    });

    await store.write({ servers: [serverEntry({ env: {} })] });

    const config = await store.read();
    expect(config.servers[0].env).toEqual({});
  });

  test('publicConfig exposes env keys but never env values', async () => {
    const { store } = await makeStore();

    const publicConfig = store.publicConfig({
      version: 1,
      servers: [serverEntry({ env: { API_TOKEN: 'super-secret', DEBUG: '1' } })],
      trustedDirectories: ['/tmp/trusted'],
    });

    expect(publicConfig.trustedDirectories).toEqual(['/tmp/trusted']);
    expect(publicConfig.servers).toHaveLength(1);
    expect(publicConfig.servers[0].env).toBeUndefined();
    expect([...publicConfig.servers[0].envKeys].sort()).toEqual(['API_TOKEN', 'DEBUG']);
    expect(Object.keys(publicConfig.servers[0]).sort()).toEqual([
      'args',
      'command',
      'enabled',
      'envKeys',
      'extensions',
      'id',
      'initializationOptions',
      'name',
    ]);
    expect(JSON.stringify(publicConfig)).not.toContain('super-secret');
  });
});

describe('LSP config store initialization options', () => {
  const expectInvalid = async (initializationOptions) => {
    const { store } = await makeStore();
    await expect(store.write({ servers: [serverEntry({ initializationOptions })] }))
      .rejects.toThrow('LSP configuration is invalid');
  };

  test('defaults initializationOptions to an empty object when omitted', async () => {
    const { store } = await makeStore();

    await store.write({ servers: [serverEntry()] });

    const config = await store.read();
    expect(config.servers[0].initializationOptions).toEqual({});
    expect(store.publicConfig(config).servers[0].initializationOptions).toEqual({});
  });

  test('persists initializationOptions and exposes it unchanged', async () => {
    const { file, store } = await makeStore();
    const initializationOptions = {
      workspaceRoots: ['${workspaceRoot}'],
      nested: { list: [1, true, null, 'plain'] },
    };

    await store.write({ servers: [serverEntry({ initializationOptions })] });

    const config = await store.read();
    expect(config.servers[0].initializationOptions).toEqual(initializationOptions);
    expect(store.publicConfig(config).servers[0].initializationOptions).toEqual(initializationOptions);

    const stored = JSON.parse(await readFile(file, 'utf8'));
    expect(stored.servers[0].initializationOptions).toEqual(initializationOptions);
  });

  test('round-trips a nested placeholder value exactly', async () => {
    const { store } = await makeStore();
    const initializationOptions = {
      workspaceRoots: ['${workspaceRoot}'],
      nested: { deeper: [{ value: '${workspaceRoot}/src' }, 3, false, null] },
    };

    await store.write({ servers: [serverEntry({ initializationOptions })] });

    expect((await store.read()).servers[0].initializationOptions).toEqual(initializationOptions);
  });

  test('rejects non-object and array roots', async () => {
    for (const initializationOptions of [null, 'text', 42, true, [1, 2]]) {
      await expectInvalid(initializationOptions);
    }
  });

  test('rejects unsafe keys at any nesting level', async () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const initializationOptions = JSON.parse(`{"outer":{"inner":[{"${key}":{"x":1}}]}}`);
      await expectInvalid(initializationOptions);
    }
  });

  test('rejects values nested deeper than 8 levels', async () => {
    const initializationOptions = {};
    let cursor = initializationOptions;
    for (let index = 0; index < 12; index += 1) {
      cursor.next = {};
      cursor = cursor.next;
    }

    await expectInvalid(initializationOptions);
  });

  test('rejects objects with more than 64 keys', async () => {
    const initializationOptions = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`key${index}`, index]),
    );

    await expectInvalid(initializationOptions);
  });

  test('rejects strings longer than 8192 characters', async () => {
    await expectInvalid({ value: 'x'.repeat(8193) });
  });

  test('rejects serialized values larger than 64 KiB', async () => {
    await expectInvalid({ values: Array.from({ length: 9 }, () => 'x'.repeat(8192)) });
  });
});
