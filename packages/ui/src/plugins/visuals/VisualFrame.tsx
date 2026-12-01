import React from 'react';
import { File as PierreFile } from '@pierre/diffs/react';

import { usePierreThemeConfig } from '@/components/chat/message/usePierreThemeConfig';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { openChatLink } from '@/components/chat/openRequestActions';
import { copyTextToClipboard } from '@/lib/clipboard';
import { saveOrShareFile } from '@/lib/nativeFileSave';
import { cn } from '@/lib/utils';
import {
  VISUAL_MESSAGE_KEY,
  canOpenLink,
  visualFileName,
  type VisualDetails,
} from './document';
import { useNearViewport, usePageDocument } from './frameHooks';
import { pageHeightKey, rememberPageHeight, rememberedPageHeight } from './frameHeights';

/**
 * Inline frames grow to fit their whole page, so it reads as part of the
 * reply instead of a box that scrolls. This only stops a page that keeps
 * growing (vh or 100% heights) from running away.
 */
const INLINE_MAX_HEIGHT = 20_000;
const MIN_HEIGHT = 80;
const PLACEHOLDER_HEIGHT = 240;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

interface VisualFrameProps {
  details: VisualDetails;
  allowNetwork: boolean;
}

/**
 * One sandboxed page. Listens for its own frame's height and link messages
 * only (`event.source` must be this frame's window). Any other message type
 * goes to `onPageMessage` (an extension's page asks to run a command or open
 * a panel this way), with the frame it came from.
 */
export function PageFrame({
  title,
  srcDoc,
  className,
  style,
  onHeight,
  onPageMessage,
}: {
  title: string;
  srcDoc: string;
  className?: string;
  style?: React.CSSProperties;
  onHeight?: (height: number) => void;
  onPageMessage?: (data: Record<string, unknown>, frame: HTMLIFrameElement) => void;
}) {
  const frameRef = React.useRef<HTMLIFrameElement | null>(null);
  const onHeightRef = React.useRef(onHeight);
  onHeightRef.current = onHeight;
  const onPageMessageRef = React.useRef(onPageMessage);
  onPageMessageRef.current = onPageMessage;

  React.useEffect(() => {
    let lastOpenAt = 0;
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || data[VISUAL_MESSAGE_KEY] !== true) return;
      if (data.type === 'height' && typeof data.height === 'number' && Number.isFinite(data.height)) {
        onHeightRef.current?.(data.height);
        return;
      }
      if (data.type === 'open' && typeof data.url === 'string') {
        // Only right after a click in this frame, and at most once a second:
        // the page cannot open windows on its own.
        const now = Date.now();
        const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        if (!canOpenLink({
          frameFocused: frame.ownerDocument.activeElement === frame,
          userActive: activation?.isActive,
          now,
          lastOpenAt,
        })) return;
        lastOpenAt = now;
        if (/^https?:\/\//i.test(data.url)) openChatLink(data.url);
        return;
      }
      onPageMessageRef.current?.(data, frame);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // The frame's own colour scheme matches the theme's, which the page also
  // declares: Chrome paints an opaque canvas behind a frame whose scheme
  // differs from its document's, and the chat column sets `dark` on light
  // themes for its scrollbar, so an inherited scheme would cover the chat.
  return (
    <iframe
      ref={frameRef}
      title={title}
      srcDoc={srcDoc}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className={cn('block w-full border-0 bg-transparent scheme-light dark:scheme-dark', className)}
      style={style}
    />
  );
}

export type FrameView = 'page' | 'code';

function ViewSwitch({ view, onChange }: { view: FrameView; onChange: (view: FrameView) => void }) {
  return (
    <div className="flex items-center gap-0.5" role="group" aria-label="View">
      <Button variant="chip" size="xs" aria-pressed={view === 'page'} onClick={() => onChange('page')}>
        {'Page'}
      </Button>
      <Button variant="chip" size="xs" aria-pressed={view === 'code'} onClick={() => onChange('code')}>
        {'Code'}
      </Button>
    </div>
  );
}

function useFrameActions(details: VisualDetails) {
  const handleCopy = React.useCallback(async () => {
    const result = await copyTextToClipboard(details.html);
    if (result.ok) toast.success('Copied HTML');
    else toast.error('Could not copy the HTML');
  }, [details.html]);

  const handleDownload = React.useCallback(() => {
    saveOrShareFile({
      filename: visualFileName(details.title),
      mimeType: 'text/html;charset=utf-8',
      data: details.html,
    }).catch(() => toast.error('Could not save the page'));
  }, [details.html, details.title]);

  return { handleCopy, handleDownload };
}

/** Copy and Download as buttons, folded into one menu in a narrow header. */
function FrameActions({ details }: { details: VisualDetails }) {
  const { handleCopy, handleDownload } = useFrameActions(details);
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <Button variant="ghost" size="xs" className="hidden text-muted-foreground @md:inline-flex" onClick={handleCopy} aria-label="Copy HTML" title="Copy HTML">
        <Icon name="file-copy" className="size-3.5" />
      </Button>
      <Button variant="ghost" size="xs" className="hidden text-muted-foreground @md:inline-flex" onClick={handleDownload} aria-label="Download page" title="Download">
        <Icon name="download" className="size-3.5" />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className="text-muted-foreground @md:hidden" aria-label="More page actions">
            <Icon name="more-fill" className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-40">
          <DropdownMenuItem onSelect={() => void handleCopy()}>{'Copy HTML'}</DropdownMenuItem>
          <DropdownMenuItem onSelect={handleDownload}>{'Download page'}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * The page's HTML, as written, in the Files panel's code view: highlighted,
 * with line numbers. Long lines wrap, since a model often writes a page on
 * one line.
 */
function PageCode({ html, className }: { html: string; className?: string }) {
  const { theme, themeType } = usePierreThemeConfig();
  return (
    <div className={cn('overflow-auto', className)} tabIndex={0} aria-label="Page HTML">
      <PierreFile
        file={{ name: 'page.html', contents: html, lang: 'html' }}
        options={{ disableFileHeader: true, overflow: 'wrap', theme, themeType }}
        className="block w-full"
      />
    </div>
  );
}

/** A page in a full-window dialog, with the Page/Code switch and its actions. */
export function VisualExpandDialog({
  details,
  srcDoc,
  open,
  onOpenChange,
  view,
  onViewChange,
}: {
  details: VisualDetails;
  srcDoc: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: FrameView;
  onViewChange: (view: FrameView) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="h-[calc(100dvh-2rem)] w-[min(1200px,calc(100vw-2rem))] max-w-none gap-0 overflow-hidden bg-background p-0"
      >
        <div className="@container flex h-11 shrink-0 items-center gap-2 border-b border-border/60 pl-4 pr-2">
          <DialogTitle className="min-w-0 flex-1 truncate typography-ui-header font-medium leading-normal">
            {details.title}
          </DialogTitle>
          <ViewSwitch view={view} onChange={onViewChange} />
          <span aria-hidden="true" className="mx-1 h-4 w-px bg-border/60" />
          <FrameActions details={details} />
          <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => onOpenChange(false)} aria-label="Close" title="Close">
            <Icon name="close" className="size-3.5" />
          </Button>
        </div>
        {!open ? null : view === 'code' ? (
          <PageCode html={details.html} className="min-h-0 flex-1" />
        ) : (
          <PageFrame title={details.title} srcDoc={srcDoc} className="min-h-0 flex-1" />
        )}
      </DialogContent>
    </Dialog>
  );
}

const FIGURE_CLASS = 'my-3 overflow-hidden rounded-xl border border-border/60 bg-background';
const HEADER_CLASS = '@container flex h-10 items-center gap-2 border-b border-border/60 pl-3.5 pr-1.5';

/** A `render_choices` call still being written: its title and how much so far. */
export function VisualDrawing({ title, size, label = 'Drawing page' }: { title?: string; size: number; label?: string }) {
  return (
    <figure className={FIGURE_CLASS} data-plugin-artifact="visuals" aria-busy="true">
      <figcaption className={HEADER_CLASS}>
        <span className="min-w-0 flex-1 truncate typography-ui-label font-medium text-foreground">
          {title?.trim() || 'New page'}
        </span>
      </figcaption>
      <div className="flex h-40 flex-col items-center justify-center gap-1.5 text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 typography-meta">
          <WorkingMark size="sm" className="size-3.5" />
          {label}
        </span>
        {size > 0 ? <span className="typography-micro tabular-nums text-subtle-foreground">{writtenSize(size)}</span> : null}
      </div>
    </figure>
  );
}

const writtenSize = (size: number): string => (
  size < 1024 ? `${size} characters` : `${Math.round(size / 1024)} KB written`
);

/**
 * A `render_html` call still being written: one quiet line in the reply,
 * since the page itself has no frame around it either.
 */
export function PageDrawing({ title, size }: { title?: string; size: number }) {
  const name = title?.trim();
  return (
    <div className="my-3 flex min-w-0 items-center gap-1.5 typography-meta text-muted-foreground" data-plugin-artifact="visuals" aria-busy="true">
      <WorkingMark size="sm" className="size-3.5" />
      <span className="min-w-0 truncate">{name ? `Drawing ${name}` : 'Drawing page'}</span>
      {size > 0 ? <span className="shrink-0 typography-micro tabular-nums text-subtle-foreground">{writtenSize(size)}</span> : null}
    </div>
  );
}

/**
 * The inline page's buttons: over its top right on hover or focus. Touch
 * screens cannot hover them away, so there they sit in a row under the page
 * and never cover it.
 */
function InlineActions({ details, onExpand }: { details: VisualDetails; onExpand: () => void }) {
  const { handleCopy, handleDownload } = useFrameActions(details);
  return (
    <div className="absolute right-2 top-2 flex items-center gap-0.5 rounded-lg border border-border/60 bg-background p-0.5 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/visual:opacity-100 pointer-coarse:static pointer-coarse:ml-auto pointer-coarse:mt-1 pointer-coarse:w-fit pointer-coarse:border-0 pointer-coarse:bg-transparent pointer-coarse:p-0 pointer-coarse:opacity-100">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className="text-muted-foreground" aria-label="More page actions" title="More">
            <Icon name="more-fill" className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-40">
          <DropdownMenuItem onSelect={() => void handleCopy()}>{'Copy HTML'}</DropdownMenuItem>
          <DropdownMenuItem onSelect={handleDownload}>{'Download page'}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={onExpand} aria-label="Expand page" title="Expand">
        <Icon name="fullscreen" className="size-3.5" />
      </Button>
    </div>
  );
}

/**
 * A page the agent drew with `render_html`, shown under the turn's activity
 * so it stays in view after the activity collapses. No frame of its own: the
 * page sits in the reply column on the chat background, and its title names
 * the frame, the expanded view, and the download.
 */
export function VisualFrame({ details, allowNetwork }: VisualFrameProps) {
  const srcDoc = usePageDocument(details.html, allowNetwork);
  const fixedHeight = details.height !== undefined ? clamp(details.height, 120, 2000) : null;
  const [fittedHeight, setFittedHeight] = React.useState<number | null>(null);
  const [expanded, setExpanded] = React.useState(false);
  const [view, setView] = React.useState<FrameView>('page');
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const mounted = useNearViewport(hostRef);

  const heightKey = React.useMemo(() => pageHeightKey(details.html), [details.html]);
  const handleHeight = React.useCallback((height: number) => {
    const fitted = clamp(height, MIN_HEIGHT, INLINE_MAX_HEIGHT);
    rememberPageHeight(heightKey, fitted);
    setFittedHeight(fitted);
  }, [heightKey]);

  const handleExpand = React.useCallback(() => {
    setView('page');
    setExpanded(true);
  }, []);

  // The page's own height wins once it reports one; until then, the height
  // it had last time it was shown, or the call's height, holds the space.
  const height = fittedHeight ?? rememberedPageHeight(heightKey) ?? fixedHeight ?? PLACEHOLDER_HEIGHT;

  // Pulled out by the page's 8px gutter, so its content lines up with the reply text.
  return (
    <figure className="group/visual relative -mx-2 my-1" data-plugin-artifact="visuals" aria-label={details.title}>
      <div ref={hostRef} style={{ height }}>
        {mounted ? (
          <PageFrame
            title={details.title}
            srcDoc={srcDoc}
            style={{ height }}
            onHeight={handleHeight}
          />
        ) : null}
      </div>
      <InlineActions details={details} onExpand={handleExpand} />

      <VisualExpandDialog
        details={details}
        srcDoc={srcDoc}
        open={expanded}
        onOpenChange={setExpanded}
        view={view}
        onViewChange={setView}
      />
    </figure>
  );
}
