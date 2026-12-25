import { TAB_CLIENT_ID_KEY } from '@/lib/tabStorage';
import { createBrowserUuid } from '@/lib/uuid';
import { getSafeSessionStorage } from '@/stores/utils/safeStorage';

let clientId: string | null = null;

/**
 * Identifies this tab to the daemon for `ctx.ui.custom()` sizing: it goes
 * with prompts (a surface the prompt opens is drawn at this tab's size) and
 * with surface input, Close, and viewport reports (the last client that
 * acted sets the size). A reload keeps it, so a tab that comes back at another
 * width still sets the size of the surface it opened.
 */
export const getTabClientId = (): string => {
  if (clientId) return clientId;
  const storage = getSafeSessionStorage();
  clientId = storage.getItem(TAB_CLIENT_ID_KEY) || createBrowserUuid();
  storage.setItem(TAB_CLIENT_ID_KEY, clientId);
  return clientId;
};
