import { describe, expect, test } from 'bun:test';
import { matchLanguageServers } from './serverMatch';
import type { LspServerInfo } from './types';

const createServer = (overrides: Partial<LspServerInfo> = {}): LspServerInfo => ({
  id: 'typescript',
  name: 'TypeScript',
  command: 'typescript-language-server',
  args: ['--stdio'],
  extensions: { ts: 'typescript', tsx: 'typescriptreact', js: 'javascript' },
  enabled: true,
  installed: true,
  ...overrides,
});

describe('matchLanguageServers', () => {
  test('returns every matching enabled server with its language id in catalog order', () => {
    const first = createServer({ id: 'zeta', extensions: { ts: 'typescript' } });
    const unrelated = createServer({ id: 'python', extensions: { py: 'python' } });
    const second = createServer({ id: 'alpha', extensions: { ts: 'typescriptreact' } });
    const third = createServer({ id: 'mid', extensions: { ts: 'javascript' } });

    expect(matchLanguageServers('/repo/src/app.ts', [first, unrelated, second, third])).toEqual([
      { server: first, languageId: 'typescript' },
      { server: second, languageId: 'typescriptreact' },
      { server: third, languageId: 'javascript' },
    ]);
  });

  test('returns a single match as a one-element array', () => {
    const server = createServer();

    expect(matchLanguageServers('/repo/src/app.ts', [server])).toEqual([
      { server, languageId: 'typescript' },
    ]);
    expect(matchLanguageServers('/repo/src/view.tsx', [server])).toEqual([
      { server, languageId: 'typescriptreact' },
    ]);
  });

  test('matches the extension case-insensitively', () => {
    const server = createServer();

    expect(matchLanguageServers('/repo/src/App.TS', [server])).toEqual([
      { server, languageId: 'typescript' },
    ]);
    expect(matchLanguageServers('/repo/src/View.TsX', [server])).toEqual([
      { server, languageId: 'typescriptreact' },
    ]);
  });

  test('ignores disabled servers', () => {
    const disabled = createServer({ id: 'disabled-ts', enabled: false });
    const enabled = createServer({ id: 'enabled-ts' });

    expect(matchLanguageServers('/repo/src/app.ts', [disabled, enabled])).toEqual([
      { server: enabled, languageId: 'typescript' },
    ]);
    expect(matchLanguageServers('/repo/src/app.ts', [disabled])).toEqual([]);
  });

  test('includes enabled matches regardless of installed state', () => {
    const notInstalled = createServer({
      id: 'not-installed',
      installed: false,
      extensions: { ts: 'typescript' },
    });
    const installed = createServer({
      id: 'installed',
      extensions: { ts: 'typescriptreact' },
    });

    expect(matchLanguageServers('/repo/src/app.ts', [notInstalled, installed])).toEqual([
      { server: notInstalled, languageId: 'typescript' },
      { server: installed, languageId: 'typescriptreact' },
    ]);
  });

  test('returns an empty array for an unknown extension', () => {
    expect(matchLanguageServers('/repo/notes.xyz', [createServer()])).toEqual([]);
  });

  test('returns an empty array when the server does not list the extension', () => {
    expect(matchLanguageServers('/repo/main.py', [createServer()])).toEqual([]);
  });

  test('returns an empty array for a filename without an extension', () => {
    expect(matchLanguageServers('/repo/Makefile', [createServer()])).toEqual([]);
  });

  test('handles dotfiles', () => {
    const typescript = createServer();
    const json = createServer({ id: 'json', name: 'JSON', extensions: { json: 'json' } });

    // A dotfile with no matching extension entry must not match.
    expect(matchLanguageServers('/repo/.gitignore', [typescript])).toEqual([]);
    // A dotfile whose real extension is mapped still matches.
    expect(matchLanguageServers('/repo/.eslintrc.json', [json])).toEqual([
      { server: json, languageId: 'json' },
    ]);
  });

  test('returns an empty array when no servers are configured', () => {
    expect(matchLanguageServers('/repo/src/app.ts', [])).toEqual([]);
  });
});
