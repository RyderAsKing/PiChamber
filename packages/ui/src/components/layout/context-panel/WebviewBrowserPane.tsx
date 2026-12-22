import React from 'react';

import { invokeDesktopCommand } from '@/lib/desktopNative';
import { desktopAnnotationToFile, isPreviewElementMetadata } from '@/lib/preview/screenshot-capture';
import { useUIStore } from '@/stores/useUIStore';

import { AddressField, BarButton, BlankPage, ExternalButton, InspectButton, LoadingCover, PageBar } from './browserChrome';
import {
  DESKTOP_BROWSER_CANCEL_INSPECT_SCRIPT,
  DESKTOP_BROWSER_INSPECT_SCRIPT,
  DESKTOP_BROWSER_SAME_WEBVIEW_NAVIGATION_SCRIPT,
  normalizeBrowserUrl,
} from './browserScripts';
import { rememberPage, startAddress, useOutsideAddress, type BrowserPaneProps } from './pageAddress';
import { attachElement, useEscapeLeaves } from './pageInspect';

/** Every webview method throws until the page is attached. */
const tell = (webview: WebviewElement | null, action: (webview: WebviewElement) => unknown): void => {
  try {
    if (webview) void Promise.resolve(action(webview)).catch(() => {});
  } catch { /* webview not ready */ }
};

const LOADING_DELAY_MS = 200;
// Hides the loading cover even if the page never says it finished.
const LOADING_LIMIT_MS = 30_000;

/**
 * The web browser on the device route in the desktop app: a native webview
 * in its own storage partition (`persist:pichamber-browser`), so pages never
 * share PiChamber's cookies, storage, or preload bridges. The desktop app
 * loads a page's popups in the same webview.
 */
export const WebviewBrowserPane: React.FC<BrowserPaneProps> = ({ initialUrl, directory, pageId, routeToggle }) => {
  const webviewRef = React.useRef<WebviewElement | null>(null);
  const [currentUrl, setCurrentUrl] = React.useState(() => startAddress(initialUrl));
  const [urlInput, setUrlInput] = React.useState(currentUrl);
  // Mounted once on the first address; later ones go through loadURL.
  const [firstUrl] = React.useState(currentUrl || 'about:blank');
  const [inspecting, setInspecting] = React.useState(false);
  const [isLoading, setIsLoading] = React.useState(true);

  const navigate = (value: string) => tell(webviewRef.current, (webview) => webview.loadURL(normalizeBrowserUrl(value)));
  useOutsideAddress(initialUrl, () => currentUrl, navigate);

  React.useEffect(() => {
    const webview = webviewRef.current;
    if (!webview) return;
    const events = new AbortController();
    const on = (type: string, listener: (event: Event & { url?: unknown; title?: unknown }) => void) => {
      webview.addEventListener(type, listener, { signal: events.signal });
    };
    let timer = setTimeout(() => setIsLoading(false), LOADING_LIMIT_MS);

    const showUrl = (url: unknown) => {
      if (typeof url !== 'string' || !url || url === 'about:blank') return;
      setCurrentUrl(url);
      setUrlInput(url);
      rememberPage(directory, pageId, { url });
    };
    const finished = () => {
      clearTimeout(timer);
      setIsLoading(false);
      tell(webview, () => showUrl(webview.getURL()));
    };
    const keepLinksHere = () => tell(webview, () => webview.executeJavaScript(DESKTOP_BROWSER_SAME_WEBVIEW_NAVIGATION_SCRIPT, true));

    on('did-navigate', (event) => showUrl(event.url));
    on('did-navigate-in-page', (event) => showUrl(event.url));
    on('did-start-loading', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        setIsLoading(true);
        timer = setTimeout(() => setIsLoading(false), LOADING_LIMIT_MS);
      }, LOADING_DELAY_MS);
    });
    on('did-stop-loading', finished);
    on('page-title-updated', (event) => {
      if (typeof event.title === 'string') useUIStore.getState().updateBrowserPage(directory, pageId, { title: event.title });
    });
    on('dom-ready', keepLinksHere);
    // The page may have finished before these were listening.
    tell(webview, () => { if (!webview.isLoading()) finished(); });
    keepLinksHere();

    return () => {
      clearTimeout(timer);
      events.abort();
    };
  }, [directory, pageId]);

  const stopInspecting = () => {
    setInspecting(false);
    tell(webviewRef.current, (webview) => webview.executeJavaScript(DESKTOP_BROWSER_CANCEL_INSPECT_SCRIPT));
  };
  useEscapeLeaves(inspecting, stopInspecting);

  const inspect = async (webview: WebviewElement) => {
    setInspecting(true);
    const target = await webview.executeJavaScript(DESKTOP_BROWSER_INSPECT_SCRIPT, true).finally(() => setInspecting(false));
    if (!isPreviewElementMetadata(target)) return;
    await attachElement(target, currentUrl, { width: webview.clientWidth, height: webview.clientHeight }, async () => {
      const capture = await invokeDesktopCommand<{ base64: string; width: number; height: number }>(
        'desktop_browser_capture_page', { webContentsId: webview.getWebContentsId() },
      );
      const viewport = await webview.executeJavaScript('({ width: window.innerWidth, height: window.innerHeight })', true)
        .catch(() => null) as { width: number; height: number } | null ?? { width: capture.width, height: capture.height };
      return { viewport, screenshot: await desktopAnnotationToFile(capture.base64, capture.width, capture.height, viewport.width, viewport.height, target) };
    });
  };

  return (
    <div className="absolute inset-0 flex flex-col bg-background">
      <PageBar>
        <BarButton icon="arrow-left" label="Back" onClick={() => tell(webviewRef.current, (webview) => webview.goBack())} />
        <BarButton icon="arrow-right" label="Forward" onClick={() => tell(webviewRef.current, (webview) => webview.goForward())} />
        <BarButton icon="refresh" label="Reload" onClick={() => tell(webviewRef.current, (webview) => webview.reload())} />
        <AddressField value={urlInput} onChange={setUrlInput} onSubmit={() => navigate(urlInput)} />
        {routeToggle}
        <InspectButton inspecting={inspecting} disabled={!currentUrl} onClick={() => (inspecting ? stopInspecting() : tell(webviewRef.current, inspect))} />
        <ExternalButton url={currentUrl} />
      </PageBar>
      <div className="relative min-h-0 flex-1 overflow-hidden bg-background">
        <webview
          ref={webviewRef}
          src={firstUrl}
          partition="persist:pichamber-browser"
          allowpopups
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 'none' }}
        />
        {!currentUrl && !isLoading ? <BlankPage /> : null}
        {isLoading ? <LoadingCover /> : null}
      </div>
    </div>
  );
};
