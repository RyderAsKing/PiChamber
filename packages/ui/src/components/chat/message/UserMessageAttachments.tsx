import React, { memo, useState, useRef, useCallback } from 'react';
import { Popover } from '@base-ui/react/popover';
import { AttachmentPreviewTooltipContent, attachmentPreviewTooltipContentClassName } from '../AttachmentPreviewTooltip';
import { useOpenChatPreview } from '../chatPreviewContext';
import { Icon } from '@/components/icon/Icon';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { changedFilesPopoverClassName, changedFilesPopoverStyle } from '../changedFilesPopover';
import { formatFileSize } from '@/lib/formatFileSize';
import { cn } from '@/lib/utils';
import { getFileExtension } from '@/lib/fileTypes';

export interface MessageFilePart {
  [key: string]: unknown;
  id: string;
  type: string;
  mime?: string;
  url?: string;
  filename?: string;
  size?: number;
}

const extractFilename = (path?: string): string => {
  if (!path) return 'Unnamed file';
  const normalized = path.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || path;
};

const resolveDisplayName = (file: MessageFilePart): string =>
  extractFilename(file.filename || file.url);

interface UserMessageAttachmentsProps {
  files: MessageFilePart[];
}

export const UserMessageAttachments = memo(({ files }: UserMessageAttachmentsProps) => {
  const [isOpen, setIsOpen] = useState(false);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const count = files.length;

  const syncPortalContainer = useCallback(() => {
    const container = triggerRef.current?.closest(
      '[data-slot="dialog-content"], [role="dialog"]',
    ) as HTMLElement | null;
    setPortalContainer(container || null);
  }, []);

  if (count === 0) return null;

  const firstFile = files[0];
  const firstFileName = resolveDisplayName(firstFile);
  const firstFileSize = formatFileSize(firstFile.size);
  const triggerLabel = count === 1
    ? `${firstFileName}${firstFileSize ? ` (${firstFileSize})` : ''}`
    : `${count} attachments`;

  return (
    <Popover.Root open={isOpen} onOpenChange={setIsOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Popover.Trigger
            render={
              <button
                ref={triggerRef}
                type="button"
                className="inline-flex cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-subtle-foreground transition-colors hover:text-foreground"
                aria-label={`View ${count} attachment${count !== 1 ? 's' : ''}`}
                onPointerDownCapture={syncPortalContainer}
                onFocusCapture={syncPortalContainer}
              >
                <Icon name="attachment-2" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate max-w-[200px]">{triggerLabel}</span>
                <Icon
                  name={isOpen ? 'arrow-up-s' : 'arrow-down-s'}
                  className="h-3.5 w-3.5 shrink-0 opacity-60"
                />
              </button>
            }
          />
        </TooltipTrigger>
        <TooltipContent side="top">
          {count === 1 ? `Attachment: ${firstFileName}` : `View ${count} attachments`}
        </TooltipContent>
      </Tooltip>

      <Popover.Portal container={portalContainer || undefined}>
        <Popover.Positioner side="top" align="end" sideOffset={6} collisionPadding={8}>
          <Popover.Popup
            style={changedFilesPopoverStyle}
            className={cn(
              changedFilesPopoverClassName,
              'w-84 max-h-96 overflow-y-auto p-3 space-y-3 transition-[opacity,scale] duration-150 ease-out scrollbar-thin',
              'data-[starting-style]:opacity-0 data-[starting-style]:scale-95 data-[ending-style]:opacity-0 data-[ending-style]:scale-95',
            )}
          >
            <div className="flex items-center justify-between border-b border-border/30 pb-2">
              <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                <Icon name="attachment-2" className="h-3.5 w-3.5 text-muted-foreground" />
                Attachments ({count})
              </span>
            </div>

            <div className="space-y-3 divide-y divide-border/20">
              {files.map((file, index) => {
                const listKey = file.url || `${resolveDisplayName(file)}-${index}`;
                return <AttachmentRow key={listKey} file={file} />;
              })}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
});

const AttachmentRow = memo(function AttachmentRow({ file }: { file: MessageFilePart }) {
  // The preview image mounts only while the shared tooltip is open, so
  // opening the list never decodes attachment bytes. The tooltip is
  // uncontrolled: previewing one file re-renders nothing in React.
  const fileName = resolveDisplayName(file);
  const ext = getFileExtension(fileName);
  const sizeText = formatFileSize(file.size);
  const showPreview = useOpenChatPreview();
  const previewUrl = file.mime?.startsWith('image/') ? file.url : undefined;

  const rowBody = (
    <div className="flex items-start gap-2.5">
      <FileTypeIcon
        filePath={fileName}
        extension={ext}
        className="size-5 shrink-0 mt-0.5"
      />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium text-foreground truncate" title={fileName}>
          {fileName}
        </p>
        <p className="typography-micro text-muted-foreground truncate">
          {[ext.toUpperCase() || 'FILE', file.mime, sizeText].filter(Boolean).join(' · ')}
        </p>
      </div>
    </div>
  );

  if (!previewUrl) return <div className="pt-3 first:pt-0">{rowBody}</div>;

  const openPreview = () => showPreview?.({ images: [{ url: previewUrl, filename: fileName }], index: 0 });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          role="button"
          tabIndex={0}
          aria-label={`Preview ${fileName}`}
          onClick={openPreview}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            openPreview();
          }}
          className="cursor-pointer rounded-lg pt-3 first:pt-0"
        >
          {rowBody}
        </div>
      </TooltipTrigger>
      <TooltipContent
        side="left"
        className={cn(attachmentPreviewTooltipContentClassName)}
      >
        <AttachmentPreviewTooltipContent
          imageUrl={previewUrl}
          filename={fileName}
          metaLine={[ext.toUpperCase(), sizeText].filter(Boolean).join(' · ')}
        />
      </TooltipContent>
    </Tooltip>
  );
});

UserMessageAttachments.displayName = 'UserMessageAttachments';
