import { describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { LspConfigServer } from '@/lib/lsp/types';
import {
  LanguageServersSettingsFields,
  type LanguageServersSettingsFieldsProps,
} from './LanguageServersSettings';

const noop = () => undefined;

const SERVERS: LspConfigServer[] = [
  {
    id: 'typescript',
    name: 'TypeScript',
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensions: { ts: 'typescript', tsx: 'typescriptreact', js: 'javascript', jsx: 'javascriptreact' },
    enabled: true,
    envKeys: [],
  },
  {
    id: 'python',
    name: 'Python',
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensions: { py: 'python', pyi: 'python' },
    enabled: false,
    envKeys: ['PYTHONPATH'],
  },
  {
    id: 'go',
    name: 'Go',
    command: 'gopls',
    args: [],
    extensions: { go: 'go' },
    enabled: true,
    envKeys: ['GOPATH', 'GOROOT'],
  },
  {
    id: 'rust',
    name: 'Rust',
    command: 'rust-analyzer',
    args: [],
    extensions: { rs: 'rust' },
    enabled: true,
    envKeys: [],
  },
  {
    id: 'bash',
    name: 'Bash',
    command: 'bash-language-server',
    args: ['start'],
    extensions: { sh: 'shellscript', bash: 'shellscript' },
    enabled: false,
    envKeys: ['SHELLCHECK_OPTS'],
  },
];

const INSTALLED: Record<string, boolean> = {
  typescript: true,
  python: false,
  go: true,
  rust: false,
  bash: true,
};

const TRUSTED_DIRECTORIES = ['/home/viktor/projects/pichamber', '/tmp/lsp demo'];
const CURRENT_DIRECTORY = '/home/viktor/projects/new-project';

const render = (overrides: Partial<LanguageServersSettingsFieldsProps> = {}): string => renderToStaticMarkup(
  <TooltipProvider>
    <LanguageServersSettingsFields
      servers={SERVERS}
      trustedDirectories={TRUSTED_DIRECTORIES}
      installedById={INSTALLED}
      currentDirectory={CURRENT_DIRECTORY}
      saving={false}
      onToggleServer={noop}
      onTrustDirectory={noop}
      onUntrustDirectory={noop}
      {...overrides}
    />
  </TooltipProvider>,
);

const commandLine = (server: LspConfigServer): string => [server.command, ...server.args].join(' ').trim();

const countOf = (markup: string, needle: string): number => markup.split(needle).length - 1;

/**
 * The markup owned by one `data-settings-item` anchor. Nested anchors that
 * share the id as a prefix (for example `…typescript.toggle`) stay inside the
 * owning segment; the next unrelated anchor ends it.
 */
function anchorSegment(markup: string, id: string): string {
  const anchor = `data-settings-item="${id}"`;
  const start = markup.indexOf(anchor);
  if (start < 0) throw new Error(`Missing settings anchor ${id}`);
  const rest = markup.slice(start + anchor.length);
  for (const match of rest.matchAll(/data-settings-item="([^"]+)"/g)) {
    if (!match[1]!.startsWith(id)) {
      return markup.slice(start, start + anchor.length + match.index!);
    }
  }
  return markup.slice(start);
}

/** The first checkbox/switch control in a fragment, whether Base UI or native. */
function findCheckboxTag(fragment: string): string {
  const tags = fragment.match(/<[a-z][^>]*>/g) ?? [];
  const tag = tags.find((candidate) => /role="(?:checkbox|switch)"/.test(candidate))
    ?? tags.find((candidate) => /type="checkbox"/.test(candidate));
  if (!tag) throw new Error(`No checkbox control in: ${fragment.slice(0, 400)}`);
  return tag;
}

function checkedState(tag: string): boolean {
  const aria = /aria-checked="(true|false)"/.exec(tag);
  if (aria) return aria[1] === 'true';
  const dataState = /data-state="(checked|unchecked)"/.exec(tag);
  if (dataState) return dataState[1] === 'checked';
  if (/\bchecked(?:=""|\s|\/?>)/.test(tag)) return true;
  if (/\bdata-checked\b/.test(tag)) return true;
  if (/\bdata-unchecked\b/.test(tag)) return false;
  if (/type="checkbox"/.test(tag)) return false;
  throw new Error(`No checked state in ${tag}`);
}

function isDisabled(tag: string): boolean {
  return /aria-disabled="true"/.test(tag) || /\sdisabled(?:=""|\s|\/?>)/.test(tag);
}

function findButtonByAriaLabel(fragment: string, labelPart: string): string {
  const buttons = fragment.match(/<button[^>]*>/g) ?? [];
  const button = buttons.find((candidate) => {
    const label = /aria-label="([^"]*)"/.exec(candidate);
    return label?.[1]?.includes(labelPart) ?? false;
  });
  if (!button) throw new Error(`No button whose aria-label names ${labelPart}`);
  return button;
}

function buttonTagContainingText(markup: string, text: string): string | null {
  let from = 0;
  while (from < markup.length) {
    const index = markup.indexOf(text, from);
    if (index < 0) return null;
    const open = markup.lastIndexOf('<button', index);
    if (open >= 0) {
      const close = markup.indexOf('>', open);
      const end = markup.indexOf('</button>', open);
      if (close >= 0 && close < index && (end < 0 || index < end)) {
        return markup.slice(open, close + 1);
      }
    }
    from = index + text.length;
  }
  return null;
}

describe('Language servers settings', () => {
  test('renders the Servers and Trusted folders sections', () => {
    const markup = render();
    expect(/<h[1-6][^>]*>Servers<\/h[1-6]>/.test(markup)).toBe(true);
    expect(/<h[1-6][^>]*>Trusted folders<\/h[1-6]>/.test(markup)).toBe(true);
  });

  test('lists every server once with its name and joined command line', () => {
    const markup = render();
    for (const server of SERVERS) {
      expect(countOf(markup, `data-settings-item="language-servers.${server.id}"`)).toBe(1);
      expect(markup).toContain(`>${server.name}<`);
      expect(markup).toContain(commandLine(server));
    }
  });

  test('shows the Not installed badge only for servers that are not installed', () => {
    const expectedBadges = SERVERS.filter((server) => INSTALLED[server.id] === false).length;
    expect(countOf(render(), 'Not installed')).toBe(expectedBadges);

    const allInstalled = Object.fromEntries(SERVERS.map((server) => [server.id, true]));
    expect(countOf(render({ installedById: allInstalled }), 'Not installed')).toBe(0);
  });

  test('anchors every server row and the trusted folders area for settings search', () => {
    const markup = render();
    for (const server of SERVERS) {
      expect(markup).toContain(`data-settings-item="language-servers.${server.id}"`);
    }
    expect(markup).toContain('data-settings-item="language-servers.trusted-folders"');
  });

  test('lists trusted folders with an accessible Remove button for each exact path', () => {
    const area = anchorSegment(render(), 'language-servers.trusted-folders');
    for (const directory of TRUSTED_DIRECTORIES) {
      expect(area).toContain(directory);
      expect(isDisabled(findButtonByAriaLabel(area, directory))).toBe(false);
    }
  });

  test('explains the empty trusted folders state', () => {
    const markup = render({ trustedDirectories: [] });
    expect(markup).toContain('No folders are trusted yet. Language servers only start in folders you trust.');
  });

  test('offers Trust current project only when the current directory is known', () => {
    const withDirectory = render({ currentDirectory: CURRENT_DIRECTORY });
    const trustButton = buttonTagContainingText(withDirectory, 'Trust current project');
    expect(trustButton).not.toBeNull();
    expect(isDisabled(trustButton!)).toBe(false);

    for (const currentDirectory of [null, '']) {
      const markup = render({ currentDirectory });
      const maybeButton = buttonTagContainingText(markup, 'Trust current project');
      if (maybeButton) {
        expect(isDisabled(maybeButton)).toBe(true);
      } else {
        expect(markup).not.toContain('Trust current project');
      }
    }
  });

  test('disables the interactive controls while saving and enables them otherwise', () => {
    const saving = render({ saving: true });
    for (const server of SERVERS) {
      const checkbox = findCheckboxTag(anchorSegment(saving, `language-servers.${server.id}`));
      expect(isDisabled(checkbox)).toBe(true);
    }
    const savingArea = anchorSegment(saving, 'language-servers.trusted-folders');
    for (const directory of TRUSTED_DIRECTORIES) {
      expect(isDisabled(findButtonByAriaLabel(savingArea, directory))).toBe(true);
    }
    expect(isDisabled(buttonTagContainingText(saving, 'Trust current project')!)).toBe(true);

    const idle = render({ saving: false });
    for (const server of SERVERS) {
      const checkbox = findCheckboxTag(anchorSegment(idle, `language-servers.${server.id}`));
      expect(isDisabled(checkbox)).toBe(false);
    }
    const idleArea = anchorSegment(idle, 'language-servers.trusted-folders');
    for (const directory of TRUSTED_DIRECTORIES) {
      expect(isDisabled(findButtonByAriaLabel(idleArea, directory))).toBe(false);
    }
    expect(isDisabled(buttonTagContainingText(idle, 'Trust current project')!)).toBe(false);
  });

  test('reflects each server enabled flag in its checkbox', () => {
    const markup = render();
    for (const server of SERVERS) {
      const checkbox = findCheckboxTag(anchorSegment(markup, `language-servers.${server.id}`));
      expect(checkedState(checkbox)).toBe(server.enabled);
    }
  });
});
