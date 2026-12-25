import { Icon } from '@/components/icon/Icon';

/** Covers the message box while something is dragged over it, and says what dropping it does. */
export function ComposerDragOverlay({ dragged }: { dragged: 'files' | 'mention' }) {
  return (
    <div className="absolute -inset-px z-50 flex flex-col items-center justify-center gap-2 rounded-[inherit] border border-border/80 bg-[var(--surface-elevated)]/90 text-muted-foreground">
      <Icon name="attachment-2" className="size-[18px]" />
      <p className="typography-ui-label">{dragged === 'mention' ? 'Drop to insert as mention' : 'Drop files here to attach'}</p>
    </div>
  );
}
