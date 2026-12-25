import React from 'react';

import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface PickerOption {
  key: string;
  title: string;
  /** Names what is typed (a command, a snippet), so it is set in the code font. */
  mono?: boolean;
  icon?: React.ReactNode;
  /** Quiet text after the title; a long one loses its start. */
  hint?: string;
  /** What kind of thing it is, at the end of the row. */
  badge?: string;
  /** A second line, left out on phones. */
  description?: string;
  /** Starts a new group with a line above it. */
  separated?: boolean;
  onPick: () => void;
}

/** Element ids the focused editor points a screen reader at. */
export interface PickerListbox {
  listboxId: string;
  activeOptionId?: string;
}

export interface ComposerPickerHandle {
  /** Whether the picker used the key. With nothing to pick, Enter belongs to the message. */
  handleKeyDown: (key: string) => boolean;
}

interface ComposerPickerProps {
  ref?: React.Ref<ComposerPickerHandle>;
  label: string;
  /** Must keep its identity while the rows are the same: new options move the selection back. */
  options: PickerOption[];
  initialIndex?: number;
  /** More rows are on their way. */
  loading?: boolean;
  emptyText: string;
  header?: React.ReactNode;
  className?: string;
  onClose: () => void;
  onListboxChange?: (listbox: PickerListbox | null) => void;
}

/**
 * On phones the popup may grow to the top of the chat, or of the visible page when the browser panned it up for the
 * keyboard. Its bottom edge is the composer's top, whatever its height.
 */
const useRoomAbove = (ref: React.RefObject<HTMLElement | null>, enabled: boolean): number | undefined => {
  const [room, setRoom] = React.useState<number>();
  // Runs after every render, because the composer grows with its text.
  React.useLayoutEffect(() => {
    if (!enabled) return;
    const measure = () => {
      const element = ref.current;
      const chat = element?.closest('main');
      if (!element || !chat) return;
      const top = Math.max(chat.getBoundingClientRect().top, window.visualViewport?.offsetTop ?? 0);
      setRoom(Math.max(120, Math.floor(element.getBoundingClientRect().bottom - top - 8)));
    };
    measure();
    const listeners = new AbortController();
    const { signal } = listeners;
    window.addEventListener('resize', measure, { signal });
    window.addEventListener('oc:keyboard-settled', measure, { signal });
    window.visualViewport?.addEventListener('resize', measure, { signal });
    window.visualViewport?.addEventListener('scroll', measure, { signal });
    return () => listeners.abort();
  });
  return enabled ? room : undefined;
};

/** The list above the composer that `/`, `@` and `#` open. The editor keeps the focus and hands it the keys. */
export function ComposerPicker({ ref, label, options, initialIndex = 0, loading = false, emptyText, header, className, onClose, onListboxChange }: ComposerPickerProps) {
  const isPhone = useUIStore((state) => state.isMobile);
  const containerRef = React.useRef<HTMLDivElement>(null);
  const selectedRef = React.useRef<HTMLDivElement>(null);
  const maxHeight = useRoomAbove(containerRef, isPhone);
  const listboxId = React.useId();
  const [selection, setSelection] = React.useState({ options, index: initialIndex });
  const selected = selection.options === options ? selection.index : initialIndex;
  const select = (index: number) => setSelection({ options, index });
  const activeOptionId = options[selected] ? `${listboxId}-${selected}` : undefined;

  React.useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [options, selected]);

  React.useEffect(() => {
    onListboxChange?.({ listboxId, activeOptionId });
  }, [activeOptionId, listboxId, onListboxChange]);
  React.useEffect(() => () => onListboxChange?.(null), [onListboxChange]);

  React.useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', closeOutside, true);
    return () => document.removeEventListener('pointerdown', closeOutside, true);
  }, [onClose]);

  React.useImperativeHandle(ref, () => ({
    handleKeyDown: (key) => {
      const count = options.length;
      if (key === 'Escape') onClose();
      else if (key === 'ArrowDown' && count > 0) select((selected + 1) % count);
      else if (key === 'ArrowUp' && count > 0) select(selected <= 0 ? count - 1 : selected - 1);
      else if (key === 'Enter' || key === 'Tab') {
        const option = options[selected];
        if (!option && key === 'Enter' && !loading) {
          onClose();
          return false;
        }
        option?.onPick();
      }
      return true;
    },
  }));

  return (
    <div
      ref={containerRef}
      className={cn(
        'absolute bottom-full left-0 z-[100] mb-2 flex max-h-80 w-full min-w-0 max-w-[520px] flex-col overflow-hidden rounded-xl border border-border/80 bg-[var(--surface-elevated)] text-[var(--surface-elevated-foreground)] shadow-lg',
        className,
      )}
      style={{ maxHeight }}
    >
      {header}
      <ScrollableOverlay id={listboxId} role="listbox" aria-label={label} preventOverscroll outerClassName="min-h-0 flex-1" className="p-1">
        {options.map((option, index) => {
          const isSelected = index === selected;
          const quiet = isSelected ? 'text-interactive-selection-foreground/75' : 'text-muted-foreground';
          return (
            <React.Fragment key={option.key}>
              {option.separated ? <div className="mx-2 my-1 border-t border-border/60" /> : null}
              <div
                ref={isSelected ? selectedRef : undefined}
                id={`${listboxId}-${index}`}
                role="option"
                aria-selected={isSelected}
                className={cn(
                  'cursor-pointer rounded-lg px-2.5 py-1.5',
                  isSelected ? 'bg-interactive-selection text-interactive-selection-foreground' : 'text-foreground',
                )}
                // The editor keeps the focus, and with it a phone its keyboard.
                onMouseDown={(event) => event.preventDefault()}
                onClick={option.onPick}
                onMouseMove={() => { if (!isSelected) select(index); }}
              >
                <div className="flex min-w-0 items-center gap-2">
                  {option.icon}
                  <span className={cn('min-w-0 truncate typography-ui-label', option.mono && 'font-mono font-medium')}>{option.title}</span>
                  {/* rtl drops the start of a long folder, keeping the part nearest the file. */}
                  {option.hint ? (
                    <span className={cn('min-w-0 flex-1 truncate typography-meta [direction:rtl] [text-align:left]', quiet)}><bdi>{option.hint}</bdi></span>
                  ) : null}
                  {option.badge ? <span className={cn('ml-auto shrink-0 typography-micro', quiet)}>{option.badge}</span> : null}
                </div>
                {option.description && !isPhone ? <div className={cn('truncate typography-micro', quiet)}>{option.description}</div> : null}
              </div>
            </React.Fragment>
          );
        })}
        {options.length === 0 ? (
          <div role="status" className="flex min-h-9 items-center px-2.5 typography-ui-label text-muted-foreground">
            {loading ? <WorkingMark className="size-4" /> : emptyText}
          </div>
        ) : null}
      </ScrollableOverlay>
      {isPhone ? null : (
        <div className="border-t border-border/60 px-3 py-1.5 typography-micro text-muted-foreground">↑↓ Navigate · Enter Select · Esc Close</div>
      )}
    </div>
  );
}
