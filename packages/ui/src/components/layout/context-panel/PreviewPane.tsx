import React from 'react';

import { Button } from '@/components/ui/button';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { isPreviewElementMetadata, renderPreviewScreenshot, type PreviewElementMetadata } from '@/lib/preview/screenshot-capture';
import { openExternalUrl } from '@/lib/url';

import { BarButton, ExternalButton, HoverOutline, InspectButton, PageBar } from './browserChrome';
import { attachElement, useEscapeLeaves } from './pageInspect';
import { PreviewConsole } from './PreviewConsole';
import {
  PREVIEW_CONSOLE_EVENT_LIMIT,
  previewConsoleEvent,
  previewConsoleGroup,
  type PreviewBridgeMessage,
  type PreviewConsoleEvent,
} from './previewShared';
import { proxiedDevServer, usePreviewProxy } from './usePreviewProxy';

const parseHttpUrl = (value: string): URL | null => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
};

/** What the pane says while there is no page to show. */
const Message: React.FC<{ title: string; detail?: string; onRetry?: () => void }> = ({ title, detail, onRetry }) => (
  <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground">
    <div>{title}</div>
    {detail ? <div className="text-xs opacity-70">{detail}</div> : null}
    {onRetry ? <Button type="button" size="sm" variant="outline" onClick={onRetry}>Retry</Button> : null}
  </div>
);

/** A dev server's page through the PiChamber server's preview proxy, or another site's page as it is. */
export const PreviewPane: React.FC<{ rawUrl: string; onNavigate: (url: string) => void }> = ({ rawUrl, onNavigate }) => {
  const colorScheme = useThemeSystem().currentTheme.metadata.variant;
  const url = parseHttpUrl(rawUrl);
  const devServer = proxiedDevServer(url);
  const { state: proxy, reload: reloadProxy } = usePreviewProxy(devServer);
  const [directLoads, reloadDirect] = React.useReducer((count: number) => count + 1, 0);
  const reload = devServer ? reloadProxy : reloadDirect;
  const src = devServer ? (proxy.status === 'ready' ? proxy.src : '') : url?.href ?? '';

  const iframeRef = React.useRef<HTMLIFrameElement | null>(null);
  // How many documents in the frame have said their script is ready; each needs to be told the modes again.
  const [bridges, setBridges] = React.useState(0);
  const [events, setEvents] = React.useState<PreviewConsoleEvent[]>([]);
  const [consoleOpen, setConsoleOpen] = React.useState(false);
  const [inspecting, setInspecting] = React.useState(false);
  const [hover, setHover] = React.useState<PreviewElementMetadata | null>(null);

  // A layout effect, so nothing the new page posts is cleared with the old page's.
  React.useLayoutEffect(() => {
    setBridges(0);
    setEvents([]);
    setInspecting(false);
    setHover(null);
  }, [src]);

  React.useEffect(() => {
    const frame = iframeRef.current?.contentWindow;
    if (!bridges || !frame) return;
    const origin = new URL(src, window.location.href).origin;
    const tell = (message: Record<string, unknown>) => frame.postMessage({ source: 'pichamber-preview-parent', version: 1, ...message }, origin);
    tell({ type: 'set-inspect-mode', enabled: inspecting });
    tell({ type: 'set-color-scheme', scheme: colorScheme });
  }, [bridges, colorScheme, inspecting, src]);

  useEscapeLeaves(inspecting, () => setInspecting(false));

  const onMessage = (data: PreviewBridgeMessage) => {
    const event = previewConsoleEvent(data);
    if (event) return setEvents((current) => [...current, event].slice(-PREVIEW_CONSOLE_EVENT_LIMIT));
    const target = isPreviewElementMetadata(data.target) ? data.target : null;
    if (data.type === 'ready') setBridges((count) => count + 1);
    else if (data.type === 'hover') setHover(target);
    else if (data.type === 'select' && target) {
      setInspecting(false);
      const iframe = iframeRef.current;
      if (!iframe) return;
      const viewport = { width: iframe.clientWidth, height: iframe.clientHeight };
      void attachElement(target, rawUrl, viewport, async () => ({ viewport, screenshot: await renderPreviewScreenshot(iframe, target) }));
    } else if (data.type === 'navigate-preview' && typeof data.url === 'string' && data.url) {
      if (data.navigation === 'external') void openExternalUrl(data.url);
      else onNavigate(data.url);
    }
  };
  const onMessageRef = React.useRef(onMessage);
  onMessageRef.current = onMessage;

  React.useEffect(() => {
    if (!devServer) return;
    const listener = (event: MessageEvent<PreviewBridgeMessage | null>) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.data?.source === 'pichamber-preview-bridge' && event.data.version === 1) onMessageRef.current(event.data);
    };
    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  }, [devServer]);

  /** A page that sent itself to an address outside the proxy is brought back into it. */
  const onFrameLoad = () => {
    if (!devServer || proxy.status !== 'ready') return;
    try {
      const location = iframeRef.current?.contentWindow?.location;
      if (!location || location.origin !== new URL(proxy.src, window.location.href).origin) return;
      if (location.pathname.startsWith(proxy.basePath)) return;
      location.replace(`${proxy.basePath}${location.pathname}${location.search}${location.hash}`);
    } catch {
      // The proxy can be on another origin, whose frames cannot be read.
    }
  };

  const errors = events.filter((event) => previewConsoleGroup(event) === 'errors').length;

  return (
    <div className="absolute inset-0 flex flex-col">
      <PageBar>
        <div className="min-w-0 flex-1 truncate typography-micro text-muted-foreground" title={rawUrl}>
          {rawUrl || 'No preview URL'}
        </div>
        <BarButton icon="refresh" label="Reload preview" disabled={!url} onClick={reload} />
        <ExternalButton url={url?.href ?? ''} />
        {devServer ? (
          <>
            <InspectButton inspecting={inspecting} disabled={!bridges} onClick={() => setInspecting((value) => !value)} />
            <BarButton
              icon="terminal-box"
              label={bridges || consoleOpen ? 'Preview console' : 'Waiting for preview console'}
              pressed={consoleOpen}
              disabled={!bridges && events.length === 0 && !consoleOpen}
              onClick={() => setConsoleOpen((value) => !value)}
            >
              {errors > 0 ? <span className="typography-micro text-status-error">{errors}</span> : null}
            </BarButton>
          </>
        ) : null}
      </PageBar>
      <div className="relative min-h-0 flex-1 bg-background">
        {src ? (
          <>
            <iframe
              key={devServer ? src : directLoads}
              ref={iframeRef}
              src={src}
              title="Preview"
              className="h-full w-full border-0"
              style={{ colorScheme }}
              onLoad={onFrameLoad}
              sandbox={devServer
                ? 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads'
                : 'allow-scripts allow-forms'}
            />
            {inspecting && hover ? <HoverOutline target={hover} /> : null}
          </>
        ) : !devServer ? (
          <Message title="Preview needs a valid http(s) URL." />
        ) : proxy.status === 'error' ? (
          <Message title="Could not start preview proxy." detail={proxy.message} onRetry={reload} />
        ) : proxy.status === 'unreachable' ? (
          <Message title="Dev server is not responding." detail="Make sure your dev server is still running, then retry." onRetry={reload} />
        ) : proxy.status === 'starting' ? (
          <Message title="Starting dev server..." detail="Waiting for the server to accept connections." />
        ) : (
          <Message title="Connecting preview proxy..." />
        )}
        {consoleOpen ? <PreviewConsole pageUrl={rawUrl} events={events} onClear={() => setEvents([])} /> : null}
      </div>
    </div>
  );
};
