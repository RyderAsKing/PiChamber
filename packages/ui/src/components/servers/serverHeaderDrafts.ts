import { createBrowserUuid } from '@/lib/uuid';

/** One extra request header while it is typed. */
export type HeaderDraft = {
  id: string;
  name: string;
  value: string;
};

export const createHeaderDraft = (name = '', value = ''): HeaderDraft => ({ id: createBrowserUuid(), name, value });

/** `Authorization` is reserved for the connection token and never taken as an extra header. */
export const buildRequestHeaders = (headers: HeaderDraft[]): Record<string, string> | undefined => {
  const entries = headers
    .map(({ name, value }) => [name.trim(), value.trim()] as const)
    .filter(([name, value]) => name && value && name.toLowerCase() !== 'authorization');
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

export const readRequestHeaderDrafts = (headers: Record<string, string> | undefined): HeaderDraft[] =>
  Object.entries(headers ?? {}).map(([name, value]) => createHeaderDraft(name, value));
