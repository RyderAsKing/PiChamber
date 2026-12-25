import { describe, expect, it } from 'vitest';

import { deriveExtensionName, resolveExtensionName } from './extension-name.js';
import { describeRuntimeReplacements } from './extension-replacements.js';

// Names reach the browser, so they never hold a server path.
describe('the name of an extension', () => {
  const agent = { origin: 'top-level', source: 'auto', baseDir: '/home/u/.pi/agent' };
  const packaged = (baseDir) => ({ origin: 'package', baseDir });

  it.each([
    ['<inline:pichamber:visuals>', undefined, 'pichamber:visuals'],
    ['<inline:other>', undefined, '<inline:other>'],
    ['/home/u/.pi/agent/extensions/modes.ts', undefined, 'modes'],
    ['/home/u/.pi/agent/extensions/browser/index.ts', agent, 'browser'],
    ['/home/u/.pi/agent/extensions/web-search/index.js', undefined, 'web-search'],
    ['/home/u/.pi/agent/extensions/foo/src/index.ts', agent, 'foo'],
    ['/home/u/.pi/agent/extensions/index.ts', agent, 'index'],
    ['/x/node_modules/@scope/pkg/dist/index.js', packaged('/x/node_modules/@scope/pkg'), 'pkg'],
    ['/x/node_modules/pkg/extensions/alpha.ts', packaged('/x/node_modules/pkg'), 'alpha'],
    ['/x/node_modules/pkg/extensions/beta/index.ts', packaged('/x/node_modules/pkg'), 'beta'],
    ['/x/pkg/index.mjs', packaged('/x/pkg'), 'pkg'],
    ['custom/path/with\\slash.ts', undefined, 'with_slash'],
    [`${'a'.repeat(300)}.ts`, undefined, 'a'.repeat(256)],
    ['', undefined, 'unknown'],
    [undefined, undefined, 'unknown'],
  ])('%s', (path, sourceInfo, name) => {
    expect(deriveExtensionName(path, sourceInfo)).toBe(name);
  });

  it('comes from what the session loaded, or from the path alone', () => {
    const path = '/x/@scope/pkg/dist/index.js';
    const loaded = { resourceLoader: { getExtensions: () => ({ extensions: [{ path, sourceInfo: packaged('/x/@scope/pkg') }] }) } };
    const broken = { resourceLoader: { getExtensions: () => { throw new Error('boom'); } } };
    expect(resolveExtensionName(loaded, path)).toBe('pkg');
    for (const session of [broken, {}, null]) expect(resolveExtensionName(session, '/home/u/modes.ts')).toBe('modes');
  });
});

describe('what a loaded extension replaced', () => {
  const registeredNames = new Map([['subagents', ['tool:subagent', 'command:agents', 'flag:crew']], ['visuals', ['tool:render_html']]]);
  const extension = (path, names, replaceable = false) => ({
    path,
    resolvedPath: `/real${path}`,
    replaceable,
    ...Object.fromEntries(['tools', 'commands', 'flags'].map((kind) => [kind, new Map((names[kind] ?? []).map((name) => [name, {}]))])),
  });
  const describeFor = (extensions, warnings) => describeRuntimeReplacements({
    session: { resourceLoader: { getExtensions: () => ({ extensions, warnings }) } },
    configuredPluginIds: ['subagents', 'visuals'],
    registeredNames,
  });
  const replacedBy = (kind, name, file) => [{ id: 'subagents', registers: { kind, name }, by: { path: `/real/agent/${file}.ts`, name: file } }];

  it.each([
    ['a plugin, by its tool', [extension('/agent/mine.ts', { tools: ['subagent'] })], replacedBy('tool', 'subagent', 'mine')],
    ['a plugin, by a command', [extension('/agent/mine.ts', { commands: ['agents'] })], replacedBy('command', 'agents', 'mine')],
    ['a plugin, by a flag', [extension('/agent/mine.ts', { flags: ['crew'] })], replacedBy('flag', 'crew', 'mine')],
    ['a plugin, naming a shared tool before a command',
      [extension('/agent/one.ts', { commands: ['agents'] }), extension('/agent/two.ts', { tools: ['subagent'] })], replacedBy('tool', 'subagent', 'two')],
    ['nothing, when the plugin is loaded', [extension('<inline:pichamber:subagents>', { tools: ['subagent'] }, true), extension('/agent/mine.ts', { tools: ['subagent'] })], []],
    ['nothing, when no name is shared', [extension('/agent/mine.ts', { tools: ['unrelated'] })], []],
    ['nothing, when only a replaceable extension shares it', [extension('builtin:other', { tools: ['subagent'] }, true)], []],
  ])('%s', (_name, extensions, plugins) => {
    expect(describeFor(extensions)).toEqual({ plugins, builtins: [] });
  });

  // Pi says it only in a warning's text.
  it('a Pi built-in, with details when the warning has the known text', () => {
    const warning = (kind, shown, name, by = '/agent/my mcp.ts') => (
      `Extension ${by} registers ${kind} \`${shown}\`, so built-in extension \`${name}\` was not loaded. To use \`${name}\`, run \`pi config\`.`
    );
    const { builtins } = describeFor([extension('/agent/my mcp.ts', {})], [
      { path: 'builtin:mcp', warning: warning('command', '/mcp', 'mcp') },
      { path: 'builtin:codemode', warning: warning('flag', '--code', 'codemode', '/a/b.ts') },
      { path: 'builtin:tool-search', warning: warning('tool', 'x', 'other-name') },
      { path: 'builtin:odd', warning: 'something else entirely' },
      { path: 'npm:thing', warning: 'failed to install (x)' },
      null,
    ]);
    expect(builtins).toEqual([
      { path: 'builtin:mcp', registers: { kind: 'command', name: 'mcp' }, by: { path: '/real/agent/my mcp.ts', name: 'my mcp' } },
      { path: 'builtin:codemode', registers: { kind: 'flag', name: 'code' }, by: { path: '/a/b.ts', name: 'b' } },
      { path: 'builtin:tool-search' },
      { path: 'builtin:odd' },
    ]);
  });

  it('is unknown while the session has no loaded extensions', () => {
    const failing = { resourceLoader: { getExtensions: () => { throw new Error('x'); } } };
    for (const session of [{}, failing]) expect(describeRuntimeReplacements({ session, configuredPluginIds: [], registeredNames })).toBeUndefined();
  });
});
