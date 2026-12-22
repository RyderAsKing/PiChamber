import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { MarkdownRenderer } from './MarkdownRenderer';
import type { ChatPreview, PreviewImage } from './chatPreviewContext';

const ImagePreview: React.FC<{ images: PreviewImage[]; initialIndex: number }> = ({ images, initialIndex }) => {
  const [index, setIndex] = React.useState(initialIndex);
  const image = images[index];
  const step = React.useCallback(
    (by: number) => setIndex((current) => (current + by + images.length) % images.length),
    [images.length],
  );

  React.useEffect(() => {
    if (images.length < 2) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const by = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
      if (!by) return;
      event.preventDefault();
      step(by);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [images.length, step]);

  if (!image) return null;
  const name = image.filename || 'Image preview';
  return (
    <>
      <div className="flex min-h-6 items-center gap-2 pr-8 text-muted-foreground">
        <DialogTitle className="min-w-0 flex-1 truncate typography-meta font-normal text-muted-foreground">{name}</DialogTitle>
        {images.length > 1 ? (
          <span className="flex shrink-0 items-center gap-1 typography-meta tabular-nums">
            <Button type="button" variant="ghost" size="xs" className="size-6 px-0" onClick={() => step(-1)} aria-label="Previous image">
              <Icon name="arrow-left-s" className="size-3.5" />
            </Button>
            {index + 1} / {images.length}
            <Button type="button" variant="ghost" size="xs" className="size-6 px-0" onClick={() => step(1)} aria-label="Next image">
              <Icon name="arrow-right-s" className="size-3.5" />
            </Button>
          </span>
        ) : null}
      </div>
      <img src={image.url} alt={name} className="mx-auto min-h-0 max-h-[75vh] max-w-full rounded-lg object-contain" />
    </>
  );
};

const ChatPreviewDialog: React.FC<{
  preview: ChatPreview;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}> = ({ preview, open, onOpenChange }) => {
  const isDiagram = 'diagram' in preview;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn('gap-2 p-3', isDiagram ? 'h-[85vh] max-w-[85vw]' : 'w-auto min-w-64 max-w-[min(90vw,72rem)]')}>
        {isDiagram ? (
          <>
            <DialogTitle className="flex min-h-6 items-center typography-meta font-normal text-muted-foreground">Diagram</DialogTitle>
            <MarkdownRenderer
              content={`\`\`\`mermaid\n${preview.diagram}\n\`\`\``}
              variant="tool"
              mermaidExport={false}
              className="markdown-mermaid-fullscreen min-h-0 flex-1"
            />
          </>
        ) : (
          <ImagePreview images={preview.images} initialIndex={preview.index} />
        )}
      </DialogContent>
    </Dialog>
  );
};

export default ChatPreviewDialog;
