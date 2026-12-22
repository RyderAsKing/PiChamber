import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useUIStore } from '@/stores/useUIStore';
import { useLastRequest } from './hooks/useLastRequest';
import type { DeleteRequest } from './sidebarContext';

/** Asks before sessions are deleted for good, until the user says never to ask. */
export const SessionDeleteDialog: React.FC<{ request: DeleteRequest | null; onClose: () => void }> = ({ request, onClose }) => {
  const asks = useUIStore((state) => state.showDeletionDialog);
  const setAsks = useUIStore((state) => state.setShowDeletionDialog);
  const shown = useLastRequest(request);
  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm gap-5">
        <DialogHeader>
          <DialogTitle>{shown?.title}</DialogTitle>
          <DialogDescription>{shown?.description}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="w-full sm:items-center sm:justify-between">
          <button
            type="button"
            aria-pressed={!asks}
            onClick={() => setAsks(!asks)}
            className="inline-flex items-center gap-1.5 typography-ui-label text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50"
          >
            <Icon name={asks ? 'checkbox-blank' : 'checkbox'} className={asks ? 'size-4' : 'size-4 text-primary'} />
            Never ask
          </button>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>Cancel</Button>
            <Button variant="destructive" size="sm" onClick={() => { onClose(); request?.run(); }}>Delete</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
