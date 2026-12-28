import React from 'react';
import { File as PierreFile } from '@pierre/diffs/react';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { usePierreThemeConfig } from '@/components/chat/message/usePierreThemeConfig';
import { DiagramEditor } from '@/components/diagram/DiagramEditor';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { JsonTreeView } from '@/components/ui/JsonTreeView';
import { PIERRE_STICKY_SCROLLBAR_HIDE_CSS } from '@/components/views/pierreScrollSync';
import { StickyHorizontalScrollbar } from '@/components/views/StickyHorizontalScrollbar';
import { getImageMimeType, getLanguageFromExtension } from '@/lib/fileTypes';
import { getFileName } from './filesViewModel';
import { useAssetUrl } from './useAssetUrl';
import { usePageUrl } from './usePageUrl';
import type { FileFormat } from './useViewMode';

export const FileMessage: React.FC<{ children: React.ReactNode; error?: boolean }> = ({ children, error = false }) => (
  <div className={error ? 'p-3 typography-ui text-[color:var(--status-error)]' : 'p-3 typography-ui text-muted-foreground'}>{children}</div>
);

type AssetProps = { path: string; query: Record<string, string | undefined> };

const Picture: React.FC<{ src: string; path: string }> = ({ src, path }) => (
  <div className="flex h-full items-center justify-center p-3">
    <img src={src} alt={getFileName(path)} className="max-h-[70vh] max-w-full rounded-md border border-border/30 bg-primary/10 object-contain" />
  </div>
);

export const SvgPreview: React.FC<{ path: string; source: string }> = ({ path, source }) => (
  <Picture path={path} src={`data:${getImageMimeType(path)};utf8,${encodeURIComponent(source)}`} />
);

export const ImagePreview: React.FC<AssetProps> = ({ path, query }) => {
  const { url, error } = useAssetUrl('/api/fs/raw', query);
  if (error) return <FileMessage error>{error}</FileMessage>;
  return url ? <Picture path={path} src={url} /> : null;
};

export const PdfPreview: React.FC<AssetProps> = ({ path, query }) => {
  const { url, error } = useAssetUrl('/api/fs/raw', query);
  if (error) return <FileMessage error>{error}</FileMessage>;
  return url ? <iframe src={url} className="block h-full w-full border-0" title={getFileName(path)} /> : null;
};

export const BinaryNotice: React.FC<{ onDownload: () => void; onShare?: () => void }> = ({ onDownload, onShare }) => (
  <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
    <div className="typography-ui-header text-foreground">Cannot preview binary file</div>
    <div className="max-w-md typography-ui text-pretty text-muted-foreground">
      This file is binary and cannot be edited in PiChamber. Download it to open with another app.
    </div>
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button type="button" variant="outline" size="sm" onClick={onDownload}>
        <Icon name="download" className="mr-2 size-4" />
        Save file
      </Button>
      {onShare ? (
        <Button type="button" variant="outline" size="sm" onClick={onShare}>
          <Icon name="share" className="mr-2 size-4" />
          Share
        </Button>
      ) : null}
    </div>
  </div>
);

/** Text in color, to read. */
export const SourceView: React.FC<{ path: string; text: string; wrapLines: boolean }> = ({ path, text, wrapLines }) => {
  const hostRef = React.useRef<HTMLDivElement>(null);
  const { theme, themeType } = usePierreThemeConfig();
  // The library leaves its empty box in the shadow root when it goes, and draws nothing where it finds one. In
  // development StrictMode mounts twice, so without this the view stays blank.
  React.useLayoutEffect(() => {
    const host = hostRef.current;
    return () => host?.querySelector('diffs-container')?.shadowRoot?.replaceChildren();
  }, []);
  return (
    <div className="relative h-full" ref={hostRef}>
      <PierreFile
        file={{ name: getFileName(path), contents: text, lang: getLanguageFromExtension(path) || undefined }}
        options={{
          disableFileHeader: true,
          overflow: wrapLines ? 'wrap' : 'scroll',
          theme,
          themeType,
          // Long lines scroll with the bar below, which stays in view.
          ...(wrapLines ? {} : { unsafeCSS: PIERRE_STICKY_SCROLLBAR_HIDE_CSS }),
        }}
        className="block h-full w-full"
        style={{ height: '100%' }}
      />
      <StickyHorizontalScrollbar hostRef={hostRef} enabled={!wrapLines} />
    </div>
  );
};

const HtmlPreview: React.FC<{ root: string; path: string; version: string }> = ({ root, path, version }) => {
  const { url, error } = usePageUrl(root, path, version);
  if (error) return <FileMessage error>{error}</FileMessage>;
  return url ? <iframe src={url} className="block h-full w-full border-none" sandbox="allow-scripts allow-same-origin allow-forms" title="HTML preview" /> : null;
};

/** Beyond this a note takes a while to draw. */
const LARGE_NOTE = 500 * 1024;

const PreviewFailed: React.FC = () => (
  <div className="m-3 rounded-md border border-destructive/20 bg-destructive/10 px-3 py-2">
    <div className="mb-1 font-medium text-destructive">Preview unavailable</div>
    <div className="text-sm text-muted-foreground">Switch to the text to read or fix it.</div>
  </div>
);

/** The file as what it is: a page, a note, a tree or a diagram. */
export const FormatPreview: React.FC<{
  format: Exclude<FileFormat, 'text'>;
  path: string;
  root: string;
  /** The server only serves pages of the project itself. */
  canShowPage: boolean;
  text: string;
  version: string;
  onEdit: (text: string) => void;
}> = ({ format, path, root, canShowPage, text, version, onEdit }) => {
  if (format === 'html') {
    return canShowPage ? <HtmlPreview root={root} path={path} version={version} />
      : <FileMessage>This page is outside the project, so only its source can be shown.</FileMessage>;
  }
  if (format === 'diagram') return <div className="h-full min-h-[400px] overflow-hidden"><DiagramEditor xml={text} onChange={onEdit} /></div>;
  return (
    <ErrorBoundary fallback={<PreviewFailed />}>
      {format === 'json' ? (
        <div className="h-full overflow-auto"><JsonTreeView jsonString={text} /></div>
      ) : (
        <div className="h-full overflow-auto p-3">
          {text.length > LARGE_NOTE ? (
            <div className="mb-3 rounded-md border border-status-warning/20 bg-status-warning/10 px-3 py-2 text-sm text-status-warning">
              {`This file is large (${Math.round(text.length / 1024)}KB). Preview may be limited.`}
            </div>
          ) : null}
          <MarkdownRenderer content={text} className="typography-markdown-body" stripFrontmatter />
        </div>
      )}
    </ErrorBoundary>
  );
};
