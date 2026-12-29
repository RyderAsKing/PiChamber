import React from 'react';
import { createPortal } from 'react-dom';

import { cn } from '@/lib/utils';
import { phoneDrawerStyles, type createPhoneDrawer } from './panelSurface';
import { mobileSurfaceRoot } from './surfaceRoot';
import { useSwipe } from './useSwipe';

/** A drawer from one side of the phone. Always mounted, so it opens with its content already there. */
export const PhoneDrawer: React.FC<{
  surface: ReturnType<typeof createPhoneDrawer>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  label: string;
  closeLabel: string;
  className: string;
  children: React.ReactNode;
}> = ({ surface, open, onOpenChange, label, closeLabel, className, children }) => {
  const { side, root, scrim, drawer } = surface;
  const styles = phoneDrawerStyles(side, open);

  // Swiping towards its own side closes it, also from the dimmed page beside it.
  useSwipe(root, {
    enabled: open,
    overControls: true,
    panelFor: (direction) => (direction === side ? { side, isOpen: true, surface, setOpen: onOpenChange } : null),
  });

  React.useEffect(() => {
    if (!open) return;
    const element = root.current;
    // A swipe does not move the focus, so the message box would keep the keyboard up over the drawer.
    const behind = document.activeElement;
    if (behind instanceof HTMLElement && !element?.contains(behind)) behind.blur();
    const { style } = document.body;
    const previousOverflow = style.overflow;
    style.overflow = 'hidden';
    return () => {
      style.overflow = previousOverflow;
      // Not every browser takes the focus out of a closed (inert) drawer, which would leave the keyboard up.
      const { activeElement } = document;
      if (activeElement instanceof HTMLElement && element?.contains(activeElement)) activeElement.blur();
    };
  }, [open, root]);

  return createPortal(
    <div ref={root} className="fixed inset-0 z-50" inert={!open} style={styles.root}>
      <button
        ref={scrim}
        type="button"
        className="absolute inset-0 cursor-default bg-black/70"
        aria-label={closeLabel}
        onClick={() => onOpenChange(false)}
        style={styles.scrim}
      />
      <div
        ref={drawer}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={cn(
          'absolute inset-y-0 z-10 flex h-full touch-pan-x touch-pan-y flex-col bg-sidebar pt-[var(--oc-safe-area-top,0px)]',
          side === 'left' ? 'left-0' : 'right-0',
          className,
        )}
        style={styles.drawer}
      >
        {children}
      </div>
    </div>,
    mobileSurfaceRoot('drawers'),
  );
};
