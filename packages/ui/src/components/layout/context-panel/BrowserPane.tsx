import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { SortableTabsStrip } from '@/components/ui/sortable-tabs-strip';
import { isDesktopShell } from '@/lib/desktopBridge';
import { closeServerBrowserTab } from '@/lib/serverBrowser/api';
import { cn } from '@/lib/utils';
import { browserPageLabel, type BrowserPage, type BrowserPages } from '@/stores/ui/browserPages';
import type { BrowserRoute } from '@/stores/ui/contextPanel';
import { useUIStore } from '@/stores/useUIStore';

import { resolveBrowserRoute } from './browserRoute';
import { IframeBrowserPane } from './IframeBrowserPane';
import { ServerBrowserPane } from './ServerBrowserPane';
import { WebviewBrowserPane } from './WebviewBrowserPane';

const BrowserRouteToggle: React.FC<{ route: BrowserRoute; onRouteChange: (route: BrowserRoute) => void }> = ({ route, onRouteChange }) => {
  const isServer = route === 'server';
  const title = isServer
    ? 'Pages run in a browser on the PiChamber server, so localhost means the server. Switch to load them on this device.'
    : 'Pages load on this device, so localhost means this device. Switch to run them on the PiChamber server.';
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="shrink-0 typography-micro"
      onClick={() => onRouteChange(isServer ? 'device' : 'server')}
      title={title}
      aria-label={isServer ? 'Running on the server. Switch to this device' : 'Loading on this device. Switch to server'}
    >
      {isServer ? 'Server' : 'This device'}
    </Button>
  );
};

const PAGE_LABEL_MAX_CHARS = 28;

const truncateLabel = (label: string): string => (
  label.length > PAGE_LABEL_MAX_CHARS ? `${label.slice(0, PAGE_LABEL_MAX_CHARS - 1)}…` : label
);

/** One page of the browser, on its route. */
const BrowserPageView: React.FC<{ page: BrowserPage; directory: string; route: BrowserRoute; onScreen: boolean }> = ({ page, directory, route, onScreen }) => {
  const updateBrowserPage = useUIStore((state) => state.updateBrowserPage);
  const setBrowserRoutePreference = useUIStore((state) => state.setBrowserRoutePreference);
  const onRouteChange = React.useCallback((next: BrowserRoute) => {
    updateBrowserPage(directory, page.id, { route: next });
    // The desktop app remembers the route for new pages; elsewhere new pages
    // always start on Server (see resolveBrowserRoute).
    if (isDesktopShell()) setBrowserRoutePreference(next);
  }, [directory, page.id, setBrowserRoutePreference, updateBrowserPage]);
  const routeToggle = <BrowserRouteToggle route={route} onRouteChange={onRouteChange} />;
  const props = { initialUrl: page.url ?? '', directory, pageId: page.id, onScreen, routeToggle, onRouteChange };
  // The server route streams a browser running on the server, on every
  // runtime. The device route loads pages here: a native webview on desktop
  // (storage separate from PiChamber's), an iframe elsewhere.
  if (route === 'server') return <ServerBrowserPane key={route} {...props} popupId={page.popupId ?? null} />;
  const BrowserPane = isDesktopShell() ? WebviewBrowserPane : IframeBrowserPane;
  return <BrowserPane key={route} {...props} />;
};

type ContextPanelBrowserPaneProps = {
  directory: string;
  browser: BrowserPages | null;
  /** The panel is open on this Browser tab. A closed panel keeps its pages
   *  mounted at full size (only clipped), so size alone cannot tell. */
  onScreen: boolean;
};

/**
 * The PiChamber browser: a strip of pages under the Browser header, and the
 * pages themselves. Every page stays mounted so switching keeps its state;
 * server pages stream only while on screen (see ServerBrowserPane).
 */
export const ContextPanelBrowserPane: React.FC<ContextPanelBrowserPaneProps> = ({ directory, browser, onScreen }) => {
  const preference = useUIStore((state) => state.browserRoutePreference);
  const openContextBrowser = useUIStore((state) => state.openContextBrowser);
  const activateBrowserPage = useUIStore((state) => state.activateBrowserPage);
  const closeBrowserPage = useUIStore((state) => state.closeBrowserPage);
  const updateBrowserPage = useUIStore((state) => state.updateBrowserPage);
  const pages = React.useMemo(() => browser?.pages ?? [], [browser]);
  const activePageId = browser?.activePageId ?? null;

  // A page without a route takes the default once and keeps it, so picking
  // a route on another page later never moves it.
  React.useEffect(() => {
    for (const page of pages) {
      if (!page.route) updateBrowserPage(directory, page.id, { defaultRoute: resolveBrowserRoute(null, preference) });
    }
  }, [directory, pages, preference, updateBrowserPage]);

  const items = React.useMemo(() => pages.map((page) => {
    const label = browserPageLabel(page);
    return {
      id: page.id,
      label: truncateLabel(label),
      title: page.url && page.url !== label ? `${label}\n${page.url}` : label,
      closeLabel: `Close ${label}`,
    };
  }), [pages]);

  const openNewPage = () => {
    openContextBrowser(directory, '', { target: 'new', route: resolveBrowserRoute(null, preference) });
  };

  const closePage = (pageId: string) => {
    // The page may be running on the server; close it there too instead of
    // leaving it until it idles out.
    closeServerBrowserTab(directory, pageId);
    closeBrowserPage(directory, pageId);
  };

  return (
    <div className="absolute inset-0 flex flex-col bg-background">
      <div className="flex h-9 shrink-0 items-stretch border-b border-border bg-[var(--surface-background)]">
        <SortableTabsStrip
          items={items}
          activeId={activePageId}
          onSelect={(pageId) => activateBrowserPage(directory, pageId)}
          onClose={closePage}
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mx-1 my-auto h-7 w-7 shrink-0 p-0"
          onClick={openNewPage}
          title="New browser tab"
          aria-label="New browser tab"
        >
          <Icon name="add" className="h-3.5 w-3.5" />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        {pages.map((page) => {
          const route = resolveBrowserRoute(page.route, preference);
          const active = page.id === activePageId;
          // A desktop webview reloads when hidden with display: none, so
          // inactive webviews are only made invisible.
          const keepsLayout = route === 'device' && isDesktopShell();
          return (
            <div
              key={page.id}
              className={cn('absolute inset-0', !active && (keepsLayout ? 'invisible pointer-events-none' : 'hidden'))}
              aria-hidden={active ? undefined : true}
            >
              <BrowserPageView page={page} directory={directory} route={route} onScreen={onScreen && active} />
            </div>
          );
        })}
      </div>
    </div>
  );
};
