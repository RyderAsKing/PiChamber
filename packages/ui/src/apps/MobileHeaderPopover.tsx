import React from 'react';
import { cn } from '@/lib/utils';

const WIDTH = 380;
const MARGIN = 8;

/**
 * A panel under the phone or tablet header, opened from one of its buttons.
 * Full width on phones, below its button on wider screens. Escape, a press
 * elsewhere and a turn of the device close it.
 */
export const MobileHeaderPopover: React.FC<{
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  role: 'dialog' | 'tooltip';
  label: string;
  children: React.ReactNode;
}> = ({ open, onClose, anchorRef, role, label, children }) => {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const [present, setPresent] = React.useState(open);
  if (open && !present) setPresent(true);
  const [left, setLeft] = React.useState(MARGIN);

  React.useLayoutEffect(() => {
    if (!open) return;
    const anchor = window.innerWidth < 640 ? 0 : anchorRef.current?.getBoundingClientRect().left ?? 0;
    setLeft(Math.max(MARGIN, Math.min(anchor, window.innerWidth - WIDTH - MARGIN)));
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    const onPress = (event: Event) => {
      const target = event.target as Node;
      if (!panelRef.current?.contains(target) && !anchorRef.current?.contains(target)) onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPress, true);
    window.addEventListener('orientationchange', onClose);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPress, true);
      window.removeEventListener('orientationchange', onClose);
    };
  }, [anchorRef, onClose, open]);

  if (!present) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 top-[calc(var(--oc-safe-area-top,0px)+var(--oc-header-height,56px))] z-20">
      <div
        ref={panelRef}
        role={role}
        aria-label={label}
        className={cn(
          'absolute top-2 flex max-h-[min(72dvh,calc(100%-1rem))] w-[min(380px,calc(100%-16px))] origin-top flex-col overflow-hidden rounded-[20px] border border-border/70 bg-[var(--surface-elevated)] p-2 shadow-[0_12px_32px_rgb(0_0_0_/_0.2)] max-sm:w-[calc(100%-16px)]',
          open ? 'mobile-popover-in pointer-events-auto' : 'mobile-popover-out',
        )}
        style={{ left }}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget && !open) setPresent(false);
        }}
      >
        <div className="oc-hide-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain">{children}</div>
      </div>
    </div>
  );
};
