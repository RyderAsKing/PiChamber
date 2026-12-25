import React from 'react';

import { useUIStore } from '@/stores/useUIStore';
import type { BrowserRoute } from '@/stores/ui/contextPanel';

import { normalizeBrowserUrl } from './browserScripts';

export type BrowserPaneProps = {
  initialUrl: string;
  directory: string;
  pageId: string;
  /** The page is in an open panel and is its active page. */
  onScreen: boolean;
  routeToggle: React.ReactNode;
  onRouteChange: (route: BrowserRoute) => void;
};

/** The address a page opens at, or '' for an empty page. */
export const startAddress = (url: string): string => {
  const address = normalizeBrowserUrl(url);
  return address === 'about:blank' ? '' : address;
};

/** Keeps what a page shows with its tab, so a reload opens it again. */
export const rememberPage = (directory: string, pageId: string, page: { url: string; title?: string }): void => {
  if (page.url && page.url !== 'about:blank') useUIStore.getState().updateBrowserPage(directory, pageId, page);
};

/**
 * An address set from outside the pane (an Open request, or another caller of
 * openContextBrowser) arrives as a changed page address. The pane keeps its
 * own navigations in the same field, so only a value that differs from what is
 * showing counts as a navigation.
 */
export const useOutsideAddress = (initialUrl: string, showing: () => string, navigate: (url: string) => void): void => {
  React.useEffect(() => {
    const address = startAddress(initialUrl);
    if (address && address !== showing()) navigate(address);
    // Only react to the incoming address, not to local navigation state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialUrl]);
};
