import type { PiSessionStore } from '@/apps/pi-session-store';
import type { SessionStoreModules } from '@/sync/pi-session/modules';

/** The store's parts, for component tests that put it in a state without a server. Store tests use `FakePi`. */
export const insideStore = (store: PiSessionStore): SessionStoreModules => (
  (store as unknown as { modules: SessionStoreModules }).modules
);

/** Puts the store on `directory` as if its event stream had connected there. */
export const connectStore = (store: PiSessionStore, directory: string | null): void => {
  const { core, connection } = insideStore(store);
  connection.stream = { dispose: () => undefined } as typeof connection.stream;
  core.patch({ directory, connection: 'ready', selectedSessionId: null });
};
