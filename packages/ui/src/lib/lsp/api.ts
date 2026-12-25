import { runtimeFetch } from '@/lib/runtime-fetch';
import type { LspConfig, LspServersResponse } from './types';

const readApiError = async (response: Response, fallback: string): Promise<Error> => {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return new Error(typeof body?.error === 'string' && body.error ? body.error : fallback);
};

const jsonRequest = (method: string, body: unknown, signal?: AbortSignal): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
  signal,
});

export const fetchLspConfig = async (signal?: AbortSignal): Promise<LspConfig> => {
  const response = await runtimeFetch('/api/lsp/config', { signal });
  if (!response.ok) throw await readApiError(response, 'Could not load the language server settings');
  return await response.json() as LspConfig;
};

export const saveLspConfig = async (
  patch: { servers?: LspConfig['servers']; trustedDirectories?: string[] },
  signal?: AbortSignal,
): Promise<LspConfig> => {
  const response = await runtimeFetch('/api/lsp/config', jsonRequest('PUT', patch, signal));
  if (!response.ok) throw await readApiError(response, 'Could not save the language server settings');
  return await response.json() as LspConfig;
};

export const fetchLspServers = async (directory: string, signal?: AbortSignal): Promise<LspServersResponse> => {
  const response = await runtimeFetch('/api/lsp/servers', { query: { directory }, signal });
  if (!response.ok) throw await readApiError(response, 'Could not load the language servers');
  return await response.json() as LspServersResponse;
};

const readTrustedDirectories = async (response: Response, fallback: string): Promise<string[]> => {
  if (!response.ok) throw await readApiError(response, fallback);
  const body = await response.json().catch(() => null) as { trustedDirectories?: unknown } | null;
  return Array.isArray(body?.trustedDirectories)
    ? body.trustedDirectories.filter((entry): entry is string => typeof entry === 'string')
    : [];
};

export const trustLspDirectory = async (directory: string, signal?: AbortSignal): Promise<string[]> => {
  const response = await runtimeFetch('/api/lsp/trust', jsonRequest('POST', { directory }, signal));
  return await readTrustedDirectories(response, 'Could not trust this folder');
};

export const untrustLspDirectory = async (directory: string, signal?: AbortSignal): Promise<string[]> => {
  const response = await runtimeFetch('/api/lsp/trust', { method: 'DELETE', query: { directory }, signal });
  return await readTrustedDirectories(response, 'Could not remove folder trust');
};
