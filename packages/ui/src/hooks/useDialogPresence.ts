import React from 'react';

/**
 * Keeps a dialog that is not mounted while closed on screen through its exit
 * animation. Render the dialog while `isPresent`, and pass
 * `onOpenChangeComplete` to its root.
 */
export function useDialogPresence(open: boolean) {
  const [isPresent, setIsPresent] = React.useState(open);
  if (open && !isPresent) setIsPresent(true);
  const onOpenChangeComplete = React.useCallback((isOpen: boolean) => {
    if (!isOpen) setIsPresent(false);
  }, []);
  return { isPresent: open || isPresent, onOpenChangeComplete };
}
