type Level = 'log' | 'info' | 'warn' | 'error' | 'debug' | 'resource' | 'runtime';

export type PreviewConsoleEvent = {
  id: number;
  level: Level;
  message: string;
  details?: string;
  ts: number;
};

/** What the script in a proxied page posts. The page can post anything, so every field is checked. */
export type PreviewBridgeMessage = { source?: unknown; version?: unknown; type?: unknown } & Record<string, unknown>;

export const PREVIEW_CONSOLE_EVENT_LIMIT = 200;

const FILTER_OF_LEVEL = {
  error: 'errors',
  runtime: 'errors',
  resource: 'errors',
  warn: 'warnings',
  log: 'logs',
  info: 'logs',
  debug: 'logs',
} as const satisfies Record<Level, string>;

export type PreviewConsoleGroup = (typeof FILTER_OF_LEVEL)[Level];
export const previewConsoleGroup = (event: PreviewConsoleEvent): PreviewConsoleGroup => FILTER_OF_LEVEL[event.level];

const stringify = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
};

let lastEventId = 0;

/** The console line a bridge message stands for, or null for other messages. */
export const previewConsoleEvent = (data: PreviewBridgeMessage): PreviewConsoleEvent | null => {
  lastEventId += 1;
  const base = { id: lastEventId, ts: typeof data.ts === 'number' ? data.ts : Date.now() };
  if (data.type === 'console') {
    const level = (['error', 'warn', 'info', 'debug'] as const).find((name) => name === data.level) ?? 'log';
    const args = Array.isArray(data.args) ? data.args : [];
    return { ...base, level, message: args.map(stringify).filter(Boolean).join(' ') };
  }
  if (data.type === 'runtime-error') {
    const place = [stringify(data.filename), data.line, data.column];
    const known = place.findIndex((part) => part === '' || (typeof part !== 'string' && typeof part !== 'number'));
    const location = place.slice(0, known === -1 ? place.length : known).join(':');
    return {
      ...base,
      level: 'runtime',
      message: stringify(data.message) || 'Runtime error',
      details: [location, stringify(data.stack)].filter(Boolean).join('\n'),
    };
  }
  if (data.type === 'resource-error') {
    const tag = stringify(data.tag) || 'resource';
    const url = stringify(data.url);
    return { ...base, level: 'resource', message: url ? `${tag}: ${url}` : tag, details: stringify(data.outerHTML) };
  }
  return null;
};
