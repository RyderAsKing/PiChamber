/**
 * What belongs to one browser tab lives in its session storage. Browsers copy
 * that storage when a tab is duplicated, and both tabs would then show the same
 * terminals and act as one client.
 */

import { createBrowserUuid } from '@/lib/uuid';
import { getSafeSessionStorage } from '@/stores/utils/safeStorage';

export const TERMINAL_TABS_KEY = 'terminal-store';
export const TAB_CLIENT_ID_KEY = 'pichamber.tab-client-id';

/** Names the page that is open on this storage. Gone while none is, as during a reload. */
const OPEN_PAGE_KEY = 'pichamber.open-page';
const CHANNEL = 'pichamber.open-pages';
/** An open tab answers in a few milliseconds. Only a tab restored after a crash waits this long. */
const ANSWER_WAIT_MS = 300;

type Message = { ask: string } | { open: string };

/** Null where the browser has none, or refuses it together with storage. */
const openChannel = (): BroadcastChannel | null => {
  try {
    return new BroadcastChannel(CHANNEL);
  } catch {
    return null;
  }
};

const isPageOpen = (channel: BroadcastChannel, page: string): Promise<boolean> => new Promise((resolve) => {
  const finish = (isOpen: boolean) => {
    clearTimeout(timer);
    channel.removeEventListener('message', listen);
    resolve(isOpen);
  };
  const listen = ({ data }: MessageEvent<Message>) => {
    if ('open' in data && data.open === page) finish(true);
  };
  const timer = setTimeout(() => finish(false), ANSWER_WAIT_MS);
  channel.addEventListener('message', listen);
  channel.postMessage({ ask: page } satisfies Message);
});

/**
 * Call before anything reads the keys above. A page that finds another one
 * named here was duplicated from it, or its own tab crashed before it could
 * sign off. The other page answers if it is still open, and keeps its
 * terminals; this one then starts without any. A crashed tab gets its back.
 */
export const claimTabStorage = async (): Promise<void> => {
  const channel = openChannel();
  if (!channel) return;
  const storage = getSafeSessionStorage();
  const named = storage.getItem(OPEN_PAGE_KEY);
  if (named && await isPageOpen(channel, named)) {
    storage.removeItem(TERMINAL_TABS_KEY);
    storage.removeItem(TAB_CLIENT_ID_KEY);
  }

  const page = createBrowserUuid();
  const signOn = () => storage.setItem(OPEN_PAGE_KEY, page);
  signOn();
  channel.addEventListener('message', ({ data }: MessageEvent<Message>) => {
    if ('ask' in data && data.ask === page) channel.postMessage({ open: page } satisfies Message);
  });
  window.addEventListener('pagehide', () => storage.removeItem(OPEN_PAGE_KEY));
  // Back from the browser's page cache.
  window.addEventListener('pageshow', signOn);
};
