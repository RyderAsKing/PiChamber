import type { Transport } from '@codemirror/lsp-client';

import { pathToFileUri } from './fileUri';

export type InitializationOptionsContext = { workspaceRoot: string };

const WORKSPACE_ROOT_PLACEHOLDER = '${workspaceRoot}';

const resolveValue = (value: unknown, workspaceRoot: string): unknown => {
  if (typeof value === 'string') {
    return value.split(WORKSPACE_ROOT_PLACEHOLDER).join(workspaceRoot);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => resolveValue(entry, workspaceRoot));
  }
  if (value !== null && typeof value === 'object') {
    // Object.fromEntries defines own data properties, so even an unexpected
    // key cannot mutate the resolved object's prototype.
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, resolveValue(entry, workspaceRoot)]),
    );
  }
  return value;
};

/**
 * Deep-copy a server's initialization options, replacing `${workspaceRoot}`
 * in every string with the absolute workspace root. Unknown `${...}`
 * placeholders and non-string values are kept as they are.
 */
export const resolveInitializationOptions = (
  value: unknown,
  context: InitializationOptionsContext,
): Record<string, unknown> => {
  const workspaceRoot = typeof context?.workspaceRoot === 'string' ? context.workspaceRoot : '';
  return resolveValue(value, workspaceRoot) as Record<string, unknown>;
};

const hasEntries = (options: Record<string, unknown>): boolean =>
  options !== null && typeof options === 'object' && Object.keys(options).length > 0;

const isInitializeRequest = (message: unknown): message is { params?: unknown } & Record<string, unknown> =>
  message !== null
  && typeof message === 'object'
  && !Array.isArray(message)
  && (message as { method?: unknown }).method === 'initialize';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (value: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

/** Last non-empty segment of a POSIX or Windows path. */
const workspaceFolderName = (workspaceRoot: string): string => {
  const segments = workspaceRoot.split(/[\\/]+/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? '';
};

/**
 * Wrap a transport so outgoing `initialize` requests announce the workspace
 * root as a workspace folder and enable the corresponding capability. An
 * existing `workspaceFolders` value is preserved, as are other capabilities.
 * Every other message (and unparseable text) is forwarded unchanged.
 */
export const withWorkspaceFolders = (
  transport: Transport,
  workspaceRoot: string,
): Transport => ({
  send: (message) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      transport.send(message);
      return;
    }

    if (!isInitializeRequest(parsed)) {
      transport.send(message);
      return;
    }

    const params = isRecord(parsed.params) ? parsed.params : {};
    const capabilities = isRecord(params.capabilities) ? params.capabilities : {};
    const workspace = isRecord(capabilities.workspace) ? capabilities.workspace : {};

    transport.send(JSON.stringify({
      ...parsed,
      params: {
        ...params,
        workspaceFolders: hasOwn(params, 'workspaceFolders')
          ? params.workspaceFolders
          : [{ uri: pathToFileUri(workspaceRoot), name: workspaceFolderName(workspaceRoot) }],
        capabilities: {
          ...capabilities,
          workspace: { ...workspace, workspaceFolders: true },
        },
      },
    }));
  },
  subscribe: (handler) => transport.subscribe(handler),
  unsubscribe: (handler) => transport.unsubscribe(handler),
});

/**
 * Wrap a transport so outgoing `initialize` requests carry the resolved
 * initialization options. Every other message (and unparseable text) is
 * forwarded unchanged.
 */
export const withInitializationOptions = (
  transport: Transport,
  options: Record<string, unknown>,
): Transport => ({
  send: (message) => {
    if (!hasEntries(options)) {
      transport.send(message);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      transport.send(message);
      return;
    }

    if (!isInitializeRequest(parsed)) {
      transport.send(message);
      return;
    }

    const params = parsed.params !== null && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
      ? parsed.params as Record<string, unknown>
      : {};
    transport.send(JSON.stringify({
      ...parsed,
      params: { ...params, initializationOptions: options },
    }));
  },
  subscribe: (handler) => transport.subscribe(handler),
  unsubscribe: (handler) => transport.unsubscribe(handler),
});
