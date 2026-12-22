import React from 'react';

import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { isPreviewElementMetadata, renderPreviewScreenshot } from '@/lib/preview/screenshot-capture';
import { fetchFramePolicy } from '@/lib/serverBrowser/api';
import { openExternalUrl } from '@/lib/url';

import { AddressField, BarButton, BlankPage, ExternalButton, InspectButton, LoadingCover, PageBar } from './browserChrome';
import { DESKTOP_BROWSER_CANCEL_INSPECT_SCRIPT, DESKTOP_BROWSER_INSPECT_SCRIPT, pageHost, runIframeScript } from './browserScripts';
import { rememberPage, startAddress, useOutsideAddress, type BrowserPaneProps } from './pageAddress';
import { attachElement, useEscapeLeaves } from './pageInspect';

type History = { entries: string[]; index: number };

/** The web browser on the device route: an iframe loading pages directly. */
export const IframeBrowserPane: React.FC<BrowserPaneProps> = ({ initialUrl, directory, pageId, routeToggle, onRouteChange }) => {
  const iframeRef = React.useRef<HTMLIFrameElement | null>(null);
  const [history, setHistory] = React.useState<History>(() => {
    const url = startAddress(initialUrl);
    return url ? { entries: [url], index: 0 } : { entries: [], index: -1 };
  });
  const currentUrl = history.entries[history.index] ?? '';
  const [urlInput, setUrlInput] = React.useState(currentUrl);
  const [loads, reload] = React.useReducer((count: number) => count + 1, 0);
  const [isLoading, setIsLoading] = React.useState(Boolean(currentUrl));
  const [inspecting, setInspecting] = React.useState(false);
  const [refused, setRefused] = React.useState<string | null>(null);

  const show = (next: History) => {
    const url = next.entries[next.index] ?? '';
    setHistory(next);
    setUrlInput(url);
    setIsLoading(Boolean(url));
    // The iframe cannot read another site's title; the strip shows the host.
    rememberPage(directory, pageId, { url });
  };

  const navigate = (value: string) => {
    const url = startAddress(value);
    if (!url) return show({ entries: [], index: -1 });
    // The frame does not load again for an address it already has.
    if (url === currentUrl) {
      show(history);
      return reload();
    }
    show({ entries: [...history.entries.slice(0, history.index + 1), url], index: history.index + 1 });
  };
  useOutsideAddress(initialUrl, () => currentUrl, navigate);

  // An iframe cannot tell why a page stayed blank, so the server asks the
  // site whether it refuses to be framed here. Only a definite refusal
  // replaces the page; anything else leaves the iframe alone.
  React.useEffect(() => {
    if (!currentUrl) return;
    const controller = new AbortController();
    void fetchFramePolicy(currentUrl, window.location.origin, controller.signal)
      .then((policy) => { if (policy.framing === 'refused') setRefused(currentUrl); })
      .catch(() => {});
    return () => controller.abort();
  }, [currentUrl]);
  const isRefused = currentUrl !== '' && refused === currentUrl;

  const stopInspecting = () => {
    setInspecting(false);
    if (iframeRef.current) void runIframeScript(iframeRef.current, DESKTOP_BROWSER_CANCEL_INSPECT_SCRIPT).catch(() => {});
  };
  useEscapeLeaves(inspecting, stopInspecting);

  // Inspect reaches into the frame, so it works only for pages that share
  // this app's origin; others say so.
  const inspect = async () => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    setInspecting(true);
    try {
      const target = await runIframeScript<unknown>(iframe, DESKTOP_BROWSER_INSPECT_SCRIPT);
      if (!isPreviewElementMetadata(target)) return;
      const viewport = { width: iframe.clientWidth, height: iframe.clientHeight };
      await attachElement(target, currentUrl, viewport, async () => ({ viewport, screenshot: await renderPreviewScreenshot(iframe, target) }));
    } catch {
      toast.error('This page cannot be inspected on this device. Switch to Server to inspect it.');
    } finally {
      setInspecting(false);
    }
  };

  return (
    <div className="absolute inset-0 flex flex-col bg-background">
      <PageBar>
        <BarButton icon="arrow-left" label="Back" disabled={history.index <= 0} onClick={() => show({ ...history, index: history.index - 1 })} />
        <BarButton icon="arrow-right" label="Forward" disabled={history.index >= history.entries.length - 1} onClick={() => show({ ...history, index: history.index + 1 })} />
        <BarButton
          icon="refresh"
          label="Reload"
          disabled={!currentUrl}
          onClick={() => {
            setIsLoading(true);
            try {
              iframeRef.current?.contentWindow?.location.reload();
            } catch {
              reload();
            }
          }}
        />
        <AddressField value={urlInput} onChange={setUrlInput} onSubmit={() => navigate(urlInput)} />
        {routeToggle}
        <InspectButton inspecting={inspecting} disabled={!currentUrl} onClick={() => (inspecting ? stopInspecting() : void inspect())} />
        <ExternalButton url={currentUrl} />
      </PageBar>
      <div className="relative min-h-0 flex-1 overflow-hidden bg-background">
        {currentUrl ? (
          <iframe
            key={loads}
            ref={iframeRef}
            src={currentUrl}
            title="Web browser"
            className="absolute inset-0 h-full w-full border-0 bg-background"
            allow="clipboard-read; clipboard-write; fullscreen"
            allowFullScreen
            onLoad={() => setIsLoading(false)}
          />
        ) : (
          <BlankPage hint="Pages load on this device, so localhost addresses reach this device. Many sites refuse to load inside other pages here; Server opens them." />
        )}
        {isLoading && !isRefused ? <LoadingCover /> : null}
        {isRefused ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-background p-6 text-center">
            <span className="max-w-sm typography-ui-header text-foreground [text-wrap:balance]">{`${pageHost(currentUrl)} can't be shown here`}</span>
            <span className="max-w-sm typography-micro text-muted-foreground [text-wrap:pretty]">
              {"This site doesn't allow being shown inside other pages. Use Server to open it in PiChamber, or open it in your system browser."}
            </span>
            <div className="flex flex-wrap justify-center gap-2">
              <Button type="button" size="sm" onClick={() => onRouteChange('server')}>Use server</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => void openExternalUrl(currentUrl)}>Open in system browser</Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
};
