import React, { memo } from 'react';
import { useInputStore } from '@/sync/input-store';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { formatFileSize } from '@/lib/formatFileSize';
import { cn } from '@/lib/utils';
import { getFileExtension } from '@/lib/fileTypes';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { AttachmentPreviewTooltipContent, attachmentPreviewTooltipContentClassName } from './AttachmentPreviewTooltip';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { UploadProgressIcon } from './UploadProgressIcon';
import { Icon } from "@/components/icon/Icon";
import { Button } from '@/components/ui/button';
import { useDeviceInfo } from '@/lib/device';
import { useOpenChatPreview, type PreviewImage } from './chatPreviewContext';

interface DraftAttachmentCardProps {
  file: AttachedFile;
  onRemove: () => void;
  onRetry: () => void;
  /** Every picture in the draft, so the preview can step through them. */
  images: PreviewImage[];
  imageIndex: number;
}

const DraftAttachmentCard = memo(({
  file,
  onRemove,
  onRetry,
  images,
  imageIndex,
}: DraftAttachmentCardProps) => {
  const showPreview = useOpenChatPreview();
  const { isMobile, isTablet } = useDeviceInfo();
  const alwaysShowActions = isMobile || isTablet;
  const state = file.uploadState;
  const isExpired = state?.status === 'ready' && state.expiresAt <= Date.now();
  const isImage = file.mimeType.startsWith('image/');
  const imageUrl = isImage && file.previewUrl
    ? file.previewUrl
    : isImage && file.dataUrl.startsWith('data:image/')
      ? file.dataUrl
      : isImage ? file.serverPath || '' : '';
  const extension = getFileExtension(file.filename);
  const size = formatFileSize(file.size);
  const stateLabel = state?.status === 'preparing'
    ? 'Preparing attachment'
    : state?.status === 'uploading'
      ? 'Uploading attachment'
      : state?.status === 'failed' || isExpired
        ? 'Attachment upload failed'
        : state?.status === 'ready'
          ? 'Attachment ready'
          : 'Server attachment ready';
  const progress = state?.status === 'uploading' ? state.progress : null;
  const isUploading = state?.status === 'uploading' || state?.status === 'preparing';
  const uploadError = state?.status === 'failed'
    ? state.error
    : isExpired
      ? 'Upload expired.'
      : null;
  const openPreview = showPreview && imageUrl ? () => showPreview({ images, index: imageIndex }) : undefined;

  return (
    <article className={cn(
      'group relative min-w-0 overflow-hidden rounded-xl border w-full',
      uploadError
        ? 'border-[var(--status-error)]/50 bg-[var(--status-error-background)]/40'
        : 'border-border/60 bg-[var(--surface-elevated)]',
    )}>
      <span className="sr-only" aria-live="polite">{stateLabel}</span>

      <Tooltip>
        <TooltipTrigger asChild>
          <div
            role={openPreview && 'button'}
            tabIndex={openPreview && 0}
            onClick={openPreview}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openPreview?.();
              }
            }}
            className={cn(
              'flex min-h-14 items-center gap-2.5 px-3 py-2',
              uploadError ? 'pr-14' : 'pr-8',
              openPreview && 'cursor-pointer select-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
            )}
            aria-label={imageUrl ? `Preview ${file.filename}` : undefined}
          >
            {isUploading ? (
              <UploadProgressIcon filename={file.filename} progress={progress} />
            ) : (
              <FileTypeIcon filePath={file.filename} extension={extension} className="size-6 shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate typography-ui-label text-foreground" title={file.filename}>{file.filename}</p>
              <p className="typography-meta text-muted-foreground">
                {[extension.toUpperCase(), size].filter(Boolean).join(' · ')}
              </p>
            </div>
          </div>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          className={cn(imageUrl && !uploadError ? attachmentPreviewTooltipContentClassName : undefined)}
        >
          {uploadError ? (
            <p>{uploadError}</p>
          ) : (
            <AttachmentPreviewTooltipContent
              imageUrl={imageUrl || undefined}
              filename={file.filename}
              metaLine={imageUrl ? [extension.toUpperCase(), size].filter(Boolean).join(' · ') : size}
            />
          )}
        </TooltipContent>
      </Tooltip>

      {isUploading ? (
        <span aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
          <span className="attachment-upload-shimmer absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-foreground/10 to-transparent" />
        </span>
      ) : null}

      <Button
        variant="ghost"
        size="xs"
        onClick={(event) => {
          event.stopPropagation();
          onRemove();
        }}
        className={cn(
          'absolute right-1 top-1 size-6 px-0 bg-[var(--surface-elevated)]/90 z-10',
          alwaysShowActions ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
        )}
        aria-label={`Remove ${file.filename}`}
        title={`Remove ${file.filename}`}
      >
        <Icon name="close" className="size-3.5" />
      </Button>

      {uploadError ? (
        <Button
          variant="ghost"
          size="xs"
          onClick={(event) => {
            event.stopPropagation();
            onRetry();
          }}
          className={cn(
            'absolute right-8 top-1 size-6 px-0 bg-[var(--surface-elevated)]/90 z-10',
            alwaysShowActions ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
          )}
          aria-label={`Retry upload of ${file.filename}`}
          title="Retry upload"
        >
          <Icon name="refresh" className="size-3.5" />
        </Button>
      ) : null}
    </article>
  );
});

DraftAttachmentCard.displayName = 'DraftAttachmentCard';

interface AttachedFilesListProps {
  className?: string;
  isInline?: boolean;
  isMobile?: boolean;
}

export const AttachedFilesList = memo(({
  className,
  isInline = false,
  isMobile = false,
}: AttachedFilesListProps) => {
  const attachedFiles = useInputStore((state) => state.attachedFiles);
  const removeAttachedFile = useInputStore((state) => state.removeAttachedFile);
  const retryAttachmentUpload = useInputStore((state) => state.retryAttachmentUpload);
  const [, setExpiryTick] = React.useState(0);

  React.useEffect(() => {
    const nextExpiry = attachedFiles.reduce<number | null>((nearest, file) => {
      if (file.uploadState?.status !== 'ready' || file.uploadState.expiresAt <= Date.now()) return nearest;
      return nearest === null ? file.uploadState.expiresAt : Math.min(nearest, file.uploadState.expiresAt);
    }, null);
    if (nextExpiry === null) return;
    const timer = setTimeout(() => setExpiryTick((value) => value + 1), Math.max(0, nextExpiry - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [attachedFiles]);

  if (attachedFiles.length === 0) return null;

  const pictures = attachedFiles.flatMap(({ id, filename, mimeType, previewUrl, dataUrl, serverPath }) => {
    const url = previewUrl || dataUrl || serverPath || '';
    return url && mimeType.startsWith('image/') ? [{ id, url, filename }] : [];
  });

  return (
    <div
      className={cn(
        // Fixed column count: a lone card takes one column, never the row.
        'grid w-full gap-2 grid-cols-2 sm:grid-cols-3',
        isInline ? 'px-1.5 pt-1.5 pb-1' : isMobile ? 'px-3 pt-2.5 pb-1.5' : 'px-3 pt-3 pb-1.5',
        className,
      )}
      data-no-drawer-swipe="true"
    >
      {attachedFiles.map((file) => (
        <DraftAttachmentCard
          key={file.id}
          file={file}
          onRemove={() => removeAttachedFile(file.id)}
          onRetry={() => retryAttachmentUpload(file.id)}
          images={pictures}
          imageIndex={Math.max(0, pictures.findIndex(({ id }) => id === file.id))}
        />
      ))}
    </div>
  );
});

AttachedFilesList.displayName = 'AttachedFilesList';
