import type { LspServerInfo } from './types';

const fileExtension = (filePath: string): string | null => {
  const name = filePath.split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  // `0` covers dotfiles such as `.gitignore`; `.eslintrc.json` still has `json`.
  if (dot <= 0 || dot === name.length - 1) return null;
  return name.slice(dot + 1).toLowerCase();
};

type LspServerMatch = { server: LspServerInfo; languageId: string };

/**
 * Every enabled language server that handles this file, in catalog order, with
 * the LSP language id for it.
 */
export const matchLanguageServers = (
  filePath: string,
  servers: readonly LspServerInfo[],
): LspServerMatch[] => {
  const extension = fileExtension(filePath);
  if (!extension) return [];

  const matches: LspServerMatch[] = [];
  for (const server of servers) {
    if (!server.enabled) continue;
    const languageId = server.extensions[extension];
    if (!languageId) continue;
    matches.push({ server, languageId });
  }
  return matches;
};
