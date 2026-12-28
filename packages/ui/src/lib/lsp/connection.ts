import DOMPurify from 'dompurify';
import { LSPClient, languageServerExtensions } from '@acode.app/lsp-client';
import type { Extension } from '@codemirror/state';
import type { LSPPluginOptions, Transport } from '@acode.app/lsp-client';

import { clearRuntimeUrlAuthToken, refreshRuntimeUrlAuthToken } from '@/lib/runtime-auth';
import { openRuntimeWebSocket, type RuntimeWebSocket } from '@/lib/runtime-socket';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';
import { pathToFileUri } from './fileUri';
import { resolveInitializationOptions, withInitializationOptions, withWorkspaceFolders } from './initializationOptions';
import { createWebSocketTransport, type LspSocketLike } from './transport';

export type LspConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'disposed';

/** The subset of LSPClient a connection needs (fake-able in tests). */
export type LspClientLike = {
  /** Resolves once the initialize exchange finished. */
  connect: (transport: Transport) => Promise<unknown>;
  disconnect: () => void;
  plugin: (fileUri: string, languageId?: string, options?: LSPPluginOptions) => Extension;
};

/** A live transport plus the way to tear its socket down. */
export type LspTransportHandle = {
  transport: Transport;
  close: () => void;
};

export type LspConnectionOptions = {
  directory: string;
  serverId: string;
  /** Unresolved server initialization options; placeholders resolve against `directory`. */
  initializationOptions?: Record<string, unknown>;
  /** Mint a URL token, open the runtime socket, resolve a Transport.
   *  Calls `onClose` when the underlying socket closes. */
  openTransport: (onClose: () => void) => Promise<LspTransportHandle>;
  createClient: () => LspClientLike;
  /** Schedule a retry; returns a cancel function. Defaults to setTimeout. */
  schedule?: (run: () => void, delayMs: number) => () => void;
  idleCloseMs?: number;
  maxRetryDelayMs?: number;
};

const SOCKET_OPEN = 1;
const INITIAL_RETRY_DELAY_MS = 1_000;
const DEFAULT_IDLE_CLOSE_MS = 30_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;

const defaultSchedule = (run: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
};

/**
 * One LSP client per directory + server id, shared by every editor that
 * acquires it.
 */
export class LspConnection {
  private readonly options: LspConnectionOptions;
  private readonly schedule: (run: () => void, delayMs: number) => () => void;
  private readonly idleCloseMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly initializationOptions: Record<string, unknown>;

  private client: LspClientLike | null = null;
  private refsCount = 0;
  private stateValue: LspConnectionState = 'idle';
  private handle: LspTransportHandle | null = null;
  private retryCancel: (() => void) | null = null;
  private idleCancel: (() => void) | null = null;
  private retryDelayMs = INITIAL_RETRY_DELAY_MS;
  private generation = 0;
  private disposed = false;
  /** Whether the current client already ran a connect attempt. */
  private clientConnectStarted = false;

  constructor(options: LspConnectionOptions) {
    this.options = options;
    this.schedule = options.schedule ?? defaultSchedule;
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    // Resolved once: every connect/reconnect of this connection uses the same
    // project-dependent values.
    this.initializationOptions = resolveInitializationOptions(
      options.initializationOptions ?? {},
      { workspaceRoot: options.directory },
    );
  }

  get refs(): number {
    return this.refsCount;
  }

  get state(): LspConnectionState {
    return this.stateValue;
  }

  /** Register an editor for this file and get its LSP plugin extension. */
  acquire(fileUri: string, languageId?: string, options?: LSPPluginOptions): Extension {
    // The idle close disposes the connection; a later acquire starts a new
    // lifecycle instead of keeping the disposed object around forever.
    if (this.stateValue === 'disposed') this.revive();

    this.refsCount += 1;
    this.cancelIdleClose();

    if (this.stateValue === 'idle' || this.stateValue === 'disconnected') {
      if (!this.retryCancel) this.startConnect();
    }

    return this.ensureClient().plugin(fileUri, languageId, options);
  }

  /** Unregister one editor; the last release schedules the idle close. */
  release(): void {
    if (this.refsCount === 0) return;
    this.refsCount -= 1;
    if (this.refsCount > 0 || this.disposed) return;

    this.cancelRetry();
    this.scheduleIdleClose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.cancelRetry();
    this.cancelIdleClose();
    this.refsCount = 0;
    this.stateValue = 'disposed';

    const handle = this.handle;
    this.handle = null;
    try {
      handle?.close();
    } catch {
      // The socket may already be closed.
    }
    try {
      this.client?.disconnect();
    } catch {
      // A client that already lost its transport can throw while disconnecting.
    }
    this.client = null;
  }

  private revive(): void {
    this.disposed = false;
    this.retryDelayMs = INITIAL_RETRY_DELAY_MS;
    this.stateValue = 'idle';
  }

  private ensureClient(): LspClientLike {
    if (!this.client) {
      this.client = this.options.createClient();
      this.clientConnectStarted = false;
    }
    return this.client;
  }

  private startConnect(): void {
    if (this.disposed) return;
    this.cancelRetry();
    const generation = ++this.generation;
    this.stateValue = 'connecting';

    void (async () => {
      try {
        // A previous attempt may have left a dead socket behind.
        const previous = this.handle;
        this.handle = null;
        try {
          previous?.close();
        } catch {
          // Already closed.
        }

        const handle = await this.options.openTransport(() => this.handleTransportClose(generation));
        if (this.disposed || generation !== this.generation) {
          try {
            handle.close();
          } catch {
            // Already closed.
          }
          return;
        }
        this.handle = handle;

        // Both wrappers only touch the initialize request, so their order is
        // irrelevant; every connect/reconnect gets a freshly wrapped transport.
        const transport = withWorkspaceFolders(
          withInitializationOptions(handle.transport, this.initializationOptions),
          this.options.directory,
        );
        const client = this.ensureClient();
        // LSPClient only replaces its `initializing` promise in disconnect(),
        // so a retry on the same client must disconnect first; otherwise it
        // re-awaits the previous (settled) promise. DefaultWorkspace.connected()
        // re-opens the workspace files after the following connect().
        if (this.clientConnectStarted) {
          try {
            client.disconnect();
          } catch {
            // A client that already lost its transport can throw while disconnecting.
          }
        }
        this.clientConnectStarted = true;
        await client.connect(transport);
        // A transport close during initialize clears the handle and schedules
        // the retry; do not mark a dead socket connected.
        if (this.disposed || generation !== this.generation || this.handle !== handle) return;

        this.stateValue = 'connected';
        this.retryDelayMs = INITIAL_RETRY_DELAY_MS;
      } catch {
        if (this.disposed || generation !== this.generation) return;
        this.stateValue = 'disconnected';
        this.scheduleRetry();
      }
    })();
  }

  private handleTransportClose(generation: number): void {
    if (this.disposed || generation !== this.generation) return;

    const handle = this.handle;
    this.handle = null;
    try {
      handle?.close();
    } catch {
      // Already closed.
    }

    if (this.stateValue === 'disconnected') return;
    this.stateValue = 'disconnected';
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.disposed || this.refsCount === 0 || this.retryCancel) return;

    const delayMs = Math.min(this.retryDelayMs, this.maxRetryDelayMs);
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, this.maxRetryDelayMs);
    this.retryCancel = this.schedule(() => {
      this.retryCancel = null;
      this.startConnect();
    }, delayMs);
  }

  private cancelRetry(): void {
    const cancel = this.retryCancel;
    this.retryCancel = null;
    cancel?.();
  }

  private scheduleIdleClose(): void {
    this.cancelIdleClose();
    this.idleCancel = this.schedule(() => {
      this.idleCancel = null;
      this.dispose();
    }, this.idleCloseMs);
  }

  private cancelIdleClose(): void {
    const cancel = this.idleCancel;
    this.idleCancel = null;
    cancel?.();
  }
}

// ── Runtime wiring ─────────────────────────────────────────────────────────

const connections = new Map<string, LspConnection>();

const connectionKey = (directory: string, serverId: string): string => `${directory}\0${serverId}`;

const waitForSocketOpen = (socket: RuntimeWebSocket): Promise<void> => {
  if (socket.readyState === SOCKET_OPEN) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      socket.onopen = null;
      socket.onerror = null;
      socket.onclose = null;
    };
    socket.onopen = () => {
      cleanup();
      resolve();
    };
    socket.onerror = () => {
      cleanup();
      reject(new Error('Could not open the LSP WebSocket'));
    };
    socket.onclose = () => {
      cleanup();
      reject(new Error('The LSP WebSocket closed before it opened'));
    };
  });
};

const openRuntimeTransport = async (
  directory: string,
  serverId: string,
  onClose: () => void,
): Promise<LspTransportHandle> => {
  const urlAuthToken = await refreshRuntimeUrlAuthToken();
  const url = getRuntimeUrlResolver().websocket('/api/lsp/ws', { directory, server: serverId }, urlAuthToken);
  const socket = openRuntimeWebSocket(url);

  try {
    await waitForSocketOpen(socket);
  } catch (error) {
    // The token may be stale or the path refused: mint a fresh one next time.
    clearRuntimeUrlAuthToken(urlAuthToken);
    try {
      socket.close();
    } catch {
      // Already closed.
    }
    throw error;
  }

  socket.onclose = () => onClose();
  socket.onerror = () => undefined;

  return {
    transport: createWebSocketTransport(socket as unknown as LspSocketLike),
    close: () => socket.close(),
  };
};

const createRuntimeLspClient = (directory: string): LspClientLike => {
  const client = new LSPClient({
    rootUri: pathToFileUri(directory),
    extensions: [
      ...languageServerExtensions(),
      // The client library has no code lens support of its own, so the editor
      // requests and renders them itself once the server offers them.
      { clientCapabilities: { textDocument: { codeLens: {} } } },
    ],
    sanitizeHTML: (html) => DOMPurify.sanitize(html) as string,
    timeout: 15_000,
  });

  return {
    // `LSPClient.connect` starts the initialize exchange and returns the
    // client; `initializing` is the promise that settles when it finishes.
    connect: (transport) => {
      client.connect(transport);
      return client.initializing;
    },
    disconnect: () => client.disconnect(),
    plugin: (fileUri, languageId, options) => client.plugin(fileUri, languageId, options),
  };
};

/** The shared connection for a directory + server, created on first use. */
export const getLspConnection = (
  directory: string,
  serverId: string,
  initializationOptions?: Record<string, unknown>,
): LspConnection => {
  const key = connectionKey(directory, serverId);
  const existing = connections.get(key);
  if (existing && existing.state !== 'disposed') return existing;
  if (existing) connections.delete(key);

  const connection = new LspConnection({
    directory,
    serverId,
    initializationOptions,
    openTransport: (onClose) => openRuntimeTransport(directory, serverId, onClose),
    createClient: () => createRuntimeLspClient(directory),
  });
  connections.set(key, connection);
  return connection;
};

/** Drop every live connection (runtime switch or tests). */
export const resetLspConnections = (): void => {
  for (const connection of connections.values()) connection.dispose();
  connections.clear();
};
