import type { LspServerInfo } from './types';

const fileExtension = (filePath: string): string | null => {
  const name = filePath.split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  // `0` covers dotfiles such as `.gitignore`; `.eslintrc.json` still has `json`.
  if (dot <= 0 || dot === name.length - 1) return null;
  return name.slice(dot + 1).toLowerCase();
};

/**
 * Pick the enabled language server that handles this file, with the LSP
 * language id for it.
 */
export const matchLanguageServer = (
  filePath: string,
  servers: readonly LspServerInfo[],
): { server: LspServerInfo; languageId: string } | null => {
  const extension = fileExtension(filePath);
  if (!extension) return null;

  for (const server of servers) {
    if (!server.enabled) continue;
    const languageId = server.extensions[extension];
    if (languageId) return { server, languageId };
  }
  return null;
};
