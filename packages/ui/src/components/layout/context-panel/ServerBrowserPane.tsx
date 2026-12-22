import React from 'react';

import { toast } from '@/components/ui';
import { copyTextToClipboard } from '@/lib/clipboard';
import { errorMessage } from '@/lib/errorMessage';
import { desktopAnnotationToFile, isPreviewElementMetadata, type PreviewElementMetadata } from '@/lib/preview/screenshot-capture';
import { fetchServerBrowserStatus, forgetServerBrowserSocketToken, openServerBrowserSocket } from '@/lib/serverBrowser/api';
import { ServerBrowserConnection, type ServerBrowserConnectionPhase } from '@/lib/serverBrowser/connection';
import {
  fitDeviceViewport,
  serverBrowserTabKey,
  type ServerBrowserDialog,
  type ServerBrowserMessage,
  type ServerBrowserPageState,
  type ServerBrowserScreenshot,
  type ServerBrowserStatus,
} from '@/lib/serverBrowser/protocol';
import { useUIStore } from '@/stores/useUIStore';

import { AddressField, BarButton, ExternalButton, HoverOutline, InspectButton, PageBar } from './browserChrome';
import { pageHost } from './browserScripts';
import { rememberPage, startAddress, useOutsideAddress, type BrowserPaneProps } from './pageAddress';
import { attachElement, useEscapeLeaves } from './pageInspect';
import { ServerBrowserDownloads } from './ServerBrowserDownloads';
import { ConnectionOverlay, CrashedPage, FileChooserBar, PageDialog } from './ServerBrowserOverlays';
import { useServerBrowserDownloads } from './useServerBrowserDownloads';
import { useServerBrowserFrames } from './useServerBrowserFrames';
import { useServerBrowserInput } from './useServerBrowserInput';

/** `popupId`: a popup the server is holding for this page; the first connection claims it. */
type Props = BrowserPaneProps & { popupId: string | null };

const BLANK_STATE: ServerBrowserPageState = { url: 'about:blank', title: '', loading: false, canGoBack: false, canGoForward: false, crashed: false };
const HIDE_DISCONNECT_DELAY_MS = 1500;

const showNotice = (notice: Extract<ServerBrowserMessage, { type: 'notice' }>): void => {
  if (notice.kind === 'blocked-server-network') {
    toast.warning(`Blocked a page from opening ${pageHost(notice.url)}`, {
      description: 'Sites on the internet cannot send the server browser to addresses on the server or its network. Type the address to open it yourself.',
    });
  } else if (notice.kind === 'unsupported-address') {
    toast.warning('The server browser opens http and https addresses only');
  } else if (notice.kind === 'upload-failed') {
    toast.error('Upload failed', { description: notice.message });
  } else {
    toast.error(`Could not load ${pageHost(notice.url)}`, { description: notice.message });
  }
};

/**
 * The PiChamber browser on the server route: a Chrome page running on the
 * PiChamber server, streamed to this device and driven from it. `localhost`
 * means the server. Pages never run in PiChamber's own origin.
 */
export const ServerBrowserPane: React.FC<Props> = ({ initialUrl, directory, pageId, popupId, onScreen, routeToggle, onRouteChange }) => {
  // Each page has its own server page; devices showing the same page share it.
  const tabKey = serverBrowserTabKey(directory, pageId);
  const [startUrl] = React.useState(() => startAddress(initialUrl));

  const [page, setPage] = React.useState<ServerBrowserPageState>(BLANK_STATE);
  const [phase, setPhase] = React.useState<ServerBrowserConnectionPhase>('idle');
  const [status, setStatus] = React.useState<ServerBrowserStatus | null>(null);
  const [failure, setFailure] = React.useState('');
  const [urlInput, setUrlInput] = React.useState(startUrl);
  const [cursor, setCursor] = React.useState('default');
  const [dialog, setDialog] = React.useState<(ServerBrowserDialog & { key: number }) | null>(null);
  const [fileChooser, setFileChooser] = React.useState<{ id: number; multiple: boolean } | null>(null);
  const [inspecting, setInspecting] = React.useState(false);
  const [hover, setHover] = React.useState<PreviewElementMetadata | null>(null);
  const [area, setArea] = React.useState({ width: 0, height: 0 });
  const [documentVisible, setDocumentVisible] = React.useState(() => document.visibilityState === 'visible');
  const downloads = useServerBrowserDownloads();

  const dialogCountRef = React.useRef(0);
  const areaRef = React.useRef<HTMLDivElement | null>(null);
  const connectionRef = React.useRef<ServerBrowserConnection | null>(null);
  const lastUrlRef = React.useRef(startUrl);
  const popupRef = React.useRef(popupId);
  popupRef.current = popupId;
  const pendingNavigateRef = React.useRef<string | null>(null);
  const editingAddressRef = React.useRef(false);
  const inspectRef = React.useRef<{ seq: number; inFlight: boolean; queued: { x: number; y: number } | null }>({ seq: 0, inFlight: false, queued: null });
  const areaSizeRef = React.useRef(area);
  areaSizeRef.current = area;

  const send = React.useCallback((message: Record<string, unknown>) => connectionRef.current?.send(message) ?? false, []);
  const { canvasRef, headerRef, frameSize, onFrame, reset: resetFrames } = useServerBrowserFrames(() => connectionRef.current?.ack());

  const navigate = (value: string) => {
    const url = startAddress(value);
    if (!url) {
      toast.warning('Enter an http or https address');
      return;
    }
    lastUrlRef.current = url;
    setUrlInput(url);
    if (!send({ type: 'navigate', url })) pendingNavigateRef.current = url;
  };
  useOutsideAddress(initialUrl, () => lastUrlRef.current, navigate);

  const sendViewport = React.useCallback(() => {
    const { width, height } = areaSizeRef.current;
    if (width <= 0 || height <= 0) return;
    send({ type: 'viewport', width: Math.round(width), height: Math.round(height), dpr: window.devicePixelRatio || 1 });
  }, [send]);

  const attachPicked = (target: PreviewElementMetadata, screenshot: ServerBrowserScreenshot | null) => {
    const { width = 0, height = 0 } = headerRef.current ?? {};
    void attachElement(target, lastUrlRef.current, { width, height }, async () => screenshot && {
      viewport: { width: screenshot.cssWidth, height: screenshot.cssHeight },
      devicePixelRatio: screenshot.cssWidth > 0 ? screenshot.width / screenshot.cssWidth : 1,
      screenshot: await desktopAnnotationToFile(screenshot.base64, screenshot.width, screenshot.height, screenshot.cssWidth, screenshot.cssHeight, target),
    });
  };

  const requestInspect = (x: number, y: number) => {
    const inspect = inspectRef.current;
    if (inspect.inFlight) {
      inspect.queued = { x, y };
      return;
    }
    inspect.seq += 1;
    inspect.inFlight = send({ type: 'inspect', x, y, requestId: inspect.seq });
  };

  const handleMessage = (message: ServerBrowserMessage) => {
    switch (message.type) {
      case 'state': {
        const { url, title, loading, canGoBack, canGoForward, crashed } = message;
        const shown = url === 'about:blank' ? '' : url;
        setPage({ url, title, loading, canGoBack, canGoForward, crashed });
        if (shown) lastUrlRef.current = shown;
        rememberPage(directory, pageId, { url, title });
        if (!editingAddressRef.current) setUrlInput(shown);
        return;
      }
      case 'cursor':
        return setCursor(message.cursor || 'default');
      case 'dialog':
        dialogCountRef.current += 1;
        return setDialog({ ...message, key: dialogCountRef.current });
      case 'dialog-closed':
        return setDialog(null);
      case 'file-chooser':
        return setFileChooser({ id: message.id, multiple: message.multiple });
      case 'file-chooser-closed':
        return setFileChooser((current) => (current?.id === message.id ? null : current));
      case 'clipboard':
        return void copyTextToClipboard(message.text);
      case 'notice':
        return showNotice(message);
      case 'popup':
        if (!useUIStore.getState().openBrowserPopup(directory, pageId, message.id)) {
          toast.warning('A page opened a popup, but too many tabs are open', { description: 'Close a tab, then try again.' });
        }
        return;
      case 'download':
        return downloads.onDownload(message);
      case 'download-removed':
        return downloads.onRemoved(message.id);
      case 'inspect-hover': {
        const inspect = inspectRef.current;
        if (message.requestId !== inspect.seq) return;
        inspect.inFlight = false;
        setHover(isPreviewElementMetadata(message.target) ? message.target : null);
        const queued = inspect.queued;
        inspect.queued = null;
        if (queued) requestInspect(queued.x, queued.y);
        return;
      }
      case 'inspect-pick':
        setHover(null);
        if (isPreviewElementMetadata(message.target)) attachPicked(message.target, message.screenshot);
        return;
      case 'unavailable':
        if (message.status) setStatus(message.status);
        return setFailure(message.message || '');
      default:
    }
  };
  const handleMessageRef = React.useRef(handleMessage);
  handleMessageRef.current = handleMessage;

  const input = useServerBrowserInput({
    send,
    canvasRef,
    headerRef,
    areaHeight: () => areaSizeRef.current.height,
    inspecting,
    onInspectHover: (point) => requestInspect(point.x, point.y),
    onInspectPick: (point) => {
      inspectRef.current.seq += 1;
      send({ type: 'inspect', ...point, pick: true, requestId: inspectRef.current.seq });
      setInspecting(false);
    },
  });
  const { focusKeyboard } = input;

  // One connection per tab, kept for the life of the pane.
  React.useEffect(() => {
    const connection = new ServerBrowserConnection(tabKey, () => ({ url: pendingNavigateRef.current || lastUrlRef.current, popup: popupRef.current }), {
      onPhase: (next) => {
        setPhase(next);
        if (next === 'open') setStatus(null);
      },
      onOpen: () => {
        // The server took the popup; later connections find the tab by key.
        if (popupRef.current) useUIStore.getState().updateBrowserPage(directory, pageId, { popupId: null });
        resetFrames();
        inspectRef.current.inFlight = false;
        sendViewport();
        const pending = pendingNavigateRef.current;
        pendingNavigateRef.current = null;
        if (pending) connection.send({ type: 'navigate', url: pending });
      },
      onMessage: (message) => handleMessageRef.current(message),
      onFrame,
    }, {
      open: openServerBrowserSocket,
      forgetToken: forgetServerBrowserSocketToken,
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    });
    connectionRef.current = connection;
    return () => {
      connection.dispose();
      if (connectionRef.current === connection) connectionRef.current = null;
    };
  }, [directory, onFrame, pageId, resetFrames, sendViewport, tabKey]);

  // The page closed itself (a sign-in popup that is done), so its tab
  // closes here too.
  React.useEffect(() => {
    if (phase === 'closed') useUIStore.getState().closeBrowserPage(directory, pageId);
  }, [directory, pageId, phase]);

  // Stream only while the page is on screen: the panel is open on it and the
  // window is visible. Hidden pages keep their page on the server and
  // reconnect when shown; the empty-page server list stops polling too.
  const visible = onScreen && area.width > 0 && area.height > 0 && documentVisible;
  React.useEffect(() => {
    if (visible) {
      connectionRef.current?.setActive(true);
      return;
    }
    const timer = window.setTimeout(() => connectionRef.current?.setActive(false), HIDE_DISCONNECT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [visible]);

  React.useEffect(() => {
    const onVisibility = () => setDocumentVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  React.useEffect(() => {
    const element = areaRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setArea((current) => (current.width === width && current.height === height ? current : { width, height }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    if (phase !== 'open') return;
    const timer = window.setTimeout(sendViewport, 80);
    return () => window.clearTimeout(timer);
  }, [area, phase, sendViewport]);

  // The browser is unavailable but the server did not say why.
  React.useEffect(() => {
    if (phase !== 'unavailable' || status) return;
    let cancelled = false;
    void fetchServerBrowserStatus().then((next) => { if (!cancelled) setStatus(next); }).catch((error: unknown) => {
      if (!cancelled) setFailure(errorMessage(error, 'Could not check the server browser'));
    });
    return () => { cancelled = true; };
  }, [phase, status]);

  useEscapeLeaves(inspecting, () => {
    setInspecting(false);
    setHover(null);
  });

  const display = frameSize ? fitDeviceViewport(frameSize, area) : null;
  const hasPage = page.url !== 'about:blank';
  const showBlank = phase === 'open' && !hasPage && !page.loading;
  const activeDownloads = downloads.downloads.filter((download) => download.state === 'inProgress').length;

  return (
    <div className="absolute inset-0 flex flex-col bg-background">
      <PageBar>
        <BarButton icon="arrow-left" label="Back" disabled={!page.canGoBack} onClick={() => send({ type: 'back' })} />
        <BarButton icon="arrow-right" label="Forward" disabled={!page.canGoForward} onClick={() => send({ type: 'forward' })} />
        {page.loading
          ? <BarButton icon="close" label="Stop loading" onClick={() => send({ type: 'stop' })} />
          : <BarButton icon="refresh" label="Reload" disabled={!hasPage} onClick={() => send({ type: 'reload' })} />}
        <AddressField
          value={urlInput}
          onChange={setUrlInput}
          onEditingChange={(editing) => { editingAddressRef.current = editing; }}
          onSubmit={() => {
            editingAddressRef.current = false;
            navigate(urlInput);
            focusKeyboard();
          }}
        />
        {routeToggle}
        <InspectButton
          inspecting={inspecting}
          disabled={!hasPage || phase !== 'open'}
          onClick={() => { setInspecting((value) => !value); setHover(null); }}
        />
        {downloads.downloads.length > 0 ? (
          <BarButton
            icon="download"
            label={activeDownloads > 0 ? `Downloads (${activeDownloads} in progress)` : 'Downloads'}
            pressed={downloads.open}
            onClick={() => downloads.setOpen(!downloads.open)}
          />
        ) : null}
        <ExternalButton url={hasPage ? page.url : ''} />
      </PageBar>
      <div ref={areaRef} className="relative min-h-0 flex-1 overflow-hidden bg-background">
        <div className="absolute inset-0 flex items-start justify-start">
          <div className="relative" style={display ? { width: display.width, height: display.height } : { width: '100%', height: '100%' }}>
            <canvas
              ref={canvasRef}
              className="block h-full w-full touch-none select-none outline-none"
              style={{ cursor: inspecting ? 'crosshair' : cursor }}
              {...input.canvasHandlers}
              aria-label={page.title ? `Web page: ${page.title}` : 'Web page'}
              role="img"
            />
            {inspecting && hover && display ? <HoverOutline target={hover} scale={display.scale} /> : null}
          </div>
        </div>
        <textarea
          ref={input.keyboardRef}
          className="pointer-events-none absolute left-0 top-0 h-px w-px resize-none opacity-0"
          aria-label="Keyboard input for the web page"
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          tabIndex={-1}
          {...input.keyboardHandlers}
        />
        {fileChooser ? (
          <FileChooserBar
            key={fileChooser.id}
            multiple={fileChooser.multiple}
            onAnswer={(uploadIds) => send({ type: 'file-chooser', id: fileChooser.id, uploadIds })}
          />
        ) : null}
        {dialog ? (
          <PageDialog
            key={dialog.key}
            dialog={dialog}
            onRespond={(accept, text) => {
              send({ type: 'dialog', accept, text });
              setDialog(null);
              focusKeyboard();
            }}
          />
        ) : null}
        {page.crashed ? <CrashedPage onReload={() => send({ type: 'reload' })} /> : null}
        <ConnectionOverlay
          phase={phase}
          status={status}
          failure={failure}
          hasFrame={frameSize !== null}
          showBlank={showBlank}
          directory={directory}
          onRetry={() => connectionRef.current?.retry()}
          onSetupRetry={() => { setStatus(null); setFailure(''); connectionRef.current?.retry(); }}
          onUseDevice={() => onRouteChange('device')}
          onOpenAddress={navigate}
        />
      </div>
      <ServerBrowserDownloads
        downloads={downloads.downloads}
        open={downloads.open}
        onClose={() => downloads.setOpen(false)}
        onCancel={(id) => send({ type: 'download-cancel', id })}
      />
    </div>
  );
};
