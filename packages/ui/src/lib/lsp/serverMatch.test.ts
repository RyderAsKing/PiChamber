import { describe, expect, test } from 'bun:test';
import { matchLanguageServer } from './serverMatch';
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

describe('matchLanguageServer', () => {
  test('returns the matching server and its language id', () => {
    const server = createServer();

    expect(matchLanguageServer('/repo/src/app.ts', [server])).toEqual({
      server,
      languageId: 'typescript',
    });
    expect(matchLanguageServer('/repo/src/view.tsx', [server])).toEqual({
      server,
      languageId: 'typescriptreact',
    });
  });

  test('matches the extension case-insensitively', () => {
    const server = createServer();

    expect(matchLanguageServer('/repo/src/App.TS', [server])).toEqual({
      server,
      languageId: 'typescript',
    });
    expect(matchLanguageServer('/repo/src/View.TsX', [server])).toEqual({
      server,
      languageId: 'typescriptreact',
    });
  });

  test('ignores disabled servers', () => {
    const disabled = createServer({ id: 'disabled-ts', enabled: false });
    const enabled = createServer({ id: 'enabled-ts' });

    expect(matchLanguageServer('/repo/src/app.ts', [disabled, enabled])).toEqual({
      server: enabled,
      languageId: 'typescript',
    });
    expect(matchLanguageServer('/repo/src/app.ts', [disabled])).toBeNull();
  });

  test('returns null for an unknown extension', () => {
    expect(matchLanguageServer('/repo/notes.xyz', [createServer()])).toBeNull();
  });

  test('returns null when the server does not list the extension', () => {
    expect(matchLanguageServer('/repo/main.py', [createServer()])).toBeNull();
  });

  test('returns null for a filename without an extension', () => {
    expect(matchLanguageServer('/repo/Makefile', [createServer()])).toBeNull();
  });

  test('handles dotfiles', () => {
    const typescript = createServer();
    const json = createServer({ id: 'json', name: 'JSON', extensions: { json: 'json' } });

    // A dotfile with no matching extension entry must not match.
    expect(matchLanguageServer('/repo/.gitignore', [typescript])).toBeNull();
    // A dotfile whose real extension is mapped still matches.
    expect(matchLanguageServer('/repo/.eslintrc.json', [json])).toEqual({
      server: json,
      languageId: 'json',
    });
  });

  test('returns null when no servers are configured', () => {
    expect(matchLanguageServer('/repo/src/app.ts', [])).toBeNull();
  });
});
